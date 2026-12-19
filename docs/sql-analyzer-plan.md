# open-dbclient 集成 antlr-sql 能力 · 落地方案

> 前置：[sql-analyzer.md](sql-analyzer.md)（架构与职责）、[sql-analyzer-architecture.svg](sql-analyzer-architecture.svg)
> 变更前提：2026-12-13 `antlr4-sql-go` 已拆为 10 个独立仓，消费方只认**版本化成品包**
> 版本: v1 | 2026-12-13
> **任务书已下发**：`antlr4-sql-go/docs/design/022-open-dbclient-serve-任务书.md`（T-2026-12-13-01，待认领）——字段级协议与验收以那份为准。

---

## 一、三条流水线

```mermaid
flowchart LR
  subgraph SRC["源码仓（10 个，各自 tag）"]
    A1["unisql-ast v0.1.0"]
    A2["unisql-parser v0.1.0"]
    A3["unisql-lineage v0.1.0"]
    A4["unisql-dialect-* v0.1.0"]
    A5["sql-analyzer v0.1.x<br/>新增 --mode serve"]
  end

  subgraph BLD["构建（有网机器 / CI）"]
    B1["GOWORK=off go build<br/>-trimpath -s -w"]
    B2["GOOS × 3 平台"]
    B3["sha256 入册"]
  end

  subgraph ART["制品"]
    C1["resources/bin/&lt;platform&gt;/sql-analyzer"]
    C2["analyzer.lock.json"]
  end

  subgraph SHIP["交付（内网）"]
    D1["open-dbclient VSIX"]
    D2["离线包"]
  end

  SRC --> BLD --> ART --> SHIP
```

**为什么构建必须"有网"**：拆仓后 `go build` 要从 proxy 拉 7 个模块；内网机器没有 Go、没有 proxy。
所以**二进制是制品，源码只是它的出处**——内网永远不做 `go build`。

---

## 二、落点：serve 放哪个仓

```mermaid
flowchart LR
  subgraph OPT1["方案 A（推荐）"]
    A["sql-analyzer<br/>+ --mode serve"]
  end
  subgraph OPT2["方案 B（不推荐）"]
    B["新建第 11 个仓<br/>sql-analyzer-serve"]
  end
  A --> A1["一个二进制：serve / repo / query / debug"]
  B --> B1["多一个仓、一条 CI、一个 tag"]
  B --> B2["只为一个 300 行适配器"]
```

| 维度 | 方案 A | 方案 B |
|---|---|---|
| 新增仓 | 0 | 1（第 11 个） |
| 二进制品 | 1 个，VSIX 只带一个 | 2 个，或只带 B 的那一个 |
| P3 的 CI 影响面 | 同一个二进制换 `--mode repo` | 要带两个二进制 |
| 协议耦合 | CLI 已链接 `unisql-render` | 可裁剪 render |

**决策变更（相对上一轮）**：之前建议 serve 不依赖 `unisql-render`；serve 与 CLI 同仓时该约束
无法成立（同一 `main` 链接全部依赖）。改为**协议层约束**：`analyze`/`lineage` 默认只返回结构化
数据，`format:"mermaid"` 才回渲染体。约束点从"依赖图"移到"协议默认值"。

---

## 三、版本锁定

```mermaid
flowchart TB
  L["analyzer.lock.json"] --> T1["protocolVersion: 1"]
  L --> T2["goVersion / goSum"]
  L --> T3["modules: 7 个仓的精确版本"]
  L --> T4["binary: 每平台 sha256"]
  T3 --> BIN["构建时校验 go.sum"]
  T4 --> PKG["打包时校验"]
  T1 --> HS["启动时握手"]
```

```jsonc
{
  "protocolVersion": 1,
  "goVersion": "1.24.4",
  "modules": {
    "unisql-ast": "v0.1.0",
    "unisql-parser": "v0.1.0",
    "unisql-lineage": "v0.1.0",
    "unisql-render": "v0.1.0",
    "unisql-dialect-stasql": "v0.1.0",
    "unisql-dialect-hive": "v0.1.0",
    "unisql-dialect-pgsql": "v0.1.0"
  },
  "binary": {
    "win32-x64": { "sha256": "…" },
    "linux-x64": { "sha256": "…" },
    "darwin-arm64": { "sha256": "…" }
  }
}
```

`system.info` 用 `go version -m` 的 build info 回吐**真实嵌入版本**，和 lock 文件对不上就报警——
不接受"文档说 v0.1.0、二进制其实是本地 replace 编出来"的情况。

---

## 四、改动清单

### 4.1 `sql-analyzer` 仓（Go，新增）

| 文件 | 职责 | 期 |
|---|---|---|
| `serve/server.go` | NDJSON 循环、方法分发、并发写锁、退出 | P0 |
| `serve/catalog.go` | `map[connectionId]*MemoryCatalog` + upsert/clear | P0 |
| `serve/analyze.go` | parse → diagnostics → scopes → lineage，`textHash` 缓存 | P0 |
| `serve/scope.go` | AST → 可见关系（别名 / CTE / 派生表 / 列来源） | P1 |
| `serve/split.go` | 语句边界（复用 parser 已有的 `parseScriptStatements`） | P0 |
| `serve/contract.go` | 方法名与字段白名单，供 `check-contracts` 校验 | P0 |
| `main.go` | 加 `--mode serve`，默认 `--root` 与 `--log-level` | P0 |
| `serve/*_test.go` | golden：13 构造 × 3 方言 | P0/P1 |

### 4.2 `unisql-lineage` 仓（Go，改）

| 改动 | 期 | 影响 |
|---|---|---|
| `ColumnMeta.Comment` + `TableDef` 注释落地 | P2 | 需发 `v0.2.0`，级联 cli/parser 版本 |

P0/P1 **不碰**这个仓，避免一开场就跨仓改版本。

### 4.3 `open-dbclient`（TS，新增/修改）

| 文件 | 类型 | 职责 | 期 |
|---|---|---|---|
| `contracts/analyzer.json` | 新 | 协议单一真相源（方法名 + 字段表） | P0 |
| `scripts/check-contracts.mjs` | 新 | 三类消费者不一致就红（照 `check-docs.mjs` 的路子） | P0 |
| `scripts/build-analyzer.mjs` | 新 | 三平台构建 + sha256 写 lock | P0 |
| `src/analyzer/protocol.ts` | 新 | 从 contracts 生成的类型 | P0 |
| `src/analyzer/AnalyzerProcess.ts` | 新 | 探测/拉起/重启/退出，参照 `JdbcBridge` | P0 |
| `src/analyzer/AnalyzerClient.ts` | 新 | 请求关联、超时、作废、事件分发 | P0 |
| `src/analyzer/dialect.ts` | 新 | 产品名映射 + `-- @dialect` 指令 | P0 |
| `src/analyzer/CatalogSync.ts` | 新 | `requires` → `MetadataCache` → `upsert` → 重发 | P1 |
| `src/commands/analyzerCommands.ts` | 新 | 4 条命令 + 状态栏 | P0/P2 |
| `src/sql/validateWriteback.ts` | 新 | 写回 SQL 复制前校验 | **P0** |
| `src/features/completion/completionProvider.ts` | 改 | 读 `scopes`，缺省回退 `sqlContext` | P1 |
| `src/util/sqlStatementParser.ts` | 改 | 影子对拍 → 切主路径 | P1 |
| `src/extension.ts` | 改 | 装配与释放 | P0 |
| `package.json` | 改 | 6 个配置项 + 命令 + `when` 条件 | P0 |
| `scripts/package.mjs` / `make-offline-bundle.mjs` | 改 | 收二进制与 lock | P0 |

---

## 五、时序（两条主链）

### 5.1 启动与降级

```mermaid
sequenceDiagram
  autonumber
  participant EXT as 扩展
  participant PR as AnalyzerProcess
  participant AN as sql-analyzer serve
  EXT->>PR: 解析路径（设置 → 内置 bin）
  PR->>AN: spawn
  EXT->>AN: system.info（版本 + 嵌入模块表）
  alt lock 与内嵌版本一致
    EXT->>AN: analyzer.initialize
    AN-->>EXT: ready
  else 缺失 / sha 不符 / 版本漂移
    EXT->>EXT: state = disabled
    Note over EXT: 写回校验、诊断、血缘关闭<br/>补全退回本地扫描器<br/>其余功能照常
  end
```

### 5.2 分析（两段式）

```mermaid
sequenceDiagram
  autonumber
  participant ED as 编辑器
  participant EXT as 扩展
  participant AN as serve
  participant JD as Java 桥
  ED->>EXT: didChange（debounce 250ms）
  EXT->>AN: analyze(text, dialect, conn)
  AN-->>EXT: diagnostics + scopes + requires
  opt requires 非空
    EXT->>JD: metadata.columns
    EXT->>AN: catalog.upsert
    EXT->>AN: analyze（同 textHash）
    AN-->>EXT: 完整结果
  end
  EXT->>ED: Problems / scopes / 血缘
```

---

## 六、第一周：可跑通的最小闭环

```mermaid
flowchart LR
  S1["① serve 起得来<br/>ping / info / shutdown"] --> S2["② analyze 回诊断<br/>一份错 SQL 一个红点"]
  S2 --> S3["③ 写回 SQL 校验<br/>statementBuilder → validate"]
  S3 --> S4["④ 打包进 VSIX<br/>离线装到内网"]
```

这四步做完，集成已经是"通"的：进程、协议、降级、打包四条通道各走了一遍。
后面 P1–P3 都只是在这条通道上加方法，不再有结构性风险。

---

## 七、分期与完成定义

```mermaid
flowchart LR
  P0["P0 · 骨架 + 写回校验"] --> P1["P1 · scopes 补全<br/>+ 两段式元数据"]
  P1 --> P2["P2 · 血缘面板<br/>+ 列注释（跨仓 v0.2.0）"]
  P2 --> P3["P3 · 元数据快照<br/>+ repoScan + CI"]
```

| 期 | 完成定义（DoD） |
|---|---|
| P0 | `npm run analyzer:build` 产出三平台二进制；`check-contracts` 绿；错 SQL 出诊断；写回 SQL 被校验；拔掉二进制 `npm test` 全绿 |
| P1 | CTE 列可补；多表同名列按别名分别成项；切分对拍 100% 后切主路径 |
| P2 | 血缘面板出边；`ColumnMeta.Comment` 上屏；`trace` / `impact` 命令可用 |
| P3 | 导出 `.metadata/` 后**不连库**跑 `--mode repo` 成功；CI 模板给出 PR 影响面 |

---

## 八、分仓带来的四个新风险

| 风险 | 触发条件 | 对策 |
|---|---|---|
| 内网构建不可行 | 无 Go / 无 module proxy | 二进制进制品；源码只读；构建只在有网机器 |
| `replace` 泄漏进制品 | 用本地副本构建 | 构建脚本强制 `GOWORK=off`；构建前 grep `go.mod` 里的 `replace`，有则失败 |
| 版本漂移 | 9 仓各自打 tag | `analyzer.lock.json` + `go version -m` 自证 + 握手比对 |
| 方言假诊断 | 方言未确定 | 未定方言时**只开补全、关诊断**（默认关） |
| 体积与杀软 | +20 MiB 原生二进制 | 只打当前平台；文档写放行方式；不用 UPX |

---

## 九、验收清单

| # | 验收项 | 判定 |
|---|---|---|
| 1 | 离线机装 VSIX 即用 | 不装 Go、不配路径，诊断与校验可用 |
| 2 | 无 analyzer 不回归 | `npm test` + `npm run smoke` 全绿 |
| 3 | 契约不漂移 | 手改 `contracts/analyzer.json` 一个字段 → `check-contracts` 失败 |
| 4 | 版本可自证 | `system.info` 回吐的模块版本 == lock |
| 5 | 热路径无 IPC | 补全请求不阻塞于 analyzer |
| 6 | 诊断不误报 | 未绑定方言的连接零诊断 |
| 7 | 可回滚 | 关掉 `analyzer.enabled` 即回到今天的行为 |

---

## 十、下一步（等你点一个）

| 选项 | 产出 |
|---|---|
| A | 我写 `sql-analyzer/serve/` 骨架 + `--mode serve`（只动 Go 侧） |
| B | 我先建 `contracts/analyzer.json` + `check-contracts.mjs`（只动 open-dbclient） |
| C | 我先把 `scripts/build-analyzer.mjs` + lock 文件跑通（验证"二进制是制品"这条路） |
