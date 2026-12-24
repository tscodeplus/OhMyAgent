/**
 * Summarize opt-in voice endpoint/interruption samples and suggest threshold
 * adjustments.
 *
 * Usage:
 *   pnpm exec tsx scripts/eval-voice-turn-samples.ts [--dir <path>] [--json]
 *
 * Reads JSONL samples written to `data/voice-eval/` (or the given directory)
 * when `voice.turnDetection.evalSamplesEnabled` is true. Samples contain only
 * bounded transcript excerpts and decision metadata, never raw audio.
 */
import path from 'node:path';
import { dataPath } from '../src/shared/agent-home.js';
import { voiceSectionSchema } from '../src/voice/config.js';
import {
  readVoiceEvalSamples,
  summarizeVoiceEvalSamples,
  type VoiceEvalSummary,
} from '../src/voice/eval-samples.js';

function parseArgs(argv: string[]): { dir?: string; json: boolean } {
  let dir: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--dir') {
      dir = argv[++i];
    } else if (arg === '--json') {
      json = true;
    } else if (!arg.startsWith('-') && !dir) {
      dir = arg;
    }
  }
  return { ...(dir ? { dir } : {}), json };
}

function formatSummary(summary: VoiceEvalSummary): string {
  const lines: string[] = [];
  lines.push('Voice endpoint/interruption eval samples');
  lines.push(
    `files=${summary.files.length} samples=${summary.total} invalidLines=${summary.invalidLines}`,
  );
  const kinds = Object.entries(summary.byKind)
    .map(([kind, count]) => `${kind}=${count}`)
    .join(' ');
  lines.push(`kinds: ${kinds || '(none)'}`);
  const reasons = Object.entries(summary.byReason)
    .map(([reason, count]) => `${reason}=${count}`)
    .join(' ');
  lines.push(`reasons: ${reasons || '(none)'}`);
  lines.push(`adaptiveSamples=${summary.adaptiveSamples}`);
  const semantic = summary.semanticMaxWait;
  lines.push(
    `semantic_max_wait: count=${semantic.count}` +
      (semantic.avg !== undefined
        ? ` avgWaitedMs=${semantic.avg} p95WaitedMs=${semantic.p95} maxWaitedMs=${semantic.max}`
        : ''),
  );
  const ignored = summary.ignoredBargeIn;
  const ignoredReasons = Object.entries(ignored.byReason)
    .map(([reason, count]) => `${reason}=${count}`)
    .join(' ');
  lines.push(
    `barge_in_ignored: count=${ignored.count} reasons=${ignoredReasons || '(none)'}` +
      (ignored.durationMs.avg !== undefined
        ? ` avgDurationMs=${ignored.durationMs.avg} avgContentStrength=${ignored.contentStrength.avg}`
        : ''),
  );
  const accepted = summary.acceptedBargeIn;
  lines.push(
    `barge_in_accepted: count=${accepted.count}` +
      (accepted.durationMs.avg !== undefined
        ? ` avgDurationMs=${accepted.durationMs.avg} avgContentStrength=${accepted.contentStrength.avg}`
        : ''),
  );
  lines.push('suggestions:');
  if (summary.suggestions.length === 0) {
    lines.push('- none');
  } else {
    for (const suggestion of summary.suggestions) {
      lines.push(
        `- voice.turnDetection.${suggestion.field}: ${String(suggestion.current)} -> ` +
          `${String(suggestion.suggested)} (samples=${suggestion.sampleCount}) ` +
          suggestion.reason,
      );
    }
  }
  return lines.join('\n');
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const target = args.dir ? path.resolve(args.dir) : dataPath('voice-eval');
  const parsed = readVoiceEvalSamples(target);
  const current = voiceSectionSchema.parse({}).turnDetection;
  const summary = summarizeVoiceEvalSamples(parsed.samples, {
    current,
    invalidLines: parsed.invalidLines,
    files: parsed.files,
  });
  if (args.json) console.log(JSON.stringify(summary, null, 2));
  else console.log(formatSummary(summary));
}

main();
