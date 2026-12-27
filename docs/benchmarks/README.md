# Git write benchmarks

[Project README](../../README.md) · [简体中文](README.zh-CN.md) · [Git for Agents on Workers](../deployment.md#reading-the-benchmarks)

## Cloudflare Artifacts local simulator

**How fast can 16 local Git clients push to their own repos?** We measured Git for Agents on Node.js and Cloudflare’s [Wrangler simulator](https://developers.cloudflare.com/artifacts/guides/local-development/) on the same machine. This comparison covers the local development experience only.

| Local backend | Run 1 (pushes/s) | Run 2 (pushes/s) | Combined (pushes/s) | Median | p95 |
| :-- | --: | --: | --: | --: | --: |
| Git for Agents · Node.js | 93.0 | 97.3 | **95.1** | 153 ms | 228 ms |
| Cloudflare Artifacts · Wrangler simulator | 18.2 | 18.6 | **18.4** | 853 ms | 1,015 ms |

![Local Git push throughput with 16 clients](artifacts-local.svg)

[Run 1](artifacts-1.json) · [Run 2](artifacts-2.json) · [Git clients](fleet.mjs) · [Local binding](../../cf-worker/bench/artifacts-local.mjs) · [Calculation](summarize.mjs)

Each run started with 16 new repos per backend. Each client pushed two warmups, then ten prebuilt one-line commits per round for four rounds. The same client pushed the same commit sequence to both backends. The backends alternated going first. We timed the entire `git push` command. Provisioning, token issuance, commit creation and verification were outside the timer.

Each backend completed **1,280 timed pushes** across both runs. We divided that count by the sum of each backend’s round times (13.46 s and 69.71 s). Every round was included. After each run we cloned all repos, compared every commit ID in order and ran `git fsck --full`. Each backend passed 32 clone checks and matched 1,344 commit IDs including warmups.

- **Machine** — Apple M4, 16 GB RAM, macOS, Node.js 24.21.0, Git 2.39.5. All Git traffic used loopback HTTP.
- **Git for Agents** — [Node server revision](https://github.com/buttercannfly/git-for-agents/commit/0aaa95e215ab14d269cfeb17963d290ef4d4ed0f) with SQLite, the default disk cache, embedded S3 test service and no auth gateway.
- **Cloudflare Artifacts** — Wrangler 4.175.0 with `remote: false`, local persistence and a bearer token for each repo. The simulator uses the machine's Git installation. Its runtime, storage and authentication differ from the Node server.

### Reproduce the local comparison

Run from the project root with Node.js 24, pnpm and Git 2.32+. The first command checks the published results. The rest run two fresh tests. All repos and tokens are local. No Cloudflare account is required.

```sh
node docs/benchmarks/summarize.mjs docs/benchmarks/artifacts-1.json docs/benchmarks/artifacts-2.json
pnpm install --frozen-lockfile
pnpm --dir cf-worker install --frozen-lockfile
pnpm build
results=$(mktemp -d)
node --no-warnings docs/benchmarks/fleet.mjs --artifacts > "$results/first.json"
node --no-warnings docs/benchmarks/fleet.mjs --artifacts > "$results/second.json"
node docs/benchmarks/summarize.mjs "$results/first.json" "$results/second.json"
```

### Isolating the cost of a PUT

[What a small Git push waits for](https://buttercannfly.github.io/git-for-agents/engineering/git-push-throughput/) follows the push through both servers. A separate [storage experiment](inline-packs.mjs) replays the same commits on Git for Agents alone with the default inline threshold or a zero-byte threshold. Both modes run with 0 or 100 ms of extra delay per PUT. Each combination runs twice, reversing the order on the second pass. Compare results within this experiment only. The driver and the Node server share a process and Wrangler is absent.

For 16 repos × 40 timed one-line edits, immediate uploads made 640 PUTs to the embedded S3 test server. With the default 64 KiB inline threshold, SQLite batching made 16 PUTs, **97.5% fewer**. Both trials at each delay gave the same counts. We counted completed automatic uploads, excluded warmup and clone-cache writes, and left nine inline packs per repo in SQLite. The percentage applies to PUT requests in this workload.

[Raw counters and timings](inline-packs.json) · [Calculation](summarize-inline.mjs). The first command checks the report. The remaining commands run eight fresh local trials after `pnpm build`.

```sh
node docs/benchmarks/summarize-inline.mjs
results=$(mktemp -d)
node --no-warnings docs/benchmarks/inline-packs.mjs > "$results/packs.json"
node docs/benchmarks/summarize-inline.mjs "$results/packs.json"
```

### What about hosted Artifacts?

We have no matched production throughput test. Cloudflare sets a [rate limit of 2,000 Git requests per 10 seconds per repo](https://developers.cloudflare.com/artifacts/platform/limits/). A single Git command can issue several HTTP requests. [Archil’s separate hosted benchmark](https://docs.archil.com/reference/benchmarks/git-hosting#throughput) measured 77.9 pushes/s across 50 clients from AWS us-west-2, including commit creation. The client count, network path and timing window differ from this test.

For a managed service, Artifacts provides [repo tokens and server-side forks](https://developers.cloudflare.com/artifacts/concepts/repositories/) and [bills for operations and storage](https://developers.cloudflare.com/artifacts/platform/pricing/). With Git for Agents you operate the runtime, storage and access controls. The [Workers measurements](../deployment.md#reading-the-benchmarks) cover our own Git server running on Durable Objects and R2.

## Small writes over Smart HTTP

![Successful receive-pack requests per second across 16 repositories](throughput.svg)

| Backend | 16 repos, 1 writer each (req/s) | Same test, p95 | 1 repo, 32 writers (req/s) |
| :-- | --: | --: | --: |
| Git for Agents, disk cache off | **1,839.7** | 49.4 ms | 1,686.8 |
| Enroute 0.4.2 dev | 1,287.6 | **14.6 ms** | **2,460.6** |
| Git for Agents, disk cache on | 1,048.3 | 41.3 ms | 1,897.3 |
| Gitea CE 28.4.0 | 13.4 | 1,673.0 ms | 19.2 |
| GitLab CE 19.6.4 | 12.3 | 1,688.1 ms | 18.4 |

This separate protocol test sends HTTP requests directly, skipping Git startup and ref discovery. With the optional disk cache disabled, Git for Agents accepted **8,283 requests with zero errors** in about 4.5 seconds. The cache is on by default. Enroute had the lowest p95 in that workload and accepted the most writes in the single-repo test. One run per configuration gives us a snapshot of a short burst.

- **16 repos (W2)** — The [driver](../../src/bench/benchmark.ts#L488-L538) seeds each repo before timing. One client per repo updates `main`, using the last successful commit as the next parent.
- **1 repo (W1)** — [32 clients](../../src/bench/benchmark.ts#L417-L485) update separate refs in a warm repo. For races on the same branch see [concurrent pushes](../../README.md#when-agents-push-at-the-same-time).
- **Counting** — Each client sends a single-file commit per [HTTP POST](../../src/bench/benchmark.ts#L289-L313) over a persistent connection. Success requires HTTP 200 and Git acknowledgments for both unpacking and the ref update. The driver starts requests for 4.5 seconds, waits for outstanding requests, then divides successes by total elapsed time. Client startup and ref discovery are outside this test.
- **Configuration** — Git for Agents used Node 22.18, SQLite WAL and local VersityGW for S3. `CACHE_DIR=none` disables the optional disk cache. Enroute ran in dev mode. Both accepted unauthenticated writes. Gitea used Basic auth and bare Git repositories. GitLab used a token and the Omnibus stack in Colima. These differences matter when interpreting the rates.

[Original JSON](receive-pack.json) · [Harness](../../src/bench/benchmark.ts). The December 16, 2026 report predates the rename and uses `durableGitPureS3` and `durableGitS3Cached`. It records no source revision. The chart uses `w2_multiRepoFleet16SmallPush.opsPerSec` and a linear scale.

### Run the HTTP benchmark

Use a disposable checkout. The [runner](../../src/bench/benchmark.ts#L1140-L1225) uses fixed local ports and overwrites `benchmark-report.json`. After installing dependencies, set `VGW_BIN`, `ENROUTE_BIN` and `GITEA_BIN` to the paths of your local executables. Select only the targets you have installed. The following commands test both Git for Agents configurations with VersityGW.

```sh
pnpm build
node dist/bench/benchmark.js --targets=durable-pure-s3,durable-s3-cache
```

Append `,enroute,gitea` to compare those backends. The optional `gitlab` target creates public projects in a local test instance. Use only a dedicated disposable instance at `127.0.0.1:19400` with its test account and `GITLAB_PAT`. The [GitLab setup](../../src/bench/benchmark.ts#L1068-L1107) assumes the built-in root user.

## End-to-end git push

| Backend | Run 1 (pushes/s) | Run 2 (pushes/s) | Combined (pushes/s) | Median | p95 |
| :-- | --: | --: | --: | --: | --: |
| Git for Agents | 89.4 | 76.4 | **82.4** | 165 ms | 320 ms |
| Git via `git-http-backend` CGI | 44.5 | 42.6 | **43.5** | 348 ms | 454 ms |

[Run 1](fleet.json) · [Run 2](fleet-repeat.json) · [Test harness](fleet.mjs) · [Calculation](summarize.mjs)

We tested [6590340](https://github.com/buttercannfly/git-for-agents/commit/659034071a137b725debdc7c410ffec7b1a4b9c1) on macOS with Git 2.39.5 and Node 22.18. Both servers used loopback HTTP without authentication. Git for Agents used on-disk SQLite, the embedded S3 test server and no optional disk cache. The Node CGI adapter started Git's stock HTTP backend for each request against bare repos.

Each run used 16 clients and 16 repos. Each client pushed two warmups and then ten prebuilt one-line edits per round for four rounds. The backends took turns going first. Timings include Git startup, ref discovery, packing and the push response. The combined rate divides **1,280 pushes per backend** by that backend's total timed wall time. Round rates ranged from 51.1 to 106.0 for Git for Agents and 39.0 to 46.1 for CGI. Each backend passed 32 fresh-clone checks and 32 runs of `git fsck --full`. All 1,344 commit IDs per backend matched, including warmups.

From the repository root, use Node.js 24 or 22.19+, pnpm and Git with `git-http-backend`. The first command checks the published samples. The remaining commands run a new local experiment in temporary directories.

```sh
node docs/benchmarks/summarize.mjs
pnpm install --frozen-lockfile
pnpm build
results=$(mktemp -d)
node --no-warnings docs/benchmarks/fleet.mjs > "$results/first.json"
node --no-warnings docs/benchmarks/fleet.mjs > "$results/second.json"
node docs/benchmarks/summarize.mjs "$results/first.json" "$results/second.json"
```

## Linux import in one push

In the [initial import](../../src/bench/linux-kernel-bench.ts#L431-L456), the Node server with disk cache off recorded **90,604 objects from one `git push`** in 4.49 seconds. The [report](linux-6.12.json) records the object count after import and verifies the tree on a fresh clone. This is one successful example. The [hosted Artifacts limit](https://developers.cloudflare.com/artifacts/platform/limits/) of 50,000 objects and 64 MiB per push would require splitting a push of that object count. Other import methods have their own rules.

## Eight branches in a large repo

The [Linux 6.12 snapshot](linux-6.12.json) contained 26 commits and 90,604 packed objects in a 256 MiB pack. The [test](../../src/bench/linux-kernel-bench.ts#L625-L720) pushed eight small commits to separate branches with Git CLI and checked that all eight branches appeared on every backend.

| Backend | Time for all 8 pushes | Cold full clone |
| :-- | --: | --: |
| Git for Agents, disk cache off | 342 ms | 4.70 s |
| Git for Agents, disk cache on | 341 ms | 4.03 s |
| Enroute | 352 ms | 2.28 s |
| Gitea | 1,181 ms | 2.56 s |

This test measured a single burst. Git for Agents and Enroute finished the pushes within 11 ms of each other. Enroute and Gitea finished cold clones sooner.
