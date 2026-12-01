import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelProviders } from '../src/hands/model-providers.mjs';
import { createExecutor } from '../src/hands/pc-spoke.mjs';
import { createUsedDecisionStore } from '../src/hands/pc-spoke.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateArgs, TOOLS, buildGuardAction, guardActionHash } from '../hands-mcp/src/shared/protocol.mjs';
import { mockGuard } from '../hands-mcp/test/helpers.mjs';

const args = { provider: 'openrouter', model: 'openrouter/free', prompt: 'synthetic ping' };
const config = { apiKey: 'synthetic-key', models: ['openrouter/free'], noPaidBilling: true, maxCalls: 1, expiresAt: 2000 };
test('zero-price routing, single reserved call, bounded completion', async () => {
  let calls = 0;
  const generate = createModelProviders({ now: () => 1000, connections: { openrouter: config }, fetchImpl: async (url, req) => {
    calls++; assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(req.redirect, 'error');
    assert.deepEqual(JSON.parse(req.body).provider, { max_price: { prompt: 0, completion: 0 }, allow_fallbacks: false });
    return { ok: true, json: async () => ({ id: 'gen-synthetic-1', provider: 'synthetic-free-route', choices: [{ message: { content: 'pong synthetic-key' } }] }) };
  } });
  const results = await Promise.all([generate(args), generate(args)]);
  assert.equal(calls, 1); assert.equal(results[0].output, 'pong [REDACTED]'); assert.equal(results[0].source, 'openrouter');
  assert.deepEqual(results[0].provenance, { gateway: 'openrouter', upstreamProvider: 'synthetic-free-route', requestId: 'gen-synthetic-1', observedAt: '1970-01-01T00:00:01.000Z' });
  assert.equal(results[1].ok, false);
});
test('paid models, expired connections, missing config and malformed input never call network', async () => {
  const generate = createModelProviders({ now: () => 1000, connections: { openrouter: { ...config, models: ['paid-model'] }, nvidia: { ...config, expiresAt: 999 } }, fetchImpl: () => { throw new Error('must not call'); } });
  for (const a of [{ ...args, model: 'paid-model' }, { ...args, provider: 'nvidia' }, { ...args, provider: 'cloudflare' }, { ...args, maxTokens: 2000 }]) assert.equal((await generate(a)).ok, false);
});
test('Cloudflare and NVIDIA route to official APIs; no retry or leaked error body', async () => {
  for (const provider of ['cloudflare', 'nvidia']) {
    let calls = 0;
    const generate = createModelProviders({ now: () => 1000, connections: { [provider]: { ...config, models: ['model'], accountId: 'a'.repeat(32) } }, fetchImpl: async (url) => {
      calls++; assert.ok(url.startsWith(provider === 'cloudflare' ? 'https://api.cloudflare.com/' : 'https://integrate.api.nvidia.com/'));
      return { ok: false, status: 429, json: async () => ({ error: 'synthetic-key' }) };
    } });
    const r = await generate({ ...args, provider, model: 'model' });
    assert.equal(r.status, 429); assert.equal(calls, 1); assert.ok(!JSON.stringify(r).includes('synthetic-key'));
  }
});
test('tool rejects unknown providers and invalid limits; caller credentials are stripped', () => {
  assert.equal(TOOLS.provider_generate.mutating, true);
  assert.throws(() => validateArgs('provider_generate', { ...args, provider: 'unknown' }));
  assert.throws(() => validateArgs('provider_generate', { ...args, maxTokens: -1 }));
  assert.equal(validateArgs('provider_generate', { ...args, apiKey: 'injected' }).apiKey, undefined);
});
test('executor refuses unapproved provider call before network', async () => {
  let calls = 0;
  const executor = createExecutor({ roots: [], modelProviders: { openrouter: config }, fetchImpl: async () => { calls++; } });
  const r = await executor.execute({ tool: 'provider_generate', args });
  assert.equal(r.ok, false); assert.equal(calls, 0); assert.equal(r.execution.status, 'refused');
});
test('quota survives restart and unwritable quota fails closed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'scribe-provider-test-'));
  try {
    let calls = 0;
    const options = { now: () => 1000, connections: { openrouter: config }, fetchImpl: async () => { calls++; return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) }; } };
    const path = join(dir, 'quota.json');
    assert.equal((await createModelProviders({ ...options, budgetStore: createUsedDecisionStore({ path, now: options.now }) })(args)).ok, true);
    assert.equal((await createModelProviders({ ...options, budgetStore: createUsedDecisionStore({ path, now: options.now }) })(args)).ok, false);
    assert.equal((await createModelProviders({ ...options, budgetStore: { claim: async () => { throw new Error('disk'); } } })(args)).ok, false);
    assert.equal(calls, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('signed approval binds prompt and executes only once', async () => {
  const guard = mockGuard();
  let calls = 0;
  const executor = createExecutor({ roots: [], guardPublicKeyX: guard.x,
    modelProviders: { openrouter: { ...config, expiresAt: Date.now() + 60000 } },
    fetchImpl: async () => { calls++; return { ok: true, json: async () => ({ choices: [{ message: { content: 'approved pong' } }] }) }; } });
  const validated = validateArgs('provider_generate', args);
  const nonce = 'provider-proof-nonce-0001';
  const iat = Math.floor(Date.now() / 1000);
  const guardDecision = guard.forge({ decisionId: 'provider-proof', verdict: 'allow', actionHash: guardActionHash(buildGuardAction('provider_generate', validated)), deviceId: 'hands-mcp', nonce, iat, exp: iat + 60 });
  const job = { tool: 'provider_generate', args: validated, nonce, guardDecision };
  assert.equal((await executor.execute({ ...job, args: { ...validated, prompt: 'altered' } })).ok, false);
  const result = await executor.execute(job);
  assert.equal(result.output, 'approved pong'); assert.equal(result.execution.status, 'succeeded');
  assert.equal((await executor.execute(job)).ok, false); assert.equal(calls, 1);
});
