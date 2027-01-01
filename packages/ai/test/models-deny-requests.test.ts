import { describe, expect, it, vi } from "vitest";
import { createModels, type Models, type Provider } from "../src/models.ts";
import { builtinModels } from "../src/providers/all.ts";
import type {
	Api,
	AssistantMessage,
	ClassifierApi,
	ClassifierModel,
	ImageApi,
	ImageModel,
	Model,
} from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { withClientIdentity } from "../src/utils/identity.ts";

function fixture(provider: string) {
	const base = {
		provider,
		name: "Test",
		baseUrl: "https://example.test/v1",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const chat: Model<Api> = {
		...base,
		id: "chat",
		api: "test-chat",
		input: ["text"],
		reasoning: false,
		contextWindow: 1000,
		maxTokens: 100,
	};
	const image: ImageModel<ImageApi> = {
		...base,
		type: "image",
		id: "image",
		api: "test-image",
		input: ["text"],
		output: ["image"],
	};
	const classifier: ClassifierModel<ClassifierApi> = {
		...base,
		type: "classifier",
		id: "classifier",
		api: "test-classifier",
		input: ["text"],
		contextWindow: 1000,
	};
	const resolve = vi.fn(async () => ({ auth: {} }));
	const starts: string[] = [];
	function reply(operation: string) {
		starts.push(operation);
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: chat.api,
			provider,
			model: chat.id,
			usage: { ...base.cost, totalTokens: 0, cost: { ...base.cost, total: 0 } },
			stopReason: "stop",
			timestamp: 0,
		};
		const stream = new AssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message });
		stream.end(message);
		return stream;
	}
	const entry: Provider = {
		id: provider,
		name: provider,
		auth: { apiKey: { name: "Test", resolve } },
		getModels: () => [chat],
		getAllModels: () => [chat, image, classifier],
		stream: () => reply("stream"),
		streamSimple: () => reply("simple"),
		fetchDeferred: () => reply("fetch"),
		cancelDeferred: async () => {
			starts.push("cancel");
		},
		generateImages: async () => {
			starts.push("image");
			return { api: image.api, provider, model: image.id, output: [], stopReason: "stop", timestamp: 0 };
		},
		classify: async () => {
			starts.push("classify");
			return { api: classifier.api, provider, model: classifier.id, answers: {}, stopReason: "stop", timestamp: 0 };
		},
	};
	const handle = { provider, modelId: chat.id, api: chat.api, id: "pending" };
	async function request(models: Models) {
		const context = { messages: [] };
		return [
			await models.stream(chat, context).result(),
			await models.complete(chat, context),
			await models.streamSimple(chat, context).result(),
			await models.completeSimple(chat, context),
			await models.streamDeferred(chat, handle).result(),
			await models.fetchDeferred(chat, handle),
			await models.generateImages(image, { input: [] }),
			await models.classify(classifier, { state: {}, questions: {} }),
		];
	}
	return { entry, resolve, starts, request, chat, image, classifier, handle };
}

describe("denyRequests", () => {
	it("denies every model operation before auth, including independent and replacement registrations", async () => {
		const options = { denyRequests: true };
		const models = createModels(options);
		options.denyRequests = false;
		const wrapped = withClientIdentity(withClientIdentity(models, { client: "inner" }), { client: "outer" });
		for (const id of ["primary", "independent", "primary"]) {
			const f = fixture(id);
			wrapped.setProvider(f.entry);
			expect(models.getProvider(id)).toBeUndefined();
			expect(wrapped.getProviders()).toEqual([]);
			expect(models.getModel(id, f.chat.id)).toBe(f.chat);
			expect(models.getAllModels(id)).toEqual([f.chat, f.image, f.classifier]);
			const errorMessage = "Model requests are disabled for this collection";
			for (const result of await f.request(wrapped)) {
				expect(result).toMatchObject({ stopReason: "error", errorMessage });
			}
			await expect(models.cancelDeferred(f.chat, f.handle)).rejects.toMatchObject({
				code: "provider",
				message: errorMessage,
			});
			expect(f.resolve).not.toHaveBeenCalled();
			expect(f.starts).toEqual([]);
		}
		expect(await models.getAvailable()).toEqual(models.getModels());
		expect(await models.getAllAvailable()).toEqual(models.getAllModels());
	});

	it("keeps discovery and the request decision through transparent proxies", async () => {
		for (const denyRequests of [false, true]) {
			const models = new Proxy(createModels({ denyRequests }), {});
			const f = fixture("proxy");
			models.setProvider(f.entry);
			expect(models.getProviders()).toEqual(denyRequests ? [] : [f.entry]);
			expect(models.getProvider(f.entry.id)).toBe(denyRequests ? undefined : f.entry);
			expect(models.getModel(f.entry.id, f.chat.id)).toBe(f.chat);
			expect(await models.getAvailable()).toEqual([f.chat]);
			expect(await models.getAllAvailable()).toEqual([f.chat, f.image, f.classifier]);
			for (const result of await f.request(models)) expect(result.stopReason).toBe(denyRequests ? "error" : "stop");
			expect(f.starts).toHaveLength(denyRequests ? 0 : 8);
			models.deleteProvider(f.entry.id);
			expect(models.getModels()).toEqual([]);
			models.setProvider(f.entry);
			models.clearProviders();
			expect(models.getAllModels()).toEqual([]);
		}
	});

	it("denies requests on a built-in collection without hiding its catalog", async () => {
		const models = builtinModels({ denyRequests: true });
		expect(models.getModels().length).toBeGreaterThan(0);
		expect(models.getProviders()).toEqual([]);
		// Use only a synthetic provider for dispatch, even if the option regresses.
		const f = fixture("synthetic");
		models.setProvider(f.entry);
		expect((await models.completeSimple(f.chat, { messages: [] })).stopReason).toBe("error");
		expect(f.resolve).not.toHaveBeenCalled();
		expect(f.starts).toEqual([]);
	});

	it("allows synthetic catalog refresh without enabling requests for a newly published model", async () => {
		const models = new Proxy(createModels({ denyRequests: true }), {});
		const f = fixture("dynamic");
		const phases: boolean[] = [];
		let catalog: Model<Api>[] = [];
		models.setProvider({
			...f.entry,
			getModels: () => catalog,
			getAllModels: () => catalog,
			async refreshModels({ allowNetwork, publish }) {
				phases.push(allowNetwork);
				if (allowNetwork)
					await publish({
						update: () => {
							catalog = [f.chat];
						},
					});
			},
		});
		expect(models.getModels()).toEqual([]);
		expect(await models.refresh()).toEqual({ aborted: false, errors: new Map() });
		expect(phases).toEqual([false, true]);
		expect(models.getModel(f.entry.id, f.chat.id)).toBe(f.chat);
		expect(models.getProviders()).toEqual([]);
		expect(f.resolve).toHaveBeenCalledTimes(1);
		expect((await models.complete(f.chat, { messages: [] })).stopReason).toBe("error");
		expect(f.resolve).toHaveBeenCalledTimes(1);
		expect(f.starts).toEqual([]);
	});

	it("keeps stock dispatch and raw access for the same provider on another collection", async () => {
		const f = fixture("shared");
		const blocked = createModels({ denyRequests: true });
		blocked.setProvider(f.entry);
		const stock = createModels();
		stock.setProvider(f.entry);
		expect(stock.getProvider(f.entry.id)).toBe(f.entry);
		expect(stock.getProviders()).toEqual([f.entry]);
		for (const result of await f.request(stock)) expect(result.stopReason).toBe("stop");
		await stock.cancelDeferred(f.chat, f.handle);
		expect(f.starts).toEqual([
			"stream",
			"stream",
			"simple",
			"simple",
			"fetch",
			"fetch",
			"image",
			"classify",
			"cancel",
		]);
		expect(f.resolve).toHaveBeenCalledTimes(9);
	});
});
