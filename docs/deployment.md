# Running Git for Agents

[README](../README.md) · [简体中文](deployment.zh-CN.md)

Start in the repository root with Git 2.28+, pnpm and Node.js 24 or 22.19+. The shell commands below use a POSIX shell.

> [!IMPORTANT]
> The example server accepts Git and admin requests without authenticating callers. Keep the local example on loopback. Before any public deployment, enforce per-repo permissions on reads and writes, restrict `/_admin` to operators and check every route to the origin, including the default Worker hostname.

## Local Worker

Wrangler emulates Durable Objects and R2 locally. Start it in one terminal.

```sh
cd cf-worker
pnpm install --frozen-lockfile
pnpm dev --local --ip 127.0.0.1
```

In a second terminal, try a handoff. These two directories stand in for separate sandboxes. The first push uses a fresh, single-segment repo ID. Both `rev-parse` commands should print the same commit ID.

```sh
work=$(mktemp -d)
base=http://127.0.0.1:18787
repo=task-$(basename "$work")

git init -q -b main "$work/a"
printf 'draft\n' > "$work/a/plan.md"
git -C "$work/a" add plan.md
git -C "$work/a" -c user.name=Agent -c user.email=agent@example.invalid commit -qm "Save draft"
git -C "$work/a" push "$base/$repo.git" HEAD:refs/heads/main
git -C "$work/a" rev-parse HEAD

git clone "$base/$repo.git" "$work/b"
git -C "$work/b" rev-parse HEAD
git -C "$work/b" fsck --full
```

The working copies stay under `$work`. The Worker keeps its local state in `cf-worker/.wrangler`. To inspect this test repo from the same terminal, use the following commands. `flush` consolidates inline packs and `sweep` cleans up eligible unreferenced packs. Both change storage.

```sh
curl "$base/healthz"
curl "$base/_admin/repos/$repo/stats"
curl -X POST "$base/_admin/repos/$repo/flush"
curl -X POST "$base/_admin/repos/$repo/sweep"
```

To run the 13 protocol checks, keep the Worker running and use the repository root. The [test suite](../src/bench/cf-do-verify.ts) creates and removes temporary repos.

```sh
pnpm install --frozen-lockfile
TARGET_URL=http://127.0.0.1:18787 pnpm run verify:cf-do
```

## Cloudflare

Each repository maps to one [Durable Object](../cf-worker/src/repo-do.ts) with its own [SQLite database](../cf-worker/src/do-sql.ts). [The Worker](../cf-worker/src/index.ts) routes Git requests and streams cached packs from R2.

For a new deployment, choose a Worker name and an R2 bucket in [wrangler.jsonc](../cf-worker/wrangler.jsonc). The checked-in names belong to the original demo. Preserve the bindings `REPO_DO` and `R2`. Configure access controls **before deploying**. The example config enables `workers_dev`.

```sh
cd cf-worker
pnpm install --frozen-lockfile
pnpm exec wrangler login
pnpm exec wrangler r2 bucket create my-agent-packs
pnpm run typecheck
pnpm run deploy
```

Use the same bucket name in the command and config. Skip bucket creation if it already exists. Test your largest import and first full clone against your Worker's request, CPU and memory limits. Pack parsing and cold clone assembly can be expensive.

## Node.js and S3

Use a persistent directory for the SQLite databases and an existing S3-compatible bucket. The [Node gateway](../src/http/gateway.ts) opens repositories on demand and [evicts idle engines](../src/repo/repo-resolver.ts) when the active set exceeds its limit (64 by default). Route writes for a given repo to one owner. The write queue is local to that process.

Set `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` in the server environment. The example below assumes these four variables are already set.

```sh
pnpm install --frozen-lockfile
pnpm run build
DATA_DIR="$PWD/.data" CACHE_DIR=none pnpm start
```

The default URL is `http://127.0.0.1:8787`. To run the two-workspace example, change `base` to that URL. Back up SQLite and the bucket together. S3 alone lacks the refs, object index and unflushed packs.

## Configuration

[Node environment variables](../src/server.ts) and [engine defaults](../src/config.ts)

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | HTTP listener |
| `DATA_DIR` | `.data` | Persistent SQLite files under `db/` |
| `S3_REGION` | `us-east-1` | Request signing region |
| `S3_KEY_PREFIX` | Empty | Object key prefix |
| `S3_FORCE_PATH_STYLE` | `true` | Set `false` for virtual-hosted addressing |
| `CACHE_DIR` | `<DATA_DIR>/cache` | Optional disk cache. Set `none` or `false` to disable |
| `CACHE_MAX_MB` | `256` | Disk cache capacity in MiB |

Both runtimes use five tables. `meta` stores HEAD and schema information, `refs` maps names to object IDs, `packs` tracks pack locations and inline data, `objects` indexes offsets and delta bases, and `commits` stores ancestry for fetch negotiation. See the [Node schema](../src/repo/sqlite-schema.ts) and [Durable Object schema](../cf-worker/src/do-sql.ts).

## Reading the benchmarks

The [Git for Agents run](../cf-do-report.json) used our own public Worker with an APAC R2 bucket. For the separate [Cloudflare Artifacts local simulation](benchmarks/README.md#cloudflare-artifacts-local-simulator), see the write benchmarks. The median empty-request round trip through the proxy was about 369 ms. Gitea and GitLab ran on localhost. The [dashboard](https://buttercannfly.github.io/git-for-agents/benchmarks/workers/) shows different network paths and workloads, so the ratios cannot establish a general speedup.

| Workload | Observation | How to interpret it |
| --- | --- | --- |
| W1 · 32 concurrent writers in one repo | 70.4 requests/s | Synthetic receive-pack requests to independent refs |
| W2 · 32 warm repos | 519 requests in 6.44 s, zero errors | 80.5 requests/s across the fleet |
| W3 · 256 KiB pushes, concurrency 8 | 565 ms median R2 time | Cross-region writes can dominate latency |
| W4 · cached full clones | 98 cache hits, zero increase in the read counter | Measures the warm pack path. Ref discovery can still access the Durable Object |
| W5 · incremental fetch, concurrency 16 | 12.1 requests/s | Depends on negotiation and object range reads |
| W6 · Git CLI | Median push 1.43 s, full clone 4.00 s, fetch 3.33 s | Client timings include the protocol round trips |
| W7 · 583 objects after 40 small pushes | 104 KiB in SQLite after flushing | Excludes R2 data. The test allows a manual flush to finish the run |

A full-clone cache hit requires the same ref version, all advertised tips, no shallow limit and no client `have` objects. The [benchmark script](../src/bench/cf-do-bench.ts) measures these requests separately from incremental fetches.

To run your own benchmark, use a disposable checkout and a dedicated local Worker. The command **overwrites `cf-do-report.json`** and writes test repositories. Never point it at the public demo.

```sh
LOCAL_WORKERD_URL=http://127.0.0.1:18787 pnpm run bench:cf-do
```
