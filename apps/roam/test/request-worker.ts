// An offline host entry. Importing the bootstrap never starts the stock worker.
import { runWorker } from "../src/worker-host.ts";
import { synthetic } from "./request-transport.ts";

runWorker((session) => ({
	kind: "required",
	policy: synthetic(({ client }) => `${client}:${session}`),
}));
