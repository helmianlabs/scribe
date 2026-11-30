/**
 * SaaS mode (MEMORY_MODE=saas): accounts with magic-link sign-in, one tenant per account,
 * per-tenant MCP URL, OAuth consent by the signed-in account, plans + limits, Stripe
 * (test mode), export / delete-all, and the Flags API.
 */
import express, { type Request, type Response, type NextFunction } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type Stripe from "stripe";
import type { Db } from "./db.js";
import type { SaasConfig } from "./config.js";
import { makeMailer, type Mailer } from "./mailer.js";
import { Accounts, safeReturnTo, type Tenant, type User } from "./accounts.js";
import { SaasOAuth, SCOPES } from "./oauth.js";
import { Billing, BillingError, parseSeats, type BillingProvider } from "./billing.js";
import { PaddleBilling, type PaddleFetch } from "./paddle.js";
import { ApiKeys, type ApiKeyAuth } from "./apikeys.js";
import { planFor, LimitError, PLANS, TEAM_MAX_SEATS, type PlanId } from "./plans.js";
import { buildTenantMcpServer, alertTargetFor } from "./mcp.js";
import type { RerankHook } from "./recall.js";
import { embedderFromEnv, type Embedder } from "./embeddings.js";
import { countCall, usage, exportAll, deleteAll, secondsToUtcMidnight } from "./memory.js";
import { importHistory, ImportError, MAX_ZIP_BYTES } from "./importer.js";
import { courierMailboxStatus, unreadSummary, PostOfficeError } from "../courier/store.js";
import { MAILBOXES, canonicalMailbox } from "../courier/mailboxes.js";
import { listFlags } from "../flags/store.js";
import { recordFlags, findingsToFlags } from "../flags/service.js";
import { scanText, SEVERITIES, type Severity } from "../flags/scanner.js";
import { signInPage, verifyPage, messagePage, consentPage, dashboardPage, mockBillingPage, gettingStartedPage, paddlePayPage, PADDLE_PAY_JS, PADDLE_PAY_CSP, DASHBOARD_JS, THEME_JS, tryPage, tryReadyPage, installCommands, homePage, pricingPage, termsPage, privacyPage, refundsPage } from "./pages.js";

const COOKIE = "smm_session";

export interface SaasDeps { db: Db; cfg: SaasConfig; mailer?: Mailer; stripe?: Stripe; paddleFetch?: PaddleFetch; /** Optional search rerank hook (e.g. embeddings); none by default. */ rerank?: RerankHook; /** Meaning-based search; default from SCRIBE_EMBEDDINGS (off unless "local"). */ embedder?: Embedder; }

function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** Tiny fixed-window limiter (per process) for unauthenticated endpoints. */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip || "?";
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) { res.status(429).json({ error: "Too many requests. Try again later." }); return; }
    if (hits.size > 10000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    next();
  };
}

export function createSaasApp(deps: SaasDeps) {
  const embedder = deps.embedder ?? embedderFromEnv();
  const { db, cfg } = deps;
  const mailer = deps.mailer ?? makeMailer(cfg);
  const accounts = new Accounts(db, cfg, mailer);
  const oauth = new SaasOAuth(db, cfg.publicUrl);
  const billing = new Billing(db, cfg, accounts, deps.stripe);
  const paddle = new PaddleBilling(db, cfg, accounts, deps.paddleFetch);
  /** The provider checkout, the portal and seat changes go through (PAYMENT_PROVIDER). */
  const payments: BillingProvider = cfg.paymentProvider === "paddle" ? paddle : billing;
  const keys = new ApiKeys(db);
  const origin = new URL(cfg.publicUrl).origin;
  const genericResource = new URL(`${cfg.publicUrl}/mcp`);
  const mcpUrlFor = (t: Tenant) => `${cfg.publicUrl}/t/${t.slug}/mcp`;
  const planOf = (t: Tenant) => planFor(t.plan, cfg.limitsOverride as never, t.seats);

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((_req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'",
    });
    next();
  });

  // ---------------------------------------------------------------- Stripe webhook (raw body, before JSON parsing)
  app.post("/webhooks/stripe", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
    try {
      const out = await billing.handleWebhook(req.body as Buffer, req.header("stripe-signature") ?? undefined);
      res.status(out.status).json(out.body);
    } catch (e) {
      console.error("stripe webhook error:", (e as Error).message);
      res.status(500).json({ error: "Webhook processing failed." });
    }
  });

  // ---------------------------------------------------------------- Paddle webhook (raw body, before JSON parsing)
  app.post("/webhooks/paddle", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
    try {
      const out = await paddle.handleWebhook(req.body as Buffer, req.header("paddle-signature") ?? undefined);
      res.status(out.status).json(out.body);
    } catch (e) {
      console.error("paddle webhook error:", (e as Error).message);
      res.status(500).json({ error: "Webhook processing failed." });
    }
  });

  // ---------------------------------------------------------------- helpers
  const setSession = (res: Response, token: string) =>
    res.append("Set-Cookie", `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${cfg.sessionTtlDays * 86400}${cfg.cookieSecure ? "; Secure" : ""}`);
  const clearSession = (res: Response) => res.append("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cfg.cookieSecure ? "; Secure" : ""}`);
  const sessionUser = (req: Request) => accounts.userForSession(cookies(req)[COOKIE]);
  // CSRF for cookie-backed POSTs only. GET pages never require Origin.
  // Allow the configured public origin and the public host, so a typo in
  // PUBLIC_URL cannot lock out scribemem.helmian.cloud form posts.
  // Chrome sends Origin: null on same-origin form POSTs when the site's
  // Referrer-Policy is no-referrer; Sec-Fetch-Site is browser-controlled
  // and still reports same-origin. Cross-site POSTs with Origin: null stay refused.
  const allowedOrigins = new Set([origin, "https://scribemem.helmian.cloud"]);
  const sameOrigin = (req: Request) => {
    const o = req.header("origin");
    if (!o) return true;
    if (allowedOrigins.has(o)) return true;
    return o === "null" && req.header("sec-fetch-site") === "same-origin";
  };
  const html = (res: Response, status: number, body: string) => res.status(status).set("Content-Type", "text/html; charset=utf-8").send(body);
  const refuseBadOrigin = (req: Request, res: Response) => {
    const accept = req.header("accept") || "";
    if (accept.includes("text/html")) {
      html(res, 403, messagePage("This request could not be checked", "Open this page directly on scribemem.helmian.cloud and try again."));
      return;
    }
    res.status(403).json({ error: "Bad origin." });
  };
  const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
    fn(req, res).catch((e) => {
      if (e instanceof LimitError && e.kind === "calls") { res.set("Retry-After", String(secondsToUtcMidnight())).status(429).json({ error: e.message, limit: e.kind }); return; }
      if (e instanceof LimitError) { res.status(402).json({ error: e.message, limit: e.kind }); return; }
      if (e instanceof BillingError) { res.status(e.status).json({ error: e.message }); return; }
      console.error("request error:", (e as Error).message);
      if (!res.headersSent) res.status(500).json({ error: "Something went wrong." });
    });
  };

  // ---------------------------------------------------------------- public pages + sign-in
  app.get("/", (req, res) => {
    const accept = String(req.headers.accept || "");
    const wantsJson = accept.includes("application/json") && !accept.includes("text/html");
    if (wantsJson) {
      res.json({ name: "scribe-memory", product: "Scribe Memory", mode: "saas", status: "ok", try: `${cfg.publicUrl}/try`, sign_in: `${cfg.publicUrl}/login`, pricing: `${cfg.publicUrl}/pricing` });
      return;
    }
    html(res, 200, homePage());
  });
  app.get("/healthz", (_req, res) => res.status(200).send("ok"));
  app.get("/pricing", (_req, res) => html(res, 200, pricingPage()));
  app.get("/terms", (_req, res) => html(res, 200, termsPage()));
  app.get("/privacy", (_req, res) => html(res, 200, privacyPage()));
  app.get("/refunds", (_req, res) => html(res, 200, refundsPage()));
  app.get("/try", (_req, res) => html(res, 200, tryPage()));
  app.post("/try", limiter(10, 60 * 60 * 1000), express.urlencoded({ extended: false }), express.json(), wrap(async (req, res) => {
    if (!sameOrigin(req)) { refuseBadOrigin(req, res); return; }
    const guest = await accounts.createGuest();
    const mcpUrl = mcpUrlFor(guest.tenant);
    const tokens = await oauth.mintFirstParty(guest.tenant.id, guest.user.id, mcpUrl);
    setSession(res, guest.sessionToken);
    const install = installCommands(mcpUrl, tokens.access_token);
    const wantsJson = (req.header("accept") || "").includes("json") || (req.header("content-type") || "").includes("json");
    if (wantsJson) {
      res.status(201).json({
        mcp_url: mcpUrl,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_in: tokens.expires_in,
        token_type: "Bearer",
        dashboard: `${cfg.publicUrl}/dashboard`,
        install,
      });
      return;
    }
    html(res, 201, tryReadyPage({ mcpUrl, token: tokens.access_token!, expiresIn: tokens.expires_in ?? 0, install }));
  }));
  app.get("/login", (req, res) => html(res, 200, signInPage({ returnTo: safeReturnTo(req.query.return_to), emailSignIn: cfg.mail.provider !== "off" })));
  app.post("/auth/start", limiter(20, 60 * 60 * 1000), express.urlencoded({ extended: false }), express.json(), wrap(async (req, res) => {
    if (!sameOrigin(req)) { refuseBadOrigin(req, res); return; }
    if (cfg.mail.provider === "off") {
      const msg = "Email sign-in is not enabled yet. Try without an account at /try.";
      const wantsJson = (req.header("content-type") || "").includes("json") || (req.header("accept") || "").includes("json");
      if (wantsJson) { res.status(503).json({ error: msg, try: "/try" }); return; }
      html(res, 503, signInPage({ returnTo: safeReturnTo(req.body?.return_to), error: msg, emailSignIn: false }));
      return;
    }
    const email = String(req.body?.email || "");
    const returnTo = safeReturnTo(req.body?.return_to);
    const r = await accounts.startMagicLink(email, returnTo);
    const wantsJson = (req.header("content-type") || "").includes("json");
    if (wantsJson) { res.status(r.ok ? 200 : 400).json(r.ok ? { sent: true } : { error: r.error }); return; }
    html(res, r.ok ? 200 : 400, r.ok ? signInPage({ sent: email.trim().toLowerCase() }) : signInPage({ returnTo, error: r.error }));
  }));
  app.get("/auth/verify", (req, res) => html(res, 200, verifyPage(String(req.query.token || ""))));
  app.post("/auth/verify", limiter(60, 60 * 60 * 1000), express.urlencoded({ extended: false }), wrap(async (req, res) => {
    if (!sameOrigin(req)) { res.status(403).send("Bad origin."); return; }
    const out = await accounts.consumeMagicLink(String(req.body?.token || ""));
    if (!out) { html(res, 400, messagePage("Link expired", "That sign-in link has expired or was already used. Request a new one.")); return; }
    setSession(res, out.sessionToken);
    res.redirect(303, out.returnTo || "/dashboard");
  }));
  app.get("/logout", wrap(async (req, res) => { await accounts.endSession(cookies(req)[COOKIE]); clearSession(res); res.redirect(303, "/login"); }));
  app.get("/dashboard", (_req, res) => html(res, 200, dashboardPage()));
  app.get("/getting-started", (_req, res) => html(res, 200, gettingStartedPage()));
  app.get("/static/dashboard.js", (_req, res) => res.set("Content-Type", "text/javascript; charset=utf-8").send(DASHBOARD_JS));
  app.get("/billing/mock", (_req, res) => html(res, 200, mockBillingPage()));
  // Paddle's checkout payment links point here (the account's default payment link). The page loads Paddle.js, which opens
  // the checkout for the ?_ptxn transaction. It is the only page allowed to load script and frames from paddle.com.
  app.get("/billing/pay", (req, res) => {
    if (cfg.paymentProvider !== "paddle" || !cfg.paddle.clientToken) { html(res, 404, messagePage("Checkout is not available", "This server is not set up for checkout. Go back to your dashboard.")); return; }
    res.set("Content-Security-Policy", PADDLE_PAY_CSP);
    const plan = String(req.query.plan || "");
    const priceId = plan === "personal" ? cfg.paddle.prices.personal
                  : plan === "team" ? cfg.paddle.prices.team
                  : undefined;
    html(res, 200, paddlePayPage({
      token: cfg.paddle.clientToken,
      environment: cfg.paddle.clientToken.startsWith("live_") ? "production" : "sandbox",
      priceId: priceId || undefined,
    }));
  });
  app.get("/static/paddle-pay.js", (_req, res) => res.set("Content-Type", "text/javascript; charset=utf-8").send(PADDLE_PAY_JS));
  app.get("/static/theme.js", (_req, res) => res.set("Content-Type", "text/javascript; charset=utf-8").send(THEME_JS));

  // ---------------------------------------------------------------- OAuth (AS) + consent by signed-in account
  // Custom discovery documents (registered BEFORE the SDK router below so
  // Express matches these first — the same strict-document approach the
  // self-host surface uses in single.ts). The SDK router builds its metadata
  // from URL objects, whose .href for an origin always ends in "/", and omits
  // jwks_uri and the iss advertisement; strict validators (Google's Gemini
  // app checker rejected exactly those documents on the box) canonicalize the
  // issuer WITHOUT the slash. Here every value is a string built from
  // cfg.publicUrl, which config.ts guarantees is the exact slash-less origin —
  // so the documents, the `iss` the OAuth provider puts on authorize
  // redirects (oauth.ts), and the WWW-Authenticate pointers all agree.
  // Access tokens are opaque (validated against the server-side store), so
  // the JWKS is empty; the field exists because OIDC-bred validators
  // require it.
  const AS_METADATA = {
    issuer: cfg.publicUrl,
    authorization_endpoint: `${cfg.publicUrl}/authorize`,
    token_endpoint: `${cfg.publicUrl}/token`,
    registration_endpoint: `${cfg.publicUrl}/register`,
    revocation_endpoint: `${cfg.publicUrl}/revoke`,
    jwks_uri: `${cfg.publicUrl}/.well-known/jwks.json`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
    revocation_endpoint_auth_methods_supported: ["client_secret_post"],
    scopes_supported: SCOPES,
    authorization_response_iss_parameter_supported: true,
  };
  app.get(["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/"], (_req, res) => {
    res.status(200).json(AS_METADATA);
  });
  app.get("/.well-known/openid-configuration", (_req, res) => {
    res.status(200).json(AS_METADATA);
  });
  app.get("/.well-known/jwks.json", (_req, res) => {
    res.status(200).json({ keys: [] });
  });
  const PR_METADATA = {
    resource: `${cfg.publicUrl}/mcp`,
    authorization_servers: [cfg.publicUrl],
    scopes_supported: SCOPES,
    resource_name: "Helmian Scribe",
    bearer_methods_supported: ["header"],
  };
  app.get(
    [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource/mcp/",
    ],
    (_req, res) => {
      res.status(200).json(PR_METADATA);
    }
  );

  app.use(mcpAuthRouter({
    provider: oauth,
    issuerUrl: new URL(cfg.publicUrl),
    baseUrl: new URL(cfg.publicUrl),
    resourceServerUrl: genericResource,
    resourceName: "Helmian Scribe",
    scopesSupported: SCOPES,
  }));
  app.get(/^\/\.well-known\/oauth-protected-resource\/t\/([a-z0-9]{4,40})\/mcp$/, wrap(async (req, res) => {
    const slug = (req.params as unknown as string[])[0];
    const t = await accounts.tenantBySlug(slug);
    if (!t) { res.status(404).json({ error: "not_found" }); return; }
    res.json({ resource: mcpUrlFor(t), authorization_servers: [cfg.publicUrl], scopes_supported: SCOPES, bearer_methods_supported: ["header"], resource_name: "Helmian Scribe" });
  }));

  async function renderConsent(req: Request, res: Response, pendingId: string, error?: string) {
    const p = await oauth.getPending(pendingId);
    if (!p) { html(res, 400, messagePage("Request expired", "This connection request expired. Start again from your AI app.")); return; }
    const user = await sessionUser(req);
    if (!user) { html(res, 200, signInPage({ returnTo: `/consent?pending=${encodeURIComponent(pendingId)}` })); return; }
    const ms = await accounts.memberships(user.id);
    let fixed: Tenant | null = null;
    if (p.tenant_slug) {
      fixed = ms.find((m) => m.tenant.slug === p.tenant_slug)?.tenant ?? null;
      if (!fixed) { html(res, 403, messagePage("Not your memory", `You're signed in as ${user.email}, which doesn't have access to this memory address. Sign out and use the right account.`)); return; }
    }
    html(res, error ? 400 : 200, consentPage({ pendingId, clientName: await oauth.clientName(p.client_id), email: user.email, tenants: ms.map((m) => m.tenant), fixedTenant: fixed, scopes: p.scopes, error }));
  }
  app.get("/consent", wrap(async (req, res) => renderConsent(req, res, String(req.query.pending || ""))));
  app.post("/consent", express.urlencoded({ extended: false }), wrap(async (req, res) => {
    if (!sameOrigin(req)) { res.status(403).send("Bad origin."); return; }
    const pendingId = String(req.body?.pending_id || "");
    if (req.body?.action === "deny") { const u = await oauth.deny(pendingId); if (u) res.redirect(302, u); else html(res, 400, messagePage("Request expired", "Start again from your AI app.")); return; }
    const user = await sessionUser(req);
    if (!user) { html(res, 401, signInPage({ returnTo: `/consent?pending=${encodeURIComponent(pendingId)}` })); return; }
    const p = await oauth.getPending(pendingId);
    if (!p) { html(res, 400, messagePage("Request expired", "Start again from your AI app.")); return; }
    const m = await accounts.membership(user.id, String(req.body?.tenant_id || ""));
    if (!m || (p.tenant_slug && m.tenant.slug !== p.tenant_slug)) { await renderConsent(req, res, pendingId, "Pick a memory this account belongs to."); return; }
    const url = await oauth.approve(pendingId, m.tenant.id, user.id);
    if (!url) { html(res, 400, messagePage("Request expired", "Start again from your AI app.")); return; }
    res.redirect(302, url);
  }));

  // ---------------------------------------------------------------- MCP endpoints
  async function mcpAuth(req: Request, res: Response, slug: string | null): Promise<{ auth: AuthInfo; tenant: Tenant } | null> {
    const resourceUrl = slug ? `${cfg.publicUrl}/t/${slug}/mcp` : genericResource.toString();
    const meta = slug ? `${cfg.publicUrl}/.well-known/oauth-protected-resource/t/${slug}/mcp` : `${cfg.publicUrl}/.well-known/oauth-protected-resource/mcp`;
    const deny = (status: number, err: string, desc: string) => {
      res.set("WWW-Authenticate", `Bearer error="${err}", error_description="${desc}", resource_metadata="${meta}"`);
      res.status(status).json({ error: err, error_description: desc });
      return null;
    };
    const h = req.header("authorization") || "";
    const m = h.match(/^Bearer\s+(\S+)$/i);
    if (!m) return deny(401, "invalid_token", "Missing bearer token");
    let auth: AuthInfo;
    try { auth = await oauth.verifyAccessToken(m[1]); } catch { return deny(401, "invalid_token", "Invalid or expired token"); }
    const tenantId = String(auth.extra?.tenantId || "");
    const tenant = await accounts.tenantById(tenantId);
    if (!tenant) return deny(401, "invalid_token", "Account no longer exists");
    if (slug && tenant.slug !== slug) return deny(403, "insufficient_scope", "This token belongs to a different memory");
    if (auth.resource && slug && auth.resource.toString() !== resourceUrl) return deny(403, "insufficient_scope", "Token was issued for a different resource");
    return { auth, tenant };
  }

  const handleMcp = (slugOf: (req: Request) => string | null) => wrap(async (req, res) => {
    const ok = await mcpAuth(req, res, slugOf(req));
    if (!ok) return;
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = buildTenantMcpServer({ db, tenant: ok.tenant, scopes: ok.auth.scopes, publicUrl: cfg.publicUrl, limitsOverride: cfg.limitsOverride as never, clientId: ok.auth.clientId, clientName: await oauth.clientName(ok.auth.clientId), rerank: deps.rerank, embedder });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    // Capability log (ported from the self-host build): on an initialize
    // request, log the client's declared capabilities — structure only, no
    // tokens, no user data. Fully guarded; logging must never break a call.
    try {
      const body = req.body as { method?: unknown } | Array<{ method?: unknown }> | undefined;
      const isInitialize = Array.isArray(body) ? body.some((m) => m?.method === "initialize") : body?.method === "initialize";
      if (isInitialize) {
        const caps = server.server.getClientCapabilities();
        const client = server.server.getClientVersion();
        const rec = (caps ?? {}) as Record<string, unknown>;
        const known = ["sampling", "elicitation", "roots", "logging", "prompts", "resources", "tools"];
        const presence = known.map((k) => `${k}=${rec[k] !== undefined}`).join(" ");
        const experimental = caps?.experimental ? Object.keys(caps.experimental).join(",") : "";
        console.log(`[mcp] initialize client=${client?.name ?? "unknown"} version=${client?.version ?? "unknown"} capabilities: ${presence} experimental=[${experimental}]`);
      }
    } catch { /* logging only — swallow */ }
  });
  const tenantSlug = (req: Request) => String(req.params.slug || "");
  app.post("/t/:slug/mcp", express.json({ limit: "1mb" }), handleMcp(tenantSlug));
  app.post("/mcp", express.json({ limit: "1mb" }), handleMcp(() => null));
  for (const path of ["/t/:slug/mcp", "/mcp"]) {
    app.get(path, wrap(async (req, res) => { if (await mcpAuth(req, res, req.params.slug ? String(req.params.slug) : null)) res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Use POST for MCP requests." }, id: null }); }));
    app.delete(path, (_req, res) => res.status(405).end());
  }

  // ---------------------------------------------------------------- Mailbox status (SaaS, tenant-scoped)
  // The SaaS counterpart of the self-host doorbell feed. Unlike self-host mode,
  // there is no shared status token and no tenant input: an MCP OAuth token
  // (memory.read) or a service API key (mailbox.read) is verified first, and
  // the tenant bound to that credential is the only tenant queried.
  async function mailboxTenant(req: Request, res: Response): Promise<Tenant | null> {
    const deny = (status: number, error: string, description: string) => {
      res.set("WWW-Authenticate", `Bearer error="${error}", error_description="${description}"`);
      res.status(status).json({ error, error_description: description });
      return null;
    };
    const m = (req.header("authorization") || "").match(/^Bearer\s+(\S+)$/i);
    if (!m) return deny(401, "invalid_token", "Missing bearer token");
    const token = m[1];
    if (token.startsWith("smk_")) {
      const key = await keys.verify(token);
      if (!key || !key.scopes.includes("mailbox.read")) return deny(401, "invalid_token", "Invalid API key or missing mailbox.read scope");
      const tenant = await accounts.tenantById(key.tenantId);
      return tenant ?? deny(401, "invalid_token", "Account no longer exists");
    }
    let auth: AuthInfo;
    try { auth = await oauth.verifyAccessToken(token); } catch { return deny(401, "invalid_token", "Invalid or expired token"); }
    if (!auth.scopes.includes("memory.read")) return deny(403, "insufficient_scope", "Mailbox status requires the memory.read scope");
    const tenant = await accounts.tenantById(String(auth.extra?.tenantId || ""));
    return tenant ?? deny(401, "invalid_token", "Account no longer exists");
  }

  app.get("/mailbox-status", wrap(async (req, res) => {
    const tenant = await mailboxTenant(req, res);
    if (!tenant) return;
    const mailboxes = await db.tenant(tenant.id, (q) => courierMailboxStatus(q, tenant.id));
    res.json({ generated_at: new Date().toISOString(), mailboxes });
  }));

  // Door-knock poll for one mailbox (Guard extension, every 60-120 s). No bodies.
  app.get("/mailbox/unread", wrap(async (req, res) => {
    const tenant = await mailboxTenant(req, res);
    if (!tenant) return;
    const agent = String(req.query.agent ?? "");
    const since = Number(req.query.since_id ?? 0);
    try {
      res.set("Cache-Control", "no-store");
      const legacy = req.query.include_legacy === "1";
      const out = await db.tenant(tenant.id, async (q) => {
        const o: Record<string, unknown> = await unreadSummary(q, tenant.id, agent, Number.isFinite(since) ? since : 0);
        if (legacy) {
          const name = canonicalMailbox(String(o.agent));
          const tags = [`for-${name}`, ...(MAILBOXES.find((m) => m.name === name)?.aliases ?? []).map((a) => `for-${a}`)];
          const r = await q.query(
            `SELECT count(*)::int AS n, max(id) AS newest FROM messages
             WHERE tenant_id = $1 AND created_at >= now() - interval '14 days' AND text ILIKE ANY($2::text[])`, [tenant.id, tags.map((t) => `%${t}%`)]);
          o.legacy = { tags, recent_count: Number(r.rows[0].n), newest_id: r.rows[0].newest == null ? null : Number(r.rows[0].newest), window_days: 14, note: "Legacy letters have no read state; counts are by recency." };
        }
        return o;
      });
      res.json({ generated_at: new Date().toISOString(), poll_after_seconds: 60, ...out });
    } catch (e) {
      if (e instanceof PostOfficeError) { res.status(400).json({ error: "bad_request", error_description: e.message }); return; }
      if ((e as { code?: string }).code === "42P01") { res.status(503).json({ error: "courier_not_installed" }); return; }
      throw e;
    }
  }));

  // ---------------------------------------------------------------- JSON API (session cookie, or API key for /api/flags*)
  interface Caller { user: User | null; key: ApiKeyAuth | null; tenant: Tenant; role: string; }
  async function caller(req: Request, res: Response, opts: { allowKeyScope?: "flags.read" | "flags.write"; ownerOnly?: boolean } = {}): Promise<Caller | null> {
    const bearer = (req.header("authorization") || "").match(/^Bearer\s+(smk_\S+)$/)?.[1];
    if (bearer) {
      const k = opts.allowKeyScope ? await keys.verify(bearer) : null;
      if (!k || !k.scopes.includes(opts.allowKeyScope!)) { res.status(401).json({ error: "Invalid API key or missing scope." }); return null; }
      const t = await accounts.tenantById(k.tenantId);
      if (!t) { res.status(401).json({ error: "Account no longer exists." }); return null; }
      return { user: null, key: k, tenant: t, role: "service" };
    }
    const user = await sessionUser(req);
    if (!user) { res.status(401).json({ error: "Sign in first." }); return null; }
    if (req.method !== "GET" && (!sameOrigin(req) || !req.header("x-requested-with"))) { res.status(403).json({ error: "Cross-site request refused." }); return null; }
    const ms = await accounts.memberships(user.id);
    const want = req.header("x-tenant-id");
    const m = want ? ms.find((x) => x.tenant.id === want) : ms[0];
    if (!m) { res.status(403).json({ error: "No access to that memory." }); return null; }
    if (opts.ownerOnly && m.role !== "owner" && m.role !== "admin") { res.status(403).json({ error: "Only the owner can do that." }); return null; }
    return { user, key: null, tenant: m.tenant, role: m.role };
  }

  const api = express.Router();
  api.use(express.json({ limit: "256kb" }));

  api.get("/me", wrap(async (req, res) => {
    const c = await caller(req, res); if (!c) return;
    const plan = planOf(c.tenant);
    const u = await db.tenant(c.tenant.id, (q) => usage(q, c.tenant.id));
    const { stripe_customer_id: _a, stripe_subscription_id: _b, paddle_customer_id: _c, paddle_subscription_id: _d, paddle_event_at: _e, ...tenant } = c.tenant;
    res.json({ user: c.user, tenant, role: c.role, plan, plans: PLANS, usage: u, mcp_url: mcpUrlFor(c.tenant), billing_mode: payments.mode, payment_provider: payments.name, max_seats: TEAM_MAX_SEATS });
  }));

  api.post("/billing/checkout", wrap(async (req, res) => {
    const c = await caller(req, res, { ownerOnly: true }); if (!c) return;
    const plan = String(req.body?.plan || "") as PlanId;
    const interval = req.body?.interval === "year" ? "year" : "month";
    res.json(await payments.checkout(c.tenant, plan, c.user!.email, interval, parseSeats(plan, req.body?.seats)));
  }));
  api.post("/billing/seats", wrap(async (req, res) => {
    const c = await caller(req, res, { ownerOnly: true }); if (!c) return;
    res.json(await payments.setSeats(c.tenant, parseSeats("team", req.body?.seats)));
  }));
  api.post("/billing/portal", wrap(async (req, res) => {
    const c = await caller(req, res, { ownerOnly: true }); if (!c) return;
    res.json(await payments.portal(c.tenant));
  }));

  api.get("/export", wrap(async (req, res) => {
    const c = await caller(req, res); if (!c) return;
    const data = await db.tenant(c.tenant.id, (q) => exportAll(q, c.tenant.id));
    res.set("Content-Disposition", `attachment; filename="helmian-scribe-export-${c.tenant.slug}-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json(data);
  }));
  api.post("/delete-all", wrap(async (req, res) => {
    const c = await caller(req, res, { ownerOnly: true }); if (!c) return;
    if (req.body?.confirm !== "DELETE") { res.status(400).json({ error: 'Send {"confirm":"DELETE"} to delete every memory.' }); return; }
    const deleted = await db.tenant(c.tenant.id, (q) => deleteAll(q, c.tenant.id));
    if (req.body?.revoke_connections) await oauth.revokeTenant(c.tenant.id);
    res.json({ deleted });
  }));

  api.post("/alerts", wrap(async (req, res) => {
    const c = await caller(req, res, { ownerOnly: true }); if (!c) return;
    try { await accounts.updateAlerts(c.tenant.id, req.body ?? {}); } catch (e) { res.status(400).json({ error: (e as Error).message }); return; }
    res.json({ saved: true });
  }));
  api.post("/librarian/preset", wrap(async (req, res) => {
    const c = await caller(req, res, { ownerOnly: true }); if (!c) return;
    try { await accounts.setPreset(c.tenant.id, String(req.body?.preset || ""), c.user!.email); } catch (e) { res.status(400).json({ error: (e as Error).message }); return; }
    res.json({ saved: true });
  }));

  api.get("/keys", wrap(async (req, res) => { const c = await caller(req, res); if (!c) return; res.json({ keys: await keys.list(c.tenant.id) }); }));
  api.post("/keys", wrap(async (req, res) => {
    const c = await caller(req, res, { ownerOnly: true }); if (!c) return;
    const k = await keys.create(c.tenant.id, planOf(c.tenant), String(req.body?.name || ""), Array.isArray(req.body?.scopes) ? req.body.scopes : [], c.user!.email);
    res.status(201).json(k);
  }));
  api.delete("/keys/:id", wrap(async (req, res) => {
    const c = await caller(req, res, { ownerOnly: true }); if (!c) return;
    res.json({ revoked: await keys.revoke(c.tenant.id, String(req.params.id)) });
  }));

  // ------------------------------ Flags API (see docs/FLAGS_API.md)
  const meter = (c: Caller) => db.tenant(c.tenant.id, (q) => countCall(q, c.tenant.id, "call", planOf(c.tenant)));
  api.get("/flags", wrap(async (req, res) => {
    const c = await caller(req, res, { allowKeyScope: "flags.read" }); if (!c) return;
    if (c.key) await meter(c);
    const sev = SEVERITIES.includes(req.query.min_severity as Severity) ? (req.query.min_severity as Severity) : undefined;
    const out = await db.tenant(c.tenant.id, (q) => listFlags(q, c.tenant.id, {
      min_severity: sev, category: typeof req.query.category === "string" ? req.query.category : undefined,
      since: typeof req.query.since === "string" && !isNaN(Date.parse(req.query.since)) ? req.query.since : undefined,
      limit: Number(req.query.limit) || 50,
    }));
    res.json(out);
  }));
  api.post("/flags", wrap(async (req, res) => {
    const c = await caller(req, res, { allowKeyScope: "flags.write" }); if (!c) return;
    await meter(c);
    const b = req.body ?? {};
    const severity = b.severity as Severity;
    const categories = ["secret", "pii", "harmful_code", "hedging", "privacy", "moderation", "other"];
    if (!SEVERITIES.includes(severity) || !categories.includes(b.category) || typeof b.reason !== "string" || b.reason.length < 3 || b.reason.length > 1000) {
      res.status(400).json({ error: "Need severity (low|medium|high|critical), category (" + categories.join("|") + ") and reason (3-1000 chars)." }); return;
    }
    const scan = typeof b.excerpt === "string" ? scanText(b.excerpt.slice(0, 5000)) : null;
    const ctx: Record<string, unknown> = {};
    if (typeof b.url === "string") ctx.url = b.url.slice(0, 500);
    if (b.context && typeof b.context === "object") ctx.extra = b.context;
    const reporter = c.key ? `key:${c.key.name}` : c.user!.email;
    const out = await db.tenant(c.tenant.id, (q) => recordFlags(q, c.tenant.id, [
      { severity, category: b.category, rule: typeof b.rule === "string" ? b.rule.slice(0, 80) : null, origin: "api", source_ai: typeof b.source_ai === "string" ? b.source_ai : null, reporter: typeof b.reporter === "string" ? `${reporter} (${b.reporter.slice(0, 40)})` : reporter, reason: b.reason, excerpt: scan?.redacted ?? null, context: ctx },
      ...(scan ? findingsToFlags(scan.findings.filter((f) => f.category !== "hedging"), { source_ai: b.source_ai ?? null, reporter: "server", excerpt: scan.redacted }) : []),
    ], alertTargetFor(c.tenant, cfg.publicUrl)));
    res.status(201).json({ flags: out.flags, redactions: scan?.redactions ?? 0, alert: out.alert });
  }));
  api.post("/flags/scan", wrap(async (req, res) => {
    const c = await caller(req, res, { allowKeyScope: "flags.read" }); if (!c) return;
    await meter(c);
    const text = typeof req.body?.text === "string" ? req.body.text.slice(0, 50000) : "";
    const s = scanText(text);
    res.json({ redacted: s.redacted, redactions: s.redactions, findings: s.findings.map(({ start: _s, end: _e, ...f }) => f) });
  }));

  // ---------------------------------------------------------------- History import (raw ZIP body)
  // Registered on the app (not the JSON api router) so the body stays raw
  // bytes. Auth is the same session-cookie caller as the rest of /api, owner
  // only; the tenant comes from the session, never from the upload.
  app.post("/api/import", express.raw({ type: () => true, limit: Math.ceil(MAX_ZIP_BYTES * 1.05) }), wrap(async (req, res) => {
    const c = await caller(req, res, { ownerOnly: true }); if (!c) return;
    const body = req.body as unknown;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      res.status(400).json({ error: "Upload your Claude or ChatGPT export .zip as the request body." }); return;
    }
    if (!planOf(c.tenant).features.importHistory) {
      res.status(402).json({ error: "Importing your Claude or ChatGPT history is part of the Personal plan. Upgrade on your dashboard.", limit: "feature" }); return;
    }
    await db.tenant(c.tenant.id, (q) => countCall(q, c.tenant.id, "call", planOf(c.tenant)));
    try {
      const out = await importHistory(db, c.tenant, planOf(c.tenant), body, alertTargetFor(c.tenant, cfg.publicUrl));
      res.json(out);
    } catch (e) {
      if (e instanceof ImportError) { res.status(400).json({ error: e.message }); return; }
      throw e;
    }
  }));

  app.use("/api", api);
  app.use((_req, res) => res.status(404).json({ error: "not_found" }));
  return { app, mailer, accounts, oauth, billing, keys };
}
