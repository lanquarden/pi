// Request policy tests use a private in-memory transport, never an external provider.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	CompactionTask,
	type Conversation,
	GenerationTask,
	Harness,
	type HarnessOptions,
	LiveDoc,
	MemoryStorage,
	ProviderDoc,
	type RequestPolicy,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { openNodeSqliteStorage } from "../src/storage/sqlite/node.ts";
import { allEntries, chatSetup, openChat, unanswered, waitFor } from "./chat-support.ts";
import { addHooks, addSection, addTool, tool, user } from "./harness-support.ts";
import { context } from "./session-support.ts";

const denied = { status: "unanswered", reason: "model_error", detail: "Model request denied by host policy" };

const failed = { ...denied, detail: "Model stream failed after host dispatch started" };

function response(message = fauxAssistantMessage("answer")) {
	const events = createAssistantMessageEventStream();
	events.end(message);
	return events;
}

async function open(prepare: RequestPolicy["prepare"], setup = chatSetup(), env?: HarnessOptions["env"]) {
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models: setup.models,
			registry: setup.registry,
			settings: setup.settings,
			requestPolicy: { prepare },
			...(env === undefined ? {} : { env }),
		},
		context,
	);
	const root = await harness.root(context, {
		agent: { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "high" },
	});
	return { harness, root, setup };
}

async function run(root: Conversation) {
	return (await root.submit({ type: "input", content: "native" }, context)).wait(context);
}

describe("host request policy", () => {
	it("never passes host options, scheduler or harness as a protected callback receiver", async () => {
		const setup = chatSetup();
		const seen = new Map<string, Set<unknown>>();
		function observe(name: string, receiver: unknown) {
			const receivers = seen.get(name) ?? new Set<unknown>();
			receivers.add(receiver);
			seen.set(name, receivers);
		}
		const requestPolicy: RequestPolicy = { prepare: async () => null };
		const harness = await Harness.open(
			new MemoryStorage(),
			{
				registry: setup.registry,
				requestPolicy,
				conversationCreated(this: unknown) {
					observe("creation", this);
				},
				settings(this: unknown) {
					observe("settings", this);
					return setup.settings;
				},
				onWake(this: unknown) {
					observe("wake", this);
				},
				models(this: unknown) {
					observe("models", this);
					return setup.models;
				},
				env(this: unknown) {
					observe("env", this);
					return undefined;
				},
				now(this: unknown) {
					observe("clock", this);
					return Date.now();
				},
			},
			context,
		);
		try {
			const root = await harness.root(context, {
				agent: { model: { provider: "faux", modelId: "faux-1" } },
				init(this: unknown) {
					observe("init", this);
				},
			});
			expect(await run(root)).toMatchObject(denied);
			for (const name of ["creation", "settings", "wake", "models", "env", "clock", "init"]) {
				expect(seen.get(name), name).toEqual(new Set([undefined]));
			}
		} finally {
			await harness.close(context);
		}
	});

	it("prepares after hooks with the original context and resolved options, starts the projection synchronously", async () => {
		const setup = chatSetup();
		setup.settings.stream = { timeoutMs: 1200, maxRetries: 5 };
		const order: string[] = [];
		addSection(setup.registry, "policy", () => "system");
		addTool(setup.registry, tool("sample"));
		addHooks(setup.registry, GenerationTask, {
			beforeRequest({ messages }, api) {
				order.push(Object.hasOwn(api, "requestPolicy") ? "exposed" : "hook");
				const input = messages.find((m) => m.role === "user")!;
				input.content = "changed";
				return { messages: [...messages, user("last")] };
			},
			beforeProviderRequest() {
				order.push("payload");
				return undefined;
			},
		});
		const { root, harness } = await open(async (input, api, ctx) => {
			order.push("prepare");
			expect(input.conversationId).toBe(api.conversationId);
			expect(input.taskId).toBe(api.taskId);
			expect(input.options.signal).toBe(input.signal);
			expect(input.options.sessionId).toBe((await api.snapshot(ProviderDoc, api.conversationId, ctx))?.sessionId);
			expect(input.options).toMatchObject({ reasoning: "high", timeoutMs: 1200, maxRetries: 0 });
			expect(input.options).not.toHaveProperty("onPayload");
			expect(input.messages.slice(-2).map((m) => m.content)).toEqual(["changed", "last"]);
			expect(input.view.messages).toMatchObject([
				{ role: "system", toolsAdded: [{ name: "sample" }] },
				{ role: "user", content: "native" },
			]);
			const messages = [input.view.messages[0]!, user("projected")];
			return {
				messages,
				dispatch(start) {
					order.push("dispatch");
					start();
					order.push("return");
				},
				stream(actual) {
					order.push("stream");
					expect(actual.messages).toBe(messages);
					expect(actual.view).toBe(input.view);
					expect(actual.options).toBe(input.options);
					return response();
				},
			};
		}, setup);
		try {
			expect((await run(root)).status).toBe("done");
			expect(order).toEqual(["hook", "prepare", "dispatch", "stream", "return"]);
			expect(setup.faux.state.callCount).toBe(0);
		} finally {
			await harness.close(context);
		}
	});

	it.each(["env", "section", "hook", "missing model", "deferred option"])(
		"denies a failed %s before preparation",
		async (kind) => {
			const setup = chatSetup();
			const fail = () => {
				throw new Error("sensitive failure");
			};
			if (kind === "section") addSection(setup.registry, "fault", fail);
			if (kind === "hook") addHooks(setup.registry, GenerationTask, { beforeRequest: fail });
			if (kind === "deferred option") setup.settings.stream = { deferred: true };
			let attempts = 0;
			const { harness, root } = await open(
				async () => {
					attempts++;
					return null;
				},
				setup,
				kind === "env" ? fail : undefined,
			);
			try {
				if (kind === "missing model") await root.configure({ model: null }, context);
				expect(await run(root)).toMatchObject(denied);
				expect(attempts).toBe(0);
				expect(setup.faux.state.callCount).toBe(0);
			} finally {
				await harness.close(context);
			}
		},
	);

	it.each(["null", "prepare", "dispatch", "late", "async", "twice", "post-start", "stream", "deferred result"])(
		"never falls back or retries a %s refusal",
		async (kind) => {
			let attempts = 0,
				starts = 0;
			let saved: (() => void) | undefined;
			const { harness, root, setup } = await open(async ({ messages }) => {
				attempts++;
				if (kind === "null") return null;
				if (kind === "prepare") throw Error("503");
				return {
					messages,
					dispatch(start) {
						saved = start;
						if (kind === "dispatch") throw Error("503");
						if (kind === "late") return;
						if (kind === "async") return Promise.resolve().then(start);
						start();
						if (kind === "twice") start();
						if (kind === "post-start") throw Error("503");
					},
					stream() {
						starts++;
						if (kind === "stream") throw Error("503");
						return kind === "deferred result"
							? response(fauxAssistantMessage([], { stopReason: "deferred" }))
							: response();
					},
				};
			});
			try {
				const started = ["twice", "post-start", "stream", "deferred result"].includes(kind);
				expect(await run(root)).toMatchObject(started ? failed : denied);
				saved?.();
				expect(starts).toBe(started ? 1 : 0);
				expect(attempts).toBe(1);
				expect(setup.faux.state.callCount).toBe(0);
			} finally {
				await harness.close(context);
			}
		},
	);

	it("preserves a committed partial and its usage once when the protected stream throws", async () => {
		const setup = chatSetup();
		setup.settings.progress = { partialIntervalMs: 1 };
		const events = createAssistantMessageEventStream();
		const partial = fauxAssistantMessage("incomplete", { stopReason: "pending" });
		partial.usage = { ...partial.usage, output: 9, totalTokens: 9 };
		events.result = async () => {
			throw Error("503 private provider error");
		};
		let starts = 0;
		const { root, harness } = await open(
			async ({ messages }) => ({
				messages,
				dispatch: (start) => start(),
				stream() {
					starts++;
					events.push({ type: "start", partial });
					return events;
				},
			}),
			setup,
		);
		try {
			const submission = await root.submit({ type: "input", content: "prompt" }, context);
			await waitFor(
				async () => (await harness.snapshot(LiveDoc, root.id, context))?.generation?.message !== undefined,
			);
			events.end();
			expect(await submission.wait(context)).toMatchObject(failed);
			const answers = (await allEntries(root)).filter((entry) => entry.kind === "pi.assistant");
			expect(answers).toMatchObject([
				{ model: [{ stopReason: "aborted", content: partial.content, usage: partial.usage }] },
			]);
			expect((await harness.usage(context)).models).toEqual({
				[`${partial.provider}/${partial.model}`]: partial.usage,
			});
			expect((await harness.snapshot(LiveDoc, root.id, context))?.generation).toBeUndefined();
			expect(starts).toBe(1);
			expect(setup.faux.state.callCount).toBe(0);
		} finally {
			events.end();
			await harness.close(context);
		}
	});

	it.each(["message", "route", "options"])(
		"a host binding compares %s values, not mutable input identity",
		async (kind) => {
			let starts = 0;
			const setup = chatSetup();
			setup.settings.stream = { headers: { example: "allowed" } };
			const { root, harness } = await open(async ({ model, options }) => {
				const projected = user("approved");
				const bound = { body: projected.content, url: model.baseUrl, header: options.headers!.example };
				return {
					messages: [projected],
					dispatch(start) {
						// Simulate mutable references changing between approval and start.
						if (kind === "message") projected.content = "changed";
						if (kind === "route") model.baseUrl += "/changed";
						if (kind === "options") options.headers!.example = "changed";
						if (
							projected.content !== bound.body ||
							model.baseUrl !== bound.url ||
							options.headers!.example !== bound.header
						)
							return;
						start();
					},
					stream() {
						starts++;
						return response();
					},
				};
			}, setup);
			try {
				expect(await run(root)).toMatchObject(denied);
				expect(starts).toBe(0);
				expect(setup.faux.state.callCount).toBe(0);
			} finally {
				await harness.close(context);
			}
		},
	);

	it("never starts after cancellation during preparation", async () => {
		const reached = Promise.withResolvers<void>();
		let starts = 0;
		const { root, harness, setup } = await open(async ({ signal, messages }) => {
			reached.resolve();
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			return {
				messages,
				dispatch: (start) => start(),
				stream() {
					starts++;
					return response();
				},
			};
		});
		try {
			const submission = await root.submit({ type: "input", content: "cancel" }, context);
			await reached.promise;
			await root.abort(context);
			expect(await submission.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
			expect(starts).toBe(0);
			expect(setup.faux.state.callCount).toBe(0);
		} finally {
			await harness.close(context);
		}
	});

	it.each([true, false])("prepares again on retry, reuse of dispatch: %s", async (reuse) => {
		const attempts: number[] = [];
		const dispatch = (start: () => void) => start();
		const setup = chatSetup();
		setup.settings.retry = { enabled: true, maxRetries: 1, baseDelayMs: 1 };
		let starts = 0;
		const { harness, root } = await open(async ({ messages, attempt }) => {
			attempts.push(attempt);
			return {
				messages,
				dispatch: reuse ? dispatch : (start) => start(),
				stream() {
					starts++;
					return attempt === 1
						? response(fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 Service Unavailable" }))
						: response();
				},
			};
		}, setup);
		try {
			expect(await run(root)).toMatchObject(reuse ? denied : { status: "done" });
			expect(attempts).toEqual([1, 2]);
			expect(starts).toBe(reuse ? 1 : 2);
		} finally {
			await harness.close(context);
		}
	});

	it("never compacts at thresholds, on overflow or by manual admission", async () => {
		const setup = chatSetup();
		setup.settings.compaction = { enabled: true, reserveTokens: 10000000, keepRecentTokens: 1 };
		let compactions = 0,
			sends = 0;
		addHooks(setup.registry, CompactionTask, {
			beforeCompact() {
				compactions++;
				return undefined;
			},
		});
		const { harness, root } = await open(
			async ({ messages }) => ({
				messages,
				dispatch: (start) => start(),
				stream() {
					sends++;
					return sends === 1
						? response()
						: response(
								fauxAssistantMessage([], {
									stopReason: "error",
									errorMessage: "prompt is too long: 250000 tokens > 200000 maximum",
								}),
							);
				},
			}),
			setup,
		);
		try {
			expect((await run(root)).status).toBe("done");
			await expect(root.compact(undefined, context)).rejects.toThrow(denied.detail);
			expect(await run(root)).toMatchObject({ status: "unanswered", reason: "model_error" });
			expect(compactions).toBe(0);
			expect(sends).toBe(2);
			expect(setup.faux.state.callCount).toBe(0);
		} finally {
			await harness.close(context);
		}
	});

	it.each(["poll", "summarize"])("closes a persisted stock %s without provider access", async (kind) => {
		const directory = await mkdtemp(join(tmpdir(), "pi-durable-policy-"));
		const path = join(directory, "session.sqlite");
		const setup = chatSetup({ deferred: { pollAfterMs: 60000 } });
		let now = 1000;
		setup.now = () => now;
		setup.settings.compaction = { enabled: false, keepRecentTokens: 1 };
		const { root, harness } = await openChat(await openNodeSqliteStorage(path), setup);
		try {
			if (kind === "poll") {
				setup.settings.stream = { deferred: true };
				setup.faux.setResponses([fauxAssistantMessage("waiting")]);
				await root.submit({ type: "input", content: "defer" }, context);
				await waitFor(
					async () => (await harness.snapshot(LiveDoc, root.id, context))?.generation?.deferred !== undefined,
				);
			} else {
				const pending = unanswered();
				setup.faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), pending.step]);
				await run(root);
				await run(root);
				await root.compact(undefined, context);
				await pending.reached;
			}
			await harness.close(context);
			const calls = setup.faux.state.callCount;
			now += 60000;
			const reopened = await Harness.open(
				await openNodeSqliteStorage(path),
				{
					models: setup.models,
					registry: setup.registry,
					now: setup.now,
					requestPolicy: { prepare: async () => null },
				},
				context,
			);
			try {
				await reopened.waitForIdle(context);
				const live = await reopened.snapshot(LiveDoc, root.id, context);
				if (kind === "poll")
					expect(live?.runFailure).toMatchObject({ reason: "model_error", detail: denied.detail });
				expect(live?.compactions).toBeUndefined();
				expect((await allEntries(await reopened.root(context))).some((e) => e.head !== undefined)).toBe(false);
				expect(setup.faux.state).toMatchObject({ callCount: calls, deferredFetchCount: 0, cancelledDeferred: [] });
			} finally {
				await reopened.close(context);
			}
		} finally {
			await harness.close(context);
			await rm(directory, { recursive: true, force: true });
		}
	});
});
