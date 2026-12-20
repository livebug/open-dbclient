# Open DB Client 功能测试用例

> 适用版本：0.7.2 ｜ 配套：[功能测试报告](functional-test-0.7.2.md) ｜ 用例维护：随功能一起改
> 目标：把"测什么、怎么测、期望什么、由谁自动验"固定下来，避免每次发版临时想。

## 一、环境与测试数据

| 项 | 值 |
|---|---|
| 宿主 | VSCodium 1.143+（VS Code 1.90+ 同构） |
| JDK | 17+（Java 桥） |
| 驱动 | sqlite-jdbc 3.47.1.0；H2 2.2.224（列注释场景）；slf4j-api 2.0.16 |
| 数据库 A | SQLite 文件：`items`（BLOB/7 万字符长文本）、`codes`（复合主键 + 普通索引） |
| 数据库 B | H2 文件：`CUSTOMERS`（`COMMENT ON COLUMN` 写入中文注释） |
| 扩展 | `build/open-dbclient-0.7.2.vsix`，安装到隔离 profile |

自动化入口：

```bash
# 扩展宿主内（VSCodium）：命令、webview、虚拟文档、补全、树
npm run test:integration -- --installed --screenshots --drivers C:\Repos\.tools\drivers

# 桥协议级（真实 SQLite + 真实驱动）：查询/分页/导出/DDL/取消
node scripts/smoke-test.mjs C:\Repos\.tools\drivers
```

## 二、约定

| 标记 | 含义 |
|---|---|
| **A** | 已自动化：扩展宿主套件（`scripts/integration/suite.cjs`） |
| **B** | 已自动化：桥协议 smoke（`scripts/smoke-test.mjs`）或 Java/TS 单测 |
| **M** | 手工用例：依赖原生对话框/交互，暂未自动化（附步骤） |
| P0/P1/P2 | 优先级：P0 主链路、P1 常用能力、P2 边界/体验 |

## 三、用例清单

### A. 安装与激活

| ID | 级别 | 场景 | 步骤/前置 | 期望 | 自动化 | 结果 |
|---|---|---|---|---|---|---|
| TC-A01 | P0 | VSIX 安装 | `codium --install-extension build/*.vsix --force` | 安装成功，扩展出现在扩展列表 | M | ✅ |
| TC-A02 | P0 | 激活与命令注册 | 打开任意窗口，等待激活 | 39 条贡献命令全部可执行，日志出现 `Open DB Client activated` | A | ✅ |
| TC-A03 | P1 | 缺少 Java | `open-dbclient.javaHome` 指向不存在目录 | 连接时给出"需要 Java 17"与检查路径的指引，不静默失败 | M | 待测 |
| TC-A04 | P2 | 开发态缺 bridge.jar | 删除 `resources/bridge.jar` 后启动 | 明确提示重新构建/安装，状态不卡在 starting | M | 待测 |

### B. 连接

| ID | 级别 | 场景 | 步骤/前置 | 期望 | 自动化 | 结果 |
|---|---|---|---|---|---|---|
| TC-B01 | P0 | 指令绑定并连接 | 预置 SQLite 档案；`test.sql` 首行 `-- @connection: ITest SQLite`；执行查询 | 自动连接，结果面板标题 `Result - ITest SQLite` | A | ✅ |
| TC-B02 | P0 | 表单 Test → Save | 新建连接，填驱动/URL，点 Test，成功后 Save | 测试走独立探测（不建池）；保存后树上出现连接 | M | 待测 |
| TC-B03 | P1 | 编辑连接 | 右键 Edit，改 URL 后保存 | 档案更新；已连接需重连生效 | M | 待测 |
| TC-B04 | P1 | 连接失败 | 错误端口/用户名 | 节点显示错误态；右键仍可重试/删除/复制（`connection.error`） | M | 待测 |
| TC-B05 | P2 | 断开连接 | 右键 Disconnect 或命令 | 状态回到未连接，结果面板释放 | M | 待测 |
| TC-B06 | P1 | 密码存储 | 勾选记住密码连接 | 密码只进 SecretStorage；`connections.json` 无明文 | M | 待测 |

### C. 驱动

| ID | 级别 | 场景 | 步骤/前置 | 期望 | 自动化 | 结果 |
|---|---|---|---|---|---|---|
| TC-C01 | P0 | 驱动目录自动加载 | 驱动 jar 放入 `globalStorage/drivers`，激活 | 日志 `Loaded N JDBC driver(s)`；连接可用 | A（间接） | ✅ |
| TC-C02 | P1 | 添加本地 jar | 命令 `Add Driver Jar` 选 jar | 复制到驱动目录并重新注册；重名先询问 | M | 待测 |
| TC-C03 | P1 | Maven 下载驱动 | 命令 `Download Driver` 输入 `org.xerial:sqlite-jdbc:3.47.1.0` | 下载、落盘、注册；超 64 MiB 或跨域重定向被拒 | M | 待测 |
| TC-C04 | P2 | 查看已加载驱动 | 命令 `List Loaded Drivers` | 列出驱动与来源 jar；失败项单独列出 | M | 待测 |

### D. 查询与结果

| ID | 级别 | 场景 | 步骤/前置 | 期望 | 自动化 | 结果 |
|---|---|---|---|---|---|---|
| TC-D01 | P0 | 执行语句（Ctrl+Enter） | 打开 `test.sql`，光标在语句内，按 Ctrl+Enter | 结果网格 3 行 4 列；状态栏 `3 row(s) 4 column(s)` | A | ✅ |
| TC-D02 | P1 | 结果分页 | 结果超过一页时点 Next/Last/Go to row | 换页正确、偏移与总行数一致 | M（UI）/B（协议分页） | 待测 |
| TC-D03 | P1 | 执行选中/光标语句 | 选中一段 SQL 后执行 | 只执行选中部分 | M | 待测 |
| TC-D04 | P1 | 取消长查询 | 执行慢查询，点 Cancel | 桥侧 `Statement.cancel()`，面板回到可执行态 | M | 待测 |
| TC-D05 | P1 | 网格编辑生成 UPDATE | 双击单元格改值 → 生成 SQL | 生成 UPDATE，WHERE 用真实标识列，不整表更新 | M | 待测 |
| TC-D06 | P2 | 复制单元格值 | 右键 Copy | 复制原始值而非显示占位符 | M | 待测 |
| TC-D07 | P2 | 行数上限截断 | `query.maxRows` 设小值执行大结果 | 面板提示 truncated，`query.fetch` 不再越界 | B | ✅ |
| TC-D08 | P2 | 分页与导出并发 | 一页未读完时导出同一结果 | 导出行不与分页错位（绝对定位读） | B（Java 并发测试） | ✅ |

### E. 导出

| ID | 级别 | 场景 | 步骤/前置 | 期望 | 自动化 | 结果 |
|---|---|---|---|---|---|---|
| TC-E01 | P0 | 导出 CSV | 结果面板 Export → 选路径 | 文件行数=总行数；表头/编码正确 | B（协议）+M（对话框） | ✅/待测 |
| TC-E02 | P1 | 导出 JSON / SQL INSERT / XLSX | 分别导出 | 三种格式可被消费（JSON 可解析、INSERT 可执行、XLSX 可打开） | B | ✅ |
| TC-E03 | P0 | 二进制与长文本无损 | 导出含 BLOB 与 7 万字符文本的结果 | 文件含完整字节（base64/BLOB 表示）与完整文本，无 `omitted` 标记 | B（Java 测试） | ✅ |
| TC-E04 | P1 | CSV 公式注入防护 | 值以 `= + - @` 开头 | 单元格前置 `'`，Excel 不执行公式 | B | ✅ |
| TC-E05 | P2 | 导出失败清理 | 目标目录只读 | 报错且不留半成品文件 | B | ✅ |

### F. 元数据 / 树 / DDL

| ID | 级别 | 场景 | 步骤/前置 | 期望 | 自动化 | 结果 |
|---|---|---|---|---|---|---|
| TC-F01 | P1 | 展开连接树 | 点击连接节点 | 逐级出现 schema/表/列；缓存生效 | M | 待测 |
| TC-F02 | P0 | 列清单 | 对表 `items` 执行 Show Columns | 虚拟文档列出全部列，主键标 `PK` | A | ✅ |
| TC-F03 | P1 | 索引清单 | Show Indexes | 列出索引名、列、唯一性 | B（协议）/M（UI） | 待测 |
| TC-F04 | P0 | 生成 DDL | Generate DDL（表 `codes`） | 含 `CREATE TABLE` 与复合主键 | A | ✅ |
| TC-F05 | P0 | DDL 不重复主键索引 | 同上 | 只保留普通索引；无 `sqlite_autoindex` 的 `CREATE UNIQUE INDEX` | A | ✅ |
| TC-F06 | P1 | 表预览 | 右键 Select Top 200 | 打开结果网格，数据来自该表 | M | 待测 |
| TC-F07 | P2 | 表名过滤 | 树标题 Filter Tables | 只显示匹配节点，视图描述显示过滤词 | M | 待测 |
| TC-F08 | P2 | 元数据刷新 | Refresh / Refresh All | 缓存失效并重新读取；补全同步更新 | M | 待测 |

### G. SQL 补全

| ID | 级别 | 场景 | 步骤/前置 | 期望 | 自动化 | 结果 |
|---|---|---|---|---|---|---|
| TC-G01 | P0 | 表名补全 | `SELECT * FROM it` 触发补全 | 提示 `items`，标注 table or view | A（截图）/M（断言） | ✅ |
| TC-G02 | P0 | 列补全带表名 | `WHERE c.` 或 `WHERE c.CUSTOMER_ID` | 提示列名，detail 显示表路径（`CUSTOMERS · c`） | A | ✅ |
| TC-G03 | P0 | 列补全带注释 | H2 列有 `COMMENT ON COLUMN` | 列表与详情都显示中文注释 | A | ✅ |
| TC-G04 | P1 | 接受补全自动加注释 | 开启 `intellisense.commentOnCompletion` 后接受补全 | 标识符后追加 `/* 注释 */`；`*/` 被转义 | A | ✅ |
| TC-G05 | P2 | 多表/别名消歧 | `FROM a x JOIN b y` 后输入 `x.` | 只提示 x 的列，按别名限定 | M | 待测 |
| TC-G06 | P2 | 未连接时退化 | 文件无 `@connection` | 只给关键字/片段，不报错 | M | 待测 |
| TC-G07 | P2 | 注释自动补全开关关闭 | 设置 `commentOnCompletion=false` | 不插入注释，其余不变 | M | 待测 |

### H. 脚本变量

| ID | 级别 | 场景 | 步骤/前置 | 期望 | 自动化 | 结果 |
|---|---|---|---|---|---|---|
| TC-H01 | P1 | 扫描 `${VAR}` | 脚本写入 `-- ${WHO}`，打开变量面板 | 列出 `WHO` 与输入框 | A（截图） | ✅ |
| TC-H02 | P1 | 缺值阻止执行 | 不填值直接执行 | 提示缺少变量并阻止执行，不把空串发到数据库 | B（单测） | ✅ |
| TC-H03 | P2 | 变量替换执行 | 填值后执行 | 替换后执行成功；历史记录保留 `${WHO}` 原文 | M | 待测 |

### I. 历史

| ID | 级别 | 场景 | 步骤/前置 | 期望 | 自动化 | 结果 |
|---|---|---|---|---|---|---|
| TC-I01 | P1 | 执行后记录 | 执行一条 SQL | Query History 出现记录（时间、连接、耗时、行数） | A（截图） | ✅ |
| TC-I02 | P1 | 插入历史 | 右键历史项 → Insert | SQL 插入当前编辑器 | M | 待测 |
| TC-I03 | P2 | 删除/清空 | 右键 Delete / 视图 Clear | 条目移除，文件内容同步 | M | 待测 |

### J. 健康

| ID | 级别 | 场景 | 步骤/前置 | 期望 | 自动化 | 结果 |
|---|---|---|---|---|---|---|
| TC-J01 | P1 | 健康报告 | 命令 Show JDBC Health | 打开 Markdown 报告：内存、GC、连接、缓存、最近语句 | A | ✅ |
| TC-J02 | P2 | 状态栏 | 默认设置下观察状态栏 | 显示 heap% 与连接数，随推送更新 | M（截图） | 待测 |

### K. 错误处理与恢复

| ID | 级别 | 场景 | 步骤/前置 | 期望 | 自动化 | 结果 |
|---|---|---|---|---|---|---|
| TC-K01 | P0 | SQL 语法错误 | 执行错误 SQL | 错误面板含 SQLState/消息；连接仍可继续用 | M | 待测 |
| TC-K02 | P1 | 桥崩溃 | 任务管理器结束 java 进程后执行查询 | 结果面板关闭；明确提示桥退出；自动重启 ≤3 次 | M | 待测 |
| TC-K03 | P2 | 桥重启 | 命令 Restart JDBC Bridge | 连接全部关闭，驱动重新加载，后续连接可用 | M | 待测 |

### L. 设置与打包

| ID | 级别 | 场景 | 步骤/前置 | 期望 | 自动化 | 结果 |
|---|---|---|---|---|---|---|
| TC-L01 | P1 | commentOnCompletion 默认值 | 新装扩展查看设置 | 默认 `false`，文案说明见 README | A（运行时读取） | ✅ |
| TC-L02 | P2 | 元数据自定义 SQL | 设置 `metadata.queries` 后刷新 | 规则生效，树/补全数据来自自定义 SQL | M | 待测 |
| TC-L03 | P2 | 结果缓存上限 | 调小 `result.maxCacheBytes` | 桥侧立即淘汰，超出后旧结果不可取 | M | 待测 |
| TC-M01 | P0 | VSIX 内容完整 | 解包 VSIX | 含 `out/extension.js`、`media/*/main.js`、`resources/bridge.jar`；不含 `src/`、`testdata/`、`contracts/`、`docs/` | A（安装后运行） | ✅ |
| TC-M02 | P0 | 安装后可运行 | 安装 VSIX 后执行 TC-B01 | 功能与开发态一致 | A | ✅ |

### N. 交互式血缘图（dbt 风格）

| ID | 级别 | 场景 | 步骤/前置 | 期望 | 自动化 | 结果 |
|---|---|---|---|---|---|---|
| TC-N01 | P0 | 脚本级血缘图 | 打开已绑定连接或带 `-- @dialect` 的 SQL，执行 **Show SQL Lineage** | 底部「血缘图」页签打开；Source/Model/View/CTE/Temp 徽标与颜色正确；箭头方向与表级依赖一致；列级边不画成表级自环 | M（模型/布局有单测） | 待测 |
| TC-N02 | P0 | 节点详情 | 点击一个 Model 节点 | 右侧详情显示类型/schema/脚本/列/表级上下游/列级血缘（transform/condition）；关联边高亮、无关节点变淡；关闭后恢复 | M | 待测 |
| TC-N03 | P1 | 搜索与类型过滤 | 搜索 `orders`；再点底部「源表」图例 | 命中节点高亮、其余变淡，显示匹配数；图例可隐藏/恢复类型，边随节点一起过滤；无匹配时有提示 | M | 待测 |
| TC-N04 | P1 | 缩放/平移/适配 | 滚轮缩放、空白处拖拽、点 Fit | 视图跟随；Fit 回到全图；缩放百分比更新；节点仍可点击 | M | 待测 |
| TC-N05 | P0 | 仓库级图 | 执行 **Scan SQL Repository**（需要 `sql-analyzer` v0.6.1+） | 节点为 Model/Source/View；临时表以 TMP 出现；CTE 不出现；跨脚本边完整；点节点后详情里的脚本块可打开对应文件 | M（CLI graph 有 Go 测试） | 待测 |
| TC-N06 | P1 | 报告与刷新 | 点右上「报告」；点底部刷新 | 打开原 Markdown 报告；刷新按当前模式重跑 `lineage` 或 `repoScan`，图重置到新数据 | M | 待测 |
| TC-N07 | P1 | 空态与旧分析器 | 初次打开页签；换用无 `repoScan.graph` 的旧分析器扫描仓库 | 空态显示两个入口按钮；旧分析器仍能出图，但类型为近似推导（CTE/临时表可能显示成 Model） | M | 待测 |
| TC-N08 | P2 | 无血缘脚本 | 对 `SELECT 1` 执行 Show SQL Lineage | 提示「这个脚本没有可用的血缘信息」，不打开空图 | M | 待测 |

## 四、自动化覆盖对照

| 报告断言/截图 | 对应用例 |
|---|---|
| 扩展识别、39 条命令 | TC-A01、TC-A02、TC-M02 |
| SQL 文件执行、结果面板 | TC-B01、TC-D01 |
| DDL 三项断言 | TC-F04、TC-F05 |
| 列清单、PK | TC-F02 |
| 健康报告 | TC-J01 |
| New Query | TC-B02（部分） |
| 补全 `items` | TC-G01 |
| 变量面板 | TC-H01 |
| 血缘图模型/布局单测、CLI repoScan graph | TC-N01、TC-N05（部分） |
| 连接树 + 历史 | TC-I01、TC-F01（部分） |
| H2 注释补全 6 项断言 | TC-G02、TC-G03、TC-G04 |
| smoke 131 项 | TC-D07、TC-D08、TC-E01–E05、TC-F03 |
| Java/TS 单测 | TC-G04、TC-H02、TC-D08、TC-E03/E04 |

## 五、手工用例执行要点

- **B02/B03/B04**：连接表单是 webview，测试时同时观察 `Output → DB Client` 的分段计时日志，确认 Test 不建池、Save 后才可用。
- **E01**：导出对话框是原生窗口，自动化只能覆盖桥侧；手工导出后核对行数、BOM、长文本是否完整（H2/SQLite fixture 都准备了长文本与二进制）。
- **K02**：结束 java 进程后观察：面板关闭、`The JDBC bridge exited unexpectedly` 日志、自动重启次数（≤3），第 4 次应停在 failed。
- **G05**：准备两表同名列（fixture 可临时加），确认补全按别名分别成项。
- **N01/N05**：先确认 `sql-analyzer` 版本 ≥ v0.6.1（命令「检查 SQL 分析器」或 `system.info` 可见版本），否则项目图走回退推导；测试用多脚本仓库（如 `raw → stg → dws → app`）检查跨脚本边、CTE 过滤与临时表 TMP；脚本模式可用含 `WITH` + 临时表的 SQL 检查 CTE/Temp 徽标。
- **N03/N04**：在底部血缘图页签拖拽/缩放后点节点，确认仍能选中；Fit 后图完整可见（详情打开时自动让出侧栏宽度）。

## 六、执行记录

| 日期 | 范围 | 结果 | 执行人 |
|---|---|---|---|
| 2026-12-13 | 自动化 A/B 全部 + 截图 | 20/20 断言、10 张截图、smoke 131/131 | 自动化 |
| — | 手工 M 用例 | 待执行（见表中"待测"） | — |
