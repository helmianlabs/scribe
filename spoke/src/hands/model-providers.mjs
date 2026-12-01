// Official model APIs, executed on the spoke. Credentials never enter tool args.
export const MODEL_PROVIDERS = Object.freeze(['openrouter', 'nvidia', 'cloudflare']);

export function createModelProviders({ connections = {}, fetchImpl = fetch, now = Date.now, budgetStore = null } = {}) {
  const spent = new Map();
  return async function generate({ provider, model, prompt, maxTokens = 256 }) {
    const c = connections[provider];
    if (!MODEL_PROVIDERS.includes(provider) || !c) return { ok: false, error: 'Provider is not configured on this device.' };
    // Only operator-configured models, credentials and quotas; callers cannot
    // override endpoints, pricing, account identity or request budgets.
    if (!Array.isArray(c.models) || !c.models.includes(model)) return { ok: false, error: 'Model is not allowlisted.' };
    if (typeof c.apiKey !== 'string' || !c.apiKey || c.noPaidBilling !== true || !Number.isInteger(c.maxCalls) || c.maxCalls < 1 || c.maxCalls > 1000 || !Number.isFinite(c.expiresAt) || now() >= c.expiresAt) return { ok: false, error: 'A current no-paid-billing connection and bounded call budget are required.' };
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 20000 || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 1024) return { ok: false, error: 'Invalid prompt or output limit.' };
    if (provider === 'openrouter' && model !== 'openrouter/free' && !model.endsWith(':free')) return { ok: false, error: 'Only free OpenRouter models are permitted.' };
    if (provider === 'cloudflare' && !/^[a-f0-9]{32}$/i.test(c.accountId || '')) return { ok: false, error: 'Invalid Cloudflare account ID.' };
    const used = spent.get(provider) || 0;
    if (used >= c.maxCalls) return { ok: false, error: 'Provider call budget exhausted.' };
    spent.set(provider, used + 1); // reserve before await; failures consume quota, no retries
    if (budgetStore) {
      try {
        let reserved = false;
        for (let slot = 0; slot < c.maxCalls; slot++) {
          if (await budgetStore.claim(`model:${provider}:${c.expiresAt}:${slot}`, c.expiresAt)) { reserved = true; break; }
        }
        if (!reserved) return { ok: false, error: 'Provider call budget exhausted.' };
      } catch { return { ok: false, error: 'Cannot persist provider call budget; request refused.' }; }
    }
    const url = provider === 'openrouter' ? 'https://openrouter.ai/api/v1/chat/completions'
      : provider === 'nvidia' ? 'https://integrate.api.nvidia.com/v1/chat/completions'
      : `https://api.cloudflare.com/client/v4/accounts/${c.accountId}/ai/v1/chat/completions`;
    const body = { model, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens, stream: false };
    if (provider === 'openrouter') body.provider = { max_price: { prompt: 0, completion: 0 }, allow_fallbacks: false };
    try {
      const response = await fetchImpl(url, { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${c.apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
      // Never echo provider error bodies: they may contain keys or prompt text.
      if (!response.ok) return { ok: false, error: `Provider request refused (${response.status}).`, status: response.status };
      const data = await response.json();
      const output = data?.choices?.[0]?.message?.content;
      if (typeof output !== 'string') return { ok: false, error: 'Provider returned no text completion.' };
      // Scribe stores one durable source identity per gateway.  The gateway's
      // response metadata remains attached as provenance instead of creating
      // a separate memory seat for every underlying model/provider.
      return {
        ok: true,
        source: provider,
        provider,
        model,
        provenance: {
          gateway: provider,
          upstreamProvider: typeof data?.provider === 'string' ? data.provider : undefined,
          requestId: typeof data?.id === 'string' ? data.id : undefined,
          observedAt: new Date(now()).toISOString(),
        },
        output: output.split(c.apiKey).join('[REDACTED]').slice(0, 65536),
      };
    } catch { return { ok: false, error: 'Provider request failed or timed out.' }; }
  };
}
