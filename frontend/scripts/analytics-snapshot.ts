// Writes public/analytics-snapshot.json: Skim's full event history on Mezo, in the analytics page's cache format.
// The page loads it on a first visit and then only scans blocks after it, instead of ~1 minute of Mezo RPC calls.
// Run after deployments change, or now and then to keep first loads fast:  npm run snapshot
import { readFileSync, writeFileSync } from "node:fs";
import { emptyCache, isCache, syncMezo } from "../src/mezoHistory.ts";

const out = new URL("../public/analytics-snapshot.json", import.meta.url);
let start = emptyCache();
try {
  const prev = JSON.parse(readFileSync(out, "utf8")) as unknown;
  if (isCache(prev) && !process.argv.includes("--full")) start = prev; // incremental unless --full
} catch {
  /* no snapshot yet */
}

const next = await syncMezo(start, (done, total) => {
  if (total > 1) process.stdout.write(`\rMezo windows ${done}/${total}`);
});
writeFileSync(out, JSON.stringify(next));
console.log(`\nwrote ${next.logs.length} events up to Mezo block ${next.last} to public/analytics-snapshot.json`);
