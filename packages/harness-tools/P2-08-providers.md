# G2.2.2 live provider evidence

December 5, 2026. The live BYOK check passed for OpenAI Chat, OpenAI Responses,
and a custom OpenAI-compatible profile. The production anonymous Hosted check
also passed. The product owner excluded live Anthropic-native and DeepSeek
endpoint checks from this release's acceptance scope on December 5.

## Endpoint and runtime

The test loaded the endpoint and key from the designated repo-external
`.env.v2-test.local`. Every credentialed network request used the configured
HTTPS origin and base path with redirects blocked. The model catalog returned
HTTP 200 and 12 GPT-family IDs with either bearer or Anthropic-style headers.
The catalog listed neither Claude nor DeepSeek.

The normal `apps/host/main.mjs` subprocess ran with disposable user data.
The harness selected each model through `PUT /v1/models`, submitted a turn
through `POST /v1/sessions/:id/turns`, and checked the assistant message and
terminal event on the authenticated WebSocket. The harness kept the provider
key in memory behind Desktop's credential IPC contract. A fetch guard let
the real runtime send requests only to the designated provider routes.

| Host profile | Outbound route relative to the configured base | Requested model | Live result |
| --- | --- | --- | --- |
| OpenAI Chat | `chat/completions` with bearer auth | `gpt-6.2-sol` | HTTP 200 SSE. The endpoint reported the requested model. Host journaled the exact test reply and completed the turn. |
| OpenAI Responses | `responses` with bearer auth | `gpt-6.2-sol` | HTTP 200 SSE. The endpoint reported the requested model. Host journaled the exact test reply and completed the turn. |
| Custom OpenAI-compatible Chat | `chat/completions` with bearer auth | `gpt-6.2-sol` | HTTP 200 SSE. The endpoint reported the requested model. Host journaled the exact test reply and completed the turn. |
| Anthropic-native | `messages` with `x-api-key` | `claude-sonnet-4-6` | HTTP 404. Host journaled a failed turn. A same-base adapter follow-up with `claude-sonnet-5-5` also returned HTTP 404 with `not_found_error`. |
| DeepSeek | `chat/completions` with bearer auth | `deepseek-flash` | HTTP 404. Host journaled a failed turn. Same-base adapter follow-ups for `deepseek-chat` and `deepseek-v4-flash` returned HTTP 404 with `model_not_found`. |

The existing [BYOK live smoke](../harness-llm/test/byok-live.mjs) also verified
streamed tool-call arguments, tool result correlation, and matching text
deltas on both OpenAI protocols with `gpt-6.2-sol`.

## Hosted and desktop verification

- The production Hosted account completed an OAuth-authenticated turn and
  its two-credit settlement matched the observed balance change. The device's
  anonymous trial received HTTP 402 on December 4 and again on December 5.
  The December 5 production license check returned `allowed: false` and
  `hosted_credit_exhausted` for the same device. Following an authorized credit
  grant, the Host adapter used the same device in an isolated profile. The
  license check and streamed completion both returned HTTP 200 without an
  Authorization header. The reply was `OK`, the finish reason was `stop`,
  and the production ledger recorded a two-credit charge. See the
  [Hosted verification](../harness-llm/P2-05.md).
- Desktop `safeStorage` and live BYOK-to-OfficeCLI generation are tracked in
  the separate [P2-08 macOS generation evidence](P2-08.md). This provider
  check exercised Host with an in-memory credential store.
