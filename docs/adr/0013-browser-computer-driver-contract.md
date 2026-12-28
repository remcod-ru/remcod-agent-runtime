# ADR 0013 — Versioned browser/computer driver boundary

Status: proposed, executable synthetic slice of #45 (R7.1).

## Decision

One canonical contract package owns the shared version-1 `ComputeHandle`, exact
capability names, strict operation/result schemas and common lifecycle coordinator.
`BrowserDriver` and `ComputerDriver` are separate provider interfaces, not a
generic command interpreter. They may implement only a declared subset of their
kind's capabilities. Version negotiation requires explicit support for version 1;
unknown operations and additional fields are rejected. There is no eval, shell,
arbitrary selector/script, credential injection or CAPTCHA/anti-bot bypass.
No real browser, native input device or remote execution provider is included.

A trusted application creates the session with workspace, session and worker IDs,
an exact HTTP(S) origin allowlist, opaque approved import/export artifact IDs, a
driver and an obligatory `CapabilityGateway` port. The model supplies only the
versioned operation request; correlation ID and cancellation come from trusted
runtime context. All accepted operations (including lifecycle and observation)
pass through capability, state and scope validation, then gateway authorization.
Gateway authorization must durably record exact intent and return unique evidence
before dispatch. The same immutable validated intent, scope, handle, correlation
and evidence accompany the provider call. Result settlements are recorded with
the same correlation and evidence. The gateway must apply authorization,
confirmation, tenant access, sensitive-data and audit policy independently of
observed content. A failed/malformed/denied authorization invokes no driver.
The coordinator supplies **no** production gateway implementation; integration
with #37, #38 and #42 remains open.

The browser contract accepts only an allowed exact canonical URL origin,
navigation, fresh DOM/accessibility element references, bounded named keys and
text, screenshots and bounded artifact-download requests. The computer contract
accepts screenshots, bounded coordinates, named keys/text and opaque scoped
artifact transfers, with no arbitrary file paths. Observation content is always
labeled by the coordinator as untrusted `EXTERNAL_WEB` or `COMPUTER_SCREEN`.
Screenshots and files expose metadata references only, not bytes, hosted URLs,
paths or inline base64. DOM/AX results are bounded to 128 distinct nodes,
512 characters per node name and 64 characters per role; input text is capped
at 4096 characters and artifact metadata at 20 MiB. Provider output must match
the expected operation and browser scope. Input targets must refer to the
latest observation's actual IDs; screen coordinates must fit the last dimensions.
Subsequent successful non-observation operations consume that observation.

The lifecycle is new → provisioned → running → suspended → running → terminated.
Checkpoint creates a provider-owned opaque reference; only the last checkpoint
reference from that session may be supplied on resume. This is not a portable or
durable machine image. Sessions serialize calls in memory and reject duplicate
correlations, repeated evidence and reused observation IDs. The 4096-call
budget reserves a final call for termination. If that cleanup fails, the trusted
host must use its independent worker cleanup procedure.

A bounded caller-or-deadline signal covers the gateway decision and driver
dispatch; result audit has a separate bounded settlement window, so cancellation
cannot silently drop it. After provider dispatch, timeout, cancellation, malformed
result, unexpected provider error and audit failure quarantine the session as
`uncertain`: there is no automatic retry and no subsequent action except
authorized termination. Transient vs permanent provider failure is explicit but
does not make a dispatched effect safe to repeat. Late provider completion cannot
restore the in-memory session state. The adapter must independently fence stale
worker leases and abort/terminate actual work; JS cancellation is not a guarantee
that the external side effect stopped. Correlation/evidence IDs here are not
durable across process restart.

## Reference-driver obligations

Any implementation must enforce scope **before** dispatching every actual
navigation, redirect, subresource request, popup, download, input, and artifact
operation (including DNS/egress and storage isolation). Origin and size checks on
reported output are defense in depth, not a substitute for provider confinement.
Element and screenshot generations must be reconciled with current page/window
state before input; stale target references cannot authorize a different action.
Collect bounded content before serialization; keep real bytes in an authorized
artifact store that enforces tenant, visibility, content and transfer limits.
Observation IDs and opaque artifact refs alone grant no rights. Native input must
not reach the host OS outside the authorized isolated worker. Any CAPTCHA,
anti-bot block, service restriction or sensitive action is a policy/handoff
decision, never solved by an alternate driver.

The shared conformance suite currently runs for deterministic browser and
computer fake implementations; both use synthetic acknowledgments and artifact
metadata, no actual file/browser operations. Additional adversarial fixtures
test undeclared capabilities, malformed inputs/results, stale scope/targets,
denials, audit failure, timeout/cancellation and late completion. A concrete
reference driver (#46/#47) must run the same suite against isolated fixtures and
add actual sandbox, network, artifact, replay and cancellation tests. Until then,
no real browser/computer execution or production worker integration is verified.
