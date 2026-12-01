/**
 * Deterministic Semantic Librarian v2 — Sense-Aware Lexicon, Disambiguation,
 * Bounded Query Expansion & Versioned Flywheel Registry.
 *
 * Zero LLM calls, zero embeddings, zero network dependencies.
 * Never merges distinct word senses by spelling alone.
 */

export const LEXICON_VERSION = '2.0.0';

export interface WordSense {
  conceptId: string;
  domain: 'freight' | 'dairy_sanitation' | 'computing' | 'electrical' | 'telecommunications' | 'general';
  label: string;
  synonyms: string[];
  abbreviations: string[];
  contextCues: string[];
}

export interface DisambiguationResult {
  term: string;
  status: 'disambiguated' | 'ambiguous' | 'unknown';
  selectedSense: WordSense | null;
  candidates: Array<{ conceptId: string; domain: string; score: number; matchedCues: string[] }>;
}

export interface SemanticQueryExpansion {
  query: string;
  mode: 'exact' | 'semantic';
  lexiconVersion: string;
  terms: Array<{
    term: string;
    matchType: 'exact' | 'synonym' | 'related_concept' | 'abiguous_abstained' | 'unknown';
    conceptId: string | null;
    domain: string | null;
    expandedTokens: string[];
  }>;
}

export const CORE_SENSE_LEXICON: Record<string, WordSense[]> = {
  load: [
    {
      conceptId: 'concept:freight:shipment_load',
      domain: 'freight',
      label: 'Freight / Tanker Cargo Load',
      synonyms: ['shipment', 'cargo', 'haul', 'freight', 'consignment', 'manifest'],
      abbreviations: ['ld', 'ftl', 'ltl'],
      contextCues: ['tanker', 'trailer', 'milk', 'dairy', 'bol', 'dispatch', 'driver', 'pickup', 'delivery', 'wash', 'pmo', 'seal'],
    },
    {
      conceptId: 'concept:computing:system_load',
      domain: 'computing',
      label: 'CPU / Server Compute Load',
      synonyms: ['workload', 'throughput', 'utilization', 'concurrency', 'traffic'],
      abbreviations: ['cpu', 'rps', 'qps'],
      contextCues: ['server', 'cpu', 'memory', 'latency', 'request', 'api', 'database', 'worker', 'node', 'benchmark'],
    },
    {
      conceptId: 'concept:electrical:power_load',
      domain: 'electrical',
      label: 'Electrical Power Load',
      synonyms: ['wattage', 'amperage', 'draw', 'circuit demand'],
      abbreviations: ['kw', 'kva', 'amp'],
      contextCues: ['voltage', 'breaker', 'amperage', 'circuit', 'transformer', 'inverter', 'battery', 'reefer'],
    },
  ],
  wash: [
    {
      conceptId: 'concept:dairy_sanitation:cip_wash',
      domain: 'dairy_sanitation',
      label: 'CIP Tanker Wash & Sanitization',
      synonyms: ['cip', 'sanitize', 'sanitization', 'wash_tag', 'caustic', 'acid_wash'],
      abbreviations: ['cip', 'wt'],
      contextCues: ['tanker', 'trailer', 'pmo', 'caustic', 'acid', 'milkstone', '96h', '72h', '24h', 'wash_tag', 'dairy', 'bay', 'seal'],
    },
    {
      conceptId: 'concept:general:ordinary_cleaning',
      domain: 'general',
      label: 'General Exterior / Surface Washing',
      synonyms: ['rinse', 'soap', 'laundry', 'clean'],
      abbreviations: [],
      contextCues: ['hands', 'clothes', 'shirt', 'car', 'window', 'floor'],
    },
  ],
  carrier: [
    {
      conceptId: 'concept:freight:motor_carrier',
      domain: 'freight',
      label: 'Motor Carrier / Hauling Company',
      synonyms: ['hauler', 'fleet', 'trucking_company', 'transport'],
      abbreviations: ['mc', 'dot'],
      contextCues: ['truck', 'trailer', 'driver', 'dot', 'eld', 'fmcsa', 'dispatch', 'freight', 'dairy', 'milk'],
    },
    {
      conceptId: 'concept:telecommunications:telecom_carrier',
      domain: 'telecommunications',
      label: 'Mobile / Telecom Network Carrier',
      synonyms: ['mobile_network', 'isp', 'cellular_provider'],
      abbreviations: ['lte', '5g', 'sim'],
      contextCues: ['phone', 'cellular', 'signal', 'sim', 'verizon', 'att', 't-mobile', 'roaming', 'sms'],
    },
  ],
};

function tokenizeLower(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_]+/g) ?? []);
}

/**
 * Contextually disambiguates a term against surrounding text.
 * Abstains (`status: 'ambiguous'`) when cues are absent or tied, rather than guessing.
 */
export function disambiguateTerm(
  rawTerm: string,
  contextText: string,
  lexicon: Record<string, WordSense[]> = CORE_SENSE_LEXICON,
): DisambiguationResult {
  const term = rawTerm.trim().toLowerCase();
  const senses = lexicon[term];
  if (!senses || senses.length === 0) {
    return { term, status: 'unknown', selectedSense: null, candidates: [] };
  }

  const contextTokens = new Set(tokenizeLower(contextText));
  const candidates = senses.map((sense) => {
    const matchedCues = sense.contextCues.filter((cue) => contextTokens.has(cue.toLowerCase()));
    return {
      conceptId: sense.conceptId,
      domain: sense.domain,
      score: matchedCues.length,
      matchedCues,
    };
  });

  candidates.sort((a, b) => b.score - a.score || a.conceptId.localeCompare(b.conceptId));

  if (candidates[0].score === 0) {
    return { term, status: 'ambiguous', selectedSense: null, candidates };
  }

  if (candidates.length > 1 && candidates[0].score === candidates[1].score) {
    return { term, status: 'ambiguous', selectedSense: null, candidates };
  }

  const selectedSense = senses.find((s) => s.conceptId === candidates[0].conceptId) ?? null;
  return {
    term,
    status: selectedSense ? 'disambiguated' : 'ambiguous',
    selectedSense,
    candidates,
  };
}

/**
 * Sense-aware query expansion.
 * - `mode: 'exact'` never expands.
 * - `mode: 'semantic'` expands ONLY when the term disambiguates cleanly in `contextHint`;
 *   ambiguous terms abstain and keep only the exact token (never cross-contaminating domains).
 */
export function expandSemanticQuery(
  query: string,
  {
    mode = 'semantic',
    contextHint = '',
    lexicon = CORE_SENSE_LEXICON,
  }: { mode?: 'exact' | 'semantic'; contextHint?: string; lexicon?: Record<string, WordSense[]> } = {},
): SemanticQueryExpansion {
  const tokens = tokenizeLower(query);
  const fullContext = `${query} ${contextHint}`.trim();

  const terms = tokens.map((term) => {
    if (mode === 'exact') {
      return {
        term,
        matchType: 'exact' as const,
        conceptId: null,
        domain: null,
        expandedTokens: [term],
      };
    }

    const dis = disambiguateTerm(term, fullContext, lexicon);
    if (dis.status === 'unknown') {
      return {
        term,
        matchType: 'unknown' as const,
        conceptId: null,
        domain: null,
        expandedTokens: [term],
      };
    }

    if (dis.status === 'ambiguous' || !dis.selectedSense) {
      return {
        term,
        matchType: 'abiguous_abstained' as const,
        conceptId: null,
        domain: null,
        expandedTokens: [term],
      };
    }

    const expanded = Array.from(
      new Set([term, ...dis.selectedSense.synonyms, ...dis.selectedSense.abbreviations]),
    );
    return {
      term,
      matchType: 'synonym' as const,
      conceptId: dis.selectedSense.conceptId,
      domain: dis.selectedSense.domain,
      expandedTokens: expanded,
    };
  });

  return {
    query,
    mode,
    lexiconVersion: LEXICON_VERSION,
    terms,
  };
}

export interface VocabularyProposal {
  proposalId: string;
  term: string;
  conceptId: string;
  synonym: string;
  corroborations: Set<string>; // independent source/trace IDs
  status: 'pending_review' | 'promoted' | 'rolled_back';
  version: number;
}

/**
 * Versioned, corroboration-gated flywheel registry for Librarian vocabulary updates.
 * Prevents single-event poisoning and supports deterministic rollback.
 */
export class SemanticRulePackRegistry {
  private proposals = new Map<string, VocabularyProposal>();
  private versionCounter = 1;
  private auditLog: Array<{ at: string; action: string; proposalId: string; version: number }> = [];

  constructor(private readonly minCorroborationCount = 2) {}

  proposeSynonym(term: string, conceptId: string, synonym: string, sourceTraceId: string): VocabularyProposal {
    const key = `${term.toLowerCase()}::${conceptId}::${synonym.toLowerCase()}`;
    let prop = this.proposals.get(key);
    if (!prop) {
      prop = {
        proposalId: key,
        term: term.toLowerCase(),
        conceptId,
        synonym: synonym.toLowerCase(),
        corroborations: new Set(),
        status: 'pending_review',
        version: this.versionCounter,
      };
      this.proposals.set(key, prop);
    }
    prop.corroborations.add(sourceTraceId);

    if (prop.status === 'pending_review' && prop.corroborations.size >= this.minCorroborationCount) {
      this.versionCounter++;
      prop.status = 'promoted';
      prop.version = this.versionCounter;
      this.auditLog.push({
        at: new Date().toISOString(),
        action: 'PROMOTED',
        proposalId: key,
        version: prop.version,
      });
    }

    return prop;
  }

  rollback(proposalId: string): boolean {
    const prop = this.proposals.get(proposalId);
    if (!prop || prop.status !== 'promoted') return false;
    this.versionCounter++;
    prop.status = 'rolled_back';
    prop.version = this.versionCounter;
    this.auditLog.push({
      at: new Date().toISOString(),
      action: 'ROLLED_BACK',
      proposalId,
      version: prop.version,
    });
    return true;
  }

  getActivePromotions(): VocabularyProposal[] {
    return Array.from(this.proposals.values()).filter((p) => p.status === 'promoted');
  }

  getAuditLog() {
    return [...this.auditLog];
  }
}
