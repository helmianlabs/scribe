#!/usr/bin/env node
import { FirecrawlAdapter } from "../src/adapters/firecrawl.mjs";
import { FIRST_USE, CHEMCHECK } from "../src/profiles.mjs";
import { researchCompany } from "../src/research.mjs";

const profiles = new Map([[FIRST_USE.id, FIRST_USE], [CHEMCHECK.id, CHEMCHECK]]);
const [profileId, name, domain] = process.argv.slice(2);
if (!profileId || !name) {
  console.error("usage: node bin/dossier.mjs <first-use|chemcheck> <company-name> [domain]");
  process.exit(2);
}
const profile = profiles.get(profileId);
if (!profile) {
  console.error(`unknown profile: ${profileId}`);
  process.exit(2);
}
const adapter = new FirecrawlAdapter({ apiKey: process.env.FIRECRAWL_API_KEY });
const dossier = await researchCompany({ profile, company: { name, domain: domain || null }, adapter });
process.stdout.write(JSON.stringify(dossier, null, 2) + "\n");
