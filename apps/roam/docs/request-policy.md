# Host dispatch in a session worker

A host may need to veto a request or send only an approved projection. A request hook alone does not own the last
send. For example, another hook can append a message, the harness can retry, or a cache refresh can replay an older
request without asking that hook again. Guarding one provider instance misses the next registry after a model change.
A server preference or a plugin contribution is not authority: it can disappear during reload.

## Choice at startup

The ordinary entry (`src/worker.ts`) explicitly selects stock. A host building a different worker imports
`runWorker` from `src/worker-host.ts`, which starts no listener on import. Supply the custom entry as
`ServerOptions.worker.entry`, retaining the installation's worker flags and the adjacent code-mode worker when bundling.
This is internal wiring, not a setting, a plugin API or a runtime switch. Use the same entry for every runner and restart.

The runner's start message supplies the session. Select once from that trusted identity, before loading plugins.
Return `{ kind: "stock" }` only for explicitly stock sessions. Return `{ kind: "required", policy }` otherwise;
throw if the decision is unavailable. A missing required policy fails startup. Changing the decision needs a new worker;
authority that can expire while it lives must also be checked per attempt and at send time.

`workerModules` supplies the worker's two host packages. Only the worker package exports model factories. Chord's
`requireFor` answers exact host-package names; its plugin runtime keeps the table for reload. Named, renamed and
namespace imports therefore use the same protected bindings. The policy stays in the closure of `Harness.open`,
winning over caller options. No process global is needed.

- [Durable's policy](../../../packages/durable/docs/request-policy.md) is looked up by `requestPolicy` in
  [provider.ts](../../../packages/durable/src/harness/provider.ts), not exposed on the hook runtime.
  In [generation.ts](../../../packages/durable/src/harness/generation.ts), `streamResponse` prepares each attempt
  after request hooks and `dispatchRequest` gates the synchronous start. A veto ends the attempt without stock
  fallback. A retryable provider response can lead to a freshly prepared attempt. Compaction and deferred work
  are unsupported under this policy.
- Every worker `createModels` call forces [collection denial](../../../packages/ai/request-denial.md), even on rebuild.
  The plain identity wrapper hides the concrete constructor. The five compatible API factories and `loadProvider`
  refuse; the warming replay predicate is false. The root does not supply pi-ai's standalone compatibility module
  or `builtinModels`.
- The frozen worker descriptor signals denial to the shipped providers facet. Its `ModelProviderCode` registry keeps
  kinds discoverable but refuses to load request code. `catalogOnly` gives the harness held model metadata, not request
  auth or a usable transport. A second registry for refreshes is denied too. No stock request is sent to seed warming.

## Runnable example

From `apps/roam`, run `npm test -- test/worker-requests.test.ts`. The runner forks [this entry](../test/request-worker.ts)
as well as the ordinary one from source. The separate packaged smoke used the built stock `dist/worker.js` with
its release flags, not a packaged custom entry. Neither exercise sends a live model request.

The [in-memory adapter](../test/request-transport.ts) accepts only a faux model, removes
user messages for illustration, captures an immutable body and fixed destination, and checks the selected request
fields at dispatch and again inside the synchronous stream start. Only the captured strings reach the sink. Mutating
the body, destination model or retry option after dispatch begins causes zero sends. The example is not a redactor:
system messages, tool data and prior answers can contain the same information. It is not a real provider adapter.

The custom path bypasses stock provider auth, endpoint selection, payload hooks, identity wrapping and retries. The
example sets its own `pi-roam` client label; no HTTP headers are sent. A real host must authenticate the provider and
account, validate the native transcript and final projection, bind the route, identity, options and exact request bytes,
check revocation immediately before I/O, and start only that I/O synchronously. Do not retain the callback, rebuild
from mutable references, allow implicit redirects or retry internally. A failure after start cannot undo a send.

## Boundary

This covers the host-supplied generation paths, not arbitrary code executing in Node. Explicit account and catalog
operations may resolve credentials or use the network. A plugin's own provider implementation, independently imported
or bundled libraries (including compatibility helpers), shell, other processes, tools and sockets are not isolated.
Trust the host entry, shipped code, installed plugins and transport; use separate process and network controls if they
are not trusted. No policy here protects other workers, the server or its independent model calls.
