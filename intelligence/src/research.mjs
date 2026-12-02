import { evidence, prospect } from "./schema.mjs";
import { buildDossier } from "./dossier.mjs";

const textOf = item => [item?.title, item?.description, item?.markdown, item?.content].filter(Boolean).join(" — ");

function resultItems(payload) {
  const data = payload?.data ?? payload;
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.web)) return data.web;
  if (Array.isArray(data?.results)) return data.results;
  return [];
}

export function researchQueries(profile, company) {
  const base = company.domain || company.name;
  const problems = (profile.problems ?? []).slice(0, 2).join(" ");
  return [
    `${base} company fleet operations ${problems}`.trim(),
    `${base} ${(profile.positiveSignals ?? []).slice(0, 4).join(" ")}`.trim(),
    `${base} ${(profile.targetRoles ?? []).slice(0, 4).join(" ")}`.trim()
  ];
}

export async function researchCompany({ profile, company, adapter, limitPerQuery = 5 }) {
  if (!adapter?.search) throw new TypeError("research adapter with search() is required");
  const seen = new Set();
  const facts = [];

  for (const query of researchQueries(profile, company)) {
    const payload = await adapter.search(query, { limit: limitPerQuery });
    for (const item of resultItems(payload)) {
      const url = item?.url ?? item?.link;
      const claim = textOf(item).trim();
      if (!url || !claim) continue;
      const key = `${url}\n${claim}`;
      if (seen.has(key)) continue;
      seen.add(key);
      facts.push(evidence({ claim, sourceUrl: url, sourceType: "search-result", confidence: "medium" }));
    }
  }

  const p = prospect({ ...company, evidence: facts });
  return buildDossier(profile, p);
}
