# Git 写入性能对比

[项目首页](../../README.zh-CN.md) · [English](README.md) · [Git for Agents 的 Workers 实测](../deployment.zh-CN.md#如何看压测结果)

## Cloudflare Artifacts 本地模拟器

**16 个本地 Git 客户端同时向各自的仓库推送，速度如何？** 我们在同一台电脑上分别运行 Git for Agents 的 Node 版和 Cloudflare 官方的 [Wrangler 模拟器](https://developers.cloudflare.com/artifacts/guides/local-development/)。这些结果只反映本地开发环境的表现。

| 本地后端 | 第一次（次/秒） | 第二次（次/秒） | 合并（次/秒） | 中位耗时 | p95 |
| :-- | --: | --: | --: | --: | --: |
| Git for Agents · Node.js | 93.0 | 97.3 | **95.1** | 153 ms | 228 ms |
| Cloudflare Artifacts · Wrangler 模拟器 | 18.2 | 18.6 | **18.4** | 853 ms | 1,015 ms |

![16 个客户端的本机 Git 推送吞吐量](artifacts-local.zh-CN.svg)

[第一次记录](artifacts-1.json) · [第二次记录](artifacts-2.json) · [Git 客户端](fleet.mjs) · [本地绑定](../../cf-worker/bench/artifacts-local.mjs) · [统计脚本](summarize.mjs)

每次测试都在两个后端各建 16 个新仓库。每个客户端先推送两次预热，再进行四轮测试，每轮推送 10 个预先准备好的一行改动。同一个客户端向两边推送的提交序列完全一致。两个后端轮流先测。计时覆盖完整的 `git push` 命令，建仓、签发令牌、创建提交和校验都在计时之外。

两次测试合计，每个后端完成 **1,280 次计时推送**。将推送次数除以各自所有轮次的总耗时（13.46 秒和 69.71 秒）得到合并吞吐量。每次测试结束后，重新克隆所有仓库，按顺序核对每个提交 ID，并执行 `git fsck --full`。两边各通过 32 次克隆校验，含预热在内各核对了 1,344 个提交 ID，全部一致。

- **机器**　Apple M4，16 GB 内存，macOS，Node.js 24.21.0，Git 2.39.5。Git 请求均走本机 HTTP。
- **Git for Agents**　[Node 版测试代码](https://github.com/buttercannfly/git-for-agents/commit/0aaa95e215ab14d269cfeb17963d290ef4d4ed0f)使用 SQLite、默认开启的磁盘缓存和内置模拟 S3，未接入鉴权网关。
- **Cloudflare Artifacts**　Wrangler 4.175.0 设置 `remote: false`，数据保存在本机，使用各仓库的 Bearer 令牌。模拟器依赖本机 Git，运行时、存储和鉴权方式与 Node 版不同。

### 本机复测

在项目根目录使用 Node.js 24、pnpm 和 Git 2.32+。第一条命令复算随项目发布的两份记录，其余命令重新测试两次。仓库和令牌均在本机生成，无需 Cloudflare 账号。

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

### 小包批量上传

在 Git for Agents 的独立[存储实验](inline-packs.mjs)中，16 个仓库各接收 40 次计时推送，每次只改一行。把内联阈值设为 0 时，640 次小推送触发 640 次 PUT。使用默认的 64 KiB 阈值，先写 SQLite 再批量上传，只触发 16 次 PUT，**请求减少 97.5%**。两种配置都使用本地模拟 S3。统计包含自动上传，不含预热和克隆缓存的写入。

每种配置分别测试 0 和 100 毫秒的额外写入延迟，各跑两轮。两种延迟下的请求数相同。每轮结束后，默认配置下每个仓库仍有 9 个小包保存在 SQLite 中。百分比仅指这组实验的 PUT 请求数。

[原始数据](inline-packs.json) · [英文架构文章](https://buttercannfly.github.io/git-for-agents/engineering/git-push-throughput/) · [重新运行实验](README.md#isolating-the-cost-of-a-put)

在项目根目录执行 `node docs/benchmarks/summarize-inline.mjs` 即可复算。

### 如何看待托管版的性能

我们没有在相同条件下测量线上托管版。Cloudflare 公布的[每仓每 10 秒 2,000 次 Git 请求](https://developers.cloudflare.com/artifacts/platform/limits/)是限流阈值，一次 Git 命令可能发出多个 HTTP 请求。[Archil 的独立云端测试](https://docs.archil.com/reference/benchmarks/git-hosting#throughput)从 AWS us-west-2 发起，50 个客户端合计每秒完成 77.9 次推送，含创建提交的耗时。客户端数量、网络路径和计时范围均与本机测试不同。

Artifacts 提供[仓库级令牌和服务端 fork](https://developers.cloudflare.com/artifacts/concepts/repositories/)，按[操作和存储量](https://developers.cloudflare.com/artifacts/platform/pricing/)计费。使用 Git for Agents 时，你负责维护运行环境、存储和访问控制。[项目的 Workers 实测](../deployment.zh-CN.md#如何看压测结果)使用我们自行部署在 Durable Objects 和 R2 上的 Git 服务。

## Smart HTTP 小写入

![16 仓每秒成功的 receive-pack 请求数](throughput.zh-CN.svg)

| 方案 | 16 仓，每仓 1 个客户端（请求/秒） | 同场景 p95 | 单仓 32 并发（请求/秒） |
| :-- | --: | --: | --: |
| Git for Agents，关闭磁盘缓存 | **1,839.7** | 49.4 ms | 1,686.8 |
| Enroute 0.4.2 dev | 1,287.6 | **14.6 ms** | **2,460.6** |
| Git for Agents，开启磁盘缓存 | 1,048.3 | 41.3 ms | 1,897.3 |
| Gitea CE 28.4.0 | 13.4 | 1,673.0 ms | 19.2 |
| GitLab CE 19.6.4 | 12.3 | 1,688.1 ms | 18.4 |

这组独立测试直接发送 HTTP 请求，跳过 Git 启动和远端引用查询。关闭可选磁盘缓存时，Git for Agents 在约 4.5 秒内**成功处理 8,283 次请求，零错误**。默认配置会开启磁盘缓存。Enroute 在多仓测试中的 p95 延迟最低，在单仓测试中的吞吐量最高。每种配置只测了一轮，数据反映短时突发负载下的表现。

- **16 仓并发（W2）**　[压测脚本](../../src/bench/benchmark.ts#L488-L538)先初始化每个仓库，再开始计时。每仓一个客户端连续更新 `main`，每次都以上次推送成功的提交为父提交。
- **单仓并发（W1）**　[32 个客户端](../../src/bench/benchmark.ts#L417-L485)分别更新同一预热仓库中的不同引用。多个客户端抢写同一分支时的行为见[并发推送](../../README.zh-CN.md#多个-agent-同时推送)。
- **计数方式**　每个客户端复用 HTTP 连接，每次 [POST 请求](../../src/bench/benchmark.ts#L289-L313)发送一个只涉及单个文件的提交。只有收到 HTTP 200，且 Git 确认解包和更新引用都成功，才计入吞吐量。脚本连续发起请求 4.5 秒，等待所有在途请求结束后，用成功次数除以总耗时。计时不含 Git 客户端启动和查询远端引用。
- **运行配置**　Git for Agents 使用 Node 22.18、SQLite WAL 和本机 VersityGW 提供的 S3 接口，`CACHE_DIR=none` 关闭可选磁盘缓存。Enroute 使用开发模式。两者都没有启用鉴权。Gitea 使用 Basic 鉴权和裸 Git 仓库，GitLab 在 Colima 中运行 Omnibus 并使用令牌鉴权。比较数据时要考虑这些配置差异。

[原始 JSON](receive-pack.json) · [压测脚本](../../src/bench/benchmark.ts)。2026 年 12 月 16 日的报告生成于项目更名前，沿用 `durableGitPureS3` 和 `durableGitS3Cached` 两个字段名，未记录源码提交号。图表按 `w2_multiRepoFleet16SmallPush.opsPerSec` 的数值等比例绘制。

### 复测 HTTP 写入

请用临时源码副本。[脚本](../../src/bench/benchmark.ts#L1140-L1225)使用固定本机端口，运行后会覆盖 `benchmark-report.json`。安装项目依赖后，按需设置 `VGW_BIN`、`ENROUTE_BIN` 和 `GITEA_BIN`，分别指向本地可执行文件。只需选择已安装的测试目标。下面的命令使用 VersityGW 测量两种磁盘缓存配置。

```sh
pnpm build
node dist/bench/benchmark.js --targets=durable-pure-s3,durable-s3-cache
```

在目标列表末尾追加 `,enroute,gitea` 可同时对比这两个后端。可选的 `gitlab` 目标会在本地测试实例上创建公开项目。请仅使用位于 `127.0.0.1:19400` 的一次性测试实例及其测试账号和 `GITLAB_PAT`。[GitLab 测试配置](../../src/bench/benchmark.ts#L1068-L1107)使用内置 root 用户。

## 端到端 git push

| 方案 | 第一次（次/秒） | 第二次（次/秒） | 合并（次/秒） | 中位耗时 | p95 |
| :-- | --: | --: | --: | --: | --: |
| Git for Agents | 89.4 | 76.4 | **82.4** | 165 ms | 320 ms |
| Git 原生 `git-http-backend` CGI | 44.5 | 42.6 | **43.5** | 348 ms | 454 ms |

[第一次记录](fleet.json) · [第二次记录](fleet-repeat.json) · [实测脚本](fleet.mjs) · [统计脚本](summarize.mjs)

测试版本为 [6590340](https://github.com/buttercannfly/git-for-agents/commit/659034071a137b725debdc7c410ffec7b1a4b9c1)，环境为 macOS、Git 2.39.5 和 Node 22.18。两个服务均使用本机 HTTP，关闭鉴权。Git for Agents 使用磁盘上的 SQLite 和内置模拟 S3，关闭可选磁盘缓存。对照组使用裸 Git 仓库，Node CGI 适配器为每次 HTTP 请求启动原生 Git 后端进程。

每次测试有 16 个客户端和 16 个仓库。每个客户端先推送两次预热，再进行四轮测试，每轮各推送 10 个预先准备好的一行改动。两个后端交替先测。计时覆盖 Git 启动、查询远端引用、打包和等待推送响应。合并吞吐量按**每个后端 1,280 次推送**除以该后端的总计时得出。Git for Agents 各轮为 51.1 到 106.0 次/秒，CGI 为 39.0 到 46.1 次/秒。每个后端各完成 32 次全新克隆并全部通过 `git fsck --full`，含预热在内各核对了 1,344 个提交 ID，全部一致。

在仓库根目录运行，准备好 Node.js 24 或 22.19+、pnpm 和带 `git-http-backend` 的 Git。第一条命令复算随仓库发布的结果，其余命令使用临时目录重新测试。

```sh
node docs/benchmarks/summarize.mjs
pnpm install --frozen-lockfile
pnpm build
results=$(mktemp -d)
node --no-warnings docs/benchmarks/fleet.mjs > "$results/first.json"
node --no-warnings docs/benchmarks/fleet.mjs > "$results/second.json"
node docs/benchmarks/summarize.mjs "$results/first.json" "$results/second.json"
```

## 一次推送导入 Linux 快照

[首次导入时](../../src/bench/linux-kernel-bench.ts#L431-L456)，关闭磁盘缓存的 Node 版在 4.49 秒内通过**一次 `git push` 写入 90,604 个对象**。[报告](linux-6.12.json)记录了导入后的对象数，重新克隆后也核对了文件树。这是一次成功的推送样本。按 [Artifacts 托管版单次推送上限](https://developers.cloudflare.com/artifacts/platform/limits/)（50,000 个对象、64 MiB），同样数量的对象需要分批推送。其他导入方式有各自的规则。

## 大仓库的 8 个分支同时推送

[Linux 6.12 源码快照](linux-6.12.json)包含 26 个提交、90,604 个已打包对象，pack 大小为 256 MiB。[实测脚本](../../src/bench/linux-kernel-bench.ts#L625-L720)通过 Git 命令行并发推送 8 个小提交，分别写入不同分支，随后确认各后端都能列出这 8 个分支。

| 方案 | 8 次推送全部完成 | 冷启动完整克隆 |
| :-- | --: | --: |
| Git for Agents，关闭磁盘缓存 | 342 ms | 4.70 s |
| Git for Agents，开启磁盘缓存 | 341 ms | 4.03 s |
| Enroute | 352 ms | 2.28 s |
| Gitea | 1,181 ms | 2.56 s |

这次只测了一批并发推送。Git for Agents 和 Enroute 完成推送的时间相差不超过 11 ms。冷启动完整克隆时，Enroute 和 Gitea 都更快。
