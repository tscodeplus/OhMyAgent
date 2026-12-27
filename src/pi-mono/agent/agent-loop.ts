/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */

import {
	type AssistantMessage,
	type ClientIdentity,
	EventStream,
	getCurrentTools,
	getToolStateChanges,
	mergeClientIdentity,
	normalizeContext,
	PI_ATTRIBUTION,
	type SystemMessage,
	type Tool,
	type ToolResultMessage,
	type ToolStateChanges,
	toToolDeclaration,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import { getDefaultStreamFn } from "./stream-fn.js";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolCall,
	AgentToolCallOutcome,
	AgentToolResult,
	PrepareNextTurnContext,
	StreamFn,
} from "./types.js";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/** Consecutive failures of one tool with the same call before the loop steers (OhMyAgent). */
const REPEATED_FAILURE_LIMIT = 3;
/**
 * Consecutive *successful* identical calls before the loop steers (OhMyAgent).
 * A successful repeat produces no error, so the failing-streak guard never sees
 * it; the budget would otherwise be burned on calls that cannot advance.
 */
const REPEATED_SUCCESS_LIMIT = 3;
/**
 * Tools whose whole contract is "ask again later" (OhMyAgent).
 *
 * A dispatched worker job is followed by polling `worker_status` / `worker_output`
 * — the same call, on purpose, until the job settles. Counting that as a repeated
 * success steered one bot away from the only way to watch its own job: a dispatch
 * plus three status polls earned "同一调用反复成功，已提醒模型换方法" for doing exactly
 * the right thing, and the model then switched to reading the output pane instead
 * of checking status.
 */
const REPEAT_SUCCESS_EXEMPT_TOOLS = new Set(["worker_status", "worker_output"]);

/**
 * Cheap identity of a tool result's text (OhMyAgent).
 *
 * The repeated-success guard is about a call that cannot advance. Identical
 * arguments alone do not prove that — polling the same command twice while its
 * output grows is progress — so the streak also requires the *result* to be
 * unchanged. Length plus both ends is enough to tell "same answer again" from
 * "same question, new answer" without hashing megabytes.
 */
function resultSignature(result: ToolResultMessage): string {
	const text = result.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("\n");
	return `${text.length}\u0000${text.slice(0, 256)}\u0000${text.slice(-256)}`;
}
/** Share of `maxToolCycles` at which the loop announces the remaining budget (OhMyAgent). */
const BUDGET_WARNING_RATIO = 0.7;

/**
 * Kinds of steering notice the tool-cycle guard injects (OhMyAgent). They travel
 * on the message so the persister can keep the notice out of the chat transcript
 * and render it as a trace note instead.
 */
type GuardKind = "budget_warning" | "budget_halt" | "repeat_failure" | "repeat_success";

/**
 * Request identity of agent loops: pi-ai's defaults with `client: "pi-agent-core"` and provider attribution to pi.
 * `AgentLoopConfig.identity` overrides it field by field.
 */
export const DEFAULT_AGENT_IDENTITY: ClientIdentity = { attribution: PI_ATTRIBUTION, client: "pi-agent-core" };

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = createAgentStream();

	void runAgentLoop(
		prompts,
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const stream = createAgentStream();

	void runAgentLoopContinue(
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

export async function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	const initialMessages = declareToolChanges(context, prompts);
	const newMessages: AgentMessage[] = [...initialMessages];
	const currentContext: AgentContext = {
		...context,
		messages: [...context.messages, ...initialMessages],
	};

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	for (const message of initialMessages) {
		await emit({ type: "message_start", message });
		await emit({ type: "message_end", message });
	}

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context };

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

function createAgentStream(): EventStream<AgentEvent, AgentMessage[]> {
	return new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	initialConfig: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<void> {
	let currentContext = initialContext;
	let config = initialConfig;
	let lastCompletedTurn: PrepareNextTurnContext | undefined;
	let explicitContinuation = false;
	// Check for steering messages at start (user may have typed while waiting)
	let pendingMessages: AgentMessage[] = (await config.getSteeringMessages?.()) || [];

	// ── OhMyAgent extension: tool-cycle abort guard ──
	// Bounds the inner loop so a repeating agent (same failing tool call
	// re-issued forever, or a runaway long task) is steered back to a final
	// answer instead of spinning until the turn watchdog fires.
	let toolCycles = 0;
	let lastFailedTool: string | null = null;
	let failureStreak = 0;
	let failureDiagnosticInjected = false;
	let haltDiagnosticInjected = false;
	let toolExecutionHalted = false;
	// Same guard, for calls that SUCCEED repeatedly and return the same bytes.
	let lastSuccessKey: string | null = null;
	let lastSuccessSignature: string | null = null;
	let repeatSuccessStreak = 0;
	let repeatSuccessDiagnosticInjected = false;
	let budgetWarningInjected = false;

	/**
	 * Inject a steering message (OhMyAgent). User-role, so it never breaks a
	 * tool_call/toolResult pairing and never enters the declared tool set; the
	 * guard kind rides along so the transcript can render it as a trace note
	 * instead of a user bubble.
	 */
	const injectGuard = async (text: string, kind: GuardKind): Promise<void> => {
		const diag = createGuardMessage(text, kind);
		await emit({ type: "message_start", message: { ...diag } });
		await emit({ type: "message_end", message: diag });
		currentContext.messages.push(diag);
		newMessages.push(diag);
	};

	// Outer loop: continues when queued follow-up messages arrive after agent would stop
	while (true) {
		let hasMoreToolCalls = true;

		// Inner loop: process tool calls and steering messages
		while (hasMoreToolCalls || pendingMessages.length > 0) {
			let preparedMessages: AgentMessage[] = [];
			if (lastCompletedTurn) {
				const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn);
				if (nextTurnSnapshot) {
					currentContext = nextTurnSnapshot.context ?? currentContext;
					preparedMessages = nextTurnSnapshot.messages ?? [];
					config = {
						...config,
						model: nextTurnSnapshot.model ?? config.model,
						reasoning:
							nextTurnSnapshot.thinkingLevel === undefined
								? config.reasoning
								: nextTurnSnapshot.thinkingLevel === "off"
									? undefined
									: nextTurnSnapshot.thinkingLevel,
					};
				}
				// Preparation can be long-running (for example, compaction). Pick up steering
				// queued while it ran. Only poll again if the earlier poll returned nothing;
				// otherwise one-at-a-time mode would deliver two messages in this turn.
				if (pendingMessages.length === 0) {
					pendingMessages = (await config.getSteeringMessages?.()) || [];
				}
				await emit({ type: "turn_start" });
			}

			// Process prepared and queued messages before the next assistant response.
			for (const message of declareToolChanges(currentContext, [...preparedMessages, ...pendingMessages])) {
				await emit({ type: "message_start", message });
				await emit({ type: "message_end", message });
				currentContext.messages.push(message);
				newMessages.push(message);
			}
			pendingMessages = [];

			const requestUpdate = await config.prepareRequest?.(
				{
					context: currentContext,
					model: config.model,
					thinkingLevel: config.reasoning ?? "off",
				},
				signal,
			);
			if (requestUpdate) {
				currentContext = requestUpdate.context ?? currentContext;
				config = {
					...config,
					model: requestUpdate.model ?? config.model,
					reasoning:
						requestUpdate.thinkingLevel === undefined
							? config.reasoning
							: requestUpdate.thinkingLevel === "off"
								? undefined
								: requestUpdate.thinkingLevel,
				};
			}

			// Stream assistant response
			const message = await streamAssistantResponse(currentContext, config, signal, emit, streamFunction);
			newMessages.push(message);

			if (message.stopReason === "error" || message.stopReason === "aborted") {
				lastCompletedTurn = {
					message,
					toolResults: [],
					context: currentContext,
					newMessages,
				};
				await config.finishTurn?.(lastCompletedTurn, signal);
				await emit({ type: "turn_end", message, toolResults: [] });
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			// ── OhMyAgent extension: sticky fallback ──
			// The fallback loop in streamAssistantResponse is per-LLM-call:
			// without stickiness, every subsequent tool round would start from
			// the configured primary again and re-walk the whole failure chain
			// (retry + fallback per round) while the primary is down. Once a
			// fallback model actually answered, pin it for the rest of THIS run.
			// Scoped to the run on purpose: the next user message starts fresh
			// from the configured primary, so a recovered primary is picked up
			// again and the user's model choice stays authoritative.
			if (message.provider && message.model) {
				const pool = [config.model, ...(config.fallbackModels ?? [])];
				const used = pool.find((m) => m.provider === message.provider && m.id === message.model);
				if (used && used !== config.model) {
					config = { ...config, model: used };
				}
			}

			// Check for tool calls
			const toolCalls = message.content.filter((c) => c.type === "toolCall");

			const toolResults: ToolResultMessage[] = [];
			hasMoreToolCalls = false;
			if (toolCalls.length > 0) {
				// A "length" stop means the output was cut off by the token limit, so
				// every tool call in the message may carry truncated arguments. Fail
				// them all instead of executing potentially borked calls.
				const executedToolBatch =
					message.stopReason === "length"
						? await failToolCallsFromTruncatedMessage(toolCalls, emit)
						: toolExecutionHalted
							? await failToolCallsWithSystemHalt(toolCalls, emit)
							: await executeToolCalls(currentContext, message, config, signal, emit);
				toolResults.push(...executedToolBatch.messages);
				hasMoreToolCalls = !executedToolBatch.terminate;

				for (const result of toolResults) {
					currentContext.messages.push(result);
					newMessages.push(result);
				}

				// ── OhMyAgent extension: unlock dynamically discovered tools. A tool
				// result reporting `addedToolNames` becomes a transcript system message
				// declaring those tools, so deferred tools stay hidden until discovered
				// and remain callable afterwards (transcript-scoped unlock). ──
				const unlock = unlockDeferredTools(currentContext, executedToolBatch.addedToolNames);
				if (unlock) {
					await emit({ type: "message_start", message: unlock });
					await emit({ type: "message_end", message: unlock });
					currentContext.messages.push(unlock);
					newMessages.push(unlock);
				}

				// ── OhMyAgent extension: count cycles and same-tool failure
				// streaks; inject a steering diagnostic (a user-role message
				// the LLM sees on its next call) so the model stops repeating
				// and stays usable instead of looping until the watchdog. ──
				toolCycles++;
				const failedNames = toolResults
					.filter((r) => r.isError)
					.map((r) => r.toolName)
					.filter((n): n is string => !!n);
				if (failedNames.length > 0) {
					const uniqueNames = [...new Set(failedNames)];
					if (uniqueNames.length === 1 && uniqueNames[0] === lastFailedTool) {
						failureStreak++;
					} else {
						failureStreak = 1;
					}
					lastFailedTool = uniqueNames[0] ?? null;
				} else {
					failureStreak = 0;
					lastFailedTool = null;
				}
				if (failureStreak >= REPEATED_FAILURE_LIMIT && !failureDiagnosticInjected) {
					failureDiagnosticInjected = true;
					await injectGuard(
						`[system] Tool "${lastFailedTool}" has failed ${failureStreak} times in a row with the same call. ` +
							`Stop repeating it. Fix the cause, switch to a different approach, or reply to the user explaining ` +
							`what is blocked — do NOT retry the same call again.`,
						"repeat_failure",
					);
				}

				// ── OhMyAgent extension: successful-repeat guard. The failing-streak
				// detector only counts isError results, so a model that keeps re-issuing
				// an identical call that SUCCEEDS (same file read, same search, same
				// query) burns the whole budget with no signal at all. Identical tool +
				// arguments *and* an unchanged result, consecutively: steer once.
				// Genuine polling is legitimate, so poll-shaped tools are exempt and a
				// result that keeps changing breaks the streak. ──
				const succeededCalls: { key: string; signature: string }[] = [];
				for (const result of toolResults) {
					if (result.isError) continue;
					const call = toolCalls.find((c) => c.id === result.toolCallId);
					if (!call) continue;
					// An exempt poll breaks the streak rather than being skipped: it is a
					// different kind of round, not a quieter version of this one.
					if (REPEAT_SUCCESS_EXEMPT_TOOLS.has(call.name)) {
						succeededCalls.push({ key: `exempt:${call.id}`, signature: "" });
						continue;
					}
					succeededCalls.push({
						key: `${call.name}\u0000${stableStringify(call.arguments)}`,
						signature: resultSignature(result),
					});
				}
				if (
					succeededCalls.length === 1 &&
					succeededCalls[0].key === lastSuccessKey &&
					succeededCalls[0].signature === lastSuccessSignature
				) {
					repeatSuccessStreak++;
				} else if (succeededCalls.length === 1) {
					lastSuccessKey = succeededCalls[0].key;
					lastSuccessSignature = succeededCalls[0].signature;
					repeatSuccessStreak = 1;
				} else {
					lastSuccessKey = null;
					lastSuccessSignature = null;
					repeatSuccessStreak = 0;
				}
				if (repeatSuccessStreak >= REPEATED_SUCCESS_LIMIT && !repeatSuccessDiagnosticInjected) {
					repeatSuccessDiagnosticInjected = true;
					await injectGuard(
						`[system] The same tool call with identical arguments has now succeeded ${repeatSuccessStreak} times in a row, ` +
							`and its result has not changed, so repeating it cannot make progress. Use the result you already have, ` +
							`change the arguments or the approach, or reply to the user. If this really is a polling loop, say what ` +
							`you are waiting for before calling it again.`,
						"repeat_success",
					);
				}

				// ── OhMyAgent extension: budget warning. Announcing the ceiling at ~70%
				// lets the model prioritise (finish vs. delegate) instead of meeting it
				// only when tool execution suddenly stops. ──
				if (
					config.maxToolCycles &&
					config.maxToolCycles > 1 &&
					!budgetWarningInjected &&
					toolCycles < config.maxToolCycles &&
					toolCycles >= Math.ceil(config.maxToolCycles * BUDGET_WARNING_RATIO)
				) {
					budgetWarningInjected = true;
					await injectGuard(
						`[system] Tool-call budget: ${toolCycles} of ${config.maxToolCycles} rounds used for this turn. ` +
							`Prioritise from here — finish what you already started and reply to the user, and delegate any ` +
							`remaining independent work to a subagent instead of doing it inline. Tool execution stops at ` +
							`${config.maxToolCycles} rounds.`,
						"budget_warning",
					);
				}

				// ── OhMyAgent extension: hard stop at the budget. Tool execution is
				// disabled for the rest of the run, so the model gets exactly one more
				// generation to summarize; a tool call in that generation is failed with
				// terminate=true (see failToolCallsWithSystemHalt) so the loop cannot
				// keep burning rounds on guaranteed-to-fail calls. ──
				if (config.maxToolCycles && toolCycles >= config.maxToolCycles && !haltDiagnosticInjected) {
					haltDiagnosticInjected = true;
					toolExecutionHalted = true;
					await injectGuard(
						`[system] The agent has reached its tool-call budget (${config.maxToolCycles} rounds) for this turn. ` +
							`Tool execution is now stopped. Summarize what you have learned so far and reply to the user — ` +
							`do NOT attempt further tool calls.`,
						"budget_halt",
					);
				}
			}

			lastCompletedTurn = {
				message,
				toolResults,
				context: currentContext,
				newMessages,
			};
			const decision = await config.finishTurn?.(lastCompletedTurn, signal);
			await emit({ type: "turn_end", message, toolResults });

			if (decision?.action === "end") {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			explicitContinuation = decision?.action === "continue";
			pendingMessages = (await config.getSteeringMessages?.()) || [];
			if (hasMoreToolCalls || pendingMessages.length > 0) {
				explicitContinuation = false;
			}
		}

		// Agent would stop here. Check for follow-up messages.
		const followUpMessages = (await config.getFollowUpMessages?.()) || [];
		if (followUpMessages.length > 0) {
			// Set as pending so inner loop processes them
			explicitContinuation = false;
			pendingMessages = followUpMessages;
			continue;
		}

		// No natural request was selected, so fulfill the continuation decision with one context-only turn.
		if (explicitContinuation) {
			explicitContinuation = false;
			continue;
		}

		// No more messages, exit
		break;
	}

	await emit({ type: "agent_end", messages: newMessages });
}

/**
 * Declare tool loadout changes to the model.
 *
 * `context.tools` is what the runtime can execute; the transcript's system messages declare
 * what the model may call. Before each request the difference becomes `toolsAdded` and
 * `toolsRemoved` on a system message. When a pending system message exists, its tool fields
 * are treated as intent and replaced with the delta between the committed transcript and
 * the executable set, so replay always yields exactly `context.tools`. Otherwise a new
 * system message is inserted before the first non-system pending message.
 */
function declareToolChanges(context: AgentContext, pendingMessages: AgentMessage[]): AgentMessage[] {
	let systemIndex = -1;
	for (let i = pendingMessages.length - 1; i >= 0; i--) {
		if (pendingMessages[i].role === "system") {
			systemIndex = i;
			break;
		}
	}
	const pending = pendingMessages[systemIndex] as SystemMessage | undefined;
	const baseline = pending
		? pendingMessages.map((message, index) =>
				index === systemIndex ? withToolChanges(pending, NO_CHANGES) : message,
			)
		: pendingMessages;
	const changes = getToolStateChanges(
		getCurrentTools([...context.messages, ...baseline]),
		// OhMyAgent extension: deferred tools are executable but stay hidden from
		// the model until a tool result unlocks them (see unlockDeferredTools).
		// Once a tool is declared in the transcript (its unlock system message is
		// committed), it keeps being declared — the unlock is transcript-scoped.
		selectDeclarableTools(context),
	);
	const unchanged = changes.toolsAdded.length === 0 && changes.toolsRemoved.length === 0;

	if (pending) {
		// Keep the caller's message object when it already declares no tool changes.
		if (unchanged && !pending.toolsAdded?.length && !pending.toolsRemoved?.length) return pendingMessages;
		return baseline.map((message, index) => (index === systemIndex ? withToolChanges(pending, changes) : message));
	}
	if (unchanged) return pendingMessages;
	const update = withToolChanges({ role: "system", content: "", timestamp: Date.now() }, changes);
	const insertIndex = pendingMessages.findIndex((message) => message.role !== "system");
	const index = insertIndex === -1 ? pendingMessages.length : insertIndex;
	return [...pendingMessages.slice(0, index), update, ...pendingMessages.slice(index)];
}

const NO_CHANGES: ToolStateChanges = { toolsAdded: [], toolsRemoved: [] };

/**
 * OhMyAgent extension: the tool declarations to keep in the transcript.
 *
 * `context.tools` is what the runtime can execute. Tools flagged `deferred`
 * (dynamic discovery via tool_search) are withheld until a system message in
 * the transcript declares them — which happens when a tool result reports them
 * through `addedToolNames` and the loop appends an unlock message.
 */
function selectDeclarableTools(context: AgentContext): Tool[] {
	const declared = new Set(getCurrentTools(context.messages).map((tool) => tool.name));
	return (context.tools ?? [])
		.filter((tool) => !tool.deferred || declared.has(tool.name))
		.map(toToolDeclaration);
}

/** Copy a system message with its tool fields replaced by `changes`; empty lists omit the field. */
function withToolChanges(message: SystemMessage, { toolsAdded, toolsRemoved }: ToolStateChanges): SystemMessage {
	const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
	return {
		...rest,
		...(toolsAdded.length > 0 ? { toolsAdded } : {}),
		...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
	};
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
async function streamAssistantResponse(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<AssistantMessage> {
	// Apply context transform if configured (AgentMessage[] → AgentMessage[])
	let messages = context.messages;
	if (config.transformContext) {
		messages = await config.transformContext(messages, signal);
	}

	// Convert to LLM-compatible messages (AgentMessage[] → Message[])
	const llmMessages = await config.convertToLlm(messages);

	const llmContext = normalizeContext({ messages: llmMessages });

	// Build model list: primary + fallbacks (OhMyAgent extension).
	// Deduped by provider+id: sticky fallback pins config.model to a fallback it
	// already used, so the un-deduped list would retry that model twice in a row.
	const seenModels = new Set<string>();
	const models = [config.model, ...(config.fallbackModels ?? [])].filter((m) => {
		const key = `${m.provider}\u0000${m.id}`;
		if (seenModels.has(key)) return false;
		seenModels.add(key);
		return true;
	});
	const baseLen = context.messages.length;
	let lastError: AssistantMessage | null = null;

	// Notify subscribers that a model attempt failed and the loop is moving to
	// the next fallback model (OhMyAgent extension — feeds inactivity watchdogs
	// and UI status surfaces, which would otherwise see total silence).
	const emitFallback = async (
		failedModel: { provider: string; id: string },
		nextIndex: number,
		errorMessage?: string,
	): Promise<void> => {
		const next = models[nextIndex];
		if (!next) return;
		await emit({
			type: "stream_retry",
			scope: "fallback",
			failedProvider: failedModel.provider,
			failedModel: failedModel.id,
			provider: next.provider,
			model: next.id,
			attempt: nextIndex + 1,
			maxRetries: models.length - 1,
			delayMs: 0,
			errorMessage,
		});
	};

	for (let attempt = 0; attempt < models.length; attempt++) {
		const model = models[attempt];

		// Restore context.messages to state before attempt
		context.messages.length = baseLen;

		// Resolve API key per model (fallback may use different provider)
		const resolvedApiKey =
			(config.getApiKey ? await config.getApiKey(model.provider) : undefined) || config.apiKey;

		const response: import("../ai/utils/event-stream.js").AssistantMessageEventStream = await streamFunction(model, llmContext, {
			identity: mergeClientIdentity(DEFAULT_AGENT_IDENTITY, config.identity),
			...config,
			apiKey: resolvedApiKey,
			signal,
			// Retry progress from the retrying stream wrapper (OhMyAgent).
			onStreamRetry: (info) =>
				emit({
					type: "stream_retry",
					scope: "retry",
					failedProvider: model.provider,
					failedModel: model.id,
					provider: model.provider,
					model: model.id,
					attempt: info.attempt,
					maxRetries: info.maxRetries,
					delayMs: info.delayMs,
					errorMessage: info.errorMessage,
				}),
		});
		// Record the requested level, whichever stream function answered.
		const result = async () => Object.assign(await response.result(), { thinkingLevel: config.reasoning ?? "off" });

		let partialMessage: AssistantMessage | null = null;
		let addedPartial = false;
		// Set when the terminal-event case below fully finalized this attempt
		// (message_start/end emitted) and chose to fall through to the next
		// fallback model. The defensive no-terminal-event handling after the
		// loop must not re-run in that case — it would double-emit message_end
		// and double-push the message.
		let finalized = false;

		for await (const event of response) {
			switch (event.type) {
				case "start":
					partialMessage = event.partial;
					context.messages.push(partialMessage);
					addedPartial = true;
					await emit({ type: "message_start", message: { ...partialMessage } });
					break;

				case "text_start":
				case "text_delta":
				case "text_end":
				case "thinking_start":
				case "thinking_delta":
				case "thinking_end":
				case "toolcall_start":
				case "toolcall_delta":
				case "toolcall_end":
					if (partialMessage) {
						partialMessage = event.partial;
						context.messages[context.messages.length - 1] = partialMessage;
						await emit({
							type: "message_update",
							assistantMessageEvent: event,
							message: { ...partialMessage },
						});
					}
					break;

				case "done":
				case "error": {
					const finalMessage = await result();
					if (addedPartial) {
						context.messages[context.messages.length - 1] = finalMessage;
					} else {
						context.messages.push(finalMessage);
					}
					if (!addedPartial) {
						await emit({ type: "message_start", message: { ...finalMessage } });
					}
					await emit({ type: "message_end", message: finalMessage });
					finalized = true;
					if (finalMessage.stopReason === "error") {
						lastError = finalMessage;
						if (attempt < models.length - 1) {
							await emitFallback(model, attempt + 1, finalMessage.errorMessage);
							// Exit the event loop; `finalized` makes the code after
							// the loop advance to the next fallback model instead of
							// re-finalizing this attempt. (A bare `continue` here
							// would continue the for-await loop, not the model loop.)
							break;
						}
					}
					return finalMessage;
				}
			}
		}

		if (finalized) {
			// Terminal event handled inside the loop; advance to the next model.
			continue;
		}

		// Defensive: stream ended without a terminal event.
		const finalMessage = await result();
		if (addedPartial) {
			context.messages[context.messages.length - 1] = finalMessage;
		} else {
			context.messages.push(finalMessage);
			await emit({ type: "message_start", message: { ...finalMessage } });
		}
		await emit({ type: "message_end", message: finalMessage });
		if (finalMessage.stopReason === "error") {
			lastError = finalMessage;
			if (attempt < models.length - 1) {
				await emitFallback(model, attempt + 1, finalMessage.errorMessage);
				continue; // try next fallback
			}
		}
		return finalMessage;
	}

	// Should not reach here, but return last error as fallback
	if (lastError) return lastError;
	throw new Error("Unexpected: fallback loop exhausted");
}

/**
 * Fail all tool calls from an assistant message that was truncated by the
 * output token limit. Streamed tool-call arguments are finalized with a
 * best-effort JSON salvage parser, so a truncated message can yield tool calls
 * whose arguments parse and validate but are silently incomplete. None of them
 * are safe to execute; report each as an error so the model can re-issue them.
 */
async function failToolCallsFromTruncatedMessage(
	toolCalls: AgentToolCall[],
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const messages: ToolResultMessage[] = [];
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const finalized: FinalizedToolCallOutcome = {
			toolCall,
			result: createErrorToolResult(
				`Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
			),
			isError: true,
		};
		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}
	return { messages, terminate: false, addedToolNames: [] };
}

/**
 * Canonical JSON of tool-call arguments (OhMyAgent). Key order must not make two
 * structurally identical calls look different. Arguments are LLM-authored JSON,
 * so the recursion is bounded by the message size, never cyclic.
 */
function stableStringify(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

/**
 * Build a user-role steering message for the tool-cycle guard (OhMyAgent
 * extension). The LLM sees it as the last message of the next call, so it is
 * not part of any tool_call/toolResult pairing.
 */
function createGuardMessage(text: string, kind: GuardKind): AgentMessage {
	return {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: Date.now(),
		ohmyagentGuard: kind,
	};
}

/**
 * Fail all tool calls after the agent exceeded its tool-cycle budget
 * (OhMyAgent extension). Reports a system stop so the model finally
 * produces a user-facing answer instead of issuing more calls.
 *
 * The batch terminates: the model was already told (once) to summarize, so a
 * further tool call means it ignored the instruction. Ending the inner loop
 * there keeps the run bounded — without it, every subsequent round is a full
 * LLM call whose tool calls are guaranteed to fail, and the turn watchdog never
 * fires because each round still emits activity.
 */
async function failToolCallsWithSystemHalt(
	toolCalls: AgentToolCall[],
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const messages: ToolResultMessage[] = [];
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const finalized: FinalizedToolCallOutcome = {
			toolCall,
			result: createErrorToolResult(
				`Tool call "${toolCall.name}" was not executed: the agent exceeded its tool-call budget for this turn, so no further tool calls will run. Reply to the user now with what you have.`,
			),
			isError: true,
		};
		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}
	return { messages, terminate: true, addedToolNames: [] };
}

/**
 * Collect the tools that tool results asked to unlock in this batch
 * (OhMyAgent extension, from `AgentToolResult.addedToolNames`).
 */
function collectAddedToolNames(finalizedCalls: FinalizedToolCallOutcome[]): string[] {
	const names = new Set<string>();
	for (const finalized of finalizedCalls) {
		for (const name of finalized.result.addedToolNames ?? []) names.add(name);
	}
	return [...names];
}

/**
 * Turn `addedToolNames` reported by tool results into a system message that
 * declares those tools to the model (OhMyAgent extension).
 *
 * Upstream v0.86.0 removed the per-result `addedToolNames` field and now
 * announces tool loadout changes through transcript system messages, so this is
 * the unlock path for deferred tools: the appended system message is replayed by
 * `getCurrentTools()`, which makes `selectDeclarableTools()` keep the tool
 * declared from this transcript point onward.
 */
function unlockDeferredTools(context: AgentContext, names: string[]): SystemMessage | undefined {
	if (names.length === 0) return undefined;
	const wanted = new Set(names);
	const tools = (context.tools ?? [])
		.filter((tool) => wanted.has(tool.name))
		.map(toToolDeclaration);
	if (tools.length === 0) return undefined;
	return { role: "system", content: "", toolsAdded: tools, timestamp: Date.now() };
}

/**
 * Execute tool calls from an assistant message.
 */
async function executeToolCalls(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolCalls = assistantMessage.content.filter((c) => c.type === "toolCall");
	const hasSequentialToolCall = toolCalls.some(
		(tc) => currentContext.tools?.find((t) => t.name === tc.name)?.executionMode === "sequential",
	);
	if (config.toolExecution === "sequential" || hasSequentialToolCall) {
		return executeToolCallsSequential(currentContext, assistantMessage, toolCalls, config, signal, emit);
	}
	return executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit);
}

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	terminate: boolean;
	/** OhMyAgent extension: tools the results asked to unlock (dynamic discovery). */
	addedToolNames: string[];
};

async function executeToolCallsSequential(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallOutcome[] = [];
	const messages: ToolResultMessage[] = [];

	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		let finalized: FinalizedToolCallOutcome;
		if (preparation.kind === "immediate") {
			finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			};
		} else {
			const executed = await executePreparedToolCall(preparation, signal, emitToolExecutionUpdate(toolCall, emit));
			finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
		}

		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		finalizedCalls.push(finalized);
		messages.push(toolResultMessage);
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(finalizedCalls),
		addedToolNames: collectAddedToolNames(finalizedCalls),
	};
}

async function executeToolCallsParallel(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallEntry[] = [];

	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		if (preparation.kind === "immediate") {
			const finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			} satisfies FinalizedToolCallOutcome;
			await emitToolExecutionEnd(finalized, emit);
			finalizedCalls.push(finalized);
			continue;
		}

		finalizedCalls.push(async () => {
			if (signal?.aborted) {
				const finalized = {
					toolCall,
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				} satisfies FinalizedToolCallOutcome;
				await emitToolExecutionEnd(finalized, emit);
				return finalized;
			}
			const executed = await executePreparedToolCall(preparation, signal, emitToolExecutionUpdate(toolCall, emit));
			const finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
			await emitToolExecutionEnd(finalized, emit);
			return finalized;
		});
	}

	const orderedFinalizedCalls = await Promise.all(
		finalizedCalls.map((entry) => (typeof entry === "function" ? entry() : Promise.resolve(entry))),
	);
	const messages: ToolResultMessage[] = [];
	for (const finalized of orderedFinalizedCalls) {
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(orderedFinalizedCalls),
		addedToolNames: collectAddedToolNames(orderedFinalizedCalls),
	};
}

type PreparedToolCall = {
	kind: "prepared";
	toolCall: AgentToolCall;
	tool: AgentTool<any>;
	args: unknown;
};

type ImmediateToolCallOutcome = {
	kind: "immediate";
	result: AgentToolResult<any>;
	isError: boolean;
};

type ExecutedToolCallOutcome = {
	result: AgentToolResult<any>;
	isError: boolean;
	durationMs: number;
};

type FinalizedToolCallOutcome = AgentToolCallOutcome;

/** The `beforeToolCall` and `afterToolCall` hooks of {@link AgentLoopConfig}, and its `missingToolError`. */
export type ToolCallHooks = Pick<AgentLoopConfig, "beforeToolCall" | "afterToolCall" | "missingToolError">;

type ToolUpdateSink = (partialResult: AgentToolResult<any>) => Promise<void> | void;

type FinalizedToolCallEntry = FinalizedToolCallOutcome | (() => Promise<FinalizedToolCallOutcome>);

function shouldTerminateToolBatch(finalizedCalls: FinalizedToolCallOutcome[]): boolean {
	return finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true);
}

function prepareToolCallArguments(tool: AgentTool<any>, toolCall: AgentToolCall): AgentToolCall {
	if (!tool.prepareArguments) {
		return toolCall;
	}
	const preparedArguments = tool.prepareArguments(toolCall.arguments);
	if (preparedArguments === toolCall.arguments) {
		return toolCall;
	}
	return {
		...toolCall,
		arguments: preparedArguments as Record<string, any>,
	};
}

async function prepareToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
	tools: readonly AgentTool<any>[] = currentContext.tools ?? [],
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
	// Once aborted, skip preparation and the hooks; callers still record this result, so no call
	// is left without one (#9986).
	if (signal?.aborted) {
		return {
			kind: "immediate",
			result: createErrorToolResult("Operation aborted"),
			isError: true,
		};
	}
	const tool = tools.find((t) => t.name === toolCall.name);
	if (!tool) {
		return {
			kind: "immediate",
			result: createErrorToolResult(config.missingToolError?.(toolCall) ?? `Tool ${toolCall.name} not found`),
			isError: true,
		};
	}

	try {
		const preparedToolCall = prepareToolCallArguments(tool, toolCall);
		const validatedArgs = validateToolArguments(tool, preparedToolCall);
		if (config.beforeToolCall) {
			const beforeResult = await config.beforeToolCall(
				{
					assistantMessage,
					toolCall,
					args: validatedArgs,
					context: currentContext,
				},
				signal,
			);
			if (signal?.aborted) {
				return {
					kind: "immediate",
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				};
			}
			if (beforeResult?.block) {
				const result = createErrorToolResult(beforeResult.reason || "Tool execution was blocked");
				if (beforeResult.terminate === true) {
					result.terminate = true;
				}
				return {
					kind: "immediate",
					result,
					isError: true,
				};
			}
		}
		return {
			kind: "prepared",
			toolCall,
			tool,
			args: validatedArgs,
		};
	} catch (error) {
		return {
			kind: "immediate",
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	}
}

function emitToolExecutionUpdate(toolCall: AgentToolCall, emit: AgentEventSink): ToolUpdateSink {
	return (partialResult) =>
		emit({
			type: "tool_execution_update",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
			partialResult,
		});
}

/** Options for {@link runToolCall}. */
export interface RunToolCallOptions extends ToolCallHooks {
	/** Tools the call resolves against. */
	tools: readonly AgentTool<any>[];
	/** Passed to the hooks as the message that issued the call. */
	assistantMessage: AssistantMessage;
	/** Passed to the hooks as the current agent context. */
	context: AgentContext;
	signal?: AbortSignal;
	onUpdate?: ToolUpdateSink;
}

/**
 * Run one tool call through the same steps as a model-issued call: argument preparation, schema
 * validation, `beforeToolCall`, execution, and `afterToolCall`. Emits no events and adds no
 * messages. Tools that call other tools use this so the hooks (for example permission checks)
 * apply to those calls too.
 *
 * Never rejects for tool failures: an aborted `signal`, unknown tools, validation errors, blocked
 * calls, and thrown errors come back as `isError: true`. An aborted `signal` is checked first,
 * before the hooks run.
 */
export async function runToolCall(toolCall: AgentToolCall, options: RunToolCallOptions): Promise<AgentToolCallOutcome> {
	const { assistantMessage, context, signal } = options;
	const preparation = await prepareToolCall(context, assistantMessage, toolCall, options, signal, options.tools);
	if (preparation.kind === "immediate") {
		return { toolCall, result: preparation.result, isError: preparation.isError };
	}
	const executed = await executePreparedToolCall(preparation, signal, options.onUpdate ?? (() => {}));
	return finalizeExecutedToolCall(context, assistantMessage, preparation, executed, options, signal);
}

async function executePreparedToolCall(
	prepared: PreparedToolCall,
	signal: AbortSignal | undefined,
	onUpdate: ToolUpdateSink,
): Promise<ExecutedToolCallOutcome> {
	const updateEvents: Promise<void>[] = [];
	let acceptingUpdates = true;
	const startedAt = performance.now();
	const elapsed = () => Math.round(performance.now() - startedAt);

	try {
		const result = await prepared.tool.execute(
			prepared.toolCall.id,
			prepared.args as never,
			signal,
			(partialResult) => {
				if (!acceptingUpdates) return;
				updateEvents.push(Promise.resolve(onUpdate(partialResult)));
			},
		);
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		// Upstream v1.0.0 surfaces the failure flag carried on the result (v4
		// AgentToolAdapter tools set it outside the AgentToolResult contract).
		return { result, isError: result.isError === true, durationMs };
	} catch (error) {
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return {
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
			durationMs,
		};
	} finally {
		acceptingUpdates = false;
	}
}

async function finalizeExecutedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	executed: ExecutedToolCallOutcome,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
): Promise<FinalizedToolCallOutcome> {
	let result = executed.result;
	let isError = executed.isError;

	if (config.afterToolCall) {
		try {
			const afterResult = await config.afterToolCall(
				{
					assistantMessage,
					toolCall: prepared.toolCall,
					args: prepared.args,
					result,
					isError,
					context: currentContext,
				},
				signal,
			);
			if (afterResult) {
				// Structured content not replaced along with the content may no longer match it.
				const structuredContent =
					afterResult.structuredContent ?? (afterResult.content ? undefined : result.structuredContent);
				result = {
					...result,
					content: afterResult.content ?? result.content,
					details: afterResult.details ?? result.details,
					usage: afterResult.usage ?? result.usage,
					terminate: afterResult.terminate ?? result.terminate,
				};
				if (structuredContent === undefined) delete result.structuredContent;
				else result.structuredContent = structuredContent;
				isError = afterResult.isError ?? isError;
			}
		} catch (error) {
			result = createErrorToolResult(error instanceof Error ? error.message : String(error));
			isError = true;
		}
	}

	return {
		toolCall: prepared.toolCall,
		result,
		isError,
		durationMs: executed.durationMs,
	};
}

function createErrorToolResult(message: string): AgentToolResult<any> {
	return {
		content: [{ type: "text", text: message }],
		details: {},
	};
}

async function emitToolExecutionEnd(finalized: FinalizedToolCallOutcome, emit: AgentEventSink): Promise<void> {
	await emit({
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
	});
}

function createToolResultMessage(finalized: FinalizedToolCallOutcome): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		// Untyped tools (JS extensions) can return results without content; normalize
		// so the null never enters session history or provider payloads.
		content: finalized.result.content ?? [],
		details: finalized.result.details,
		usage: finalized.result.usage,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
		timestamp: Date.now(),
	};
}

async function emitToolResultMessage(toolResultMessage: ToolResultMessage, emit: AgentEventSink): Promise<void> {
	await emit({ type: "message_start", message: toolResultMessage });
	await emit({ type: "message_end", message: toolResultMessage });
}
