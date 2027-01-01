# Host request policy (local fork)

A normal request hook can change messages, but a throw is reported and the
next hook runs. It cannot veto provider I/O. For example, a failed filter can
leave the original request intact. A host that needs a veto supplies
`HarnessOptions.requestPolicy` at **every** open, including recovery. Omitting
it selects the ordinary harness. The option is captured at open, not stored in
the conversation or exposed as a task or hook property. Protected creation,
initialization, settings and wake callbacks run detached: they receive neither
host options nor harness or scheduler state as their receiver.

## One attempt

1. Durable resolves the model and renders sections and tools. A failed
   wrapper, environment, section or request hook refuses the request rather
   than allowing a partial prompt. Hooks run on a copy of the native messages.
2. After `beforeRequest` and provider session resolution, Durable awaits
   `prepare(input, api, context)`. The host checks the route and caller,
   compares final hook output (`messages`) with native context (`view` at the
   request cutoff), and returns null or a new plan. Preserve ordered system
   and tool changes and tool exchanges in the projection. The options carry
   session ID, signal, telemetry, requested thinking level when enabled, and
   zero provider retries. There is no payload hook.
3. Durable calls the plan's fresh `dispatch(start)` synchronously. Recheck
   authority and the exact projected payload here. Call `start()` once before
   returning, returning nothing. This calls the plan's `stream(input)` on the
   same stack with projected messages. The trusted stream must start final
   I/O synchronously and return an AssistantMessageEventStream. Do not retry,
   redirect, schedule later I/O, or use ordinary model transport. An ordinary
   retryable response can cause a new Durable attempt with a new preparation.
4. Refusal, a thrown transport error or invalid dispatch ends the run with
   nonretryable `model_error`. Before start the detail is `Model request denied by host policy`;
   once the harness enters the stream it is `Model stream failed after host dispatch started`.
   A committed partial becomes one aborted assistant entry with its recorded usage.
   Uncommitted progress and any later provider charges are not recoverable here.
   A real task cancellation or close still follows
   Durable's abort or recovery protocol. A saved start cannot initiate I/O
   later. A second start, throw or thenable return **after** the first start
   cannot retract I/O. A failed run is not proof of non-dispatch. Hosts must
   fence replay across restarts independently; dispatch identity checks are
   in-process only.

The host must bind values, not just object identity. The projected messages,
model and nested options are mutable references. In preparation, validate and
capture the exact body, endpoint, model, headers and effective options as
private immutable values. In dispatch, reject changes, including changes to
authority or route, before calling start. In stream, use only the captured
values for I/O, not a reconstruction from mutable arguments. Durable enforces
call order and one start, not equivalence to a provider's wire format.

No automatic compaction starts. Manual compaction rejects; persisted
compaction tasks finish without a summary. Deferred requests and responses
are refused and existing jobs are neither polled nor cancelled. This does not
undo earlier commits or remove already queued writes. Use fresh storage or
validate existing history and outstanding work before admission.

The policy covers built-in generation, not arbitrary extension code. Supply
request-denying model access for hooks, tasks and tools and keep transport
credentials separate. This is not isolation from hostile code in the same
process. See [the normal generation protocol](spec.md#83-generation) and
[focused tests](../test/harness-request-policy.test.ts).
