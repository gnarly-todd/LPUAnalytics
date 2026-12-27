import { readFile, writeFile } from "node:fs/promises";
import { fetchInsightSources } from "../app/insight-sources.mjs";

const data = await fetchInsightSources();
const file = new URL("../app/community-insights-data.json", import.meta.url);
if (!data.ownership) {
  data.ownership = JSON.parse(await readFile(file, "utf8")).ownership;
  console.warn("Ownership API unavailable; retaining the previous ownership snapshot.");
}
await writeFile(
  file,
  JSON.stringify(data) + "\n",
);
console.log(
  `Refreshed community insights: ${data.catalog.length} locks, ${data.voteCount} valid historical votes, ${data.totalProfiles} profiles.`,
);
