import test from "node:test";
import assert from "node:assert/strict";
import { FirecrawlAdapter } from "../src/adapters/firecrawl.mjs";

test("Firecrawl adapter uses v2 search and preserves product research controls", async () => {
  const calls = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({ data: { web: [] } }) };
  };
  try {
    const adapter = new FirecrawlAdapter({ apiKey: "test" });
    await adapter.searchGovernment("milk tanker Idaho", { limit: 3 });
    assert.equal(calls[0].url, "https://api.firecrawl.dev/v2/search");
    assert.deepEqual(calls[0].body.categories, ["gov"]);
    assert.equal(calls[0].body.limit, 3);
  } finally { globalThis.fetch = oldFetch; }
});

test("Alexandria discovery is a separate adapter capability", async () => {
  const calls = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ data: {} }) };
  };
  try {
    const adapter = new FirecrawlAdapter({ apiKey: "test" });
    await adapter.discoverDataTools("company contact enrichment");
    assert.deepEqual(calls[0].sources, ["alexandria"]);
  } finally { globalThis.fetch = oldFetch; }
});
