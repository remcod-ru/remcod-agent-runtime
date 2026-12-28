# @remcod/providers

Independent, opt-in adapter package. The core/runtime continues to depend only on
the portable `ModelProvider` seam, never a vendor SDK.

## Anthropic Messages (R10.3 slice, #66)

```ts
import { ProviderRegistry } from "@remcod/model-router";
import { AnthropicMessagesProvider } from "@remcod/providers";

const providers = new ProviderRegistry();
providers.register(
  new AnthropicMessagesProvider({
    id: "anthropic",
    // The following two functions are supplied by the trusted server host.
    getCredential: ({ signal }) => authorizedCredentialResolver(signal),
    fetch: authorizedServerFetch,
  }),
);
```

Select `{ providerId: "anthropic", model: "<operator-selected-model>" }` in the
existing agent definition. The host must authorize the selected model and the
outbound data route; no request is sent on construction or package import.

The adapter targets the direct Messages API over HTTPS, with an explicit injected
fetch implementation, a server-side credential callback, and redirects disabled.
It never reads environment variables, persists credentials, executes tools,
changes runtime policy, or follows a provider-provided URL. The callback is an
integration seam for the planned Secret Broker (#40), not an implementation of
that broker. Do not supply browser-side secrets, share credentials through
model messages, or use an untrusted transport. Only the server operator can
authorize real provider traffic; tests exercise an injected mock.

### Capability matrix

| Capability                                           | Current adapter                                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Text messages                                        | Supported                                                                                  |
| JSON values as message text                          | Supported                                                                                  |
| Client tool calls/results                            | Supported; matching call IDs, adjacent results grouped                                     |
| Structured output                                    | Uses native JSON Schema output for compatible models; runtime validates the returned value |
| Usage                                                | Normalized input, cache creation/read input, output and total tokens                       |
| Cancellation                                         | One caller signal reaches credential resolution, fetch, and body read                      |
| Streaming, multimodal, thinking, server tools        | Unsupported; unknown content/stop modes rejected                                           |
| Automatic fallback                                   | Not implemented                                                                            |
| Model catalog/discovery and live provider acceptance | Not implemented                                                                            |

Structured output accepts a deliberately limited schema subset: explicit basic
types, closed objects with declared properties, homogeneous arrays (optional
minItems of 0 or 1), primitive enums/constants and type lists, bounded anyOf alternatives,
title/description annotations. Unsupported constraints and references are
rejected before credential lookup; the adapter does not weaken the requested
schema. The recognized JSON Schema 2020-12 root dialect annotation is omitted
from the wire shape. This is intentionally narrower than the provider's full
schema capabilities; model selection and actual schema compilation remain
operator/live acceptance gates.

The response is decoded using the same schema-mode and tool-budget snapshot as
the transmitted request even if a caller mutates its request during I/O.

The portable response contains either text/JSON or tool calls. Incidental text
before tool use does not survive in the portable history. Tool error envelopes
remain results as JSON text; they are not inferred to be vendor `is_error`
flags, because the portable message has no authoritative outcome discriminator.
Unmatched or duplicate call IDs, incomplete histories, and unknown tool names
fail before execution. Provider tool requests are proposals only; the runtime
retains execution, validation, idempotency, and policy.

The adapter sends `max_tokens` from the remaining output budget. It disables
new tool use when the remaining tool budget is zero. It reports actual usage
from successful supported responses (including cache creation/read input
tokens). The runtime is responsible for aggregate budgets. Charges for failed,
aborted or unsupported responses are unknown in this portable contract, and
must not be treated as zero billing. The Messages API counts total input as
uncached input + cache creation + cache reads.

Requests and decoded response bodies are bounded (1 MiB by default, configurable
up to 4 MiB). Unknown response content, incomplete output and malformed
usage/JSON are rejected; provider error bodies are never surfaced. Only explicit
HTTP 429 and 529 rejections expose `retryable: true` to the host runtime. No
internal retry, fallback, or replay occurs; ambiguous transport failures are
nonretryable. A host should handle rate-limit/backoff and external cost
reconciliation separately.

The whole normalized prompt, tool definitions and results may leave the host for
Anthropic when the host chooses a real call. Apply the tenant-approved privacy,
data-retention and regional routing policy before composition. Credentials appear
only in the trusted transport header. No raw model response is logged.

### Verification

Mocked tests cover HTTP request shape, usage accounting, tool call/result roundtrip
through the public runtime, native output, cancellation, bounded reads,
classification and malformed provider results. There are no live calls. This is
one adapter slice of #66, not completion of the independent dual-provider
conformance, model discovery, streaming, fallback, privacy policy, or billing work.

API references:

- [Messages API](https://platform.claude.com/docs/en/api/messages/create)
- [Tool calls and results](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls)
- [Raw structured output schema](https://platform.claude.com/docs/en/build-with-claude/structured-outputs/schema-rules)
- [API errors](https://platform.claude.com/docs/en/api/errors)
