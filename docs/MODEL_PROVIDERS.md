# Optional model API calls through Scribe Hands

This branch adds `provider_generate` through the existing Hands tool path:
MCP registration (`spoke/hands-mcp/src/server.mjs`) -> argument validation and
`hands.act` scope -> device routing -> signed Guard approval -> spoke executor ->
official model API -> bounded text response. It does not turn an API provider
into an MCP client or an autonomous mailbox agent. Model output cannot execute tools.

| Provider | Interface | Free-use gate |
| --- | --- | --- |
| OpenRouter | OpenAI chat completions | Local model allowlist, `:free` or `openrouter/free`, zero-price provider routing, fallback disabled |
| NVIDIA NIM hosted | OpenAI chat completions | Operator must verify current trial/free eligibility and absence of paid billing before enabling |
| Cloudflare Workers AI | OpenAI-compatible endpoint | Operator must verify Workers Free account with provider-enforced quota; paid accounts can incur overages and must not be enabled |
| Local Ollama | Existing `ollama_generate` | Existing local connection; no external model API |
| Browser subscriptions | Existing official CLI sign-in helper | No new browser automation, credential extraction, or account rotation is included |

Configure `modelProviders` inside the device's existing protected Hands config.
Each provider entry needs `apiKey`, `models` (exact allowlist), `noPaidBilling:
true`, `maxCalls` (1..1000) and `expiresAt` (epoch milliseconds). Cloudflare also
needs its 32-character `accountId`. Keys are local configuration only, never MCP
arguments, heartbeat payloads or docs. Treat this config with the same ACLs as
the existing device token. `noPaidBilling` is operator attestation, not remote
billing verification. No live account eligibility was verified in this build.

The tool always needs `hands.act` and Guard approval because the prompt leaves
the device. Use synthetic/public prompts only until the owner authorizes the
data. Explicit `device` targeting reuses the hub's existing identity/access
boundary; this change does not add cross-tenant shared-provider hosting.

Call budgets reserve before sending and count failures. The production spoke
persists reservations beside its used-approval store, surviving process restart.
Only one spoke process may own that state file: the existing store is not an
interprocess lock. Per-process limits also apply. Budgets are not precise token
or billing meters; provider-side free-plan enforcement is required. There are
no retries, paid fallbacks, or automatic replenishment. Restart after an
operator-authorized config change. Responses are capped; provider errors are
status-only and never echo response bodies.

Sources:
- https://openrouter.ai/collections/free-models
- https://openrouter.ai/docs/features/provider-routing
- https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/
- https://developers.cloudflare.com/workers-ai/platform/pricing/
- https://docs.api.nvidia.com/nim/reference/llm-apis

Not deployed. Live authentication, account eligibility, tenant-specific
deployment acceptance, tool-calling model support and named-agent orchestration
remain unproven. Do not describe these as working live integrations yet.
