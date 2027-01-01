# Denying model requests on one collection

A caller holding a raw provider can call its stream methods without going through the collection. A host that needs model discovery but handles generation elsewhere can create a collection that denies both paths:

```ts
import { createModels } from "@earendil-works/pi-ai";

const catalog = createModels({ denyRequests: true });
catalog.setProvider(provider);
const model = catalog.getModel(provider.id, modelId);
```

The option defaults to false. Both `createModels` and `builtinModels` capture it at construction. Adding or replacing a provider, wrapping the collection with `withClientIdentity`, or changing the options object cannot enable requests on a denied collection.

Transparent proxies (`new Proxy(catalog, {})`) preserve the collection’s decision. Methods that use private state are bound to the original collection; do not rely on intercepting internal calls with a proxy.

- `getProvider` returns `undefined` and `getProviders` returns an empty list. Model lookup, typed lists and availability checks still work.
- Chat streams and completions, including simple and deferred fetch paths, report errors before request authentication or provider dispatch. Image generation and classification return error results. Deferred cancellation rejects with a `ModelsError` (code `provider`).

This controls model dispatch, not network access. Explicit account operations, availability checks and catalog refresh still run and can use credentials or the network. A provider retained by its creator, an independent collection, the legacy compatibility registry and direct API implementations are outside this policy. Do not expose those capabilities to callers that must use only the restricted collection.

[Focused tests](test/models-deny-requests.test.ts) exercise denied and stock collections with synthetic providers.
