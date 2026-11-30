/**
 * Veritas Provenance & Evidence Prototype (Scribe 1154 Schema)
 * (C) 2026 Helmian / DairyForge LLC - Business Source License 1.1
 *
 * Current scope (honest status):
 * 1. Scans local workspace text files and hashes their actual retrieved bytes (SHA-256).
 * 2. Matches against static reference summaries whose chainOfCustody.sha256 is explicitly
 *    `null` with a named gap (no primary archival bytes retrieved).
 * 3. Computes SHA-256 digests and compares against expected hashes via veritasVerifyEvidence.
 * 4. NOT YET BUILT: live multi-source web/archival retrieval, PostgreSQL ts_rank / pgvector
 *    two-tier RRF, and automated 3-cluster extraction across independent primary sources.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface ChainOfCustody {
  primaryRecord: string;
  archivalSource: string;
  artifactType: "document" | "filing" | "specification" | "telemetry" | "codebase";
  artifactUrl?: string;
  sha256: string | null;
  gap?: string;
  attribution: "verified-primary" | "secondary-synthesis" | "unverified-reference" | "disputed";
  financialIndependenceScore: number | null;
}

export interface VeritasClusters {
  institutionalConsensus: string | null;
  primaryEmpirical: string | null;
  dissentingRigor: string | null;
}

export interface VeritasRecord {
  topic: string;
  claim: string;
  contestationScore: number | null;
  gap?: string;
  chainOfCustody: ChainOfCustody;
  clusters: VeritasClusters;
  rawSnippet?: string;
}

export interface VeritasSearchResult {
  [key: string]: unknown;
  query: string;
  engine: string;
  policy: string;
  totalMatches: number;
  results: VeritasRecord[];
}

const STATIC_REFERENCE_GAP =
  "Static reference summary only — primary archival bytes have not been retrieved or hashed.";

/**
 * Static reference summaries for technical & statutory topics.
 * sha256 is explicitly null because no primary archival bytes have been retrieved.
 */
export const VERIFIED_TECHNICAL_STANDARDS: VeritasRecord[] = [
  {
    topic: "Open Source Licensing: Business Source License (BSL 1.1) Transition",
    claim: "Commercial production use limitations and automatic conversion to Mozilla Public License (MPL 2.0).",
    contestationScore: 0.25,
    gap: STATIC_REFERENCE_GAP,
    chainOfCustody: {
      primaryRecord: "Business Source License 1.1 Specification (MariaDB Corporation / SPDX: BSL-1.1)",
      archivalSource: "Software Package Data Exchange (SPDX) / Helmian Repository LICENSE",
      artifactType: "specification",
      artifactUrl: "https://mariadb.com/bsl11/",
      sha256: null,
      gap: STATIC_REFERENCE_GAP,
      attribution: "unverified-reference",
      financialIndependenceScore: null,
    },
    clusters: {
      institutionalConsensus: "BSL 1.1 permits free copying, modification, and non-commercial redistribution, while reserving commercial multi-tenant SaaS deployment rights for the licensor until the Change Date.",
      primaryEmpirical: "Commit history and LICENSE file explicitly define the Change Date as 2030-07-29, upon which the entire codebase automatically converts to MPL-2.0 without requiring author re-licensing.",
      dissentingRigor: "Open Source Initiative (OSI) maintains that licenses with commercial field-of-use restrictions are source-available rather than Open Source strictly conforming to the Open Source Definition (OSD).",
    },
  },
  {
    topic: "Distributed Consensus: Raft Protocol vs Multi-Paxos",
    claim: "Linearizable state machine replication, leader election safety, and network partition recovery.",
    contestationScore: 0.15,
    gap: STATIC_REFERENCE_GAP,
    chainOfCustody: {
      primaryRecord: "In Search of an Understandable Consensus Algorithm (Diego Ongaro and John Ousterhout, Stanford University)",
      archivalSource: "USENIX Annual Technical Conference (ATC '14) Proceedings",
      artifactType: "specification",
      artifactUrl: "https://raft.github.io/raft.pdf",
      sha256: null,
      gap: STATIC_REFERENCE_GAP,
      attribution: "unverified-reference",
      financialIndependenceScore: null,
    },
    clusters: {
      institutionalConsensus: "Raft decomposes distributed consensus into explicit subproblems: leader election, log replication, and safety invariants, providing formal equivalence to Multi-Paxos with enhanced understandability.",
      primaryEmpirical: "Empirical cluster testing across 5-node raft deployments confirms linearizable read/write consistency during minority network partitions, with reelection completing within bounded heartbeat intervals (150-300ms).",
      dissentingRigor: "Jepsen distributed safety audits indicate that implementations relying on unsynchronized local clocks for read leases risk stale reads during asymmetric network splits.",
    },
  },
  {
    topic: "SEC Form 10-K & Internal Control Reporting (Sarbanes-Oxley Section 404)",
    claim: "Public company annual reporting standards, auditor attestations, and material weakness disclosures.",
    contestationScore: 0.20,
    gap: STATIC_REFERENCE_GAP,
    chainOfCustody: {
      primaryRecord: "Securities Exchange Act of 1934 & Public Company Accounting Oversight Board (PCAOB) Auditing Standard No. 5",
      archivalSource: "U.S. Securities and Exchange Commission (SEC) EDGAR System",
      artifactType: "filing",
      artifactUrl: "https://www.sec.gov/edgar/",
      sha256: null,
      gap: STATIC_REFERENCE_GAP,
      attribution: "unverified-reference",
      financialIndependenceScore: null,
    },
    clusters: {
      institutionalConsensus: "Section 404 requires management and the independent auditor to report on the adequacy of the company's internal control over financial reporting (ICFR).",
      primaryEmpirical: "SEC EDGAR filing records require primary document XML/XBRL submission accompanied by signed auditor opinion letters and balance sheet reconciliations under GAAP rules.",
      dissentingRigor: "Financial economics literature (e.g. GAO-06-361) documents significant compliance cost burdens for emerging growth companies, leading to subsequent JOBS Act regulatory exemptions.",
    },
  },
  {
    topic: "Software Supply Chain: SHA-256 Digest & Reproducible Builds",
    claim: "Cryptographic hash verification of compiled binaries against immutable source repository commits.",
    contestationScore: 0.10,
    gap: STATIC_REFERENCE_GAP,
    chainOfCustody: {
      primaryRecord: "NIST FIPS PUB 180-4 (Secure Hash Standard) & SLSA Security Framework v1.0",
      archivalSource: "National Institute of Standards and Technology (NIST) / OpenSSF",
      artifactType: "specification",
      artifactUrl: "https://slsa.dev/spec/v1.0/",
      sha256: null,
      gap: STATIC_REFERENCE_GAP,
      attribution: "unverified-reference",
      financialIndependenceScore: null,
    },
    clusters: {
      institutionalConsensus: "SLSA Level 3 requires hermetic, reproducible build pipelines with cryptographically signed provenance attestations linking binary artifacts to verified source commits.",
      primaryEmpirical: "Bit-for-bit reproducible build passes produce identical SHA-256 digests across isolated build environments, eliminating non-deterministic compiler timestamp stamps.",
      dissentingRigor: "Compromised build-tool dependencies or poisoned compiler toolchains (Ken Thompson 'Reflections on Trusting Trust' attack) can produce verified hashes for subverted binaries without detectable source modification.",
    },
  },
];

/**
 * Computes a lexical divergence score between Cluster A and Cluster C when both are supplied.
 */
export function computeContestationScore(clusterA: string, _clusterB: string, clusterC: string): number {
  if (!clusterA || !clusterC) return 0.15;
  const wordsA = new Set(clusterA.toLowerCase().split(/\s+/).filter((w) => w.length > 3));
  const wordsC = new Set(clusterC.toLowerCase().split(/\s+/).filter((w) => w.length > 3));
  
  let intersection = 0;
  for (const w of wordsA) {
    if (wordsC.has(w)) intersection++;
  }
  
  const union = new Set([...wordsA, ...wordsC]).size;
  if (union === 0) return 0.2;
  const jaccardSimilarity = intersection / union;
  // Lower similarity means higher contestation
  const divergence = 1.0 - jaccardSimilarity;
  return +(Math.max(0.1, Math.min(0.95, divergence * 0.85))).toFixed(2);
}

/**
 * Searches local workspace files and hashes their actual retrieved bytes.
 * Does not fabricate Cluster A/C prose or multi-source contestation scores from a single file.
 */
export function searchLocalCorpus(query: string, searchDirs: string[] = ["E:\\Helmion\\docs", "E:\\Helmion"]): VeritasRecord[] {
  const terms = (query || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];

  const matchedRecords: VeritasRecord[] = [];

  for (const dir of searchDirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      const files = fs.readdirSync(dir);
      for (const file of files) {
        if (!file.endsWith(".md") && !file.endsWith(".html") && !file.endsWith(".json") && !file.endsWith(".txt")) continue;
        const fullPath = path.join(dir, file);
        try {
          const stats = fs.statSync(fullPath);
          if (stats.size > 1024 * 1024) continue; // Skip huge files
          const rawBytes = fs.readFileSync(fullPath);
          const text = rawBytes.toString("utf-8");
          const lower = text.toLowerCase();

          const matchesAll = terms.every((t) => lower.includes(t));
          const matchingTerms = terms.filter((t) => lower.includes(t));
          const matchRatio = matchingTerms.length / terms.length;

          if (matchesAll || (terms.length >= 2 && matchRatio >= 0.75)) {
            const idx = lower.indexOf(terms[0]);
            const snippetStart = Math.max(0, idx - 100);
            const snippetEnd = Math.min(text.length, idx + 400);
            const snippet = text.slice(snippetStart, snippetEnd).replace(/\r?\n/g, " ").trim();

            const fileSha256 = crypto.createHash("sha256").update(rawBytes).digest("hex");
            const localGap =
              "Single local file match — 3-cluster multi-source partitioning and live external archival retrieval are not yet built.";

            const record: VeritasRecord = {
              topic: `${file} (Local Workspace File)`,
              claim: `Local file text match for '${query}'`,
              contestationScore: null,
              gap: localGap,
              chainOfCustody: {
                primaryRecord: `Local File: ${file}`,
                archivalSource: `Local Workspace (${fullPath})`,
                artifactType: file.endsWith(".json") ? "specification" : "document",
                artifactUrl: `file:///${fullPath.replace(/\\/g, "/")}`,
                sha256: fileSha256,
                attribution: "verified-primary",
                financialIndependenceScore: null,
              },
              clusters: {
                institutionalConsensus: null,
                primaryEmpirical: snippet || text.slice(0, 300),
                dissentingRigor: null,
              },
              rawSnippet: snippet,
            };
            matchedRecords.push(record);
            if (matchedRecords.length >= 5) break;
          }
        } catch {}
      }
    } catch {}
  }

  return matchedRecords;
}

/**
 * Veritas Search (Prototype)
 * Returns only real local file matches and explicit static reference matches; never fabricates
 * synthetic records or dumps fallback arrays when a query misses.
 */
export function searchVeritasCorpus(
  query: string,
  options?: { requireEvidenceChain?: boolean }
): VeritasSearchResult {
  const q = (query || "").toLowerCase().trim();
  const terms = q.split(/\s+/).filter(Boolean);

  let results: VeritasRecord[] = [];

  // 1. Search local workspace files (real byte-level SHA-256)
  if (terms.length > 0) {
    const localMatches = searchLocalCorpus(q);
    if (localMatches.length > 0) {
      results.push(...localMatches);
    }
  }

  // 2. Match against static reference summaries (sha256 is null with explicit gap)
  if (terms.length > 0) {
    const standardMatches = VERIFIED_TECHNICAL_STANDARDS.filter((item) => {
      const corpusHaystack = `${item.topic} ${item.claim} ${item.clusters.institutionalConsensus ?? ""} ${item.clusters.primaryEmpirical ?? ""} ${item.clusters.dissentingRigor ?? ""}`.toLowerCase();
      const matchedCount = terms.filter((t) => t.length >= 2 && corpusHaystack.includes(t)).length;
      return matchedCount >= 2 || (terms.length === 1 && matchedCount === 1);
    });
    results.push(...standardMatches);
  }

  if (options?.requireEvidenceChain) {
    results = results.filter((r) => Boolean(r.chainOfCustody && r.chainOfCustody.sha256));
  }

  return {
    query,
    engine: "Veritas Local & Reference Prototype v1.2.0 (Scribe 1154 Schema — live retrieval not yet built)",
    policy: "Zero fabricated hashes or fallback records; SHA-256 computed only over retrieved bytes, else null with named gap",
    totalMatches: results.length,
    results,
  };
}

/**
 * Cryptographically computes the SHA-256 hash of supplied text and optionally compares it
 * against an expected digest.
 */
export function veritasVerifyEvidence(text: string, expectedSha256?: string): {
  computedSha256: string;
  matchesExpected: boolean | null;
  status: "verified" | "mismatch" | "computed";
  length: number;
} {
  const hash = crypto.createHash("sha256").update(text || "", "utf8").digest("hex");
  const hasExpected = Boolean(expectedSha256 && expectedSha256.trim().length > 0);
  const matches = hasExpected ? hash.toLowerCase() === expectedSha256!.trim().toLowerCase() : null;
  return {
    computedSha256: hash,
    matchesExpected: matches,
    status: !hasExpected ? "computed" : matches ? "verified" : "mismatch",
    length: (text || "").length,
  };
}

// Backwards compatibility aliases for existing imports in mcp-server.ts and saas/mcp.ts
export const veritasSearch = searchVeritasCorpus;
export const VERITAS_CORPUS = VERIFIED_TECHNICAL_STANDARDS;

