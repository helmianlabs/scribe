import test from "node:test";
import assert from "node:assert/strict";
import { evidence, prospect } from "../src/schema.mjs";
import { FIRST_USE, CHEMCHECK } from "../src/profiles.mjs";
import { scoreProspect } from "../src/score.mjs";
import { buildDossier } from "../src/dossier.mjs";

test("First Use scores only sourced matching evidence", () => {
  const p = prospect({ name: "Example Dairy Carrier", evidence: [
    evidence({ claim: "The company operates a dairy transport and milk tanker fleet.", sourceUrl: "https://example.test/fleet", confidence: "high" })
  ]});
  const result = scoreProspect(FIRST_USE, p);
  assert.equal(result.supported, true);
  assert.ok(result.score > 0);
  assert.ok(result.positiveSignals.includes("dairy transport"));
});

test("ChemCheck does not score unsupported company assumptions", () => {
  const p = prospect({ name: "Unknown Carrier" });
  const result = scoreProspect(CHEMCHECK, p);
  assert.equal(result.score, 0);
  assert.equal(result.supported, false);
});

test("dossier preserves evidence and exposes unresolved decision makers", () => {
  const fact = evidence({ claim: "Operates bulk chemical tanker equipment.", sourceUrl: "https://example.test/about" });
  const p = prospect({ name: "Example Chemical", domain: "example.test", evidence: [fact] });
  const dossier = buildDossier(CHEMCHECK, p);
  assert.equal(dossier.evidence.length, 1);
  assert.equal(dossier.decisionMakerTargets[0].status, "unresolved");
  assert.equal(dossier.gaps.includes("supporting-evidence"), false);
});
