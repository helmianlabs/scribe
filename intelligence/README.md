# Helmian Prospect Intelligence

Evidence-first prospect intelligence shared by DairyForge, ChemCheck, Forge/AIM TMS, Helmian and partner sales workflows.

## V1 vertical slice

Input:
- a product profile (problem, positive/negative signals, target roles)
- a company/domain
- evidence gathered by replaceable research adapters

Output:
- evidence-backed fit score
- matched and negative signals
- target decision-maker roles
- explicit missing-data gaps
- sourced dossier

Firecrawl is an adapter, not the database or source of truth. Prospect records and evidence remain in Helmian-owned schemas so search, government datasets, enrichment vendors and future crawlers can be swapped in.

## Safety/data rule

A prospect claim is not eligible for scoring unless it carries a source URL and retrieval metadata. Personal-life vulnerability profiling is outside this module. Decision-maker enrichment should focus on legitimate business/public professional information.

## Test

```bash
cd intelligence
npm test
```

## Next

1. Add research orchestrator: objective -> search queries -> adapter calls -> normalized evidence.
2. Add company identity resolution/deduplication.
3. Add business contact enrichment adapter.
4. Persist prospects/evidence to Scribe Postgres with tenant separation.
5. Add discovery mode that ranks multiple companies for a selected product.
6. Run known-answer validation against First Use and ChemCheck prospects before enabling autonomous outreach.
