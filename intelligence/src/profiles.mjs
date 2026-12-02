import { productProfile } from "./schema.mjs";

export const FIRST_USE = productProfile({
  id: "first-use",
  name: "DairyForge First Use",
  problems: ["wash and first-use documentation", "tanker sanitation workflow"],
  positiveSignals: ["milk hauling", "dairy transport", "milk tanker", "grade a milk"],
  negativeSignals: ["no dairy transportation"],
  targetRoles: ["transportation director", "operations manager", "terminal manager", "fleet manager"]
});

export const CHEMCHECK = productProfile({
  id: "chemcheck",
  name: "ChemCheck",
  problems: ["chemical tanker workflow and compliance evidence"],
  positiveSignals: ["chemical tanker", "hazmat", "bulk chemical", "tank wash"],
  negativeSignals: ["no tanker operations"],
  targetRoles: ["director of operations", "safety director", "fleet manager", "terminal manager"]
});
