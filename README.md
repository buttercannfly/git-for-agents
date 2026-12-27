# Git for Agents (`git-for-agents`)

给每个 AI Agent 任务一个独立的 Git 仓库。沙箱释放后，新工作区可以用标准的 `git clone` 取回已推送的代码和提交历史。

Git for Agents 是用 TypeScript 编写的 Git Smart HTTP v1/v2 服务端，采用 **DO Actor 模型、SQLite 和对象存储（R2 / S3）**，支持 **Cloudflare Workers + Durable Objects SQLite + R2** 与 **Node.js + SQLite WAL + S3** 双运行形态，并配有 TLA+ 形式化建模与五大支柱验证体系。

- [线上实测对比看板](https://durable-git-bench.pages.dev/)
- [线上 Worker 健康检查](https://durable-git-do.aipexassistant.workers.dev/healthz)
- **可直接克隆的线上 Demo 仓库**：`git clone https://durable-git-do.aipexassistant.workers.dev/demo.git`
- **TLA+ 形式化规约**：[GitForAgents.tla](docs/spec/GitForAgents.tla)

---

## 核心理念与三条设计铁律

1. **DO Actor 隔离（Shared-Nothing）**：每仓 1 个独立 Write Actor（Cloudflare DO 实例 / Node `RepoEngine`）+ 1 个独立 SQLite 数据库 + 1 个对象存储前缀，跨仓零共享锁、零 WAL 竞争，冷仓库空闲内存为 0，按需激活休眠。
2. **SQLite 必须超瘦 + 大流量旁路直走对象存储**：
   - 日常小包（`<= 64 KB`）：直接内联追加到 SQLite `packs.data`，**0 次对象存储 PUT**。
   - 大包 / 首发导入（`> 64 KB`）：Worker 锁外解析校验后直接 `PUT` 到 R2/S3，SQLite 仅保存轻量索引行（`packs.data = NULL`）。
   - 热点 Full Clone（无 `have`、非浅克隆且全 ref tips）：命中 `repos/<id>/clone-cache/<refs_version>.pack` 后直接从对象存储流式输出 side-band-64k，**0 次 SQLite 查询**。
3. **只做单向 Flush，不做多层 LSM 套娃**：当内联小包累计 `> 2 MB` 或 `> 32` 个时，后台原子事务将其一次性合并为一个自包含的只读 Pack 刷入 R2/S3 并清理旧内联行；已落盘对象存储的 Pack 永不反复 compaction 重写。

---

## 整体架构

```mermaid
flowchart LR
    C1["Git Client (v1 / v2 / CLI)"] --> GW["Smart HTTP v1/v2 Edge Worker / Gateway"]
    GW -->|"Full Clone Cache Hit (0 SQLite Queries)"| OS[("ObjectStore (Cloudflare R2 / S3)")]
    GW -->|"Per-Repo Routing (repo_id)"| REPO

    subgraph REPO["Single RepoEngine / RepoDurableObject"]
        direction TB
        PARSE["Off-Lock Pack Parser & Verifier (SHA-1 + zlib + Delta)"] --> ACTOR["Write Actor (Group Commit + OCC CAS)"]
        ACTOR --> DB[("Per-Repo Ultra-Slim SQLite (meta, refs, packs, objects, commits)")]
        READ["Read Path (Sorted by pack_id, zlib_offset)"] --> DB
    end

    PARSE -->|"> 64 KB Pack Direct 1x PUT"| OS
    ACTOR -->|"Flush Inline Packs (> 2 MB or > 32 packs)"| OS
    READ -->|"Range Reads / Clone Cache"| OS
```

### 数据分流策略与 5 张超瘦 SQLite 表

| 场景 | 存储路径 | 效果 |
|---|---|---|
| 日常小 Push（`<= 64 KB`） | 内联写入 SQLite `packs.data` | 0 次 R2/S3 PUT，热路径仅本地 WAL/DO SQLite |
| 大包 / 首次导入（`> 64 KB`） | 先原子 `put()` 落盘对象存储，再写 SQLite 索引 | 仅 1 次 PUT；55×256KB 后 DO SQLite 仅 `84.0 KB` |
| SQLite 自动瘦身（Flush） | 内联超过 `2 MB` 或 `32` 个合并刷出为只读 Pack | 单向只 Flush，583 对象 + 40 次推收敛至 `182.7 B/obj` |
| 热点 Full Clone | 首次生成并预热 `clone-cache/<refs_version>.pack` | 后续并发 Clone 直接从对象存储流式直出，**0 SQL 读** |

SQLite 表结构（定义见 [do-sql.ts](cf-worker/src/do-sql.ts) 与 [sqlite-schema.ts](src/repo/sqlite-schema.ts)）：
- `meta`：存储 `head`、`repo_id`、`schema_version` 等仓库元数据
- `refs`：分支与标签名到 `20B raw SHA-1` OID 的映射
- `packs`：Pack 清单，小包内联在末尾 `data` 列，大包仅存 `object_key`
- `objects`：紧凑全局对象位置索引（`oid`, `obj_type`, `raw_len`, `entry_size`, `pack_id`, `zlib_offset`, `zlib_len`, `is_delta`, `delta_base_oid`）与联合索引 `(pack_id, zlib_offset)`
- `commits`：Commit-Graph 索引（`tree_oid`, `generation`, `parents`, `committer_ts`），计算 want/have 与 `--depth` 时免解压 commit

---

## 两套运行形态与快速开始

先克隆项目源码，再任选一种方式部署。

```bash
git clone https://github.com/buttercannfly/git-for-agents.git
cd git-for-agents
```

### 1. Cloudflare Workers + Durable Objects SQLite + R2 (`cf-worker/`)

- **环境要求**：Node.js `>= 22.19`（推荐 `v24.x`）、`pnpm`、已登录 Cloudflare 账号（`wrangler login` 或 `cf` CLI）

```bash
# 1. 创建 R2 Bucket（名称对应 cf-worker/wrangler.jsonc 中的 durable-git-do-bench）
cd cf-worker
pnpm install
npx wrangler r2 bucket create durable-git-do-bench

# 2. 类型检查与部署
pnpm run typecheck
pnpm run deploy
```

线上示例沿用原有的 Worker 域名和 R2 存储桶。自行部署后，请将下面的示例地址替换为自己的 Worker 地址。

```bash
# 直接使用标准 git CLI（支持 Smart HTTP v1 / v2、--depth 浅克隆、--atomic）
git clone https://durable-git-do.aipexassistant.workers.dev/demo.git

# 仓库级监控与运维管理接口
curl https://durable-git-do.aipexassistant.workers.dev/healthz
curl https://durable-git-do.aipexassistant.workers.dev/_admin/repos/demo/stats
curl -X POST https://durable-git-do.aipexassistant.workers.dev/_admin/repos/demo/flush
curl -X POST https://durable-git-do.aipexassistant.workers.dev/_admin/repos/demo/sweep
```

针对已部署 Worker 运行线上 13 项协议校验与 W1–W7 压测：

```bash
TARGET_URL=https://durable-git-do.aipexassistant.workers.dev pnpm run verify:cf-do
EDGE_WORKERS_URL=https://durable-git-do.aipexassistant.workers.dev pnpm run bench:cf-do
```

> **Workers 运行边界**：受 Cloudflare Workers `128 MB` Isolate 内存与 `100 MB` 单请求体上限约束，Cloudflare DO 版本专为海量高并发 AI Agent 仓库及中小型代码库按需激活场景设计。

---

### 2. Node.js + SQLite WAL + S3 (`src/`)

使用纯 SQLite WAL + S3 兼容存储（可选配置 `CACHE_DIR` 本地一次性只读缓存；删除缓存零数据丢失）：

```bash
pnpm install
pnpm run build

# 启动服务（设置 CACHE_DIR=none 则彻底禁用本地磁盘缓存，只依赖 SQLite + S3）
S3_ENDPOINT=http://127.0.0.1:19000 \
S3_BUCKET=git-for-agents \
S3_ACCESS_KEY_ID=your-access-key \
S3_SECRET_ACCESS_KEY=your-secret-key \
CACHE_DIR=none \
pnpm start
```

环境变量说明：
- 必填：`S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
- 可选：`PORT`（默认 `8787`）, `HOST`（默认 `127.0.0.1`）, `DATA_DIR`（默认 `.data`）, `S3_REGION`（默认 `us-east-1`）, `S3_KEY_PREFIX`, `S3_FORCE_PATH_STYLE`（设为 `false` 使用虚拟主机风格）, `CACHE_DIR`（设 `none` 或 `false` 禁用缓存）, `CACHE_MAX_MB`（默认 `256`）

---

## 线上实测对比（CF DO+R2 vs Gitea CE 28.4 & GitLab CE 19.6）

完整原始数据见 [cf-do-report.json](cf-do-report.json) 与在线对比看板 [Git for Agents 实测看板](https://durable-git-bench.pages.dev/)。

> **测试拓扑说明**：
> - **Git for Agents (`liveEdge`)** 实测于真实公网 Cloudflare Workers + DO SQLite + **APAC R2**（端点经本地代理接入 LAX / WAW / SEA 边缘节点，空包 WAN RTT P50 约 `369.48 ms`），同时通过 `Server-Timing` 精确剥离边缘耗时。
> - **Gitea CE 28.4.0** 与 **GitLab CE 19.6.4** 实测于 Apple M4（10 核 / 16 GB）本地 `127.0.0.1` loopback（`< 1 ms` 网络延迟）。

| 工作负载 / 指标 | Git for Agents (CF DO+R2 线上) | Gitea CE 28.4 (本地 M4) | GitLab CE 19.6 (本地 M4) | 对比结论 |
|---|---:|---:|---:|---|
| **W1 单仓小包 Push (`C=1`)** | `2.7/s` (DO `65ms` · E2E `366.1ms`) | `4.7/s` (`212.7ms`) | `6.4/s` (`139.7ms`) | 单请求含 `~369ms` WAN RTT |
| **W1 单仓小包 Push (`C=8`)** | `19.6/s` (DO `74ms` · E2E `342.6ms`) | `20.8/s` (`379.9ms`) | `17.7/s` (`421.2ms`) | 跨 WAN 与本地基本持平 |
| **W1 单仓小包 Push (`C=32`)** | **`70.4/s` (DO `76ms` · E2E `364.7ms`)** | `19.2/s` (`1605.0ms`) | `18.4/s` (`1541.6ms`) | **跨 WAN 仍快 3.7–3.8×**（传统服务端出现写锁瓶颈） |
| **W2 多仓车队 Push (16 / 32 仓)** | **16DO `43.7/s` (DO `61ms`) · 32DO `80.5/s` (DO `72ms`)** | `13.4/s` (`954.0ms`, 16仓) | `12.3/s` (`1251.9ms`, 16仓) | **Shared-Nothing 16 仓快 3.3–3.6× · 32DO 6.5×** |
| **W3 256 KB 大包 Push (`C=8`)** | `0.79 MB/s` (DO `50ms` + R2 `565ms`, SQLite `84.0 KB`) | `5.08 MB/s` (`390.1ms`) | `3.45 MB/s` (`569.9ms`) | 见下方大包慢因拆解 |
| **W4 1.5 MB 热克隆 (`C=16`)** | `19.8 MB/s` (边缘 `194ms`, DO `25ms`, **0 SQL 读**) | `237.6 MB/s` (`88.4ms`) | `91.0 MB/s` (`245.8ms`) | 边缘直出低于本地 GitLab；客户端受 WAN 限制 |
| **W5 增量 Fetch (`C=16`)** | `12.1/s` (DO `729ms` · E2E `1116.8ms`) | `171.6/s` (`82.2ms`) | `70.4/s` (`214.4ms`) | 同受公网往返及 R2 Range RTT 影响 |
| **W6 真实 `git` CLI (`push / clone / fetch`)** | `1434.6 / 4003 / 3327.4 ms` | `333.1 / 123.5 / 147.9 ms` | `268.4 / 169.5 / 169.7 ms` | CLI 多次 v2 握手放大 `~369ms` WAN RTT |
| **W7 4.05MB(583对象)+40推自动 Flush** | DO SQLite **`104.0 KB` (`182.7 B/obj`)**, `packsInline=0`, `fsck` clean | — | — | 验证自动瘦身与完整性 |
| **空闲常驻内存 (Idle RSS)** | **`0 MB`（Scale-to-Zero, `8 ms` 冷启）** | `233.5 MB` | `4,524 MB` | **百万冷仓零内存成本** |

### 为什么 `256 KB` 大包测试在 CF 上明显更慢？
从 `Server-Timing` 可见核心原因不是 CPU 或 DO SQLite（仅耗时 `45–50 ms`）：
1. **跨洋同步 `R2.put()` 固定开销**：R2 桶在 `APAC` 而测试接入点在 `LAX`，超过 `64 KB` 触发旁路同步 `R2.put()` 单次即耗 **`565–644 ms`**（对比 W7 上传 16 倍大的 `4.05 MB` 包仅耗时 `730 ms`，证明卡在跨区 RTT 而非带宽）。
2. **公网代理上行不可压缩随机荷载**：W3 注入的是 `crypto.randomBytes(256 KB)`，`C=8` 并发上行排队进一步拉长客户端耗时。
3. **优化方向**：保持 R2 与 DO 同区亲和、将内联阈值从 `64 KB` 调大至 `256–512 KB`（靠后台 `2 MB` Flush 兜底），或将 `R2.put()` 与 DO 预检并行化，即可直接消减该项开销。

---

## 验证体系

### Cloudflare 线上 13/13 协议与正确性验证（`colo=WAW PASS`）
`src/bench/cf-do-verify.ts` 覆盖：
`T1_small_inline_zero_r2` · `T2_large_r2_bypass` · `T3_thin_pack_delta` · `T4_occ_same_branch_race` · `T5_concurrent_8_branches` · `T6_atomic_push_rollback` · `T7_shallow_deepen_unshallow` · `T8_head_and_v1_v2_clone` · `T8b_annotated_tag_peel` · `T9_r2_clone_cache_zero_sql` · `T10_auto_and_manual_flush_to_r2` · `T11_adversarial_rejections` · `T12_multi_repo_do_isolation`

### 五大支柱形式化验证（本地套件）

```bash
pnpm run test:unit         # 单元测试 + Pillar 1 显式状态模型检验器 + 缓存瞬删恢复测试
pnpm run verify:formal     # 运行全套五大支柱形式化验证（输出至 verification-report.json）
```

1. **Pillar 1 (`docs/spec/GitForAgents.tla` + `src/verify/formal-model-checker.ts`)**：BFS 全状态空间穷举校验 7 条安全不变量与 4 类负向变异测试。
2. **Pillar 2 (`src/verify/differential-oracle.ts`)**：协议 v1/v2 随机指令序列与真实 `git --bare` 差分神谕对拍。
3. **Pillar 3 (`src/verify/linearizability.ts`)**：同分支 OCC 竞态、多分支 Group Commit 合并、并发读/写/Flush/CloneCache 风暴与多仓 LRU 隔离。
4. **Pillar 4 (`src/verify/crash-simulator.ts`)**：可编程 `FaultyObjectStore` 崩溃注入、`rm -rf cacheDir` 恢复与孤儿 Pack 清理。
5. **Pillar 5 (`src/verify/e2e-conformance.ts`)**：真实 `git` CLI v1/v2 全协议、零重压缩转发、0 SQL 查询热克隆、thin-pack、`--atomic` 与 S3 SigV4 端到端校验。

---

## 目录结构

```text
├── cf-worker/                 # Cloudflare Workers + Durable Objects SQLite + R2 实现
│   ├── src/
│   │   ├── index.ts           # Smart HTTP v1/v2 边缘路由、锁外解包与 >64KB R2 旁路
│   │   ├── repo-do.ts         # 每仓 DO Actor、Group Commit、OCC、Auto-Flush、Range 读路径
│   │   ├── do-sql.ts          # DO SqlStorage 5 表 Schema 与 refs_version 计算
│   │   ├── r2-object-store.ts # R2 Bucket ObjectStore 适配器（原生 Range 读与流式缓存）
│   │   └── protocol.ts        # Smart HTTP v1/v2 帧编解码与 R2 流式响应包装
│   ├── wrangler.jsonc         # Workers / DO / R2 部署配置
│   └── package.json
├── src/
│   ├── git/                   # 运行时无关 Git 内核（pack-core, push-prepare, parser, writer, delta, pktline）
│   ├── http/                  # Node.js Smart HTTP v1/v2 网关
│   ├── repo/                  # Node.js RepoEngine, WriteActor, SQLite WAL 只读池, RepoResolver LRU
│   ├── storage/               # ObjectStore 抽象、AWS SigV4 S3 客户端、可丢弃磁盘缓存、嵌入式 S3 测试服
│   ├── verify/                # 五大支柱形式化验证套件
│   ├── tests/                 # 单元测试
│   └── bench/                 # CF DO 线上校验与压测脚本（cf-do-verify.ts, cf-do-bench.ts 等）
├── docs/spec/GitForAgents.tla # TLA+ 形式化规约
├── site/index.html            # Cloudflare Pages 交互式实测对比看板源码
├── cf-do-report.json          # 线上 CF DO+R2 实测数据与 Gitea/GitLab 基线报告
└── package.json
```
