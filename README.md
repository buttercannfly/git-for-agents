# Git for Agents

**A Git remote for every agent task, created on first push.**

[简体中文](README.zh-CN.md) · [Try it locally](#try-it-locally) · [Deploy](docs/deployment.md) · [Benchmarks](#500-pushes-two-storage-patterns)

Git for Agents is a self-hosted Git server for coding sandboxes and AI app builders. Push to a new URL like `/task-42.git` with standard Git. When the sandbox expires, clone the same URL to resume from the last pushed commit.

![Sandbox A pushes commit 2d84bc8 to task-42.git. Sandbox B clones it and gets the same commit.](docs/handoff.svg)

Each repo gets its own SQLite database and write queue on demand. The server batches small pushes in SQLite and sends large packs straight to object storage. In our [local test](#500-pushes-two-storage-patterns), **500 small pushes across 100 repos triggered zero extra S3 PUTs** during editing.

Run the TypeScript server on **Cloudflare Workers + R2** or **Node.js + S3**. It speaks Git Smart HTTP v1/v2. Your app chooses a repo ID and can skip the usual create-repository API call.

## Try it locally

The [handoff demo](src/examples/handoff.ts) needs Git 2.28+, Node.js 22.19+ or 24, and pnpm. It runs in temporary directories with a local S3 test server. No cloud credentials needed.

```sh
git clone https://github.com/buttercannfly/git-for-agents.git
cd git-for-agents
pnpm install --frozen-lockfile
pnpm demo
```

The demo pushes **100 projects**, saves five edits to each, then deletes the original workspaces. It restarts the Git service with the same SQLite and object storage, clones every repo into a fresh directory, and checks every commit ID and working tree.

```text
PASS  100/100 repos recovered, 600 matching commits, 100 clean fsck checks
```

Want to push your own code? [Start a local Worker and try two sandboxes](docs/deployment.md#local-worker). To try a clone without installing the server, run `git clone https://durable-git-do.aipexassistant.workers.dev/demo.git`.

## 500 pushes, two storage patterns

We made the same number of edits in two local runs. The first three numeric columns count successful PUTs to the simulated S3 service.

| Workload | Initial imports | **500 small pushes** | First full clones | Commits verified |
| :-- | --: | --: | --: | --: |
| 100 repos × 5 edits | 100 | **0** | 100 | 600 / 600 |
| 1 repo × 500 edits | 1 | **15** | 1 | 501 / 501 |

Each repo starts with a 128 KiB binary asset. Every edit changes one line of HTML and gets its own commit and push. Reproduce the rows with `pnpm demo 100 5` and `pnpm demo 1 500`. These counts cover object writes to the S3 test server. SQLite writes, reads and compute still have a cost.

- **Small packs.** An incoming Git pack up to 64 KiB goes into that repo's SQLite database. Once the repo holds more than 32 inline packs or more than 2 MiB of them, a background job merges and uploads them. In the second run, 15 batches of 33 left five packs in SQLite.
- **Large packs.** The server writes a larger pack to the object store before committing its index and ref updates in SQLite.
- **Repeat clones.** A full clone can populate a cache keyed by the current refs. A matching request streams the cached pack directly from object storage. Shallow clones and incremental fetches take a separate path.

See the [Node write path](src/repo/repo-engine.ts), [Worker routing](cf-worker/src/index.ts) and [storage defaults](src/config.ts).

## When agents push at the same time

Each repo serializes ref updates independently. If two agents start from the same commit and race to update `main`, the rejected client must fetch the new tip and reconcile its work. Give independent tasks their own repo IDs, or use different branches when agents share history.

| Recorded Cloudflare test | Result |
| :-- | :-- |
| Eight pushes based on the same old `main` tip | 1 accepted, 7 stale updates rejected |
| Eight pushes to eight separate branches | 8 accepted |
| 98 requests for a cached full-clone pack | 98 cache hits, zero additional object-index reads recorded |

[Raw Cloudflare report](cf-do-report.json) · [Benchmark notes](docs/deployment.md#reading-the-benchmarks) · [Interactive dashboard (Chinese)](https://durable-git-bench.pages.dev/)

## Before you deploy

> [!IMPORTANT]
> The server has no built-in repository authentication. Put authorization in front of Git reads and writes, and keep `/_admin` private. Use a single path segment such as `/task-42.git` per remote.

Keep **both SQLite and object storage**. SQLite holds refs, object indexes and recent small packs. Only the optional Node disk cache is disposable. A fresh clone restores pushed Git history. Your app handles uncommitted files, secrets and running processes.

[Cloudflare deployment](docs/deployment.md#cloudflare) · [Node.js and S3](docs/deployment.md#nodejs-and-s3) · [Configuration](docs/deployment.md#configuration)

## Verify the engine

```sh
pnpm run test:unit
pnpm run verify:formal
```

The [verification suite](src/verify/run-all.ts) checks a bounded state model, compares behavior with native Git, races concurrent writers, injects storage failures and exercises Git clients over HTTP. It writes `verification-report.json`. See the [TLA+ specification](docs/spec/GitForAgents.tla) and [protocol tests](src/verify/e2e-conformance.ts).
