# Git for Agents

**High-throughput Git infrastructure for AI coding agents.** Self-host a Git server that creates one repo per task on the first push. Resume in a fresh sandbox with `git clone`.

[Website](https://buttercannfly.github.io/git-for-agents/) · [简体中文](README.zh-CN.md) · [Quickstart](#try-it-locally) · [Benchmarks](docs/benchmarks/README.md) · [Deploy](docs/deployment.md)

## 95.1 pushes/s · 97.5% fewer S3 PUTs

Two local benchmarks on an Apple M4, each with 16 clients pushing to 16 separate repos.

[![Two local benchmarks. Git for Agents handled 95.1 pushes/s vs. 18.4 for the Artifacts simulator. Batching cut S3 PUTs from 640 to 16 in a separate test.](docs/benchmarks/local-results.svg)](docs/benchmarks/README.md)

- [**Push throughput**](docs/benchmarks/README.md#cloudflare-artifacts-local-simulator) · We timed 1,280 complete `git push` commands per backend. Our Node.js server used simulated S3 without an auth gateway. The [Cloudflare Artifacts local simulator](https://developers.cloudflare.com/artifacts/guides/local-development/) handled **18.4 pushes/s** with repo tokens. We did not test hosted Artifacts.
- [**S3 PUT requests**](docs/benchmarks/README.md#isolating-the-cost-of-a-put) · We replayed 640 small pushes on Git for Agents. Uploading each pack immediately took 640 PUTs. Storing small packs in SQLite and uploading in batches took **16 PUTs**.

[What a small Git push waits for](https://buttercannfly.github.io/git-for-agents/engineering/git-push-throughput/) explains both experiments and what happens when each object write takes an extra 100 ms.

## Git for Agents vs. Cloudflare Artifacts

| Deployment | Git for Agents | Cloudflare Artifacts |
| :-- | :-- | :-- |
| Hosting | Run Node.js + S3 or Workers + R2 | Managed by Cloudflare |
| First push | Push to a new URL to create the repo | [Create a repo](https://developers.cloudflare.com/artifacts/concepts/repositories/) via API or Workers binding, then push |
| Access | Your gateway enforces permissions | [Built-in per-repo tokens](https://developers.cloudflare.com/artifacts/api/git-protocol/) |
| Large imports | [90,604 objects in one push](docs/benchmarks/README.md#linux-import-in-one-push) in a Node.js test | [50,000 objects and 64 MiB per push](https://developers.cloudflare.com/artifacts/platform/limits/) |

Looking for a [self-hosted Cloudflare Artifacts alternative](https://buttercannfly.github.io/git-for-agents/cloudflare-artifacts-alternative/)? Compare access controls, storage and push limits.

## One remote per task

To [persist code across agent sandboxes](https://buttercannfly.github.io/git-for-agents/guides/sandbox-handoff/), give each task a URL like `/task-42.git`. The agent can push with standard Git without calling a repo creation API. When the sandbox expires, the next one can clone the same URL and pick up at the last pushed commit.

![Sandbox A pushes commit 2d84bc8 to task-42.git. Sandbox B clones it and gets the same commit.](docs/handoff.svg)

Each repository has its own SQLite database and write queue. Small pushes stay in SQLite until the server uploads a batch. In our [storage test](#500-pushes-two-storage-patterns), **500 small pushes across 100 repos triggered zero extra S3 PUTs**.

Self-host the TypeScript server on [Node.js with SQLite and S3](https://buttercannfly.github.io/git-for-agents/guides/git-server-s3/) or [Cloudflare Workers with Durable Objects and R2](https://buttercannfly.github.io/git-for-agents/guides/git-server-cloudflare-workers/). Both speak Git Smart HTTP v1/v2.

## Try it locally

The [handoff demo](src/examples/handoff.ts) needs Git 2.28+, Node.js 22.19+ or 24, and pnpm. It runs in temporary directories with a local S3 test server. No cloud credentials needed.

```sh
git clone https://github.com/buttercannfly/git-for-agents.git
cd git-for-agents
pnpm install --frozen-lockfile
pnpm demo
```

For a quick check, use `pnpm demo 2 2` to recover two repos and verify six commits.

By default the demo pushes **100 projects**, saves five edits to each, then deletes the original workspaces. It restarts the Git service with the same SQLite and object storage, clones every repo into a fresh directory, and checks every commit ID and working tree.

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

What if the server dies during an upload? [We interrupted a background flush at three points](https://buttercannfly.github.io/git-for-agents/engineering/git-pack-recovery/) and verified all 34 commits after every restart with the original SQLite volume.

## When agents push at the same time

Each repo serializes ref updates independently. If two agents start from the same commit and race to update `main`, the rejected client must fetch the new tip and reconcile its work. Give independent tasks their own repo IDs, or use different branches when agents share history.

| Git for Agents on Cloudflare Workers | Result |
| :-- | :-- |
| Eight pushes based on the same old `main` tip | 1 accepted, 7 stale updates rejected |
| Eight pushes to eight separate branches | 8 accepted |
| 98 requests for a cached full-clone pack | 98 cache hits, zero additional object-index reads recorded |

[Raw Worker results](cf-do-report.json) · [Benchmark notes](docs/deployment.md#reading-the-benchmarks) · [Worker dashboard (Chinese)](https://buttercannfly.github.io/git-for-agents/benchmarks/workers/)

## Before you deploy

> [!IMPORTANT]
> The server has no built-in repository authentication. Put authorization in front of Git reads and writes, and keep `/_admin` private. Use a single path segment such as `/task-42.git` per remote.

Keep **both SQLite and object storage**. SQLite holds refs, object indexes and recent small packs. Only the optional Node disk cache is disposable. A fresh clone restores pushed Git history. Your app handles uncommitted files, secrets and running processes.

[Cloudflare deployment](docs/deployment.md#cloudflare) · [Node.js and S3](docs/deployment.md#nodejs-and-s3) · [Configuration](docs/deployment.md#configuration)

## Other Git servers

In a separate [Smart HTTP test](docs/benchmarks/README.md#small-writes-over-smart-http), the Node server accepted **1,840 small `git-receive-pack` requests/s** across 16 repos with its disk cache off. See [Enroute, Gitea and GitLab results](docs/benchmarks/README.md#small-writes-over-smart-http) and the [Git CGI comparison](docs/benchmarks/README.md#end-to-end-git-push).

## Verify the engine

```sh
pnpm run test:unit
pnpm run verify:formal
```

The [verification suite](src/verify/run-all.ts) checks a bounded state model, compares behavior with native Git, races concurrent writers, injects storage failures and exercises Git clients over HTTP. It writes `verification-report.json`. See the [TLA+ specification](docs/spec/GitForAgents.tla) and [protocol tests](src/verify/e2e-conformance.ts).
