# Git for Agents

**面向 AI 编程智能体的高吞吐、自托管 Git 服务器。** 每个任务一个仓库，首次推送自动建仓。换个沙箱，执行 `git clone` 就能从上次推送的提交继续开发。

[中文网站](https://buttercannfly.github.io/git-for-agents/zh-cn/) · [English](README.md) · [本地试用](#本地试用) · [性能对比](docs/benchmarks/README.zh-CN.md) · [部署指南](docs/deployment.zh-CN.md)

## 95.1 次推送/秒 · S3 PUT 减少 97.5%

同一台 Apple M4 上的两项本机测试，16 个客户端各写一个仓库。

[![两项本机实测。Git for Agents 每秒完成 95.1 次推送，Artifacts 本地模拟器为 18.4 次。另一项实验中，批量上传将 S3 PUT 从 640 次降至 16 次。](docs/benchmarks/local-results.zh-CN.svg)](docs/benchmarks/README.zh-CN.md)

- [**推送吞吐量**](docs/benchmarks/README.zh-CN.md#cloudflare-artifacts-本地模拟器) · 每个后端各计时 1,280 次完整的 `git push`。Node.js 版使用模拟 S3，未接入鉴权网关。[Cloudflare Artifacts 本地模拟器](https://developers.cloudflare.com/artifacts/guides/local-development/)使用仓库令牌，每秒完成 18.4 次。此次未测 Artifacts 云端性能。
- [**S3 PUT 请求数**](docs/benchmarks/README.zh-CN.md#小包批量上传) · 在 Git for Agents 上重放同样的 640 次小推送。逐包上传需要 640 次 PUT，先把小包写入 SQLite 再批量上传只需 **16 次 PUT**。

[阅读英文技术文章](https://buttercannfly.github.io/git-for-agents/engineering/git-push-throughput/)，了解每次对象写入多等 100 毫秒时，推送速度会怎样变化。

## Git for Agents 与 Cloudflare Artifacts 对比

| 部署与使用 | Git for Agents | Cloudflare Artifacts |
| :-- | :-- | :-- |
| 托管方式 | 自行部署 Node.js + S3 或 Workers + R2 | Cloudflare 托管 |
| 首次推送 | 推送到新地址即可建仓 | 先用 [API 或 Workers 绑定建仓](https://developers.cloudflare.com/artifacts/concepts/repositories/)，再推送 |
| 访问控制 | 由你的网关鉴权 | [内置仓库级令牌](https://developers.cloudflare.com/artifacts/api/git-protocol/) |
| 大仓导入 | [Linux 快照实测](docs/benchmarks/README.zh-CN.md#一次推送导入-linux-快照)中，Node 版一次推送写入 90,604 个对象 | [单次上限为 50,000 个对象、64 MiB](https://developers.cloudflare.com/artifacts/platform/limits/) |

如果你在找 [Cloudflare Artifacts 的自托管替代方案](https://buttercannfly.github.io/git-for-agents/cloudflare-artifacts-alternative/)，可以进一步比较权限管理、存储和推送限制。

## 每个任务一个仓库

要[跨沙箱保留 Agent 的代码](https://buttercannfly.github.io/git-for-agents/guides/sandbox-handoff/)，可以给每个任务分配一个地址，例如 `/task-42.git`，就能用标准 Git 推送代码，无需单独调用建仓 API。沙箱释放后，新沙箱克隆同一地址，就可以从上次推送的提交继续开发。

![沙箱 A 把提交 2d84bc8 推送到 task-42.git，沙箱 B 克隆后取回同一个提交。](docs/handoff.svg)

每个仓库都有独立的 SQLite 数据库和写入队列。小包先留在 SQLite，攒够一批再上传。在[存储实验](#同样是-500-次推送)中，**100 个仓库各推送 5 次小改动，编辑阶段新增的 S3 PUT 请求总数为 0**。

这套 TypeScript 服务端可以自托管在 [Node.js、SQLite 和 S3](https://buttercannfly.github.io/git-for-agents/guides/git-server-s3/) 或 [Cloudflare Workers、Durable Objects 和 R2](https://buttercannfly.github.io/git-for-agents/guides/git-server-cloudflare-workers/) 上，两种部署方式都支持 Git Smart HTTP v1/v2。

## 本地试用

准备好 Git 2.28+、Node.js 22.19+ 或 24 和 pnpm。[演示脚本](src/examples/handoff.ts)使用临时目录和本地模拟的 S3 服务，无需云账号或密钥。

```sh
git clone https://github.com/buttercannfly/git-for-agents.git
cd git-for-agents
pnpm install --frozen-lockfile
pnpm demo
```

想先快速跑一遍，可以用 `pnpm demo 2 2` 恢复两个仓库，核对六个提交。

默认情况下，脚本先推送 **100 个项目**，每个项目再保存五版，然后删除原工作区。保留 SQLite 和对象存储数据，重启 Git 服务后，脚本将每个仓库克隆到新目录，逐一核对提交 ID 和工作区内容。

```text
PASS  100/100 repos recovered, 600 matching commits, 100 clean fsck checks
```

想自己推一次代码，可以[在本机启动 Worker，试试两个沙箱交接](docs/deployment.zh-CN.md#本地-worker)。只想试试克隆，可以直接运行 `git clone https://durable-git-do.aipexassistant.workers.dev/demo.git`。

## 同样是 500 次推送

一次 `git push` 不一定要向对象存储写入一个新对象。下面两组本地实验中，小改动的总次数相同，分布在不同数量的仓库里。初次导入、小推送和首次克隆三列统计的是模拟 S3 服务成功处理的 PUT 请求数。

| 工作负载 | 初次导入 | **500 次小推送** | 首次完整克隆 | 核对通过的提交 |
| :-- | --: | --: | --: | --: |
| 100 个仓库，每仓改 5 次 | 100 | **0** | 100 | 600 / 600 |
| 1 个仓库，连续改 500 次 | 1 | **15** | 1 | 501 / 501 |

每个仓库初始都带一个 128 KiB 的二进制文件。之后每次只改一行 HTML，单独提交并推送。运行 `pnpm demo 100 5` 和 `pnpm demo 1 500` 即可复现。PUT 计数只反映对象写入次数，实际成本还要算上 SQLite 写入、读取和计算等开销。

- **不超过 64 KiB 的小包**直接存入该仓库的 SQLite。累计超过 32 个内联包或 2 MiB 后，后台合并上传。单仓实验里，每 33 个包合并一次，上传了 15 批，最后 5 个仍在 SQLite 中。
- **超过 64 KiB 的大包**先写进对象存储，随后在 SQLite 事务中提交索引和分支引用的变更。
- **首次完整克隆**可以生成按引用版本标识的缓存。后续请求命中后，服务端从对象存储直接流式返回 pack。浅克隆和增量拉取走单独的读取路径。

源码见 [Node 写入流程](src/repo/repo-engine.ts)、[Worker 路由](cf-worker/src/index.ts)和[存储参数](src/config.ts)。

如果上传中途进程崩溃，已推送的提交还在吗？我们[在三个时点强制终止了服务器进程](https://buttercannfly.github.io/git-for-agents/engineering/git-pack-recovery/)。保留原 SQLite 卷重启后，每次都核对了全部 34 个提交。

## 多个 Agent 同时推送

每个仓库独立串行更新引用。如果两个 Agent 从同一个提交出发，同时更新 `main`，后提交的一方需要先拉取最新内容再处理差异。独立任务可以各用一个仓库，共享历史的任务也可以分支协作。

| Git for Agents 在 Cloudflare Workers 上的实测 | 结果 |
| :-- | :-- |
| 8 个请求基于同一个旧版本更新 `main` | 1 个成功，7 个因引用过期被拒绝 |
| 8 个请求分别更新 8 条分支 | 8 个全部成功 |
| 98 次请求已缓存的完整克隆包 | 命中 98 次，记录到的对象索引读取次数增量为 0 |

[Worker 原始报告](cf-do-report.json) · [如何读这些数据](docs/deployment.zh-CN.md#如何看压测结果) · [Worker 交互看板](https://buttercannfly.github.io/git-for-agents/benchmarks/workers/)

## 部署前须知

> [!IMPORTANT]
> 服务端未内置仓库鉴权。请在入口处对 Git 读写请求做授权检查，将 `/_admin` 限制在受信网络内。仓库地址只用一段路径，例如 `/task-42.git`。

请同时保留 **SQLite 和对象存储**。SQLite 保存引用、对象索引和最近的小包。只有 Node 的可选磁盘缓存可以丢弃。重新克隆能恢复已推送的 Git 历史，未提交文件、密钥和运行中的进程由应用另行管理。

[部署到 Cloudflare](docs/deployment.zh-CN.md#cloudflare) · [运行 Node.js 与 S3](docs/deployment.zh-CN.md#nodejs-与-s3) · [配置说明](docs/deployment.zh-CN.md#配置说明)

## 其他 Git 服务对比

在单独的 [Smart HTTP 压测](docs/benchmarks/README.zh-CN.md#smart-http-小写入)中，Node 版关闭磁盘缓存后，16 个仓库合计每秒处理约 **1,840 次小型 `git-receive-pack` 请求**。详见 [Enroute、Gitea 和 GitLab 对比](docs/benchmarks/README.zh-CN.md#smart-http-小写入)与[原生 Git CGI 对比](docs/benchmarks/README.zh-CN.md#端到端-git-push)。

## 验证引擎

```sh
pnpm run test:unit
pnpm run verify:formal
```

[验证套件](src/verify/run-all.ts)执行有界状态模型检查，与原生 Git 做差分测试，模拟并发写入和存储故障，并通过 HTTP 测试真实 Git 客户端。结果写入 `verification-report.json`。另见 [TLA+ 规约](docs/spec/GitForAgents.tla)和[协议测试](src/verify/e2e-conformance.ts)。
