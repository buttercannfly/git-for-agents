// Check the recorded experiment with Node alone, or pass a fresh JSON report.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const file = process.argv[2] ?? new URL("inline-packs.json", import.meta.url);
const report = JSON.parse(readFileSync(file, "utf8"));
const { clients, warmups, rounds, steps, trials } = report;
const perTrial = clients * rounds * steps;
console.log(report.started, report.cpu, report.git, report.node, report.revision);
assert.equal(trials.length, 8);
for (const delay of [0, 100]) {
  for (const threshold of [65536, 0]) {
    const runs = trials.filter((t) =>
      t.addedPutMs === delay && t.inlinePackThresholdBytes === threshold);
    assert.equal(runs.length, 2);
    const times = [];
    let wallMs = 0;
    for (const t of runs) {
      assert.equal(t.samples.length, rounds);
      assert.equal(t.pushes, perTrial);
      assert.equal(t.verified.clonesAndFsck, clients);
      assert.equal(t.verified.commitIds, perTrial + clients * warmups);
      assert.equal(t.stats.length, clients);
      for (const sample of t.samples) {
        assert.equal(sample.clientMs.length, clients);
        assert(sample.wallMs > 0);
        wallMs += sample.wallMs;
        for (const row of sample.clientMs) {
          assert.equal(row.length, steps);
          assert(row.every((ms) => ms > 0 && ms <= sample.wallMs + 0.01));
          times.push(...row);
        }
      }
    }
    times.sort((a, b) => a - b);
    const q = (p) => times[Math.ceil(times.length * p) - 1];
    const stats = runs.flatMap((r) => r.stats);
    console.log({
      addedPutMs: delay, inlineBytesLimit: threshold,
      pushes: times.length, pushesPerSecond: +(1000 * times.length / wallMs).toFixed(2),
      p50Ms: q(0.50), p95Ms: q(0.95), editPutsPerTrial: runs.map((t) => t.editPuts),
      inlinePacksPerRepo: [...new Set(stats.map((s) => s.packsInline))],
      externalPacksPerRepo: [...new Set(stats.map((s) => s.packsExternal))],
      maxPushesInOneTransaction: Math.max(...stats.map((s) => s.maxBatch)),
    });
  }
}
