/**
 * The MCP server for ONE tenant (SaaS mode). Same tools as self-host, plus the Flags tools.
 * Every tool call is metered against the tenant's plan and runs inside a tenant transaction.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Db } from "./db.js";
import type { Tenant } from "./accounts.js";
import { planFor, LimitError, type Plan } from "./plans.js";
import { countCall, searchMemory, saveMemory, getMessageById, TenantLibrarian } from "./memory.js";
import { storeEmbeddings, type Embedder } from "./embeddings.js";
import { DEFAULT_MAX_TOKENS, historyOf, logRecall, supersede, SupersedeError, type RerankHook } from "./recall.js";
import { prepareContent, findingsToFlags, recordFlags, summarize } from "../flags/service.js";
import { listFlags } from "../flags/store.js";
import { scanText, SEVERITIES, type Severity } from "../flags/scanner.js";
import type { AlertTarget } from "../flags/alerts.js";
import { registerPostOfficeTools, withInboxHint, SERVER_INSTRUCTIONS } from "../courier/tools.js";
import { veritasSearch, veritasVerifyEvidence } from "../veritas.js";

const CHARACTER_LIMIT = 25000;

export function alertTargetFor(t: Tenant, publicUrl: string): AlertTarget {
  return { tenantId: t.id, tenantName: t.name, email: t.alert_email, webhookUrl: t.alert_webhook_url, minSeverity: t.alert_min_severity as Severity, dashboardUrl: `${publicUrl}/dashboard` };
}

const json = (o: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify(o) }], structuredContent: o });
const fail = (msg: string) => ({ content: [{ type: "text" as const, text: msg }], isError: true });

export interface McpCtx { db: Db; tenant: Tenant; scopes: string[]; publicUrl: string; limitsOverride?: Record<string, Partial<Plan>>; clientId?: string; clientName?: string | null; /** Optional search rerank hook (e.g. embeddings). Off unless the app is built with one. */ rerank?: RerankHook; /** Optional meaning-based search; undefined = full-text only. */ embedder?: Embedder; }

export function buildTenantMcpServer(ctx: McpCtx): McpServer {
  const { db, tenant, scopes } = ctx;
  const plan = planFor(tenant.plan, ctx.limitsOverride as never, tenant.seats);
  const canWrite = scopes.includes("memory.write");
  const server = withInboxHint(new McpServer({ name: "helmian-scribe", title: "Helmian Scribe", version: "1.1.0-saas" }, { instructions: SERVER_INSTRUCTIONS }));

  /** Meter + run in a tenant transaction; limits and errors become plain tool errors. */
  async function run(kind: "call" | "save", fn: (q: Parameters<Parameters<Db["tenant"]>[1]>[0]) => Promise<Record<string, unknown>>) {
    try {
      await db.tenant(tenant.id, (q) => countCall(q, tenant.id, kind, plan));
      return json(await db.tenant(tenant.id, fn));
    } catch (e) {
      if (e instanceof LimitError) return fail(e.message);
      return fail(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const needWrite = (tool: string) => fail(`${tool} needs the memory.write scope. Reconnect and approve read + write.`);

  server.registerTool("search_memory", {
    title: "Search Memory",
    description: `Search this account's Helmian Scribe memory. Best match first (full-text, word stems; exact-substring matches still count). Each result has a snippet centred on the match; whole=true means the snippet is the entire memory, otherwise read_memory gets the rest. Near-duplicates are folded (similar_hidden). Memories replaced by a newer one are hidden unless include_history. The response stays within max_tokens (default ${DEFAULT_MAX_TOKENS}).`,
    inputSchema: {
      query: z.string().min(1).max(500).describe("A few words or a name; the best matches come first."),
      since: z.string().optional().describe("ISO-8601 lower bound"),
      limit: z.number().int().min(1).max(200).default(20),
      max_tokens: z.number().int().min(100).max(8000).optional().describe(`Token budget for the response (default ${DEFAULT_MAX_TOKENS}).`),
      include_history: z.boolean().optional().describe("Also return memories that were replaced by newer ones."),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (p: { query: string; since?: string; limit?: number; max_tokens?: number; include_history?: boolean }) => run("call", async (q) => {
    const found = await searchMemory(q, tenant.id, { query: p.query, since: p.since, limit: p.limit ?? 20, maxTokens: p.max_tokens, includeHistory: p.include_history, rerank: ctx.rerank, embedder: ctx.embedder });
    let rows = found.results;
    while (JSON.stringify(rows).length > CHARACTER_LIMIT && rows.length > 1) rows = rows.slice(0, Math.floor(rows.length / 2));
    return { total: found.total_matches, returned: rows.length, truncated: rows.length < Number.parseInt(String(found.total_matches), 10), est_tokens: found.est_tokens, results: rows };
  }));

  const READ_MEMORY_PAGE = 8000;
  server.registerTool("read_memory", {
    title: "Read a Full Memory by ID",
    description: `Fetch the complete text of one memory by its stable id. search_memory returns a 300-character snippet (whole=false means there is more); this tool returns the whole letter. Reads are logged to help rank memories. Use it after search_memory: take the "message_id" from a search result (or from save_memory) and read the full message. Responses carry at most ${READ_MEMORY_PAGE} characters of text; if a response includes next_offset, call again with offset set to that value to fetch the next chunk. Returns { id, sender, created_at, conversation_name, text, text_length, offset, returned_chars, next_offset }; next_offset is null when the whole message has been returned. Read-only.`,
    inputSchema: {
      message_id: z.number().int().min(1).describe("The stable numeric message id, as shown in search_memory results or returned by save_memory."),
      offset: z.number().int().min(0).default(0).describe("Character offset for very long messages. If a previous read_memory call returned next_offset, pass that value to fetch the next chunk."),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (p: { message_id: number; offset?: number }) => run("call", async (q) => {
    const msg = await getMessageById(q, tenant.id, p.message_id);
    if (!msg) return { error: `No message found with id ${p.message_id}. Check the id from a search_memory result and try again.` };
    const total = msg.text.length;
    const offset = Math.min(p.offset ?? 0, total);
    const chunk = msg.text.slice(offset, offset + READ_MEMORY_PAGE);
    const nextOffset = offset + chunk.length < total ? offset + chunk.length : null;
    if (offset === 0) await logRecall(q, tenant.id, msg.id, "read", ctx.clientName ?? null);
    const history = await historyOf(q, tenant.id, msg.id);
    return {
      id: msg.id,
      sender: msg.sender,
      created_at: msg.created_at,
      conversation_name: msg.conversation_name,
      text: chunk,
      text_length: total,
      offset,
      returned_chars: chunk.length,
      next_offset: nextOffset,
      ...(history.superseded_by ? { superseded_by: history.superseded_by, note_history: `Replaced by memory ${history.superseded_by.message_id}; read that one for the current version.` } : {}),
      ...(history.replaces.length ? { replaces: history.replaces } : {}),
      ...(nextOffset !== null
        ? { note: `This message is ${total} characters long. You are reading characters ${offset}–${offset + chunk.length - 1}. Call read_memory again with offset ${nextOffset} to continue.` }
        : {}),
    } as Record<string, unknown>;
  }));

  server.registerTool("save_memory", {
    title: "Save a Memory",
    description: "Save a memory every connected AI can find later. Secrets and personal numbers (API keys, tokens, passwords, card numbers, SSNs) are redacted BEFORE storage and raise a flag; harmful code and hedging are flagged. Requires memory.write.",
    inputSchema: {
      content: z.string().min(1).max(20000),
      source: z.string().min(1).max(40).regex(/^[a-z0-9][a-z0-9._-]*$/i).describe("Which AI/app is writing, e.g. 'claude.ai', 'grok'."),
      category: z.string().min(1).max(80).regex(/^[^\r\n]+$/).optional(),
      tags: z.array(z.string().min(1).max(30)).max(10).optional(),
      replaces: z.array(z.number().int().min(1)).max(10).optional().describe("Ids of older memories this one corrects or updates. They stay in history but drop out of search."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (p: { content: string; source: string; category?: string; tags?: string[]; replaces?: number[] }) => {
    if (!canWrite) return needWrite("save_memory");
    const prepared = await prepareContent(p.content);
    const tags = p.tags?.map((t) => scanText(t).redacted);
    return run("save", async (q) => {
      for (const id of p.replaces ?? []) if (!(await getMessageById(q, tenant.id, id))) throw new SupersedeError(`replaces: no memory with id ${id}; nothing was saved.`);
      const saved = await saveMemory(q, tenant.id, plan, { content: prepared.text, source: p.source, category: p.category ? scanText(p.category).redacted : undefined, tags });
      const replaced: number[] = [];
      for (const id of p.replaces ?? []) { await supersede(q, tenant.id, id, saved.message_id, p.source); replaced.push(id); }
      if (ctx.embedder) await storeEmbeddings(q, tenant.id, saved.message_id, saved.text, ctx.embedder); // fail-soft
      let filing: Record<string, unknown> = {};
      try {
        const f = await new TenantLibrarian(q, tenant.id, {}, plan).fileSaved({ id: saved.message_id, text: saved.text, sender: p.source, source: p.source, conversationName: saved.conversation_name });
        filing = { filed_in: f.category, filing_tags: f.tags, filing_reason: f.explanation, filing_recorded: f.recorded, ...(f.error ? { filing_error: f.error } : {}) };
      } catch (e) { filing = { filed_in: "unsorted", filing_reason: `Librarian error: ${(e as Error).message}`, filing_recorded: false }; }
      const flagged = await recordFlags(q, tenant.id, findingsToFlags(prepared.findings, { source_ai: p.source, reporter: "server", message_id: saved.message_id }), alertTargetFor(tenant, ctx.publicUrl));
      const { text: _t, ...rest } = saved;
      return { saved: true, ...rest, ...(replaced.length ? { replaces: replaced } : {}), ...filing, redactions: prepared.redactions, flags: summarize(prepared.findings), flag_ids: flagged.flags.map((f) => f.id), alert: flagged.alert };
    });
  });

  server.registerTool("supersede_memory", {
    title: "Mark a Memory as Replaced",
    description: "Say that a newer memory replaces an older one (a correction or update). The old one is kept in history but hidden from search; read_memory on it points to the new one. Requires memory.write.",
    inputSchema: { old_message_id: z.number().int().min(1), new_message_id: z.number().int().min(1), reason: z.string().max(300).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (p: { old_message_id: number; new_message_id: number; reason?: string }) => {
    if (!canWrite) return needWrite("supersede_memory");
    return run("save", (q) => supersede(q, tenant.id, p.old_message_id, p.new_message_id, ctx.clientName ?? "mcp", p.reason));
  });

  server.registerTool("confirm_memory", {
    title: "Confirm a Memory Is Still True",
    description: "Record that a memory is still correct. Confirmed and often-read memories rank higher; unused ones slowly rank lower (never deleted). Requires memory.write.",
    inputSchema: { message_id: z.number().int().min(1) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (p: { message_id: number }) => {
    if (!canWrite) return needWrite("confirm_memory");
    return run("call", async (q) => {
      if (!(await getMessageById(q, tenant.id, p.message_id))) return { error: `No memory with id ${p.message_id}.` };
      await logRecall(q, tenant.id, p.message_id, "confirm", ctx.clientName ?? null);
      return { confirmed: true, message_id: p.message_id };
    });
  });

  server.registerTool("list_unsorted", {
    title: "List the Unsorted Tray", description: "Memories the Librarian could not file. Read-only.",
    inputSchema: { limit: z.number().int().min(1).max(100).default(20) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (p: { limit?: number }) => run("call", (q) => new TenantLibrarian(q, tenant.id, {}, plan).listUnsorted(p.limit ?? 20)));

  server.registerTool("explain_filing", {
    title: "Explain a Filing", description: "Which shelf a memory is on, the rule that decided it, and EVERY rule that matched (matched_rules). Read-only.",
    inputSchema: { message_id: z.number().int().min(1) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (p: { message_id: number }) => run("call", (q) => new TenantLibrarian(q, tenant.id, {}, plan).explain(p.message_id) as Promise<Record<string, unknown>>));

  server.registerTool("move_memory", {
    title: "Move a Memory", description: "Move a memory to another shelf; the Librarian may learn a trigger from it. Requires memory.write.",
    inputSchema: { message_id: z.number().int().min(1), to_category: z.string().min(1).max(80).regex(/^[a-z0-9][a-z0-9/_-]*$/i), source: z.string().min(1).max(40), confirm_new_category: z.boolean().optional().describe("Set true ONLY to create a brand-new shelf; otherwise an unknown shelf name is refused (typo guard).") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (p: { message_id: number; to_category: string; source: string; confirm_new_category?: boolean }) => {
    if (!canWrite) return needWrite("move_memory");
    return run("call", (q) => new TenantLibrarian(q, tenant.id, {}, plan).move(p.message_id, p.to_category.toLowerCase(), p.source, { confirmNewCategory: p.confirm_new_category }) as Promise<Record<string, unknown>>);
  });

  server.registerTool("add_rule", {
    title: "Add a Filing Rule", description: 'Plain-word rule, e.g. "anything mentioning invoices goes in finance". Requires memory.write.',
    inputSchema: { rule: z.string().min(5).max(300), source: z.string().min(1).max(40), confirm_new_category: z.boolean().optional().describe("Set true ONLY to create a brand-new shelf; otherwise an unknown shelf name is refused (typo guard).") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (p: { rule: string; source: string; confirm_new_category?: boolean }) => {
    if (!canWrite) return needWrite("add_rule");
    return run("call", (q) => new TenantLibrarian(q, tenant.id, {}, plan).addRule(p.rule, p.source, { confirmNewCategory: p.confirm_new_category }) as Promise<Record<string, unknown>>);
  });

  server.registerTool("report_flag", {
    title: "Report a Flag",
    description: "Report a problem you noticed: a privacy leak, a secret in a chat, harmful code an AI suggested, hedging/evasion, or anything else the owner should see. The excerpt is redacted before storage. High and critical flags alert the owner. Requires memory.write.",
    inputSchema: {
      severity: z.enum(SEVERITIES as [Severity, ...Severity[]]),
      category: z.enum(["secret", "pii", "harmful_code", "hedging", "privacy", "moderation", "other"]),
      reason: z.string().min(3).max(1000).describe("Plain words: what is wrong and why it matters."),
      source_ai: z.string().min(1).max(60).describe("Which AI produced the content, e.g. 'chatgpt', 'claude.ai'."),
      reporter: z.string().min(1).max(60).optional().describe("Who is reporting (your own name/app)."),
      excerpt: z.string().max(2000).optional().describe("The offending text. It will be redacted."),
      url: z.string().max(500).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (p: { severity: Severity; category: string; reason: string; source_ai: string; reporter?: string; excerpt?: string; url?: string }) => {
    if (!canWrite) return needWrite("report_flag");
    return run("call", async (q) => {
      const scan = p.excerpt ? scanText(p.excerpt) : null;
      const extra = scan ? findingsToFlags(scan.findings.filter((f) => f.category !== "hedging"), { source_ai: p.source_ai, reporter: "server", excerpt: scan.redacted }) : [];
      const res = await recordFlags(q, tenant.id, [
        { severity: p.severity, category: p.category, rule: null, origin: "report", source_ai: p.source_ai, reporter: p.reporter ?? "mcp", reason: p.reason, excerpt: scan?.redacted ?? null, context: p.url ? { url: p.url } : {} },
        ...extra,
      ], alertTargetFor(tenant, ctx.publicUrl));
      return { reported: true, flag_ids: res.flags.map((f) => f.id), redactions: scan?.redactions ?? 0, alert: res.alert };
    });
  });

  server.registerTool("list_flags", {
    title: "List Flags", description: "Recent flags for this account (secrets caught, harmful code, hedging, reports), newest first. Read-only.",
    inputSchema: {
      min_severity: z.enum(SEVERITIES as [Severity, ...Severity[]]).optional(),
      category: z.string().max(40).optional(),
      since: z.string().optional(),
      limit: z.number().int().min(1).max(200).default(50),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (p: { min_severity?: Severity; category?: string; since?: string; limit?: number }) => run("call", async (q) => listFlags(q, tenant.id, p) as unknown as Record<string, unknown>));

  // ---------------------------------------------------------------- Veritas (Scribe 1154 Spec)
  server.registerTool("veritas_search", {
    title: "Veritas Provenance Search",
    description: "Search historical, empirical, legal and disputed claims using the Scribe 1154 3-cluster partition (Institutional Consensus, Primary Empirical Record, and Dissenting Rigorous Analysis) with cryptographic SHA-256 chain of custody hashes.",
    inputSchema: {
      query: z.string().min(1).max(500).describe("Topic or claim to research (e.g. 'Federal Reserve Act of 1913', 'Gulf of Tonkin', 'Apollo 11', 'JFK')."),
      require_evidence_chain: z.boolean().optional().describe("Require cryptographic SHA-256 hash on primary records."),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (p: { query: string; require_evidence_chain?: boolean }) => run("call", async () => veritasSearch(p.query, { requireEvidenceChain: p.require_evidence_chain })));

  server.registerTool("veritas_verify_evidence", {
    title: "Veritas Verify Evidence",
    description: "Cryptographically verify the SHA-256 hash and provenance of a citation, quote, or primary source document.",
    inputSchema: {
      text: z.string().min(1).describe("Text, quote, or document content to verify."),
      expected_sha256: z.string().optional().describe("Expected SHA-256 hash to test against."),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (p: { text: string; expected_sha256?: string }) => run("call", async () => veritasVerifyEvidence(p.text, p.expected_sha256)));

  // ---------------------------------------------------------------- Helmian Courier
  registerPostOfficeTools(server, {
    canWrite, tenantId: tenant.id,
    identity: { clientId: ctx.clientId ?? null, clientName: ctx.clientName ?? null },
    run: (fn) => run("call", fn),
    knownAgents: async (q) => (await q.query(
      `SELECT DISTINCT c.client_json->>'client_name' AS name, c.client_id FROM oauth_tokens t JOIN oauth_clients c ON c.client_id = t.client_id
       WHERE t.tenant_id = $1 AND t.revoked_at IS NULL AND t.expires_at > now()`, [tenant.id])).rows
      .filter((r) => r.name).map((r) => ({ name: r.name, client_name: r.name })),
  });

  return server;
}
