// A real runner, worker and held faux provider, then alternate routes through the same host packages.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, sessionOf, until, uuidv7, withTicks } from "@earendil-works/pi-roam/v1";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/worker";
import { catalogOnly } from "../plugins/providers/worker.ts";
import { PLUGINS, WORKER } from "../src/install.ts";
import { WORKER_MODULES, type WorkerRequests, workerModules } from "../src/worker-host.ts";
import { synthetic } from "./request-transport.ts";
import { constantContract, harnessBuiltIns, manifestOf, starting } from "./support.ts";

// A fresh worker facet on each apply. A renamed import and a namespace import must see the same protected factories.
function probe(version: string) {
	return `import {createModels as make} from "@earendil-works/pi-roam/v1/worker";
 import * as worker from "@earendil-works/pi-roam/v1/worker";
 import {ModelProviderCode} from "@earendil-works/pi-roam/v1/worker/providers";
 import {defineFacet,plugin,Session,SessionId,str} from "@earendil-works/pi-roam/v1";
 const Constant=plugin("request-probe").remote("request-probe",{
 version:1,params:{session:SessionId},hostAddress:({session})=>Session({session}),state:{value:str()},
 });
 export default defineFacet(host=>{
 host.serve(Constant, (_params,_principal,object) => {
 const value=object.writable("starting");
 const codes=object.registry(ModelProviderCode);
 object.onLive(async()=>{
 const faux=worker.fauxProvider();
 const models=make({denyRequests:false});
 models.setProvider(faux.provider);
 const loader=codes.value.get("pi.test-model-provider.faux").value;
 const raw=await loader.load().then(()=>"stock",()=>"required");
 value.set("${version}:"+raw+":"+(models.getProvider(faux.provider.id)===undefined?"required":"stock")+":"+process.pid);
 });
 return {value:object.derive([value],([v])=>v)};
 });
 });`;
}

for (const mode of ["required", "stock"]) {
	it(`${mode} worker answers through the selected transport`, async (t) => {
		const worker =
			mode === "stock"
				? WORKER
				: { ...WORKER, entry: fileURLToPath(new URL("./request-worker.ts", import.meta.url)) };
		const { started, dataDir } = await starting(
			t,
			[],
			{ "request-probe/plugin.json": manifestOf("request-probe"), "request-probe/worker.ts": probe("first") },
			PLUGINS,
			0,
			{
				worker,
				shipped: [{ path: dirname(TEST_MODEL_PROVIDER), only: [basename(TEST_MODEL_PROVIDER)] }],
				bases: "installed",
				leaveOut: harnessBuiltIns("runner", "mentions"),
			},
		);
		const { runtime } = await started;
		const { host } = runtime;
		const by = await owner(runtime, context);
		const store = await thingsStore(host, context);
		const provider = await testModelProvider(runtime, { workspace: store.pi, by, script: ["stock"] }, context);
		const session = sessionOf(
			await store.makeWorkspace(
				{
					kind: SessionWorkspace.name,
					workspace: store.pi,
					name: "Policy",
					input: { model: { provider, model: ids.model("faux-1"), thinking: "off" } },
					by: { kind: "person", person: by.person },
				},
				context,
			),
		);
		const ref = await host.get(constantContract("request-probe"), { session }, context);
		try {
			const first = await until(ref.value, (v) => v.startsWith("first:"), within("initial registries", context));
			const pid = first.split(":").at(-1);
			assert.equal(first, `first:${mode}:${mode}:${pid}`);
			await writeFile(join(dataDir, "plugins", "request-probe", "worker.ts"), probe("second"));
			const applied = await runtime.apply(context);
			assert.equal(applied.record.stopped, null);
			const second = await until(ref.value, (v) => v.startsWith("second:"), within("reloaded registries", context));
			assert.equal(second, `second:${mode}:${mode}:${pid}`);
		} finally {
			ref.release();
		}
		await host.root(
			async (ctx) => {
				const feed = await ctx.get(AgentConversation, { session, conversation: ROOT_CONVERSATION });
				await withTicks(feed, "send")!.submit({ parts: ["private"], whenBusy: "steer", requestId: uuidv7() }, ctx);
				// The feed carries Durable's view as unknown.
				const answers = (value: unknown) =>
					((value as ConversationView | null)?.entries ?? []).flatMap(
						(entry) =>
							entry.model?.flatMap((message) =>
								message.role === "assistant"
									? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
									: [],
							) ?? [],
					);
				const value = await until(
					withTicks(feed, "read")!.view,
					(v) => answers(v).length > 0,
					within("the model answer", ctx),
				);
				assert.deepEqual(answers(value), [mode === "stock" ? "stock" : `pi-roam:${session}`]);
			},
			context,
			{ principal: by },
		);
	});
}

const specifier = "@earendil-works/pi-roam/v1/worker";
it("guards every registry and refuses raw adapters and replay without changing stock", async () => {
	assert.throws(() => workerModules({ kind: "required" } as WorkerRequests), /Missing worker request policy/);
	const table = workerModules({ kind: "required", policy: { prepare: async () => null } });
	assert.deepEqual(Object.keys(table), ["@earendil-works/pi-roam/v1", specifier]);
	assert.equal(Object.hasOwn(table["@earendil-works/pi-roam/v1"], "createModels"), false);
	const api = table[specifier];
	const stock = workerModules({ kind: "stock" })[specifier];
	assert.equal(stock, WORKER_MODULES[specifier]);
	const faux = stock.fauxProvider();
	const model = faux.getModel();
	assert.equal(Reflect.deleteProperty(api.WorkerRuntime, "hostDispatchOnly"), false);
	assert.equal(Reflect.set(api, "WorkerRuntime", stock.WorkerRuntime), false);
	assert.equal(Reflect.deleteProperty(api.Harness, "open"), false);
	const held = catalogOnly(faux.provider);
	assert.equal(held.getModels()[0], model);
	assert.throws(() => held.streamSimple(model, api.normalizeContext({ messages: [] })), /host dispatch/);
	assert.equal(held.generateImages, undefined);
	assert.equal(held.classify, undefined);
	for (const models of [api.createModels(), api.createModels({ denyRequests: false })]) {
		models.setProvider(faux.provider);
		assert.equal(models.getModel(model.provider, model.id), model);
		assert.equal(models.getProvider(model.provider), undefined);
		assert.equal((await models.completeSimple(model, { messages: [] })).stopReason, "error");
		assert.equal(faux.state.callCount, 0);
	}
	for (const factory of [
		api.anthropicMessagesApi,
		api.googleGenerativeAIApi,
		api.mistralConversationsApi,
		api.openAICompletionsApi,
		api.openAIResponsesApi,
	])
		assert.throws(factory, /host dispatch/);
	await assert.rejects(api.loadProvider("openai"), /host dispatch/);
	assert.equal(api.isCacheWarmingReplayable(model, undefined), false);
	assert.equal(stock.isCacheWarmingReplayable(model, undefined), true);
});

it("the host policy wins over a harness caller's options", async () => {
	let decisions = 0;
	const api = workerModules({
		kind: "required",
		policy: {
			prepare: async () => {
				decisions++;
				return null;
			},
		},
	})[specifier];
	const models = api.createModels();
	const faux = api.fauxProvider({ api: "faux" });
	models.setProvider(faux.provider);
	const harness = await api.Harness.open(
		new api.MemoryStorage(),
		{
			models,
			registry: api.createRegistry(),
			requestPolicy: {
				prepare: async () => {
					throw new Error("override");
				},
			},
		},
		context,
	);
	try {
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		const submission = await root.submit({ type: "input", content: "private" }, context);
		assert.equal((await submission.wait(within("host veto", context))).status, "unanswered");
		assert.equal(decisions, 1);
		assert.equal(faux.state.callCount, 0);
	} finally {
		await harness.close(context);
	}
});

it("captures a required decision once and keeps it out of the conversation callback", async () => {
	let reads = 0;
	let callbacks = 0;
	let decisions = 0;
	let receiver: unknown;
	const policy = {
		async prepare() {
			decisions++;
			return null;
		},
	};
	// A JavaScript entry that would silently opt out on a second lookup.
	const api = workerModules({
		kind: "required",
		get policy() {
			return ++reads === 1 ? policy : undefined;
		},
	} as WorkerRequests)[specifier];
	const models = WORKER_MODULES[specifier].createModels();
	const faux = api.fauxProvider({ api: "faux" });
	faux.setResponses([api.fauxAssistantMessage("unguarded")]);
	models.setProvider(faux.provider);
	const harness = await api.Harness.open(
		new api.MemoryStorage(),
		{
			models,
			registry: api.createRegistry(),
			conversationCreated(this: unknown) {
				callbacks++;
				receiver = this;
			},
		},
		context,
	);
	try {
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		const submission = await root.submit({ type: "input", content: "private" }, context);
		assert.equal((await submission.wait(within("captured veto", context))).status, "unanswered");
		assert.equal(reads, 1);
		assert.equal(decisions, 1);
		assert.equal(faux.state.callCount, 0);
		assert.equal(callbacks, 1);
		assert.equal(receiver, undefined);
	} finally {
		await harness.close(context);
	}
});

for (const change of ["body", "route", "options", "none"]) {
	it(`checks ${change} at the final send boundary`, async () => {
		const sent: string[] = [];
		let dispatched = false;
		const transport = synthetic(({ body, client, destination }) => {
			assert.equal(destination, "memory:faux");
			assert.equal(client, "pi-roam");
			assert.ok(!body.includes("private"));
			sent.push(body);
			return "answer";
		});
		const api = workerModules({
			kind: "required",
			policy: {
				async prepare(input, api, ctx) {
					const plan = await transport.prepare(input, api, ctx);
					assert.ok(plan);
					return {
						...plan,
						dispatch(start) {
							plan.dispatch(() => {
								dispatched = true;
								if (change === "body") Reflect.set(plan.messages, 0, input.messages.at(-1));
								if (change === "route") Reflect.set(input.model, "baseUrl", "https://other.invalid");
								if (change === "options") Reflect.set(input.options, "maxRetries", 2);
								start();
							});
						},
					};
				},
			},
		})[specifier];
		const models = api.createModels();
		const faux = api.fauxProvider({ api: "faux" });
		models.setProvider(faux.provider);
		const harness = await api.Harness.open(
			new api.MemoryStorage(),
			{ models, registry: api.createRegistry() },
			context,
		);
		try {
			const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
			const submission = await root.submit({ type: "input", content: "private" }, context);
			const outcome = await submission.wait(within("transport verdict", context));
			assert.equal(dispatched, true);
			assert.equal(outcome.status, change === "none" ? "done" : "unanswered");
			assert.equal(sent.length, change === "none" ? 1 : 0);
			assert.equal(faux.state.callCount, 0);
		} finally {
			await harness.close(context);
		}
	});
}
