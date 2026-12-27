import { piDecisionApi } from "../api/pi-decision.lazy.js";
import { piImageApi } from "../api/pi-image.lazy.js";
import { piMessagesApi } from "../api/pi-messages.lazy.js";
import { envApiKeyAuth, lazyOAuth } from "../auth/helpers.js";
import { loadRadiusOAuth } from "../auth/oauth/load.js";
import type { Provider } from "../models.js";
import type { ClassifierModel, ImageModel, Model } from "../types.js";
import { isModelType } from "../utils/model-operations.js";
import { ModelsError } from "../utils/models-error.js";
import { RADIUS_CLASSIFIER_MODELS, RADIUS_IMAGE_MODELS, RADIUS_MODELS } from "./radius.models.js";
import {
	assertRadiusCredentialGateway,
	DEFAULT_RADIUS_GATEWAY,
	getRadiusAllModelsFromConfig,
	loadRadiusGatewayConfig,
	normalizeRadiusGatewayUrl,
} from "./radius-config.js";

export interface RadiusProviderOptions {
	id?: string;
	name?: string;
	gateway?: string;
	/** The app signing in, as Radius names its products (`RadiusOAuthOptions.product`). */
	product?: string;
}

type RadiusModel = Model<"pi-messages"> | ClassifierModel<"pi-decision"> | ImageModel<"pi-image">;

/** Radius gateway provider with a persisted, dynamically refreshed catalog. */
export function radiusProvider(options: RadiusProviderOptions = {}): Provider<"pi-messages"> {
	const id = options.id ?? "radius";
	const name = options.name ?? "Radius";
	const gateway = normalizeRadiusGatewayUrl(options.gateway ?? DEFAULT_RADIUS_GATEWAY);
	// A catalog names the gateway that served it, so another gateway's models (and their `baseUrl`) never get this
	// gateway's bearer. One without (cached before it was recorded, by any gateway) is discarded and fetched again; so is the catalog a credential
	// from before the ModelsStore carries (`gatewayConfig`).
	const origin = new URL(gateway).origin;
	const baselineModels: RadiusModel[] =
		gateway === normalizeRadiusGatewayUrl(DEFAULT_RADIUS_GATEWAY)
			? [
					...(Object.values(RADIUS_MODELS) as Model<"pi-messages">[]),
					...(Object.values(RADIUS_CLASSIFIER_MODELS) as ClassifierModel<"pi-decision">[]),
					...(Object.values(RADIUS_IMAGE_MODELS) as ImageModel<"pi-image">[]),
				].map((model) => ({ ...model, provider: id }))
			: [];
	// Gateway catalog for this account. Radius org owners can disable models, so once known it replaces
	// the shipped baseline instead of overlaying it. The baseline only covers the time before any catalog exists.
	let dynamicModels: RadiusModel[] | undefined;
	let defaultModelId: string | undefined;
	const streams = piMessagesApi();
	const classifiers = piDecisionApi();
	const images = piImageApi();

	return {
		id,
		name,
		auth: {
			apiKey: envApiKeyAuth("Radius API key", ["RADIUS_API_KEY"]),
			oauth: lazyOAuth({ name, load: () => loadRadiusOAuth({ name, gateway, product: options.product }) }),
		},
		getModels: () =>
			(dynamicModels ?? baselineModels).filter((model): model is Model<"pi-messages"> => isModelType(model, "chat")),
		getAllModels: () => dynamicModels ?? baselineModels,
		getDefaultModelId: () => defaultModelId,
		refreshModels: async (context) => {
			const stored = context.stored?.source === origin ? context.stored : undefined;
			const restored = stored?.models.filter(
				(model): model is RadiusModel =>
					model.provider === id &&
					(isModelType(model, "chat") || isModelType(model, "classifier") || isModelType(model, "image")),
			);
			// The disk catalog can belong to a previous account. Only a successful authenticated
			// refresh may recommend a default; never restore one offline or after a failed refresh.
			const published = await context.publish({
				update: () => {
					if (restored) dynamicModels = restored;
					defaultModelId = undefined;
				},
			});
			if (!published || !context.allowNetwork || context.signal.aborted) return;
			if (context.credential?.type === "oauth") {
				try {
					assertRadiusCredentialGateway(context.credential, gateway);
				} catch (error) {
					throw new ModelsError("oauth", `Model refresh failed for ${id}`, { cause: error });
				}
			}
			const apiKey = context.credential?.type === "oauth" ? context.credential.access : context.credential?.key;
			if (!apiKey) return;
			const config = await loadRadiusGatewayConfig(gateway, apiKey, context.signal);
			if (context.signal.aborted) return;
			const refreshed = getRadiusAllModelsFromConfig(id, config);
			await context.publish({
				persist: { models: refreshed, checkedAt: Date.now(), source: origin },
				update: () => {
					dynamicModels = refreshed;
					defaultModelId = config.defaultModel;
				},
			});
		},
		chatApis: ["pi-messages"],
		stream: (model, context, streamOptions) => streams.stream(model, context, streamOptions),
		streamSimple: (model, context, streamOptions) => streams.streamSimple(model, context, streamOptions),
		classifierApis: ["pi-decision"],
		classify: (model, context, classifyOptions) => classifiers.classify(model, context, classifyOptions),
		imageApis: ["pi-image"],
		generateImages: (model, context, imageOptions) => images.generateImages(model, context, imageOptions),
	};
}
