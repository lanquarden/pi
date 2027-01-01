// The stock worker entry. Custom host entries import worker-host directly, even when bundled.
import { runWorker } from "./worker-host.ts";

export * from "./worker-host.ts";

if (import.meta.main && process.send !== undefined) runWorker(() => ({ kind: "stock" }));
