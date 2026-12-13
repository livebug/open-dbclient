# Open DB Client 0.7.2 — VSCodium 功能测试报告

> 被测版本：`build/open-dbclient-0.7.2.vsix`（380 KiB / 23 文件）
> 测试日期：2026-12-13 ｜ 测试人：自动化（扩展宿主内用例 + CDP 截图）
> 用例清单：[functional-test-cases.md](functional-test-cases.md) ｜ [整改报告](remediation-0.7.2.md) ｜ [审计报告](code-audit-0.7.2.md)

## 一、测试环境

| 项 | 值 |
|---|---|
| 操作系统 | Windows x64（交互桌面会话，可见窗口） |
| 宿主 | VSCodium **1.143.17232**（`D:\VSCodium`） |
| JDK | Temurin **17.0.21.1+2**（便携版，供 Java 桥使用） |
| Node | 24.15.0 |
| JDBC 驱动 | sqlite-jdbc 3.47.1.0、H2 2.2.224、slf4j-api 2.0.16（`C:\Repos\.tools\drivers`） |
| 数据库 | 真实 SQLite 文件 `.build/integration/itest.db`；H2 文件库 `.build/integration/h2demo`（用于列注释） |
| 扩展 | 通过 `codium --install-extension` 安装到隔离 profile `.build/codium-ext` |
| 窗口 | 1500×950（截图视口） |

**SQLite fixture**（脚本生成，`scripts/integration/run.mjs`）：

```sql
CREATE TABLE items (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, blob_col BLOB, long_text TEXT
);
CREATE TABLE codes (
  a TEXT NOT NULL, b TEXT NOT NULL, note TEXT, PRIMARY KEY (a, b)
);
CREATE INDEX idx_codes_a ON codes (a);
```

`items` 三行：含 7 字节二进制 + 70,000 字符长文本、NULL 二进制、纯短文本；`codes` 一行。
复合主键与普通索引是专门为"DLL 重复生成主键索引"这条修复准备的。

## 二、测试方法

```mermaid
flowchart LR
  F[SQLite fixture] --> P[预置连接档案 + 驱动]
  P --> V[VSCodium + 已安装 VSIX]
  V --> S[扩展宿主测试套件<br/>驱动已贡献命令]
  S -->|RPC| B[Java 桥 JVM]
  B -->|JDBC| D[(itest.db)]
  S -->|shot 请求文件| C[CDP 截图进程]
  C -->|Page.captureScreenshot| V
  C --> P9[10 张 PNG]
```

- 用例在**扩展宿主内**执行，只调用用户能触发的入口（贡献命令、编辑器、树节点参数），不直接调用扩展内部函数。
- 每个关键状态由套件写一个 `*.request`，外部 `capture.mjs` 通过 DevTools 协议截图并回写 `*.png`；套件阻塞等待图片出现，因此每张图对应它标注的步骤，而不是"跑完后的样子"。
- 截图窗口标题显示 `[Extension Development Host]`：这是 VSCodium 运行 `--extensionTestsPath` 的唯一方式；窗口加载的是**已安装的 VSIX 副本**（`--installed` 模式），不是仓库源码。

复现命令：

```bash
npm run package -- --no-verify
codium --install-extension build/open-dbclient-0.7.2.vsix --force \
  --extensions-dir .build/codium-ext --user-data-dir .build/codium-user
npm run test:integration -- --installed --screenshots --drivers C:\Repos\.tools\drivers
```

## 三、结果总表

| # | 功能 | 断言 | 结果 | 截图 |
|---|---|---|---|---|
| 1 | 扩展装载 | 扩展被识别并激活 | ✅ | — |
| 2 | 命令注册 | 清单中 **39** 条命令全部有 handler | ✅ | — |
| 3 | 工作区 / SQL 文件 | 工作区打开；`test.sql` 识别为 SQL | ✅ | [01](#31-sql-文件与-run-按钮) |
| 4 | 查询执行 | `Ctrl+Enter` 路径执行成功，结果面板标题带连接名 | ✅ | [02](#32-结果网格) |
| 5 | 结果分页/状态 | 面板显示 `Rows 1–3 of 3`，状态栏 `3 row(s) 4 column(s)` | ✅ | [02](#32-结果网格) |
| 6 | DDL 生成 | 含复合主键；保留普通索引；**不再重复生成主键索引** | ✅ | [03](#33-建表语句ddl) |
| 7 | 列清单 | 列全、主键列有 `PK` 标记 | ✅ | [04](#34-列清单) |
| 8 | 健康报告 | 虚拟文档生成且含堆/连接数据 | ✅ | [05](#35-健康报告) |
| 9 | New Query | 生成带 `@connection` 指令的 SQL 文档，无选择弹窗 | ✅ | [06](#36-new-query) |
| 10 | 补全 | `SELECT * FROM it` 提示 `items`（表/视图） | ✅ | [07](#37-补全) |
| 11 | 脚本变量 | 面板列出 `${WHO}` 并提供输入 | ✅ | [08](#38-脚本变量) |
| 12 | 连接树 + 历史 | 连接节点与刚执行的查询出现在树/历史中 | ✅ | [09](#39-连接树与查询历史) |
| 13 | 字段补全（带注释） | H2 列提示同时显示列名、表 `CUSTOMERS`、注释 `客户编号`（label/detail/documentation 均有） | ✅ | [10](#310-字段补全注释与表名) |
| 14 | 注释自动补全（可选） | `intellisense.commentOnCompletion` 开启时，接受补全追加 `/* 客户编号 */` | ✅ | [10](#310-字段补全注释与表名) |

扩展宿主内共 **20 项断言全部通过**（14 个功能点 + 补全注释的 6 项细分断言）。

## 四、截图与步骤

### 3.1 SQL 文件与 Run 按钮

打开带 `-- @connection: ITest SQLite` 指令的 `test.sql`，语句上方出现 Run code lens。

![SQL 文件](images/functional/01-sql-file.png)

### 3.2 结果网格

执行 `SELECT id, name, blob_col, long_text FROM items ORDER BY id`：3 行、4 列、21 ms。
二进制列按设计显示为 `[binary N bytes, use Export to save it]`（导出侧走无损通道），
长文本列在网格中被截断——这正是整改后的"显示截断、导出不截断"。

![结果网格](images/functional/02-result-grid.png)

### 3.3 建表语句（DDL）

对复合主键表 `codes` 生成 DDL：`PRIMARY KEY ("a", "b")` 在表内，随后只保留普通索引
`idx_codes_a`；**没有**再生成 `sqlite_autoindex` 的 `CREATE UNIQUE INDEX`（审计 P1-3 的回归验证）。

![DDL](images/functional/03-ddl.png)

### 3.4 列清单

`items` 的列清单：`id` 标 `PK`，`blob_col`/`long_text` 类型正确。

![列清单](images/functional/04-columns.png)

### 3.5 健康报告

桥进程的 JDBC 层健康报告：内存（堆 18 MiB / 上限 1 GiB）、GC、连接与查询计数。

![健康报告](images/functional/05-health.png)

### 3.6 New Query

`DB Client: New Query` 在只有一个连接时不弹选择框，直接打开带指令的 SQL 文档。

![New Query](images/functional/06-new-query.png)

### 3.7 补全

输入 `SELECT * FROM it` 后提示 `items`，标注 `table or view`；说明连接后的表预取、
缓存与补全提供者在真实链路上协同工作。

![补全](images/functional/07-completion.png)

### 3.8 脚本变量

脚本里写入 `-- ${WHO}` 后打开变量面板：列出占位符、提供输入框，并说明"无值会阻止执行"。

![脚本变量](images/functional/08-variables.png)

### 3.9 连接树与查询历史

活动栏容器：`CONNECTIONS` 下有 `ITest SQLite`；`QUERY HISTORY` 里有刚执行的语句
（记录的是替换变量前的原文）。

![连接树](images/functional/09-connections-tree.png)

### 3.10 字段补全：注释与表名

SQLite 没有列注释，所以这一项用 H2 fixture：`CUSTOMERS` 的列通过 `COMMENT ON COLUMN` 写入注释。
输入 `WHERE c.CUSTOMER_ID` 后，建议项一行内同时给出列名 `CUSTOMER_ID`、表路径 `CUSTOMERS · c`
和注释 `客户编号`；同一个注释也出现在详情面板（documentation）。

开启 `open-dbclient.intellisense.commentOnCompletion`（默认关闭）后，接受该补全会追加
`/* 客户编号 */`；测试直接调用补全项绑定的命令，断言文档末尾确实出现该块注释。

![字段补全带注释](images/functional/10-completion-comments.png)

### 3.11 脚本格式化：现状与接入点

扩展目前**没有**本地格式化器。项目刻意不在 TypeScript 里做 SQL 语义，而 `antlr4-sql-go` 侧的
`unisql-render` 正是负责渲染/格式化的包；本轮把 `analyzer.format` 写进了
[contracts/analyzer.json](../contracts/analyzer.json) 与
[docs/sql-analyzer.md](sql-analyzer.md)（参数 `text/dialect/indent`，返回 `text`），
`check-contracts` 会保证文档与契约不漂移。

等 analyzer 进程接入后，VS Code 侧的 `DocumentFormattingEditProvider` 只需把这个方法的结果替换回
文档；在那之前不提供半成品格式化，避免 TS 与 Go 两份实现互相打架。

## 五、补充验证（本次改动集的完整证据链）

| 检查 | 结果 |
|---|---|
| `npm test`（typecheck + lint + docs/i18n + contracts + 127 Java + 261 TS） | ✅ exit 0 |
| `node scripts/smoke-test.mjs <drivers>`（真实桥 + 真实 SQLite） | ✅ **131/131**，含 CSV/JSON/INSERT/XLSX 导出、已存结果导出、并发分页 |
| 契约对拍 `npm run contracts` | ✅ **18/18** |
| VSIX 打包 | ✅ `build/open-dbclient-0.7.2.vsix`（23 文件） |
| 本报告截图 | ✅ 10 张，均来自同一次 `--installed --screenshots` 运行 |

## 六、观察与未覆盖

| 项 | 说明 |
|---|---|
| 导出保存对话框 | 原生文件对话框无法在扩展宿主内自动化；导出链路由 smoke（131 项，含四种格式与无损文本/二进制断言）覆盖。截图中可见网格的 Export 按钮。 |
| 窗口标题 | `[Extension Development Host]` 是 `--extensionTestsPath` 的机制产物，扩展代码来自已安装 VSIX。 |
| 主题 | 使用默认深色主题；未做浅色主题截图对比。 |
| 平台 | 仅 Windows x64 实测；macOS/Linux 未在本轮覆盖。 |
| 健康报告 | 以 Markdown 源文本打开（设计如此），未开预览。 |

## 七、结论

安装版 VSIX 在 VSCodium 1.143 上完成了连接、查询、分页、DDL、列清单、健康、补全、变量、
树/历史、New Query、带注释的字段补全与注释自动插入的端到端功能验证，20 项断言全过；截图与断言一一对应。结合 127 项 Java、
261 项 TS、18 项契约与 131 项协议级检查，本轮整改未发现阻塞发布的回归。
