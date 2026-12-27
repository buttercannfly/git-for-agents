# Git write benchmarks

[Project README](../../README.md) · [简体中文](README.zh-CN.md) · [Cloudflare results](../deployment.md#reading-the-benchmarks)

How much can a service accept when every task pushes to its own repo? The first test measures the HTTP request that updates the remote. The second times the whole `git push` command. Both ran locally on an Apple M4 with 16 GB of RAM.

## Small writes over Smart HTTP

| Backend | 16 repos, 1 writer each (req/s) | Same test, p95 | 1 repo, 32 writers (req/s) |
| :-- | --: | --: | --: |
| Git for Agents, disk cache off | **1,839.7** | 49.4 ms | 1,686.8 |
| Enroute 0.4.2 dev | 1,287.6 | **14.6 ms** | **2,460.6** |
| Git for Agents, disk cache on | 1,048.3 | 41.3 ms | 1,897.3 |
| Gitea CE 28.4.0 | 13.4 | 1,673.0 ms | 19.2 |
| GitLab CE 19.6.4 | 12.3 | 1,688.1 ms | 18.4 |

The [README chart](throughput.svg) shows the first numeric column. With the optional disk cache disabled, Git for Agents accepted **8,283 requests with zero errors** in about 4.5 seconds. The cache is on by default. Enroute had the lowest p95 in that workload and accepted the most writes in the single-repo test. One run per configuration gives us a snapshot of a short burst.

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

## Eight branches in a large repo

The [Linux 6.12 snapshot](linux-6.12.json) contained 26 commits and 90,604 packed objects in a 256 MiB pack. The [test](../../src/bench/linux-kernel-bench.ts#L625-L720) pushed eight small commits to separate branches with Git CLI and checked that all eight branches appeared on every backend.

| Backend | Time for all 8 pushes | Cold full clone |
| :-- | --: | --: |
| Git for Agents, disk cache off | 342 ms | 4.70 s |
| Git for Agents, disk cache on | 341 ms | 4.03 s |
| Enroute | 352 ms | 2.28 s |
| Gitea | 1,181 ms | 2.56 s |

This test measured a single burst. Git for Agents and Enroute finished the pushes within 11 ms of each other. Enroute and Gitea finished cold clones sooner.
