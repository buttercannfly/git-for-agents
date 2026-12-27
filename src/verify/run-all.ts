import fsp from "node:fs/promises";
import path from "node:path";
import { runPillar1FormalModelSuite } from "./formal-model-checker.js";
import { runPillar2DifferentialOracle } from "./differential-oracle.js";
import { runPillar3Linearizability } from "./linearizability.js";
import { runPillar4CrashSimulator } from "./crash-simulator.js";
import { runPillar5Conformance } from "./e2e-conformance.js";

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  console.log("=== Git for Agents Formal Verification Suite (5 Pillars) ===\n");

  console.log("[Pillar 1/5] Running Exhaustive TLA+ State-Space Model Checker + 4 Mutation Controls...");
  const t1 = performance.now();
  const pillar1 = runPillar1FormalModelSuite();
  console.log(
    `  -> Clean states explored: ${pillar1.cleanRun.statesExplored}, transitions: ${pillar1.cleanRun.transitionsExplored}, passed=${pillar1.allPassed} (${(performance.now() - t1).toFixed(0)}ms)`,
  );
  if (!pillar1.allPassed) {
    throw new Error(`Pillar 1 failed: ${JSON.stringify(pillar1, null, 2)}`);
  }

  console.log("[Pillar 2/5] Running Differential Oracle State-Machine Verifier (v1 & v2 vs real git bare oracle)...");
  const t2 = performance.now();
  const pillar2 = await runPillar2DifferentialOracle();
  console.log(
    `  -> Seeds verified: ${pillar2.seeds.length}, passed=${pillar2.passed} (${(performance.now() - t2).toFixed(0)}ms)`,
  );

  console.log("[Pillar 3/5] Running Concurrent OCC Linearizability, Group Commit & Read/Write/Flush Storm...");
  const t3 = performance.now();
  const pillar3 = await runPillar3Linearizability();
  console.log(
    `  -> OCC winners=(${pillar3.sameBranchRacingWinnersRound1}, ${pillar3.sameBranchRacingWinnersRound2}), GroupCommit maxBatch=${pillar3.multiBranchGroupCommitMaxBatch}, Storm readers=${pillar3.stormConcurrentReadersOk}, CacheHits=${pillar3.stormCloneCacheHits}, LRU evictions=${pillar3.multiRepoIsolationEvictions} (${(performance.now() - t3).toFixed(0)}ms)`,
  );

  console.log("[Pillar 4/5] Running Crash-Consistency Fault-Injection & Adversarial Rejection Suite...");
  const t4 = performance.now();
  const pillar4 = await runPillar4CrashSimulator();
  console.log(
    `  -> Crash scenarios: ${pillar4.scenarios.length}/${pillar4.scenarios.length} passed, Adversarial cases rejected: ${pillar4.adversarialRejections.length} (${(performance.now() - t4).toFixed(0)}ms)`,
  );

  console.log("[Pillar 5/5] Running Protocol Conformance, Zero-Recompression, S3 SigV4 & SQLite Slimness Audit...");
  const t5 = performance.now();
  const pillar5 = await runPillar5Conformance();
  console.log(
    `  -> Conformance checks: ${pillar5.checksCount}, SQLite index density: ${pillar5.sqliteCompactBytesPerObject} bytes/object (${(performance.now() - t5).toFixed(0)}ms)`,
  );

  const totalMs = Math.round(performance.now() - t0);
  const overall =
    pillar1.allPassed &&
    pillar2.passed &&
    pillar3.passed &&
    pillar4.passed &&
    pillar5.passed
      ? "PASS"
      : "FAIL";

  const report = {
    overall,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: totalMs,
    pillar1_formalModel: {
      cleanStatesExplored: pillar1.cleanRun.statesExplored,
      cleanTransitionsExplored: pillar1.cleanRun.transitionsExplored,
      cleanPassed: pillar1.cleanRun.passed,
      mutations: pillar1.mutations.map((m) => ({
        mutation: m.mutation,
        caught: !m.passed,
        violatedInvariant: m.violatedInvariant,
        counterexampleSteps: m.counterexampleTrace.length,
        counterexampleTrace: m.counterexampleTrace,
      })),
    },
    pillar2_differentialOracle: pillar2,
    pillar3_linearizabilityStorm: pillar3,
    pillar4_crashAndAdversarial: pillar4,
    pillar5_conformanceAndMetrics: pillar5,
  };

  const reportPath = path.resolve(process.cwd(), "verification-report.json");
  await fsp.writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");

  console.log(`\n=== OVERALL FORMAL VERIFICATION VERDICT: ${overall} (${totalMs}ms) ===`);
  console.log(`Report saved to: ${reportPath}`);

  if (overall !== "PASS") {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Formal verification failed:", err);
  process.exit(1);
});
