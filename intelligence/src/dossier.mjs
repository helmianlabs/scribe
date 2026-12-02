import { scoreProspect } from "./score.mjs";

export function buildDossier(profile, prospect) {
  const fit = scoreProspect(profile, prospect);
  return {
    schemaVersion: "1",
    generatedAt: new Date().toISOString(),
    product: { id: profile.id, name: profile.name },
    company: { name: prospect.name, domain: prospect.domain, location: prospect.location },
    fit,
    decisionMakerTargets: (profile.targetRoles ?? []).map(role => ({ role, status: "unresolved" })),
    evidence: prospect.evidence ?? [],
    gaps: [
      ...(prospect.domain ? [] : ["company-domain"]),
      ...((prospect.evidence ?? []).length ? [] : ["supporting-evidence"]),
      ...((profile.targetRoles ?? []).length ? [] : ["target-roles"])
    ]
  };
}
