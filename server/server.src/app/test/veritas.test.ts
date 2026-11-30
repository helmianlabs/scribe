import { test } from "node:test";
import assert from "node:assert/strict";
import { searchVeritasCorpus, veritasVerifyEvidence, computeContestationScore, VERIFIED_TECHNICAL_STANDARDS } from "../src/veritas.js";

test("Static reference records carry null sha256 and a named gap (no placeholder hashes)", () => {
  for (const rec of VERIFIED_TECHNICAL_STANDARDS) {
    assert.equal(rec.chainOfCustody.sha256, null, `Static record '${rec.topic}' must not carry a placeholder SHA-256`);
    assert.ok(rec.chainOfCustody.gap && rec.chainOfCustody.gap.length > 0, "Static record must name its custody gap");
    assert.equal(rec.chainOfCustody.attribution, "unverified-reference");
  }
});

test("Veritas Search returns matching static reference with null hash and excludes it when requireEvidenceChain=true", () => {
  const result = searchVeritasCorpus("BSL 1.1 licensing");
  assert.ok(result.totalMatches >= 1);
  const bsl = result.results.find((r) => r.topic.includes("BSL 1.1"));
  assert.ok(bsl, "Should match BSL 1.1 licensing");
  assert.equal(bsl.chainOfCustody.sha256, null);
  assert.ok(bsl.chainOfCustody.gap);

  const verifiedOnly = searchVeritasCorpus("BSL 1.1 licensing", { requireEvidenceChain: true });
  for (const rec of verifiedOnly.results) {
    assert.ok(rec.chainOfCustody.sha256 && /^[a-f0-9]{64}$/.test(rec.chainOfCustody.sha256));
  }
  assert.equal(
    verifiedOnly.results.some((r) => r.topic.includes("Open Source Licensing: Business Source License")),
    false,
    "Static unhashed summary must not pass requireEvidenceChain=true"
  );
});

test("Veritas Search honestly returns 0 results for unindexed topics and empty queries without fabricating data", () => {
  const unindexedQuery = "quantum key distribution non_existent_token_xyz_9999";
  const result = searchVeritasCorpus(unindexedQuery);
  assert.equal(result.totalMatches, 0, "Must not fabricate synthetic records when no primary document matches");
  assert.equal(result.results.length, 0);

  const emptyResult = searchVeritasCorpus("   ");
  assert.equal(emptyResult.totalMatches, 0, "Empty query must not dump fallback arrays");
  assert.equal(emptyResult.results.length, 0);
});

test("Veritas computeContestationScore calculates lexical divergence", () => {
  const agreementScore = computeContestationScore("Consensus standard", "Consensus standard empirical", "Consensus standard critique");
  const divergentScore = computeContestationScore("Official specification", "Implementation logs", "Completely unrelated adversarial audit findings");
  assert.ok(divergentScore >= agreementScore);
});

test("Veritas Verify Evidence computes and checks SHA-256 honestly", () => {
  const sample = "Business Source License 1.1 MariaDB Corporation";
  const computed = veritasVerifyEvidence(sample);
  assert.equal(computed.status, "computed");
  assert.equal(computed.matchesExpected, null);
  assert.equal(computed.computedSha256.length, 64);

  const matching = veritasVerifyEvidence(sample, computed.computedSha256);
  assert.equal(matching.matchesExpected, true);
  assert.equal(matching.status, "verified");

  const mismatch = veritasVerifyEvidence(sample, "0000000000000000000000000000000000000000000000000000000000000000");
  assert.equal(mismatch.matchesExpected, false);
  assert.equal(mismatch.status, "mismatch");
});
