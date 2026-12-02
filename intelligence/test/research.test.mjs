import test from "node:test";
import assert from "node:assert/strict";
import { researchCompany, researchQueries } from "../src/research.mjs";
import { FIRST_USE } from "../src/profiles.mjs";

test("research queries are product-aware", () => {
  const q = researchQueries(FIRST_USE, { name: "Carrier" });
  assert.equal(q.length, 3);
  assert.ok(q.some(x => x.includes("milk tanker")));
});

test("research normalizes adapter results into sourced evidence and dossier", async () => {
  const adapter = {
    async search() {
      return { data: { web: [{ title: "Fleet", description: "Dairy transport milk tanker operation", url: "https://carrier.test/fleet" }] } };
    }
  };
  const dossier = await researchCompany({ profile: FIRST_USE, company: { name: "Carrier" }, adapter });
  assert.ok(dossier.fit.score > 0);
  assert.ok(dossier.evidence.length >= 1);
  assert.equal(dossier.evidence[0].sourceUrl, "https://carrier.test/fleet");
});
