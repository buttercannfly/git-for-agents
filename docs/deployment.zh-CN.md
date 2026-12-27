# 运行 Git for Agents

[返回中文首页](../README.zh-CN.md) · [English](deployment.md)

从项目根目录开始。准备 Git 2.28+、pnpm、Node.js 24 或 22.19+ 和支持 POSIX 命令的终端。

> [!IMPORTANT]
> 示例服务端本身不校验 Git 客户端和管理请求的身份。本地演示只监听回环地址。对外部署前，按仓库检查读写权限，将 `/_admin` 限制为仅供运维人员访问，并检查包括 Worker 默认域名在内的所有入口。

## 本地 Worker

Wrangler 在本机模拟 Durable Objects 和 R2。在第一个终端启动服务。

```sh
cd cf-worker
pnpm install --frozen-lockfile
pnpm dev --local --ip 127.0.0.1
```

在第二个终端用两个独立目录模拟沙箱交接。首次推送使用一个新的仓库 ID，路径只有一段。两条 `rev-parse` 命令应输出相同的提交 ID。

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

工作区保留在 `$work` 下，Worker 的本地数据位于 `cf-worker/.wrangler`。在同一个终端里可以检查测试仓库。`flush` 合并内联包，`sweep` 清理符合条件的无引用包，两者都会修改存储。

```sh
curl "$base/healthz"
curl "$base/_admin/repos/$repo/stats"
curl -X POST "$base/_admin/repos/$repo/flush"
curl -X POST "$base/_admin/repos/$repo/sweep"
```

运行 13 项协议检查时，保持 Worker 运行并从项目根目录执行以下命令。[测试套件](../src/bench/cf-do-verify.ts)会创建和清理临时仓库。

```sh
pnpm install --frozen-lockfile
TARGET_URL=http://127.0.0.1:18787 pnpm run verify:cf-do
```

## Cloudflare

每个仓库对应一个 [Durable Object](../cf-worker/src/repo-do.ts)，有独立的 [SQLite 数据库](../cf-worker/src/do-sql.ts)。[Worker](../cf-worker/src/index.ts) 负责分发 Git 请求，并从 R2 流式返回已缓存的 pack。

首次部署时，在 [wrangler.jsonc](../cf-worker/wrangler.jsonc) 中填写自己的 Worker 名和 R2 桶名。仓库中的默认名称来自原演示环境。保留 `REPO_DO` 和 `R2` 两个绑定名。示例配置启用了 `workers_dev`，**部署前先设置访问控制**。

```sh
cd cf-worker
pnpm install --frozen-lockfile
pnpm exec wrangler login
pnpm exec wrangler r2 bucket create my-agent-packs
pnpm run typecheck
pnpm run deploy
```

建桶命令里的 `my-agent-packs` 要与配置文件里的桶名一致。已有桶可以跳过建桶步骤。用预计最大的导入包和首次完整克隆测试 Worker 的请求、CPU 和内存预算，解包和冷克隆组包都会消耗资源。

## Node.js 与 S3

给 SQLite 数据库准备持久化目录，并创建一个兼容 S3 的存储桶。[Node 网关](../src/http/gateway.ts)按需打开仓库，活跃仓库数超出上限（默认 64）时会[关闭空闲引擎](../src/repo/repo-resolver.ts)。写队列由进程维护，请把同一仓库的写请求路由到同一进程。

先在服务端环境中配置 `S3_ENDPOINT`、`S3_BUCKET`、`S3_ACCESS_KEY_ID` 和 `S3_SECRET_ACCESS_KEY`。下列命令假设这四个变量均已设置。

```sh
pnpm install --frozen-lockfile
pnpm run build
DATA_DIR="$PWD/.data" CACHE_DIR=none pnpm start
```

默认地址为 `http://127.0.0.1:8787`。把前面双工作区示例中的 `base` 换成这个地址即可试用。备份时要同时保留 SQLite 和对象存储。单靠 S3 无法找回引用、对象索引和尚未合并到桶中的小包。

## 配置说明

[Node 环境变量](../src/server.ts)和[引擎默认值](../src/config.ts)

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | HTTP 监听地址和端口 |
| `DATA_DIR` | `.data` | SQLite 持久化文件位于其 `db/` 子目录 |
| `S3_REGION` | `us-east-1` | 请求签名区域 |
| `S3_KEY_PREFIX` | 空 | 对象键前缀 |
| `S3_FORCE_PATH_STYLE` | `true` | 设为 `false` 时使用虚拟主机寻址 |
| `CACHE_DIR` | `<DATA_DIR>/cache` | 可丢弃的磁盘缓存，设为 `none` 或 `false` 禁用 |
| `CACHE_MAX_MB` | `256` | 磁盘缓存容量，单位 MiB |

两种运行环境都使用五张表。`meta` 存储 HEAD 和结构版本，`refs` 保存引用名与对象 ID 的映射，`packs` 记录包位置或内联数据，`objects` 索引偏移和增量基对象，`commits` 保存提交关系，供 fetch 协商使用。详见 [Node 表结构](../src/repo/sqlite-schema.ts)和 [Durable Object 表结构](../cf-worker/src/do-sql.ts)。

## 如何看压测结果

[Git for Agents 的 Workers 实测](../cf-do-report.json)使用我们部署的公网 Worker 和位于亚太地区的 R2 桶。另见独立的 [Cloudflare Artifacts 本地模拟器对比](benchmarks/README.zh-CN.md#cloudflare-artifacts-本地模拟器)。经过代理的空请求往返时间中位数约为 369 ms。Gitea 和 GitLab 则运行在本机。[交互看板](https://buttercannfly.github.io/git-for-agents/benchmarks/workers/)中各组网络路径和负载不同，不能据此推断通用的性能倍数。

| 负载 | 实测结果 | 统计口径 |
| --- | --- | --- |
| W1 · 单仓 32 并发写 | 70.4 请求/秒 | 分别写入不同引用的合成 receive-pack 请求 |
| W2 · 32 个预热仓库 | 6.44 秒完成 519 个请求，零错误 | 合计 80.5 请求/秒 |
| W3 · 256 KiB 推送，8 并发 | R2 耗时中位数 565 ms | 跨区写入可能占据大部分延迟 |
| W4 · 完整克隆缓存 | 命中 98 次，读取计数器增量为 0 | 只统计热缓存返回 pack 的路径，查询引用时仍可能访问 Durable Object |
| W5 · 增量 fetch，16 并发 | 12.1 请求/秒 | 受协议协商与对象范围读取影响 |
| W6 · 真实 Git 客户端 | 推送、完整克隆、拉取的中位数分别为 1.43、4.00、3.33 秒 | 含协议多次往返的端到端耗时 |
| W7 · 40 次小推送后共 583 个对象 | 合并后 SQLite 占 104 KiB | 不含 R2 数据，脚本允许最后手动触发合并 |

完整克隆缓存要求引用版本相同、请求覆盖全部公开引用的顶端提交、客户端没有提供 `have` 对象，且未指定浅克隆限制。[压测脚本](../src/bench/cf-do-bench.ts)单独测量这条路径和增量 fetch。

如需自行压测，请使用独立的临时源码副本和专用本地 Worker。命令会**覆盖 `cf-do-report.json`** 并写入测试仓库。请勿对公共演示服务运行。

```sh
LOCAL_WORKERD_URL=http://127.0.0.1:18787 pnpm run bench:cf-do
```
