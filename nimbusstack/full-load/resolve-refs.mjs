import { readFileSync } from "node:fs";

export function loadIdMap(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

// Builds a resolve(externalId) -> qboId function backed by id_map.json.
// Throws on a missing mapping rather than silently sending a bad ref to QBO —
// at this dataset's scale a silent miss would surface as a confusing Fault
// deep in a batch response instead of a clear error at build time.
export function createResolver(idMap) {
  return function resolve(externalId) {
    if (externalId === undefined || externalId === null || externalId === "") return undefined;
    const entry = idMap[externalId];
    if (!entry) {
      throw new Error(`No QBO id mapped for ExternalId "${externalId}" — not created yet`);
    }
    return entry.qbo_id;
  };
}
