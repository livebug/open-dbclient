# 与 antlr4-sql-go 联调：能力重组（图版）

> 一页看完。配套大图：[sql-analyzer-architecture.svg](sql-analyzer-architecture.svg)
> 版本: v2 | 2026-12-13 | 目标: 团队交付

---

## 一、全貌

```mermaid
flowchart LR
  subgraph EXT["VS Code 扩展进程 · TS（零运行时依赖）"]
    C1["补全渲染<br/>completionProvider"]
    C2["元数据缓存<br/>MetadataCache"]
    C3["分析器客户端<br/>AnalyzerClient"]
    C4["诊断 / 血缘视图<br/>Problems · Panel · Tree"]
  end

  subgraph GO["Go analyzer · sql-analyzer --mode serve"]
    G1["解析 → UniSqlAST"]
    G2["作用域 scopes<br/>CTE / 子查询 / 别名"]
    G3["诊断 · 方言校验 · 切分"]
    G4["字段级血缘 · 影响面 · 织网"]
  end

  subgraph JV["Java 桥 · JVM（零依赖）"]
    J1["驱动 · 连接池 · 事务"]
    J2["元数据 · 执行 · 落盘 · 导出"]
  end

  DB[("数据库<br/>JDBC 驱动自备")]

  C3 <-->|"NDJSON / stdio"| G1
  C2 <-->|"NDJSON / stdio"| J2
  J2 -->|"JDBC"| DB
  C1 -.->|"读作用域"| C3
  C2 -.->|"供候选"| C1
  G1 --> G2 --> G3 --> G4
  G4 -.->|"✕ 不通信、不持有凭据"| J1
```

---

## 二、职责归属

| 能力 | 归属 | 边界理由 |
|---|---|---|
| 连接 / 执行 / 事务 / 结果 / 导出 | TS + Java 桥 | analyzer 永不连库、不碰凭据 |
| 元数据（表/列/注释/PK）与缓存 | TS | 注释只在 JDBC payload 里有，Go 的 `ColumnMeta` 无 Comment 字段 |
| 方言语义 / AST / 作用域 / 诊断 | Go | 唯一需要真解析器的地方 |
| 字段级血缘 / 影响面 / 仓库织网 | Go 独占 | TS 不做任何 SQL 语义 |
| 候选渲染 / 诊断展示 / 交互 | VS Code 侧 | Go 不产出 `CompletionItem` |
| 语句切分 | Go 产出，TS 兜底 | 执行路径不能依赖常驻进程 |

---

## 三、三个裁定

### 3.1 补全：不整体搬迁，只借"作用域"

```mermaid
flowchart LR
  A["光标位置"] --> B{"analyzer 就绪？"}
  B -->|"是"| C["Go：scopes<br/>别名 / CTE / 派生表 / 多表"]
  B -->|"否"| D["TS：sqlContext<br/>语句级 FROM 引用"]
  C --> E["TS：从 MetadataCache 取列并渲染"]
  D --> E
  E --> F["候选：中文注释 · schema 消歧 · 毫秒级"]
```

Go 现有 LSP 补全是全局无作用域的（列全部 catalog 的列），直接搬是能力倒退。

### 3.2 切分：先影子对拍，再切主路径

```mermaid
flowchart LR
  S1["analyzer.split"] --> S2["与 TS 扫描器对拍<br/>只记日志不采用"]
  S2 --> S3{"一致率 100%？"}
  S3 -->|"否"| S4["修差异"]
  S4 --> S2
  S3 -->|"是"| S5["切主路径<br/>保留 TS fallback"]
```

### 3.3 方言：不进 `ConnectionProfile`

| 层级 | 来源 | 优先级 |
|---|---|---|
| 1 | `analyzer.dialectByProduct` 映射 `databaseProductName` | 最低 |
| 2 | 文件指令 `-- @dialect stasql` | 中 |
| 3 | 未确定 → **只开补全、关诊断** | 兜底 |

`ConnectionProfile` 刻意没有类型字段（注释写明原因），方言知识必须关在分析层内。

---

## 四、运行时序

### 4.1 启动与降级

```mermaid
sequenceDiagram
  autonumber
  participant EXT as 扩展
  participant AN as analyzer
  EXT->>AN: spawn + system.info
  alt 协议版本匹配
    EXT->>AN: analyzer.initialize
    AN-->>EXT: ready（方言清单 · 版本）
    Note over EXT,AN: 状态栏「分析器就绪」
  else 缺失 / 版本不符 / 崩溃
    EXT->>EXT: state = disabled
    Note over EXT: 补全退回本地扫描器<br/>诊断与血缘不可用<br/>其余功能全部照常
  end
```

### 4.2 编辑 → 诊断 → 两段式补元数据

```mermaid
sequenceDiagram
  autonumber
  participant ED as 编辑器
  participant EXT as 扩展
  participant AN as analyzer
  participant JD as Java 桥
  ED->>EXT: didChange（debounce 250ms）
  EXT->>AN: analyzer.analyze(text, dialect, conn)
  AN-->>EXT: diagnostics + scopes + requires[]
  opt requires 非空（未知表）
    EXT->>JD: metadata.columns
    JD-->>EXT: 列 + 注释
    EXT->>AN: catalog.upsert(conn, tables)
    EXT->>AN: analyze（同 textHash，命中 AST 缓存）
    AN-->>EXT: 完整结果（含字段级血缘）
  end
  EXT->>ED: Problems / 作用域 / 血缘视图
```

启动时不推全库：成本与"用户实际写到的表"成正比，避免重演 0.7.1「预取撑爆桥」。

### 4.3 补全热路径（无 IPC）

```mermaid
sequenceDiagram
  participant ED as 编辑器
  participant CP as 补全提供者
  participant MC as 元数据缓存
  ED->>CP: 按键（位置）
  CP->>CP: 读最近一次 scopes 定位别名 / CTE
  CP->>MC: 取列（内存 LRU）
  MC-->>CP: 列 + 注释
  CP-->>ED: 候选
  Note over CP: analyzer 未就绪 → 退回 sqlContext
```

---

## 五、协议

```mermaid
flowchart LR
  R["请求 {id, method, params}"] --> RS["响应 {id, result}"]
  R --> RE["错误 {id, error:{code,message}}"]
  E["事件 {event, params}"] --> C["analyzer.ready / log / progress / diagnostics"]
```

| 方法 | 方向 | 用途 |
|---|---|---|
| `system.ping` / `info` / `shutdown` | C→S | 存活、版本、方言清单 |
| `analyzer.initialize` | C→S | 协议版本握手 + workspaceRoot |
| `catalog.upsert` / `catalog.clear` | C→S | 按 `connectionId` 隔离推送 |
| `analyzer.analyze` | C→S | 诊断 + scopes + requires + 血缘 |
| `analyzer.validate` | C→S | 写回 SQL 的语法/方言校验 |
| `analyzer.split` | C→S | 带 `range` 的语句边界（与 TS 扫描器影子对拍） |
| `analyzer.lineage` | C→S | 单脚本血缘 |
| `analyzer.repoScan` | C→S | 仓库级扫描，进度事件；结果含项目级 `graph`（model/source/view 表节点 + 表级依赖边） |
| `analyzer.query` | C→S | upstream / downstream / trace / impact |
| `analyzer.format` | C→S | 脚本格式化(关键字/缩进),由 render 实现;TS 侧只负责替换文档 |
| 事件 | S→C | `ready` `log` `progress` `diagnostics` |

错误码沿用桥风格：`PARSE_ERROR` `UNKNOWN_DIALECT` `PROTOCOL_MISMATCH` `TOO_LARGE` `TIMEOUT`

> `analyzer.analyze` 不返回 lineage 内部的 `ScriptAnalysis.Tables`：`scopes`（按语句的 relations/kind/别名/complete + 列类型/注释/PK）、`requires` 与 `analyzer.lineage` 已覆盖客户端需要。如将来需要列级 `Confirmed`，扩展 `ScopeColumn`，不重复下发 `tables`（见 [#17](https://github.com/livebug/antlr4-sql-go/issues/17)）。

> `analyzer.repoScan.graph`（`sql-analyzer` v0.6.1+；v0.6.0 已提供 Model/Source/View 图）是项目级表依赖图：脚本产出的物理表/视图为 `model`/`view`，只读外部表为 `source`，临时表为 `temp`；CTE 不进入项目图（脚本级血缘仍用 `analyzer.lineage`，其节点在 v0.6.0+ 标注 `cte`/`temp`）。`node.producer`/`node.consumers` 关联到 `files[].script`，`edge.columnCount` 是该表对背后的列级边数。
`UNKNOWN_METHOD` `BAD_REQUEST`（后两个：未知方法 / 缺参数或 JSON 坏帧）。

### 5.1 当前实现状态（2026-12-19）

| 方法 | Go 服务端（`sql-analyzer` v0.4.x） | 扩展侧 |
|---|---|---|
| `ping` / `info` / `shutdown` / `initialize` | ✅ 已实现并端到端验证 | ✅ |
| `catalog.upsert` / `clear` | ✅ 按连接隔离 | ✅ 两段式元数据已接入 |
| `analyze` | ✅ 诊断 / requires / 基础 scopes（12 条语义抽检 9/10） | ✅ 诊断已接 Problems + 两段式 catalog |
| `validate` | ✅ 只查语法 | ✅ 写回复制前校验 |
| `split` | ✅ 与 TS 扫描器 29/29 语句一致 | ✅ 对拍脚本在 `scripts/compare-split.mjs`(未切主路径) |
| `lineage` | ✅ 节点/边 | ✅ `Show SQL Lineage` 报告 |
| `format` | ✅ token 级格式化（保留注释、字符串与 `${VAR}` 占位符） | ✅ DocumentFormattingEditProvider |
| `repoScan` / `query` | ✅ | ✅ `Scan SQL Repository` / `Analyze SQL Impact` |

> 契约检查只保证"名字一致"，不保证服务端有实现；上表是实现状态的唯一出处。

---

## 六、分期

```mermaid
flowchart LR
  P0["P0 · 1 周<br/>serve 骨架<br/>诊断<br/>写回 SQL 校验"] --> P1["P1 · 1–2 周<br/>scopes 作用域补全<br/>CTE / 子查询<br/>两段式元数据"]
  P1 --> P2["P2 · 1–2 周<br/>血缘面板<br/>trace / impact<br/>列注释"]
  P2 --> P3["P3 · 2–3 周<br/>元数据快照 .metadata<br/>repoScan + CI 影响面"]
```

| 期 | 顺带修 | 用户可见收益 |
|---|---|---|
| P0 | `antlr-sql/analyze` 丢列名、丢条件边 | 写回 SQL 复制前被校验 |
| P1 | — | CTE / 子查询里的列能补全 |
| P2 | `ColumnMeta` 加 `Comment` | 血缘面板显示中文业务名 |
| P3 | — | PR 里看到改表影响面 |

---

## 七、验收 / 不做

| 验什么 | 标准 |
|---|---|
| 不回归 | analyzer 未安装时 `npm test` + `npm run smoke` 全绿 |
| 补全 | CTE 列可补；多表同名列按别名分别成项 |
| 诊断 | 未绑定方言的连接**零诊断** |
| 切分 | 对拍 100% 一致后才切主路径 |
| 性能 | 2000 行脚本 analyze 命中缓存 p95 < 20ms；补全热路径无 IPC |
| 交付 | VSIX 装完即用，不需装 Go；离线包含二进制且 sha256 入册 |

```mermaid
flowchart TB
  NO1["✕ 把 Go 塞进 Java 桥<br/>破坏零依赖"] 
  NO2["✕ 在 TS 重写解析器<br/>重复造轮子"]
  NO3["✕ 让 analyzer 连库<br/>多一条凭据链路"]
  NO4["✕ LSP 当唯一集成面<br/>catalog 推送无标准方法"]
  NO5["✕ 启动推全库元数据<br/>撑爆桥"]
  NO1 ~~~ NO2 ~~~ NO3 ~~~ NO4 ~~~ NO5
```

---

## 八、待拍板

| # | 问题 | 建议 |
|---|---|---|
| 1 | `lineage/` 产物放仓库内还是构建目录 | 构建目录 + 需要时显式提交 |
| 2 | 多窗口共享一个 analyzer？ | 一窗口一进程（30–60 MiB 换隔离） |
| 3 | 方言兜底默认 | 按团队主力库定，暂 `stasql` |
