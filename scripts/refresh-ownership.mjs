// Supplement the bundled snapshot at build time, independently of the profile
// quota. A failed optional request must not block a deployment.
import { readFile, writeFile } from "node:fs/promises";
import { INSIGHT_SOURCES, ownershipSnapshot } from "../app/insight-sources.mjs";

const file = new URL("../app/community-insights-data.json", import.meta.url);
const snapshot = JSON.parse(await readFile(file, "utf8"));
let ownership;
try {
  const res = await fetch(INSIGHT_SOURCES.ownership, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`LPU returned ${res.status}`);
  ownership = ownershipSnapshot(await res.json());
} catch (error) {
  console.warn(error.message);
}
if (ownership) {
  snapshot.ownership = ownership;
  snapshot.sources.ownership = INSIGHT_SOURCES.ownership;
  await writeFile(file, JSON.stringify(snapshot) + "\n");
  console.log("Published LPU ownership counts:", Object.keys(ownership.counts).length);
} else {
  console.warn("No fresh ownership data. Using the bundled snapshot.");
}
