import { test } from "node:test";
import assert from "node:assert/strict";
import { veritasSearch, veritasVerifyEvidence, VERITAS_CORPUS } from "../src/veritas.js";

test("Veritas Search returns 3-cluster partition under Scribe 1154 Spec", () => {
  const result = veritasSearch("Federal Reserve");
  assert.equal(result.engine, "Veritas Provenance & Grounding Engine v1.1.0");
  assert.ok(result.totalMatches >= 1);
  const fed = result.results.find(r => r.topic.includes("Federal Reserve"));
  assert.ok(fed, "Should match Federal Reserve");
  assert.ok(fed.clusters.institutionalConsensus.length > 0);
  assert.ok(fed.clusters.primaryEmpirical.length > 0);
  assert.ok(fed.clusters.dissentingRigor.length > 0);
  assert.ok(fed.chainOfCustody.sha256.length === 64);
  assert.equal(fed.chainOfCustody.attribution, "verified");
});

test("Veritas Search handles Gulf of Tonkin with NSA SIGINT citation", () => {
  const result = veritasSearch("Gulf of Tonkin");
  const tonkin = result.results.find(r => r.topic.includes("Gulf of Tonkin"));
  assert.ok(tonkin, "Should match Gulf of Tonkin");
  assert.equal(tonkin.contestationScore, 0.95);
  assert.ok(tonkin.clusters.primaryEmpirical.includes("SIGINT"));
  assert.ok(tonkin.clusters.dissentingRigor.includes("James Stockdale"));
});

test("Veritas Verify Evidence computes and checks SHA-256", () => {
  const sample = "Public Law 63-43 (Federal Reserve Act)";
  const verification = veritasVerifyEvidence(sample);
  assert.equal(verification.status, "verified");
  assert.equal(verification.computedSha256.length, 64);

  const matching = veritasVerifyEvidence(sample, verification.computedSha256);
  assert.equal(matching.matchesExpected, true);
  assert.equal(matching.status, "verified");

  const mismatch = veritasVerifyEvidence(sample, "0000000000000000000000000000000000000000000000000000000000000000");
  assert.equal(mismatch.matchesExpected, false);
  assert.equal(mismatch.status, "mismatch");
});
