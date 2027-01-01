// A synthetic, in-memory transport. Nothing from the caller is forwarded except the explicitly selected fields.
import { isDeepStrictEqual } from "node:util";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { RequestPolicy } from "@earendil-works/pi-durable";

type Input = Parameters<RequestPolicy["prepare"]>[0];
type Envelope = { readonly destination: string; readonly body: string; readonly client: string };

/** An offline policy whose sink can only receive the already approved immutable strings. */
export function synthetic(send: (request: Envelope) => string): RequestPolicy {
	return {
		async prepare(input) {
			const { model, signal } = input;
			if (
				model.api !== "faux" ||
				model.id !== "faux-1" ||
				model.baseUrl !== "http://localhost:0" ||
				input.options.maxRetries !== 0
			)
				return null;
			const messages = input.messages.filter((message) => message.role !== "user");
			const approved = structuredClone(request({ ...input, messages }));
			const envelope = Object.freeze({
				destination: "memory:faux",
				client: "pi-roam",
				body: JSON.stringify(approved),
			});
			const verify = (current: Input) => {
				signal.throwIfAborted();
				if (
					current.signal !== signal ||
					current.options.signal !== signal ||
					!isDeepStrictEqual(approved, request(current))
				)
					throw new Error("Changed model request");
			};
			return {
				messages,
				dispatch(start) {
					verify({ ...input, messages });
					start();
				},
				stream(current) {
					verify(current);
					const answer = send(envelope);
					const events = createAssistantMessageEventStream();
					events.end(fauxAssistantMessage(answer));
					return events;
				},
			};
		},
	};
}

/** Only these options participate. In particular no caller credentials, headers, callbacks or redirects. */
function request({ model, messages, options, conversationId, taskId, attempt }: Input) {
	return {
		model,
		messages,
		conversationId,
		taskId,
		attempt,
		session: options.sessionId,
		retries: options.maxRetries,
		reasoning: options.reasoning,
	};
}
