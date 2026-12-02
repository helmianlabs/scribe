export const CONFIDENCE = Object.freeze({ LOW: "low", MEDIUM: "medium", HIGH: "high" });

export function evidence(input = {}) {
  const { claim, sourceUrl, sourceType = "web", retrievedAt = new Date().toISOString(), confidence = CONFIDENCE.MEDIUM } = input;
  if (!claim || typeof claim !== "string") throw new TypeError("evidence.claim is required");
  if (!sourceUrl || typeof sourceUrl !== "string") throw new TypeError("evidence.sourceUrl is required");
  if (!Object.values(CONFIDENCE).includes(confidence)) throw new TypeError("invalid evidence.confidence");
  return Object.freeze({ claim, sourceUrl, sourceType, retrievedAt, confidence });
}

export function productProfile(input = {}) {
  const { id, name, problems = [], positiveSignals = [], negativeSignals = [], targetRoles = [] } = input;
  if (!id || !name) throw new TypeError("product id and name are required");
  return Object.freeze({ id, name, problems, positiveSignals, negativeSignals, targetRoles });
}

export function prospect(input = {}) {
  const { name, domain = null, location = null, evidence: facts = [] } = input;
  if (!name) throw new TypeError("prospect.name is required");
  return { name, domain, location, evidence: facts };
}
