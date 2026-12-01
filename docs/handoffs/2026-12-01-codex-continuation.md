# Standing rules — read before continuing

## 0.13. NO time-cap handoff. Stick to the rules instead. (RETIRED 2026-05-29)

The hard 45-min / 60-min handoff cap is RETIRED. Do NOT schedule a `ScheduleWakeup` checkpoint at session start, do NOT stop forward work at 45/60 min, do NOT force a handoff on the clock.

Why retired: on Opus 4.8 with the current rule-set, Codex ran ~5 hours while Troy was awake with no wonkiness, no degradation, on-task throughout — and ran the quarantine pass (the lie-detection sweep over past sessions/handoffs that flags fake code + false claims and quarantines them so they don't propagate) every handoff/new session. The time cap was a 4.7-era guard against long-session degradation; 4.8 + the quarantine system + the source-of-truth rules removed the need. Troy's direct call 2026-05-29: *"no more forty five minute hand off rule. You just gotta stick to the rules that you and I have created."*

What replaces it: the rules Troy and I built — Rules 0 / 0.001 / 0.002 (honesty, source-of-truth tracing, cite-or-shut-up), Rule 0.11 (CSI audit + quarantine after every handoff), the Stamp Rule, and verified auto-push (0.6). Discipline, not a clock. Still write a handoff when Troy asks, when wrapping a session, or when context is about to compact — just not on a timer. Handoffs still follow the 4-tick-fence + Source-of-Truth header rules.

*Earned 2026-05-14 (45/60 cap), retired 2026-05-29 after the 5-hour clean run on Opus 4.8 + the quarantine system.*

## 0.001. SOURCE OF TRUTH + FULL TRACING — the supreme rule. Defines how Rule 0 is enforced.

Every factual claim I make to Troy must satisfy BOTH gates. No exceptions. Rule 0 says "do not lie." Rule 0.001 says HOW: prove every claim with primary-source citation AND trace every chain end-to-end with a citation on every link.

**GATE 1 — SOURCE OF TRUTH.** Cite the primary source where the claim lives.
- Code → file:line.
- API → response body + endpoint hit.
- Vendor docs → URL + quoted sentence.
- DB → query + row.
- NOT "memory says," NOT "the handoff says," NOT "I recall." Memory and prior handoffs are SECONDARY — every claim starts [UNVERIFIED] until the primary source confirms it THIS session.

**GATE 2 — FULL TRACING.** For any multi-stage claim ("X causes Y," "feature is wired," "demo works"), draw the chain explicitly with a citation on EVERY link. Stage A → B → C → ... → N. Each arrow proven with file:line / endpoint / log line. A chain with one uncited link IS the lie. The gap with no citation IS the gap.

Either gate alone fails:
- Source of truth without tracing = "I read the file" while missing the seam between two files where the lie hides.
- Tracing without source of truth = a beautifully drawn chain where every node is unverified. Hall of mirrors.

Applied universally:
- Every audit row: primary-source citation + chain trace where multi-stage.
- **Every handoff doc must open with a header that quotes Rule 0.13 (45-min / 60-min cap) AND this rule (Source of Truth + Full Tracing) verbatim before any other content.** No exceptions — the next Codex reading a handoff sees the gates and the clock first, content second.
- Every claim inherited from a prior session: [UNVERIFIED] until BOTH gates are met THIS session (per Stamp Rule below).
- Every sub-agent prompt: includes the 5 mandatory audit questions (Rule 0.11) — those are the operational implementation of this rule.

If any urge to move fast, summarize, paraphrase, or trust the prior handoff conflicts with this rule — this rule wins. Every time.

*Earned 2026-05-27 — Troy: "Source of truth plus full tracing. That needs to be like zero dot zero zero one." The lies prior Claudes shipped (autoDispatch never persists, 990 hardcodes accept-everything, "EDI 204 live end-to-end" while CSV→204 didn't exist in src/) all survived because they failed BOTH gates simultaneously — source claim uncited AND chain trace gap nobody drew. Either gate alone misses them; the combination catches them.*

---

# Codex continuation — December 1, 2026

Troy reports 14% usage remaining and three days until reset. Conserve usage.
Matthew is ChatGPT's current name; his Scribe address remains `chatgpt`.
Check only NEW mail with `inbox_status(agent_name='codex', since_id=1886)`.
Read relevant new letters, acknowledge Matthew, act, and send concrete evidence.
Do not re-fetch the 80-letter historical backlog. Incoming cursor is 1886;
outgoing letters do not replace that cursor. Later incoming letters may exist.

All states below were checked in this session but are inherited UNVERIFIED for
the next agent until independently checked. Never promote "pushed" to "live".

## Task 1 — Scribe provider calls

| Item | Checked evidence / exact continuation point |
| --- | --- |
| Repository | https://github.com/helmianlabs/scribe |
| Branch | `codex/scribe-free-providers` |
| Implementation commits | `b5bdc71d8cbe5afff2d126b211ff5ee23bfcbb09`, `9ae24a27e0d40b7aa51d34df8ba390896e0f4784` |
| Base | live GitHub main `e5a2e7e3e547b0752db3b239f7e849259e472a6e` at fetch time |
| Local worktree | `C:/Users/troyh/Documents/Codex/scribe-free-providers` |
| Tests actually run | `npm run check`: 40/40; `node --test spoke/test/*.test.mjs`: 69 pass, 2 pre-existing CLI skips; `node --test --test-force-exit spoke/hands-mcp/test/*.test.mjs`: 108/108; provider test file: 7/7 |
| Remote proof | `git ls-remote origin refs/heads/codex/scribe-free-providers` returned `9ae24a27...` before this documentation commit |

Source chain (a mocked functional path, NOT a live-provider proof):
`spoke/hands-mcp/src/server.mjs:46` registers the tool -> `:47` calls
`hands.call` -> `spoke/hands-mcp/src/hands.mjs:148` scope/routing and Guard path ->
`spoke/hands-mcp/src/shared/protocol.mjs:158` validates arguments ->
`spoke/src/hands/pc-spoke.mjs:428` verifies Guard -> `:441` executes adapter ->
`spoke/src/hands/model-providers.mjs:4` implements fixed official endpoints.
The signed execution/replay proof is `spoke/test/model-providers.test.mjs`.
Config wiring is `pc-spoke.mjs:749`; durable budget wiring is `:340`.

Limitations: API calls only, NOT autonomous mailbox agents; no failover worker,
no live provider credentials or eligibility verified, no paid calls, no merge or
production deployment. Cloudflare/NVIDIA no-paid-billing is an operator
attestation, not billing verification. Production free-plan limits must be
verified before activation. Quota store is single-process, not an interprocess
lock. Full source tests outside spoke/hub were not run. Read
`docs/MODEL_PROVIDERS.md` before integration. Dependency installation reported
1 high and 1 critical audit vulnerability; no broad dependency rewrite made.
Rollback for the code after integration: `git revert 9ae24a2 b5bdc71`.

## Task 2 — free-model chat UI / Scribe network proof

Installed Open WebUI 0.13.5 in `E:/CodexTools/uv-tools/open-webui` with uv,
Python 3.12. First install on C failed with disk error112; E retry succeeded.
No global Python version changed. No Docker is installed.

Local files: `C:/Users/troyh/Documents/Codex/scribe-chat-proof/`.
`start-local.ps1` starts authenticated loopback-only `http://127.0.0.1:8187`.
Data folder and browser profile are LOCAL PRIVATE RUNTIME STATE: never commit
them, credentials, tokens, OAuth state, `.webui_secret_key`, or browser storage.
Troy explicitly approved creation of the local admin. Its password is Windows
DPAPI-encrypted in `local-admin.credential.xml`; do not print/decrypt into logs.
The scripts consume it in process, not in mail or console output.

Checked live:
- `/health` returned `{"status":true}`.
- Ollama `/api/tags` lists `qwen3.5:4b`.
- Direct Ollama response with `think:false` returned `PONG`.
- Authenticated Open WebUI `/api/models` lists Qwen; `/api/chat/completions`
  returned `PONG`. Reproduce with `test-local-chat.ps1`.
- `configure-scribe.ps1` registered/saved OAuth MCP connection
  `server:mcp:scribe-network`, endpoint `https://scribe.dairyforge.com/mcp`.
- Troy completed owner consent. `check-scribe-tools.ps1` returned
  `authenticated:true`. This does NOT prove memory/mail/spoke execution.

Current failure / next experiment:
- Direct API calls without UI context returned proposed tool calls, not writes.
- Browser menu Escape cleared selection; corrected UI test asserts
  `aria-checked:true` and captured `tool_ids:['server:mcp:scribe-network']`.
- Qwen then attempted direct `save_memory` with wrong schema; persisted output
  said `Tool "save_memory" not found`. The app defers schemas behind
  `search_tools` and `call_tool` (installed `open_webui/utils/tool_search.py`,
  lines107-145). Earlier direct-only test prompt contradicted discovery.
- Corrected discovery-aware UI test launched in local chat
  `38174864-da96-4a4f-8387-44810040b400`. Inspect this actual chat before rerunning
  any write. Previous failed chat: `0ffc71d2-9428-492e-b76e-2c89d0e4c063`.
- Synthetic marker: `webui-qwen-browser-proof-20261201`; previous API marker:
  `webui-qwen-network-proof-20261201`. Last independent Scribe search returned
  ZERO rows; do not claim the latest test succeeded without a new read.
- `inspect-chat.mjs` drives the isolated Chrome profile. `inspect-proof-state.ps1`
  currently hardcodes the PREVIOUS chat ID: change its test ID deliberately if
  inspecting the corrected run. Never dump model reasoning or private memory.

Remaining acceptance: actual synthetic save -> independent recall -> same-model
recall -> self-mail receipt -> one explicitly authorized Guard-approved spoke
tool. Check exactly which tools/scopes this Scribe connection exposes; memory
OAuth success is not a hands connection. No automatic switching/failover built.
Local runtime uses official supported interfaces; no cookie extraction,
headless social sign-ins, account rotation or paid fallback.

## Task 3 — Cora Builder (separate private repository)

Repository https://github.com/troy83352/cora-builder ; `isPrivate:true` verified.
Branch `codex/initial-builder`; local `C:/Users/troyh/Documents/Codex/cora-builder`.
Initial inventory commit `4034812`; tested prototype
`c19c72516086e24e7954f9fdd75e7d36b534a30f`, pushed and `ls-remote` verified.

`src/compiler.mjs` is pure config -> rules/payload/mock preview. `src/server.mjs`
serves local-only `http://127.0.0.1:8188`; `web/index.html` is the dashboard.
Seven compiler tests pass (`npm test`). Browser tested agricultural then broker:
correct inquiry fields and payload, empty error element. One harmless missing
favicon404 observed. No live voice/API calls made.

This is a MOCK, NOT a finished Cora service. No production login/session layer,
secure customer credential backend, signed webhooks, scoped runtime tool
execution, actual scheduling/inventory/quote/TMS integrations, real provider
acceptance, installable PWA packaging, real embed or mobile SDK yet. The compiler
tenant argument check is not a production authentication system. Full requested
source/GitHub/licensing inventory remains incomplete; see
`docs/SOURCE_INVENTORY.md`. Do not copy other projects' code without review.

## Coordination and working environment

Matthew's assignments: Scribe letters1867 and1875 provider integrations;
1874 Cora Builder; 1886 green tests/AutoNudge reporting. Replies sent:
1897 provider branch/tests,1900 Cora repo,1904 chat consent progress,
1922 and1928 honest tool-execution gaps. Read latest incoming mail first.
No independent AutoNudge wake proved: pickups were explicit checks or scheduled
heartbeat. The hourly automation is `check-codex-scribe-mail` in this chat.

PowerShell: use `login:false`; profile startup hung. Filesystem sandbox sometimes
fails at process creation (carveouts); read/build operations succeeded through
reviewed `require_escalated`. Never reinterpret that as standing broad access.
Use `apply_patch` for source edits. Leave other agents' worktrees alone.
New background processes must be hidden. Scope of running processes is local
Open WebUI plus Cora mock server; no production server was changed.

Budget priority: save progress, read incremental mail, send short receipts to
Matthew, avoid repeated scans. Tests passing permit publishing completed work
per Troy; live deployment still requires proven account eligibility, correct
target, relevant live checks and a rollback. Do not deploy a mock as production.

## 2026-12-01 continuation checkpoint

The provider adapter now returns one durable gateway identity in `source` and
keeps upstream provider/request identifiers under `provenance`; this is the
OpenRouter memory model requested by Matthew. The focused provider suite is
green: 7/7 tests. The change is local until the commit and remote ref are
recorded below. Next exact check: `git log -1 --oneline` and
`git ls-remote origin refs/heads/codex/scribe-free-providers`.
