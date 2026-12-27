// Isolate the local simulator in the benchmark’s temporary directory, with remote bindings disabled.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getPlatformProxy } from "wrangler";

export async function startArtifacts(root, names) {
  const configPath = join(root, "wrangler.json");
  await writeFile(
    configPath,
    JSON.stringify({
      name: "artifacts-local",
      compatibility_date: "2026-12-10",
      artifacts: [{ binding: "ARTIFACTS", namespace: "bench", remote: false }],
    }),
  );
  const proxy = await getPlatformProxy({
    configPath,
    envFiles: [],
    remoteBindings: false,
    persist: { path: join(root, "simulator") },
  });
  try {
    const repos = [];
    for (const name of names) {
      const { remote, token } = await proxy.env.ARTIFACTS.create(name.replace(/\.git$/, ""), {
        setDefaultBranch: "main",
      });
      const url = new URL(remote);
      assert(url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port);
      assert(!url.username && !url.password && !url.search && token);
      repos.push({ remote, token });
    }
    return { repos, close: proxy.dispose };
  } catch (error) {
    await proxy.dispose();
    throw error;
  }
}
