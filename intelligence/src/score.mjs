const normalize = value => String(value ?? "").toLowerCase();

function matches(text, signal) {
  const haystack = normalize(text);
  if (typeof signal === "string") return haystack.includes(normalize(signal));
  if (signal && typeof signal === "object") {
    const terms = Array.isArray(signal.terms) ? signal.terms : [signal.term].filter(Boolean);
    return terms.some(term => haystack.includes(normalize(term)));
  }
  return false;
}

export function scoreProspect(profile, prospect) {
  const facts = prospect.evidence ?? [];
  const supportedText = facts.map(f => f.claim).join("\n");
  const hits = [];
  const misses = [];

  for (const signal of profile.positiveSignals ?? []) {
    if (matches(supportedText, signal)) hits.push(typeof signal === "string" ? signal : signal.id ?? signal.term);
  }
  for (const signal of profile.negativeSignals ?? []) {
    if (matches(supportedText, signal)) misses.push(typeof signal === "string" ? signal : signal.id ?? signal.term);
  }

  const raw = hits.length * 20 - misses.length * 25;
  const score = Math.max(0, Math.min(100, raw));
  return {
    score,
    supported: facts.length > 0,
    positiveSignals: hits,
    negativeSignals: misses,
    evidenceCount: facts.length,
    targetRoles: profile.targetRoles ?? []
  };
}
