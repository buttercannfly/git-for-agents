import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

// With no arguments, check the two published samples beside this script.
const files = process.argv.slice(2);
const reports = (
  files.length ? files : ["fleet.json", "fleet-repeat.json"].map((name) => new URL(name, import.meta.url))
).map((f) => JSON.parse(readFileSync(f)));
const pooled = {};
const baseline = reports[0].verified.artifactsLocal ? "artifactsLocal" : "gitCGI";
for (const [i, r] of reports.entries()) {
  console.log("Run", i + 1, r.started, r.hardware, r.git, r.node, r.commit);
  for (const target of ["agents", baseline]) {
    const a = r.samples.filter((x) => x.target === target);
    const n = r.clients * (r.rounds * r.steps + r.warmupPushesPerRepo);
    assert.deepEqual(r.verified[target], { repos: r.clients, matchingCommits: n, fsckPassed: r.clients });
    assert.equal(a.length, r.rounds);
    for (const x of a) {
      assert.equal(x.clientDurationsMs.length, r.clients);
      for (const c of x.clientDurationsMs) assert.equal(c.length, r.steps);
      assert.equal(x.count, r.clients * r.steps);
    }
    pooled[target] ??= [];
    pooled[target].push(...a);
    console.log(target, summary(a));
  }
}
function summary(a) {
  const times = a.flatMap((x) => x.clientDurationsMs.flat()).sort((a, b) => a - b);
  const quantile = (p) => times[Math.ceil(times.length * p) - 1];
  const wallMs = a.reduce((total, x) => total + x.wallMs, 0);
  return {
    pushes: times.length,
    seconds: +(wallMs / 1000).toFixed(4),
    perSecond: +((1000 * times.length) / wallMs).toFixed(3),
    p50: quantile(0.5),
    p95: quantile(0.95),
  };
}
console.log("Pooled");
for (const [target, a] of Object.entries(pooled)) console.log(target, summary(a));
console.log("Throughput ratio", summary(pooled.agents).perSecond / summary(pooled[baseline]).perSecond);
