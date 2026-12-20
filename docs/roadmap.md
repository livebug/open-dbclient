# 路线图（2026-12-19）

> 定位：**VS Code + Git 里的 JDBC 通用 ETL IDE**。当前先把“连接/执行 + SQL 分析”插件底座做稳，再验证 ETL 场景。
> 分工：插件负责展示、连接、执行、测试运行、补全渲染；`antlr4-sql-go` 负责 SQL 语义；Java 桥负责 JDBC。
> 关联：[待办与问题清单](pending-issues.md)、[分析器接入设计](sql-analyzer.md)。

## 当前基线

| 项 | 状态 |
|---|---|
| 版本 | `0.8.0`（未上 VS Code Marketplace） |
| Java 桥 | 151 项测试通过，B-2/B-3/B-4/B-5 与 I-1/I-2/I-3/I-7 已修 |
| 扩展 | 诊断/写回校验已接 analyzer；补全仍用本地 `sqlContext`，未消费 Go scopes |
| 分析器 | `serve` 已实现诊断/split/scopes/lineage/repoScan/query/format；`repoScan.graph` 提供项目级图 |
| issue | open-dbclient #6/#7/#15；antlr4-sql-go #17/#20/#22/#23/#28/#29/#30/#32 |

## 阶段路线

```mermaid
flowchart LR
    P0["P0 基础稳固<br/>桥健壮性 / 导出正确性<br/>✅ 2026-12-19"] --> P1["P1 分析器闭环<br/>format · 补全 scopes · 血缘/影响面 UI<br/>依赖 #22"]
    P1 --> P2["P2 ETL IDE 楔子<br/>项目模型 · DAG · 增量 · 断言 · CLI<br/>待 #15 定方向"]
    P2 --> P3["P3 交付与生态<br/>CI 矩阵 #7 · UI 自动化 #6 · 发布方式"]
```

### P0 基础稳固（已完成）

- 断线清理（B-2）、健康订阅回收（B-5）、事务超时后台回滚（B-4）。
- 导出沙箱 `--export-root`（B-3）、XLSX 数值/日期类型（I-1）、INSERT 流式写出（I-2）、反斜杠方言开关（I-3）、`Long.MIN_VALUE` 修正（I-7）。
- issue 状态：**#2 #3 #4 #5 #8 #9 #10 #11 #12 #13 #14 已修复并关闭**。

### P1 分析器闭环（下一步）

- **Go 侧**：`analyzer.format` 已实现（#21 关闭，`unisql-render` v0.3.0）；拍板补全上下文协议（#22，推荐方案 A：`analyze` 增补 clause/标识符区间，保持热路径无 IPC）。
- **契约基线**：AST 规范已定为 [027-UniSqlAST标准规范](https://github.com/livebug/antlr4-sql-go/blob/master/docs/design/027-UniSqlAST标准规范.md)（v1.0）——插件侧只需按 027 的规范形态与兼容形态读取 Astdict，不按方言分支；Hive/StaSql/PgSQL 的核心合规项（JOIN、star、DISTINCT、LIMIT、位置、CTE、CASE、CREATE cols、逗号 FROM）已全部对齐（#14/#24/#25/#26/#27 关闭）；DB2 LUW 主线已完成并关闭 #19：13/13 构造 + schema/CTE/DISTINCT/FETCH/关键字/谓词/DDL（`25e32f1`，**v0.4.0**），conformance 接 v0.4.0 断言（`baab80c` + `3dd755e` + `0f02fe4` + `a8aed48`）；render v0.4.0（`8762989`）补 is_distinct_from/LIKE ESCAPE 及同类算子。残余转 #32 跟踪：CREATE VIEW 血缘已由 lineage v0.11.0（`a8257f5`，`TableKindView`）修复，conformance/cli/lsp 已对齐（`8b937a6` / `4b57e69` / `95f72bc`，#33 关闭）；括号化谓词 grammar、Astnode LIKE escape、上游 WIP 规则、分组扩展 Astnode（#29）、DB2 for i（#30）仍待。PgSQL 谓词、链式 3+ 项 AND/OR、EXISTS/标量子查询已由 `58c08a8`+`b5e9e7e`（**v0.9.0**）修复，conformance 已接 v0.9.0（`cf4a118`+`940de43`；#31/#35/#36 关闭）；剩余 FROM 派生表、b_expr、ARRAY/UNIQUE、NOT 优先级等。Hive v0.8.0 / StaSql v0.6.0 已修 `^`/字段访问链/`[]`/LIKE ANY 并由 conformance `99fbd69` 接入（#34 关闭）；#37 的 `.`/三段列 sch/LIKE ANY 列表已由 ast v0.5.0（ExprList）+ render v0.5.0 补齐，conformance `4b3f2f6` 翻转断言并关闭 #37；#39（ExprList 下游）已关闭：lineage v0.12.0 + lsp v0.3.0 + conformance `ca0bdbf` 列表血缘断言，CLI/LSP 依赖已对齐（`6b63847` / `9da72c1`）；#38（Hive schema/限定列边/LIKE ANY 归属）已关闭：Hive v0.9.0 + lineage v0.13.1（修复写目标元数据覆盖回归/报告 schema 全名），conformance `e00386a`+`0019e2a` 翻正三组 KnownGaps，CLI `3fb2aa2` / LSP `4939a8e` 对齐。剩余：字面量 `kind` 为可选扩展；#22/#23 待决策。
- **库侧技术债/方言**：lineage 的 `analysis` 兼容别名已清理并发布 **v0.10.0**（#17 第 1/2 项；cli/lsp/conformance 已迁移，CI 通过）；PgSQL 的 PL/pgSQL 简单 `BEGIN...END` 体已结构化到 `create_routine.sub_stmts`（#20 第一阶段，**v0.7.0**）；控制流 AST 表示待 #28 决策；ast 转换缺口（LIMIT/cols/using/MERGE values/BETWEEN/Loc 等）已修复并发布 **v0.4.0**（#8 覆盖率 91%，ast/render/lineage/parser CI 覆盖率门禁已上线并关闭 #8）。#17 仅剩 release.sh chore 提交一项（serve Tables 已决策不加：scopes + requires + lineage 足够，见 `contracts/analyzer.json`）。
- **插件侧**（#1）：补全消费 Go scopes（保留本地兜底）；交互式血缘图（底部 Lineage 页签，dbt 风格）；`repoScan`/`query` 影响面报告；format provider 已接入。
- **已完成**：两段式元数据——`analyze` 带 `connectionId`，按 `requires` 经 MetadataCache 取列后 `catalog.upsert` 再重分析；analyzer 重启/连接变化会清空已推送集合并调用 `catalog.clear`。
- **已完成**：`Show SQL Lineage` / `Scan SQL Repository` 改为在底部 **血缘图** 页签打开交互式图（dbt 风格）——脚本级 `analyzer.lineage`（Model/Source/View/CTE/Temp、列级血缘详情）与仓库级 `repoScan.graph`（Model/Source/View + 跨脚本表级边）；支持资源类型图例过滤、搜索、拖拽/滚轮/适配、节点详情、打开脚本、Markdown 报告与刷新；[docs/lineage-graph.md](lineage-graph.md)。
- **已完成**：`Analyze SQL Impact` 命令——调用 `analyzer.query`，提供上游/下游/追溯/影响面/搜索/孤儿节点查询与 Markdown 报告；契约 `query` 参数已对齐为 `kind/target/depth`。
- **已完成**：dbt Lineage 能力对照与后端字段：`repoScan.graph`（node kind/producer/consumers + 表级边 + columnCount），CLI `sql-analyzer` v0.6.0；CTE/临时表在项目图过滤、在脚本图保留类型；旧分析器回退 `files[].inputs/outputs`。
- **已完成**：SQL 格式化——Go 侧 `analyzer.format` 已实现（token 级，保留注释与占位符），扩展侧注册 DocumentFormattingEditProvider（`Shift+Alt+F`）。
- **验收**：analyzer 缺失/崩溃/版本不符时 `npm test` + `npm run smoke` 全绿；补全热路径无 IPC；执行不被 analyzer 阻塞。

### P2 ETL IDE 楔子（方向待 #15）

- 方向选择（#15）：**A 异构 JDBC 跨库 ETL**（推荐）、B 仓内 SQL 转换（dbt/SQLMesh 已成熟）、C 通用编排（不建议自研调度）。
- MVP（选 A 时）：`cli run` 解析 SQL 文件依赖、顺序执行、增量水位、断言、`--changed` 只跑 git 变更；VS Code 只做 DAG/依赖/运行视图。
- 不重造：Git UI、调度器、SQL 解析器（分别交给 VS Code、cron/CI、Go analyzer）。

### P3 交付与生态

- 跨平台集成测试矩阵（#7）：**Ubuntu 24.04 已接入 CI 并通过**（VSCodium 自动安装 + xvfb）；macOS 运行器当前不可用（`macos-14` 被标 unsupported，`macos-13` 持续排队），安装脚本与 run.mjs 已保持跨平台，待运行器可用后补 macOS。
- UI 自动化（#6）：导出对话框、连接表单、取消/断开、桥崩溃恢复。
- 发布：是否上 VS Code Marketplace 与 #15 一并决定。

## issue 处置

| issue | 标题 | 状态 |
|---|---|---|
| [#1](https://github.com/livebug/open-dbclient/issues/1) | analyzer 接入：format provider 与 repoScan/query UI | ✅ 已完成（两段式元数据、血缘报告、repoScan/query、format provider）；补全 scopes 由 #22 跟踪 |
| [#2](https://github.com/livebug/open-dbclient/issues/2) | listen 断线清理 | ✅ 已修 |
| [#3](https://github.com/livebug/open-dbclient/issues/3) | 导出路径无沙箱 | ✅ 已修 |
| [#4](https://github.com/livebug/open-dbclient/issues/4) | 事务超时后台触发 | ✅ 已修 |
| [#5](https://github.com/livebug/open-dbclient/issues/5) | 健康订阅断线不回收 | ✅ 已修 |
| [#6](https://github.com/livebug/open-dbclient/issues/6) | 手工用例自动化 | 开放；自动化框架待拍板 |
| [#7](https://github.com/livebug/open-dbclient/issues/7) | 集成测试补 macOS/Linux | 开放；Ubuntu 已接入，macOS 运行器暂不可用 |
| [#8](https://github.com/livebug/open-dbclient/issues/8) | XLSX 数值/日期成文本 | ✅ 已修 |
| [#9](https://github.com/livebug/open-dbclient/issues/9) | INSERT 导出整批内存 | ✅ 已修 |
| [#10](https://github.com/livebug/open-dbclient/issues/10) | MySQL 反斜杠改写 | ✅ 已修（桥 + 扩展写回） |
| [#11](https://github.com/livebug/open-dbclient/issues/11) | Maven 下载缺校验和 | ✅ 已修 |
| [#12](https://github.com/livebug/open-dbclient/issues/12) | 补全缓存失败语义缺单测 | ✅ 已修 |
| [#13](https://github.com/livebug/open-dbclient/issues/13) | 文档遗留旧路径 | ✅ 已修 |
| [#14](https://github.com/livebug/open-dbclient/issues/14) | `Long.MIN_VALUE` 分支 | ✅ 已修 |
| [#15](https://github.com/livebug/open-dbclient/issues/15) | 决策：ETL IDE 的切入场景与发布方式 | 待拍板 |
| [#21](https://github.com/livebug/antlr4-sql-go/issues/21) | 实现 analyzer.format | ✅ 已实现（analyzer.format + TS 接入） |
| [#22](https://github.com/livebug/antlr4-sql-go/issues/22) | 决策：补全上下文协议 | 待拍板 |
| [#17](https://github.com/livebug/antlr4-sql-go/issues/17) | 技术债收尾（别名/测试/ast_probe/release.sh/serve Tables） | 开放；仅剩 release.sh chore 提交 |
| [#20](https://github.com/livebug/antlr4-sql-go/issues/20) | PgSQL 过程体结构化 | 首阶段完成；控制流由 #28 跟踪 |
| [#23](https://github.com/livebug/antlr4-sql-go/issues/23) | 决策：CREATE TABLE 约束 AST | 待拍板 |
| [#28](https://github.com/livebug/antlr4-sql-go/issues/28) | 决策：PL/pgSQL 控制流 AST | 待拍板 |
| [#29](https://github.com/livebug/antlr4-sql-go/issues/29) | 决策：GROUPING SETS/ROLLUP/CUBE AST | 待拍板 |
| [#30](https://github.com/livebug/antlr4-sql-go/issues/30) | 决策：DB2 for i 支持范围 | 待拍板 |
| [#32](https://github.com/livebug/antlr4-sql-go/issues/32) | DB2 LUW 残余缺口跟踪 | 跟踪中（括号谓词、Astnode LIKE escape、上游 WIP 等） |
| [#40](https://github.com/livebug/antlr4-sql-go/issues/40) | lineage 仓库级报告/Mermaid 裸表名 | ✅ 已修（v0.13.2；conformance/cli/lsp 已对齐） |
