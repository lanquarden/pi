import type { Context } from "@earendil-works/chord/context";
import { uuidv7 } from "@earendil-works/pi-ai/utils/uuid";
import { defineDoc } from "../documents.ts";
import type { TaskRuntime } from "../types.ts";
import type { RequestPolicy } from "./types.ts";

/** Stable provider-facing identity of one conversation. */
export type ProviderState = {
	sessionId: string;
};

/** Built-in provider state; every fork starts with a fresh identity instead of copying its parent. */
export const ProviderDoc = defineDoc<ProviderState>({
	kind: "pi.provider",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ sessionId: uuidv7() }),
	checkpointWhen: () => true,
});

/** Provider session IDs used by each task runtime's Harness. */
export const providerSessionsByRuntime = new WeakMap<object, Set<string>>();

// Host policy is not a property of the task runtime, which hooks and tools can inspect.
export const REQUEST_DENIED = "Model request denied by host policy";

// The scheduler already binds each invocation to one private, stable, per-Harness set.
export const policies = new WeakMap<Set<string>, RequestPolicy>();
export const failedResolutions = new WeakSet<object>();

export function requestPolicy(runtime: object): RequestPolicy | undefined {
	return policies.get(providerSessionsByRuntime.get(runtime)!);
}

/**
 * Return and record the persisted provider identity without writing in the normal path. A legacy conversation without
 * `pi.provider` gets one migration commit whose `tx.doc()` runs `initial()` before the provider request starts.
 */
export async function ensureProviderSessionId<I, S, R, H extends object>(
	runtime: TaskRuntime<I, S, R, H>,
	context: Context,
): Promise<string> {
	const existing = await runtime.snapshot(ProviderDoc, runtime.conversationId, context);
	let sessionId = existing?.sessionId;
	if (sessionId === undefined) {
		await runtime.commit(async (tx) => {
			sessionId = (await tx.doc(ProviderDoc, runtime.conversationId)).sessionId;
			return undefined;
		}, context);
		if (sessionId === undefined) throw new Error(`Conversation ${runtime.conversationId} has no provider session ID`);
	}
	providerSessionsByRuntime.get(runtime)!.add(sessionId);
	return sessionId;
}
