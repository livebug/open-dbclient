# Open DB Client

[![CI](https://github.com/livebug/open-dbclient/actions/workflows/ci.yml/badge.svg)](https://github.com/livebug/open-dbclient/actions/workflows/ci.yml)
[![Release](https://github.com/livebug/open-dbclient/actions/workflows/release.yml/badge.svg)](https://github.com/livebug/open-dbclient/actions/workflows/release.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.90.0-007ACC.svg)](https://code.visualstudio.com/)

> A universal JDBC database client for VS Code: connect, SQL completion, execute, edit results,
> export, table structure and JDBC-level health monitoring — without being tied to any particular
> database.

用 JDBC 连接**任意**数据库的 VS Code 客户端:连接、SQL 智能补全、执行、结果网格编辑与写回、
导出、表结构、健康监控。

它**不绑定任何数据库**:不写 `if (mysql) ... else if (oracle) ...`,只走 JDBC 标准 API 加能力探测。
驱动由你自己提供,想连什么就放什么 jar。

```mermaid
flowchart LR
    A["VS Code 扩展<br/>(TypeScript)"] -- "NDJSON / stdio" --> B["Java 桥<br/>java -jar bridge.jar"]
    F["自研客户端 / 脚本"] -. "--listen TCP(可选)" .-> B
    B -- "Driver.connect()" --> C["你自备的<br/>JDBC 驱动 jar"]
    C --> D[("数据库")]
    B -. "大结果集落盘<br/>按页读取" .-> E["临时文件"]
```

---

## 目录

- [环境要求](#环境要求)
- [安装](#安装)
- [准备 JDBC 驱动](#准备-jdbc-驱动)
- [快速上手](#快速上手)
- [功能详解](#功能详解)
- [共享桥服务](#共享桥服务)
- [命令与快捷键](#命令与快捷键)
- [配置项](#配置项)
- [架构与设计取舍](#架构与设计取舍)
- [安全说明](#安全说明)
- [从源码开发](#从源码开发)
- [已知限制](#已知限制)
- [发布流程](#发布流程)
- [许可](#许可)

---

## 环境要求

| 项目 | 要求 | 说明 |
|---|---|---|
| VS Code | **1.90.0** 或更高 | |
| JDK | **17** 或更高 | 只需要 JRE 能跑 `java` 即可;桥本身零外部依赖 |

扩展会在启动桥时自动寻找 `java`。如果 PATH 里没有,或者要用指定版本,请设置
`open-dbclient.javaHome` 或 `JAVA_HOME`。

---

## 安装

### 方式一:从 GitHub Release 下载(推荐)

1. 打开 [Releases](https://github.com/livebug/open-dbclient/releases) 页面
2. 下载最新的 `open-dbclient-<版本>.vsix`
3. 在 VS Code 中按 `Ctrl+Shift+P` → **Extensions: Install from VSIX...** → 选择该文件

命令行等价写法:

```
code --install-extension open-dbclient-<版本>.vsix
```

### 方式二:从源码构建安装

见[从源码开发](#从源码开发)。

> 本扩展尚未发布到 VS Code 应用市场,请使用上面两种方式之一。

---

## 准备 JDBC 驱动

**本扩展不含任何驱动 jar。** 请通过以下任一方式提供:

### 方式一:从 Maven Central 下载(最省事)

`Ctrl+Shift+P` → **DB Client: Download Driver from Maven Central...**,然后按
`groupId:artifactId:version` 输入坐标,例如:

```
org.postgresql:postgresql:42.7.4
com.mysql:mysql-connector-j:9.1.0
org.xerial:sqlite-jdbc:3.47.1.0
com.microsoft.sqlserver:mssql-jdbc:12.8.1.jre11
```

### 方式二:添加本地 jar

`Ctrl+Shift+P` → **DB Client: Add Driver Jar...**,选中的 jar 会被复制到扩展的驱动目录。

### 方式三:直接丢进驱动目录

`Ctrl+Shift+P` → **DB Client: Open Driver Folder**,把 jar 拷进去,然后
**DB Client: Restart JDBC Bridge**(或重载窗口)。

### 方式四:用设置指向已有目录

不想复制文件的话,在 `settings.json` 里直接指向现有目录:

```jsonc
{
  // 目录或单个 jar 文件,支持 ~ 开头,最多 200 个
  "open-dbclient.driverPaths": ["~/jdbc-drivers", "/opt/vendor/lib/foo-driver.jar"],

  // 可选:明确指定驱动类名。一般不需要,扩展会从 jar 里读 META-INF/services/java.sql.Driver
  "open-dbclient.driverClassNames": ["com.vendor.jdbc.Driver"]
}
```

加载了哪些驱动可以用 **DB Client: List Loaded Drivers** 查看。

---

## 快速上手

### 1. 建一个连接

点活动栏的 **Open DB Client** 图标 → 点 **Connections** 视图标题栏的 `+`,打开单页表单:

| 字段 | 说明 |
|---|---|
| **Driver** | 从已加载的驱动里选;驱动 jar 还没放时会有提示入口 |
| **Name** | 自己起一个好记的名字 |
| **JDBC URL** | 选中驱动后自动预填前缀,可直接改 |
| **User** | 留空表示 URL 里已带凭据 |
| **Password** | 存入 VS Code 加密的 `SecretStorage`,不落明文 |
| **Properties** | 额外 JDBC 参数,格式 `key=value;key=value` |

**必须先点「Test Connection」成功后「Save」才可用** —— 这是刻意的:存一个连不上的连接,
问题要到第一次查询时才暴露。测试走桥的独立探测通道(开完就关,不进连接池),所以测一个
已经连着的连接不会干扰它。编辑已有连接时不需要重测。

模板只做两件事:预填 JDBC URL 前缀和驱动类名。它**不是方言** —— 选 MySQL 模板不等于
扩展会为 MySQL 走特殊代码路径。

### 2. 打开查询并执行

- 命令面板 → **DB Client: New Query**,或者
- 直接在任意 `.sql` 文件里用(需要先把文件关联到连接,见下)

| 快捷键 | 行为 |
|---|---|
| `Ctrl+Enter` / `Cmd+Enter` | 执行选中内容;没有选中则执行光标所在的**单条**语句;都没有则执行整个文件 |
| `Ctrl+Shift+Enter` / `Cmd+Shift+Enter` | 执行整个文件里的**所有**语句 |

每条语句上方还会有一个 **Run** 按钮(`query.codeLens`),点哪个跑哪个 —— 不用先把光标移进去。

结果出现在独立面板,默认**上下分屏**(`result.openIn`),支持分页、导出、取消、重跑。

### 3. 把 SQL 文件绑定到连接

两种方式,任选其一:

- 状态栏左下角点连接名 → 命令面板选择 **Attach This File to a Connection**
- 在文件里写一行注释指令:

```sql
-- @connection 生产库只读
-- @connection: 生产库只读    ← 两种写法都认

SELECT id, name FROM users WHERE created_at > '2026-01-01';
```

### 4. 写 SQL 时会有补全

```sql
SELECT * FROM ord|          -- 补全表名
SELECT * FROM public.|      -- 补全 schema 里的表(schema 名也会在 FROM 后提示)
SELECT u.|                  -- 补全 u 这个别名/表的所有列
SELECT na|                  -- 还没写 FROM 也能补列:光标后的 FROM 子句也算数
SELECT * FROM users WHERE na|   -- 即使还没写 FROM 的表,有 alias 也能补列
INSERT INTO users (|        -- 补全列名
```

补全数据来自 JDBC 元数据,连上就自动后台预取表名(可用
`open-dbclient.intellisense.prefetchTables` 关掉)。预取**按 schema 分批**而不是一次扫整库:
后者的结果会被驱动整个读进堆内存,超大 catalog 上足以把桥拖垮。

---

## 功能详解

### 界面语言

扩展的界面跟随 VS Code 的显示语言:命令面板、视图名、设置说明、结果网格、变量视图、连接表单
与健康监控报告都有**简体中文**与英文两套文案。繁体环境会用简体文案 —— 与自己的邻国文字比
一个字都看不懂要好。(命令分类仍写作 `DB Client`。)

**日志也一样**:输出通道里由扩展自己写的那几类行(连接、语句、元数据读取与规则、驱动、导出等)
都跟着界面语言走,所以中文界面看到的排查线索也是中文。例外是两类本来就不是扩展排版的行:
JDBC 桥进程自己输出、被原样转发的行(带 `[bridge]` / `[stderr]` 前缀),以及协议层的调试行。

### 连接管理

- 连接、断开、测试、编辑、复制、删除;密码单独存 `SecretStorage`
- 连接池:默认每连接 1 条(设 `open-dbclient.connection.poolSize` 调整)
- 重新连接同名同目标的连接会**复用**连接池,不会泄漏
- 改密码后会自动重建连接
- 数据库树按 `目录 → schema → 表/视图 → 列/索引` 展开,单层结构会自动折叠
- **表/视图的中文名**:数据库给了注释时,注释显示在表名后面(`orders  订单`),悬浮提示里给出完整注释与
  这条规则额外带回来的字段。物理名保持不变 —— 那才是你要写进 SQL 的东西
- **筛选**:视图标题栏的筛选按钮按名称过滤表、视图、列、索引,**中文名与附加信息也参与匹配**
  (输入“订单”能找到 `orders`);生效时视图描述会显示 `filter: 关键字`,
  避免把`过滤后的空列表`误认为`库里没东西`。清除用旁边的按钮

### SQL 智能补全

- 表名补全:`FROM` / `JOIN` / `INTO` / `UPDATE` / `USING` 之后,同时提示 schema / 目录名
- **限定名补全**:`public.|` 会列出该 schema 下的表 —— 前提是 `public` 确实是数据库上报的
  schema;否则按表名/别名当作列补全处理
- 列名补全:带别名或表名限定时,只补该表的列;**`SELECT` 之后也补列**(会往后看同一语句的
  `FROM`),补全项的辅助信息写明该列属于 `schema.表`
- 列的注释(注释里往往写着中文名)会显示在补全项的文档里
- 关键字与代码片段补全:`sel` `ins` `upd` `del` `joi` `cre` `wit`
- 补全逻辑跑在扩展进程内(**不走 IPC**),所以不占用每次按键的往返延迟
- 元数据缓存:表名列表在连接建立后**按 schema 分批**预加载(可用 `intellisense.prefetchTables` 关掉),
  缓存默认 `5` 分钟内有效(`metadata.cacheMinutes`),过期后下次补全再读,手动刷新则立即清空;
  列信息按「连接 + 目录 + 模式 + 表」做 LRU 缓存(`intellisense.columnCacheLimit`)
- **补全不会为一次按键等整个预取**:最多等 1 秒,先给已经就绪的部分(schema 名、已分批到达的
  表名);预取继续在后台跑,下一键就能看到更多。缓存过期时也先给旧列表,同时后台刷新
- 预取全部失败时不会把空列表当成结果缓存,而是在输出通道留一行
  `Completion has no table list for ...` 说明原因(超时、规则报错等);若是超时,调大
  `metadata.timeoutSeconds`,或把慢读换成 `metadata.queries` 规则
- **“这个表没有列”也会被记住**:别名、CTE 名、写错的名字不会每敲一个字就查一次数据库 ——
  这类名字每次都只会回答“没有列”,以前正是这样在每次按键都发一次查询
- 限定名(`public.users`)会**拆成模式 + 表**再去问驱动:JDBC 的 `getColumns` 是拿表名去匹配模式的,
  整串传过去只会匹配到零行(按以前那样写就永远补不出列)
- 语句里写的是**裸表名**时,如果缓存里的表列表说这张表只属于一个模式,补全会**替你补上这个模式**
  再读 —— 否则按 `${schema}` / `${schemaLiteral}` 过滤的规则拿不到值,会被拒绝并回落驱动(慢)

### 脚本参数(变量)

脚本里的 `${名字}` 会被当作参数。变量视图在**底部面板**(和终端、输出、问题同一排)里,页签名
叫 **SQL 脚本变量**,打开含参数的脚本即自动更新:

```sql
SELECT * FROM orders
WHERE created_at >= ${V_DATE}
  AND status = ${V_STATUS};
```

- 变量在**一个固定的页签里编辑**,不再随窗口大小抢编辑器的位置,也不会在输入时重建整页
  (输入过程中光标不会跳、界面不闪)
- **看不到变量时怎么办**:活动脚本里有占位符时状态栏会出现 `N 个变量`(点它就把页签切到前台),
  页签标题上也有数量徽标
- **DB Client: Show Query Variables** 切到前台;**DB Client: Rescan Script Variables**(或页签标题栏的
  刷新按钮)会**重新扫描当前脚本** —— 占位符没被识别出来时用它
- 因为某个变量没填值而拒绝执行时,也会自动切过去并把光标放到没填的输入框
- 变量样式可自定义:设置 `variables.pattern` 为正则(**需带一个捕获组**作为变量名)。不写捕获组
  时整个匹配当作变量名
- 变量值按**工作区**保存,同一个 `${V_DATE}` 在各脚本里含义一致
- 执行前替换;有**任何一个变量没填值就拒绝执行**并提示是哪个 —— 把 `> ${V_DATE}` 换成 `> `
  比直接报错更危险
- 想改用 `:V_DATE` 这种风格,把 pattern 改成 `:([A-Za-z_][A-Za-z0-9_]*)` 即可

### 自定义 SQL 里能用的占位符

同一个 `${...}` 写法,**在两个地方意思完全不同**,先分清再往下看:

| 写在哪 | 谁来填 | 名字从哪来 |
|---|---|---|
| **编辑器里的 SQL** | 你(在 SQL 脚本变量页签里填值) | 你自己在脚本里写的名字,`${V_DATE}`、`${id}` 都行 |
| **设置里的模板 SQL**(`metadata.queries` / `ddl.queries` / `actions`) | 插件,按下面的表 | 只能用它认识的固定名字;写错的占位符**不会被替换**,而是让你看到模板被跳过 |

两张表里的名字不通用 —— `${table}` 在模板里有意义,在编辑器里只是一个叫 `table` 的脚本变量;反之 `${V_DATE}` 在模板里没人认识。

#### 模式/表/列/索引/目录/表类型查询(`metadata.queries`)

| 占位符 | 展开成 | 哪些 `kind` 能用 |
|---|---|---|
| `${catalog}` | 当前目录名(通常是连接指向的那个库) | `tables`、`schemas` |
| `${schema}` | 当前模式名 | `tables`、`schemas`、`columns`、`indexes` |
| `${table}` | 当前表名 | `columns`、`indexes` |
| `${namePattern}` | 树请求的 LIKE 模式;没请求时就是 `%` | `tables` |
| `${catalogLiteral}` | `'当前目录名'` —— **自带单引号并转义值里的引号** | 同上 |
| `${schemaLiteral}` | `'当前模式名'` | 同上 |
| `${tableLiteral}` | `'当前表名'` | `columns`、`indexes` |
| `${namePatternLiteral}` | `'当前 LIKE 模式'` | `tables` |

- 上面四个 `xLiteral` 是**值本身就是数据**的地方用的:写 `WHERE table_name = ${tableLiteral}`,不要写
  `= '${table}'` —— 后者遇到一张叫 `it's` 的表就变成了另一条语句
- `catalogs` 与 `tableTypes` 没有可用占位符:跑到它们时还没有任何可过滤的东西
  (而且 catalog 在 PostgreSQL/openGauss 上连读都不会去读,见下面的说明)
- 4 个原始形式插进去就是**裸名字**,适合 `LIKE ${namePatternLiteral}` 以外的场景(如拼进函数参数)

#### 自定义动作与取 DDL 的语句(`actions` / `ddl.queries`)

| 占位符 | 展开成 |
|---|---|
| `${table}` `${schema}` `${catalog}` | 名字本身,如 `orders`、`public` |
| `${qualified}` | `[目录.]模式.表`,没有模式时就是表名(不会出现开头的点);**驱动真的在 catalog 里读表时**(MySQL / SQL Server)才会带上 catalog |
| `${column}` | 列名;**只在你从列上触发时存在** |
| `${remark}` | 对象自己的注释:表上是表注释,列上是列注释 |
| `${connectionName}` | 连接在树上的显示名(不是数据库名) |
| `${quotedTable}` `${quotedSchema}` `${quotedCatalog}` `${quotedQualified}` `${quotedColumn}` | 用数据库上报的引号字符包好的名字,如 `"public"."orders"` |
| `${EST_ROWS}` 这类 | **元数据规则 select 出来的其它列**,名字就是你写的别名 |

- **用在哪**:字符串字面量里、Hive `DESC` 后面这类位置用**不加引号**的;标识符位置用 `quoted` 那套。
  搞反了不会报语法错 —— `pg_get_tabledef('${quotedQualified}')` 只是去找一张**名字里带引号**的表,找不到
- `${remark}` 与 `${EST_ROWS}` 这类值来自节点本身:表注释来自元数据规则(见
  [树里的模式/表/列/索引查询都可以自己写](#树里的模式表列索引查询都可以自己写推荐给慢库)),
  附加字段也来自那里。所以**先配好规则,模板里才有东西可用**
- 附加字段与上述固定名字重名时会被丢弃,规则改不掉 `${table}` 指向的表

#### 填不出来会怎样

一律**当作这条模板不可用**,而不是换成空串:

| 情况 | 结果 |
|---|---|
| `metadata.queries` 的规则有占位符填不出来 | 这条规则**不执行**,记一次日志,回落到驱动元数据 |
| `ddl.queries` 的规则有占位符填不出来 | 弹一条警告,告诉你用了哪个占位符,不执行 |
| 动作(`actions`)有占位符填不出来 | 弹一条警告,不执行 |
| 模板里用了附加字段,但规则没返回 | 同上 —— 一条 `LIKE '%${remark}%'` 在注释缺失时会静默匹配所有行,所以宁可拒绝 |

填不出来最常见的两个原因:①占位符名字写错了(日志里会指出是哪一个);②**这次读取本来就没有这个值**,
例如不带模式名去读列(`SELECT * FROM orders`)。第二种情况补全会先从缓存的表列表里把模式补上
(见 [SQL 智能补全](#sql-智能补全)),能补上就不算“填不出来”。

### 执行
- 支持多条语句,执行前会自动剥离注释(块注释支持嵌套)
- `INSERT`/`UPDATE`/`DELETE`/`DROP`/`TRUNCATE` 等破坏性语句默认二次确认
  (`open-dbclient.query.confirmDangerous`)
- 长查询可取消:取消按钮 + **DB Client: Cancel Running Query**
  (`Statement.cancel()` 真的会打到数据库,不是只丢结果)
- 单次查询最多取 `100000` 行,超出会被标记截断

### 交互式血缘图（Lineage）

底部面板的 **血缘图** 页签（与「SQL 脚本变量」同排）借鉴 dbt 的 Lineage 图，支持脚本级与仓库级两种视图：

![仓库级血缘图（示例数据，含 TMP 临时表）](docs/images/lineage/01-project-overview.png)

| dbt 图里的能力 | 这里的实现 |
|---|---|
| 按资源类型着色 + 图例开关 | Source / Model / View / CTE / Temp；点图例可隐藏/显示某类，边随节点一起过滤 |
| 搜索 | 按表名、schema、列名或脚本名匹配，命中节点高亮、其余变淡 |
| 平移 / 缩放 / 适配 | 空白处拖拽平移、滚轮缩放、Fit 一键适配；底部有缩放百分比 |
| 点节点看详情 | 右侧详情栏：类型、schema、脚本、列、表级上下游、列级血缘（含 transform/condition） |
| 打开脚本 / 报告 | 详情里的脚本块直接打开文件；右上角 **报告** 打开原 Markdown 报告 |
| 刷新 | 重新执行当前脚本的 `analyzer.lineage` 或仓库 `analyzer.repoScan` |

- **Show SQL Lineage**：当前脚本 → 调用 `analyzer.lineage`，图上物理目标表为 Model、只读表为 Source，CTE/临时表保留各自类型；列级边收进节点详情。
- **Scan SQL Repository**：整个工作区 → 调用 `analyzer.repoScan` 的项目图 `graph`（Model/Source/View/Temp + 跨脚本表级边）；CTE 不进项目图，临时表以 `TMP` 保留，详情里点脚本可跳到对应 SQL 文件。
- **Analyze SQL Impact**：仍输出上游/下游/追溯/影响面的 Markdown 报告，不改变。
- 旧版分析器没有 `repoScan.graph` 时会退化为从 `files[].inputs/outputs` 推导（CTE/临时表可能显示为 Model）；升级 `sql-analyzer` 即得准确类型。

实现、数据口径与交互细节见 [docs/lineage-graph.md](docs/lineage-graph.md)。

### 结果网格

- 虚拟滚动:几十万行也不卡(界面每页 200 行,按需从磁盘拉)
- **列注释即中文名**:驱动上报了列的注释时,表头显示注释,下面一行小字仍然是物理列名与类型
  —— 只看注释没法写 SQL,只看列名又读不懂 `AMT_01`。双击单元格可看完整内容。
  **注释是每个表一次 `getColumns` 调用换来的**,慢库上这就是查询慢的原因 ——
  用 `result.columnRemarks` = `false` 关掉(结果与导出就只显示物理列名,不再发任何元数据调用),
  查过的结果在会话内会记住,同一张表不会重复付这笔代价
- 多次查询的结果**开在同一个区域**(第一次查询时向下分屏,之后都是该区域里的新页签),
  不会每查一次就再挤掉一条编辑器的宽度;想把结果放右边可用 `result.openIn` = `beside`
- 单元格值:超过 64 KiB 截断显示;大于 2^53 的整数与 `BigDecimal` **转成字符串**避免精度丢失;
  二进制显示为 `[blob N bytes...]`
- 结果集**不经过 IPC**:桥直接落盘成临时文件,内存占用有上限
  (`open-dbclient.result.maxCacheBytes`,默认 512 MiB,超出时按 LRU 淘汰最旧的)

**选择与编辑**

- 单击选中单元格,`Shift+单击` 从上次点击处扩选一块;方向键移动,`Ctrl+C` 把选中的格子按 TSV
  复制,可以直接粘进 Excel
- **双击**进入编辑(或右键「Edit cell」):`Enter` 提交这一格,`Tab` 移到下一列,`Esc` 放弃本格修改,
  `Ctrl+Delete` 设为 `NULL`。原值为 `NULL` 的格子输入框为空,并以 `NULL` 作占位提示
- 改过的格子和所在行号会标出来,工具栏显示「N 处修改」;「Discard edits」一次性放弃全部修改。
  **修改只留在界面上** —— 在你要求生成 SQL 之前,不会发给扩展,更不会写进数据库
- 右键还能「Copy value」「Copy column name」「View full value」查看单元格完整内容
  (桥对超过 64 KiB 的值会截断,并在末尾注明省略了多少字符)

**把结果写成 SQL**

选中若干行后右键:

| 菜单 | 生成 |
|---|---|
| Copy as INSERT | 一条多行 `INSERT`,列名取自结果集 |
| Copy as UPDATE | 每个选中行一条 `UPDATE`;有修改时只写改过的列,没有修改时写除定位列外的所有列 |
| Copy as DELETE | 每个选中行一条 `DELETE ... WHERE <定位列>` |
| Copy as SELECT COUNT(*) | 把原语句包成统计总数的 `COUNT(*)`(只复制,不执行) |
| Choose row identity columns… | 选择用哪些列定位一行(默认用主键) |

- 生成的 SQL **不会被执行**:它被复制到剪贴板,同时在编辑器里打开一份 `<结果>.changes.sql` 供审阅
- `UPDATE` / `DELETE` 必须能唯一确定一行:优先用主键;没有主键(或读不到)时问你要用哪些列,
  选择按表记住。`INSERT` 不需要定位列
- 不能精确写回的值不会被硬写:被截断的单元格、二进制占位值、SQL 数组会在文件头以注释给出警告;
  如果用来定位的值本身不可靠,该行会**整行跳过**并计数 —— 宁可少一条,也不改错行
- 结果被截断时,工具栏还会出现「Count all rows…」:它**直接执行**统计并把总数显示在工具栏;
  「Copy as SELECT COUNT(*)」只复制语句,不执行

### 表结构与 DDL

- **Show Columns**: 列名、类型、长度、是否可空、默认值、注释
- **Show Indexes**: 索引名、列、是否唯一
- **Generate DDL**: 见下

#### 展开一个连接会发生哪些读取

点一个未连接的连接只发**一次**请求(建立连接 + 探测驱动能力),真正的读取发生在**展开节点**时:逐层、
按需、按节点缓存。想在慢库上提速,替换的就是下表最后一列 —— 每种读取都能用 `metadata.queries` 换成自己的 SQL。

| 时机 | 读的是什么 | 驱动调用 | 可以自己写规则 |
| --- | --- | --- | --- |
| 点未连接的连接 | 连接 + 能力探测 | `getMetaData()` 加约 24 个小调用(产品/驱动版本、`getCatalog()`、各 `supportsXxx`、`isReadOnly`…) | — |
| 展开连接 | 目录列表(只在驱动能在 catalog 里读时) | `getCatalogs()` | `catalogs` |
| 展开连接 | 模式列表 | `getSchemas()` / `getSchemas(catalog, null)` | `schemas`(`${catalog}`) |
| 展开「表」或「视图」 | 对象列表(**两个文件夹共用一次读取**) | `getTables(catalog, schema, '%', null)` | `tables`(`${catalog}` `${schema}` `${namePattern}`) |
| 展开某张表 | 列 | `getPrimaryKeys()` + `getColumns()`(**两次**驱动调用) | `columns` |
| 展开「索引」文件夹 | 索引 | `getIndexInfo()` | `indexes` |

每一步都能在日志里对上:连接那一行带耗时;驱动读取是 `debug` 级(`logLevel` 调到 `debug` 才显示),
规则命中的那一行是 `info` 级,带规则名和**填好占位符之后的 SQL**。

耗时汇总在 **JDBC 健康报告**(状态栏 → 报告)里:

- 「元数据调用」按读取种类给**次数 / 总时间 / 平均 / 失败数**,并列出最慢的 20 条(含表名与连接名)
- 自己写的规则走的是普通语句,所以它出现在「近期执行的语句」里

树的缓存:**「全部刷新」按钮**、刷新命令、DDL 之后失效;其余时候按节点缓存,所以同一个节点不会被重复读,
换名字过滤词也不会重读(过滤发生在列表读完之后)。

#### 树里的模式/表/列/索引查询都可以自己写(推荐给慢库)

连接树的模式、表、**列**与索引都走 `DatabaseMetaData`。有些驱动把它实现成了巨大的目录查询 ——
兼容 PostgreSQL 的库上可能要几分钟,而等价的 `pg_catalog` / `information_schema` 查询毫秒级返回。
设 `metadata.queries` 可以把你自己的 SQL 放进去:

```jsonc
[
  { "kind": "tables",  "match": "jdbc:postgresql:*",
    "sql": "SELECT n.nspname AS TABLE_SCHEM, c.relname AS TABLE_NAME, 'TABLE' AS TABLE_TYPE,\n  pg_catalog.obj_description(c.oid, 'pg_class') AS REMARKS, c.reltuples::bigint AS EST_ROWS\n  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n  WHERE n.nspname = '${schema}'" },

  // 展开一张表时走的就是这条:慢库上它才是真正的痛
  { "kind": "columns", "match": "jdbc:postgresql:*",
    "sql": "SELECT a.attname AS COLUMN_NAME,\n  pg_catalog.format_type(a.atttypid, a.atttypmod) AS TYPE_NAME,\n  a.attnum AS ORDINAL_POSITION, NOT a.attnotnull AS IS_NULLABLE,\n  pg_catalog.col_description(a.attrelid, a.attnum) AS REMARKS\n  FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid\n  WHERE c.relname = ${tableLiteral}\n  ORDER BY a.attnum" }
]
```

- `kind` 是 `schemas`、`tables`、**`columns`**、**`indexes`**、**`catalogs`**、**`tableTypes`**;
  `match` 是对连接 URL 的 glob,第一条命中生效,没命中就回到驱动元数据(所以默认行为不变)
- 占位符 `${catalog}`、`${schema}`、`${namePattern}`,以及 `columns`/`indexes` 规则才有的 `${table}`;
  **`catalogs` 与 `tableTypes` 没有占位符** —— 读到它们时还不知道能按什么过滤,规则里写了就会因
  “填不出来”而根本不执行。填不出来时**这条规则根本不执行** —— 去掉一个过滤条件换来的是错的行,
  不是更少的行
- **名字是数据,不要自己往引号里塞**:`${tableLiteral}`、`${schemaLiteral}`、`${catalogLiteral}`、
  `${namePatternLiteral}` 自带单引号并把值里的引号转义好 —— 否则一张叫 `it's` 的表就能把你的语句
  变成另一条语句。示例里用 `= ${tableLiteral}` 而不是 `= '${table}'`
- 能用哪些占位符、分别是什么意思:见[自定义 SQL 里能用的占位符](#自定义-sql-里能用的占位符)
- 结果按列名读,用 JDBC 对同一批数据使用的名字,别名成这些名字即可:
  - 表列表:`TABLE_SCHEM`/`TABLE_NAME`/`TABLE_TYPE`;模式列表:`TABLE_SCHEM`
  - 目录列表(`catalogs`):`TABLE_CAT`(或 `TABLE_CATALOG` / `CATALOG_NAME`);
    表类型列表(`tableTypes`):`TABLE_TYPE`(或 `TYPE_NAME`)。这两个都是**连接时各读一次**的小结果,
    平时不必配 —— 而 `catalogs` 只在树上真会显示“目录”这一层时才有意义(见下)
  - 列(`columns`):`COLUMN_NAME`(必需)、`TYPE_NAME`、`COLUMN_SIZE`、`DECIMAL_DIGITS`、
    `IS_NULLABLE`(或 `NULLABLE` 的 0/1/2)、`COLUMN_DEF`、`REMARKS`/`COMMENT`、`ORDINAL_POSITION`、
    `IS_PRIMARY_KEY`、`IS_AUTOINCREMENT`、`IS_GENERATEDCOLUMN`(是/否怎么写都认:1、true、YES、Y)
  - 索引(`indexes`):`INDEX_NAME`(必需)、`NON_UNIQUE`(或 `IS_UNIQUE`)、`COLUMN_NAME`、
    `ORDINAL_POSITION`、`ASC_OR_DESC`、`TYPE_NAME`、`CARDINALITY`
- **“目录(catalog)”这一层不是每个库都有**:JDBC 把库/模式/表当成三层,而很多库并不这么看。
  MySQL/MariaDB 把数据库当作 catalog、而且驱动真的认这个参数;PostgreSQL / openGauss 则是
  `getCatalogs()` 把**整个集群的库**都列出来,但之后**完全忽略** catalog 参数 —— 实测(pgjdbc 42.7.4):
  连在 `postgres` 上,`getTables("otherdb")` 返回的仍是 `postgres` 库的表。所以那些节点展下去会是
  “同一个库的表挂着别的库的名字”—— 错的内容,而不是少一个功能。现在树只会在**驱动自己说**
  (`supportsCatalogsInDataManipulation()`,MySQL/SQL Server 为真、PostgreSQL 为假)这一层可用时
  才显示它;否则直接从模式开始 —— 依然是能力探测,不是方言分支,也没给任何数据库开后门
- **用不上就干脆不问**:驱动说 catalog 参数无意义时,`getCatalogs()` **根本不会被调用** ——
  它的答案本来就会被丢掉,而每多一次元数据往返就是慢库上的一笔开销。副作用要说清楚:在
  PostgreSQL / openGauss 上 `catalogs` 类型的规则**没有任何作用**(这一层不显示,也就无从改变),
  想快就配 `schemas`/`tables`/`columns`;想让某张表少查一次,用 `result.columnRemarks`
- **`${catalog}` 照旧有效**:不显示目录层时,后续读取会带上**连接自己指向的那个 catalog**
  (驱动上报的 `getCatalog()`),所以规则里 `AND table_catalog = ${catalogLiteral}` 这种过滤仍然能填出值,
  不会因为“没名字”而被判定为填不出来、回落去走驱动
- 没提供的字段会取**诚实**的默认值而不是编一个:类型没给就是 `UNKNOWN`,可空性没给就是**未知**
  (树上显示 `?`,不会自作主张说它 NOT NULL),JDBC 类型没给就是 `OTHER`,序号没给就用结果行序
- **表注释 = 树上的中文名**:别名成 `REMARKS`、`TABLE_COMMENT`、`COMMENT` 任意一个都会被认作注释
  (都有值时按这个顺序取),显示在表名后面,筛选也匹配它,自定义 SQL 里可以用 `${remark}` 取到
  —— 中文 schema 上往往只有注释才是人能认的名字
- **表规则里其它列一律保留**:你不是 select 了 `EST_ROWS`、`ENGINE` 这种列吗?它们不会丢,会按你 select
  的顺序展示在节点悬浮提示里(`EST_ROWS: 12000`),而且**可以直接当占位符用**:别名 `EST_ROWS` 对应
  `${EST_ROWS}`,自定义动作与 DDL 规则里都能写。这就是这个设置可扩展的地方:目录表里有用的东西,
  不用等插件认识那个库就能显示出来、用起来。列与索引规则不做这件事 —— 它们要填的是固定形状的模型
- **跑了哪条 SQL 看得出来**:规则命中时输出通道会写一行(规则名 + 占位符已填好的语句),没命中而走了
  驱动时会写一行 `debug` —— **每一行都带着连接名**(`on 'Production'`),因为“哪条语句”之外的第一个
  问题就是“哪个连接”。想知道某类读取到底耗在哪里,看健康报告里的「元数据调用」
- 规则执行失败、或返回的行里没有能识别的名字列,日志会提示一次,并**回落**到驱动元数据 ——
  写错的 SELECT 不该让整棵树变空(注意:**内置的 DDL 生成器走的是桥内的 JDBC 读取**,不受规则影响;
  慢库请让 `ddl.queries` 命中它)
- **DB Client: Install Metadata SQL Examples** 会把 PostgreSQL、openGauss、MySQL 的示例规则(`tables`、
  `schemas`、`columns`,MySQL 还有 `indexes`)写进用户设置(安装后一键就有默认可改),
  而不是替所有人默认打开
- `metadata.timeoutSeconds`(默认 30)控制等多久就放弃。驱动内部的目录查询**无法取消**,
  所以超时只意味着插件不再等 —— 提示里会直接告诉你用上面这条设置换一条更快的 SQL

#### 取 DDL 的 SQL 可以自己写(推荐)

很多数据库**本来就能直接告诉你建表语句**,而且比任何"从 JDBC 元数据重建"的结果都准 —— 重建看不到
存储子句、表空间、引擎选项,也看不到驱动报成 `OTHER` 的类型。

这些语句是方言相关的,所以由你写,插件只负责执行并把结果展示出来。设置 `open-dbclient.ddl.queries`:

```jsonc
"open-dbclient.ddl.queries": [
  // 第一条匹配连接 URL 的规则生效;* 匹配任意字符,整条 URL 必须匹配
  { "id": "hive",   "match": "jdbc:hive2:*",      "sql": "DESC ${qualified}" },
  { "id": "pgsql",  "match": "jdbc:postgresql:*", "sql": "SELECT pg_get_tabledef('${qualified}')" },
  { "id": "mysql",  "match": "jdbc:mysql:*",      "sql": "SHOW CREATE TABLE ${quotedQualified}" },
  { "id": "oracle", "match": "jdbc:oracle:*",     "sql": "SELECT DBMS_METADATA.GET_DDL('TABLE', '${table}') FROM DUAL" },

  // 没有 match 的规则匹配一切,放最后当兜底
  { "id": "fallback", "sql": "SELECT 1" }
]
```

**没有规则匹配时,才用内置的元数据重建**,所以默认行为不变。

占位符分两种 —— 这个区分很关键,完整清单见
[自定义 SQL 里能用的占位符](#自定义-sql-里能用的占位符):

| 用途 | 写法 | 展开成 |
|---|---|---|
| 字符串字面量里 / Hive 的 `DESC` 后 | `${table}` `${schema}` `${catalog}` `${qualified}` `${column}` `${remark}` | 驱动上报的**原始名字**,不加引号 |
| 需要标识符的位置 | `${quotedTable}` `${quotedSchema}` `${quotedCatalog}` `${quotedQualified}` `${quotedColumn}` | 用数据库上报的引号字符包裹 |

搞反了的后果:`pg_get_tabledef('${quotedQualified}')` 会去找一张**名字里带引号**的表,不报语法错,只是找不到。
`${qualified}` 在没有 schema 的库上不会产生开头的点(`DESC .table` 那种);**驱动使用 catalog 时包含 catalog**
(MySQL / SQL Server 会拼成 `库.模式.表`),PostgreSQL / openGauss 的 catalog 参数被驱动忽略,所以不会多出这一段。

结果的展示方式:数据库返回**一个单元格**就打开成文本(PostgreSQL 那种一长串 `CREATE TABLE` 在网格单元里
得双击才能看),否则开结果网格(`DESC` 返回的是多行多列)。文本里会带上实际执行的 SQL,便于回溯是哪条规则生效了。

#### 内置生成器的风格选项

不写规则时用内置重建,它的**格式**可配:`ddl.ifNotExists`、`ddl.indent`、`ddl.includeIndexes`、
`ddl.quoteIdentifiers`。有规则匹配时这些设置不生效。

刻意**不**开放的是"语句怎么从元数据推导":物理存储子句、表空间、引擎选项在 JDBC 元数据里根本拿不到,
提供"自定义"只会是假的 —— 这也是上面那套自定义 SQL 存在的理由。

### 自定义动作

树上右键(或节点上的▸图标)可以跑你自己定义的 SQL。设置 `open-dbclient.actions` 里写一条就多一个动作:

```jsonc
"open-dbclient.actions": [
  {
    "id": "count",
    "label": "统计行数",
    "icon": "$(list-ordered)",
    "appliesTo": ["table", "view"],
    "sql": "SELECT COUNT(*) FROM ${quotedQualified}"
  },
  {
    "id": "recent",
    "label": "最近 7 天",
    "appliesTo": ["table"],
    "sql": "SELECT * FROM ${quotedQualified} ORDER BY ${quotedColumn} DESC"
  }
]
```

占位符与 DDL 查询**完全一致**(原始名 / 加引号名两套),见上面的表。`${remark}` 在这里是**对象自己的注释**
—— 表上是表注释,列上是列注释 —— 适合做“按中文名找对象”的动作,例如
`SELECT * FROM ${quotedQualified} WHERE c_name LIKE '%${remark}%'`。
另外,元数据规则带回来的**附加字段也能用** —— 名字就是你规则里的别名(如 `${EST_ROWS}`)。

三个细节是刻意的:

- **填不上的占位符会阻止动作,而不是变成空**。`LIKE '%${column}%'` 展开成 `LIKE '%%'` 会静默匹配所有行,
  比直接拒绝危险得多;`${remark}` 在数据库没给注释时同样拒绝
- **语句会在一个已绑定连接的编辑器里打开,而不是静默执行**。这样你能看到跑的是什么、改完再跑
- **没有 `appliesTo` 的动作在所有节点上出现**;写了就只在列出的类型上出现

> VS Code 的右键菜单是**静态**的,扩展不能动态往里塞 N 个按钮。所以自定义动作统一走这个入口;
> 只有一个动作时直接执行,多个时弹列表选。

### 导出

四种格式,不设行数上限(为了能整表导出):

| 格式 | 说明 |
|---|---|
| **CSV** | CRLF 换行,可选 UTF-8 BOM(默认开;Excel 没 BOM 时按本地码页解析,中文会乱码)。**导出时会先问分隔符与引号策略**:分隔符最长 8 个字符,除了逗号/分号/制表符/竖线,还可以是数据里不可能出现的形式如 `~@~` |
| **JSON** | 对象数组,保留类型 |
| **Excel (.xlsx)** | 超大数据自动拆多 sheet;字符串按 inline 写入,不需要全量内存 |
| **INSERT 语句** | 可直接搬到别的库执行;数值列上为保精度而存成字符串的值会**不加引号**输出 |

两个入口:**导出查询结果**(Export Result)和**直接导出整张表**(Export Table,不用先查一遍)。
写文件失败时会删除半成品文件。

CSV 与 Excel 的表头默认用**列的注释**(也就是中文名,`export.useColumnRemarks`);JSON 与 INSERT
仍然用物理列名 —— 那两种格式是给程序读的,注释当键会让导出文件不再能原样导回去。

CSV 的引号策略三选一(`export.csv.quoting`,导出时也会问):

- `minimal`(默认):只在该字段含分隔符、引号或换行时才加引号 —— 文件在纯文本编辑器里最好读
- `always`:每个字段和表头都加引号
- `never`:完全不加。文件更小更干净,但值里一旦出现分隔符就无法解析回去 —— 真发生时导出后会提示
  **多少个字段**属于这种情况,而不是静静地把坑埋起来 |

分隔符可以是多字符:数据里全是逗号、分号、制表符和竖线时,只有它们都**产生不了**的分隔符才安全,
`~@~` 就是常见的答案。写入端因此按**子串**而不是字符判断该不该加引号 —— 字段里只出现 `~@~` 的
一部分(`~`)时并不需要引号。分隔符里含引号或换行会被直接拒绝:那种文件谁也读不回来。

### JDBC 健康监控

状态栏实时显示桥的连接数/堆占用;点击或运行 **DB Client: Show JDBC Health** 打开
Markdown 报告,包含:

- 桥进程:JVM 堆使用、线程数、运行时长
- 连接池:每个连接的 `total / idle / checkedOut` 与借用时长
- 查询与结果:运行中查询数、缓存的结果集数量与占用、被淘汰数量
- **元数据调用**:按 `tables`/`columns`/`schemas`/`indexes`/`ddl` 分组统计次数、总耗时、平均耗时、
  失败数,以及**最慢的几次读取分别是对哪个对象**(`columns public.orders  12.3 s`)。这是“语句很快、
  界面却很慢”那类问题的答案 —— 慢的往往不是 SQL,而是围着它的 `DatabaseMetaData` 读取;
  知道是哪一类、哪张表,才谈得上换掉它(`metadata.queries`)或关掉它(`result.columnRemarks`)
- 驱动:已加载的 jar 与驱动类

> 监控**只覆盖 JDBC 层与桥进程自身**,不含数据库服务端指标 —— 那需要各家的私有 SQL,和
> 「零方言」的前提冲突。

### 查询历史

- 每次执行都记录到 **Query History** 视图(SQL、连接、耗时、行数、成功与否)
- 保留最近 500 条,JSONL 存储
- 可插入回编辑器、单条删除、清空

### 执行了哪些 SQL(排查用)

- 每次从编辑器/树执行的语句都会写到 **DB Client 输出通道**,一行一条:连接名 + 折叠成单行的 SQL,
  以及耗时与行数。超过 500 字符会截断并注明原长度。**日志详细程度由 `logLevel` 控制**
  (默认 `info` 就能看到事件与错误;要看桥内部的逐条执行记录调到 `debug`)
- 注意:SQL 是**替换变量之后**的样子,所以脚本变量的值会出现在日志里(通道只在本窗口内)
- **JDBC 健康报告**里多了一张「近期执行的语句」表:最近 20 条、最新的在最上面,含连接、成功/失败、
  耗时、行数与语句本身。它在打开报告时读取完整快照,不随每 2 秒的推送重复传输

---

## 共享桥服务

扩展自己始终用 **stdio** 与桥通信(一条子进程、一个客户端)。`bridge.jar` 也可以作为**常驻服务**运行,
让多个客户端共用一个 JVM、同一套已加载驱动、同一个连接池与结果缓存 —— 典型场景是自己写脚本/工具,
或让 VS Code 之外的程序也用同一批驱动。

```bash
java -jar bridge.jar --listen 7878 --token "$(cat ~/.opendbclient-token)"
# bridge 0.4.0 listening on port 7878 (token required)
```

- `--stdio` —— 默认。一条 stdin/stdout 连接,由启动方独占
- `--listen <端口>`(别名 `-p` / `--port`)—— 监听 TCP,接受任意多个客户端
- `--token <密钥>` —— 共享密钥。设置后**每个请求帧都必须带 `token`**,否则返回 `UNAUTHORIZED`
- `--export-root <目录>` —— 可选。设置后 `query.export` 的目标必须落在该目录内(含符号链接校验),
  越界返回 `FORBIDDEN`;不设置时保持原有的无限制行为

协议是**每行一个 JSON**(NDJSON),三种帧:

```json
{"id":"1","method":"connection.open","params":{...},"token":"..."}
{"id":"1","ok":true,"result":{...}}
{"type":"event","method":"query.progress","params":{...}}
```

### 鉴权与租户

- 设置 `--token` 后,鉴权发生在派发之前,比较用 `MessageDigest.isEqual`(常量时间);
  不带 token 的请求直接以 `UNAUTHORIZED` 拒绝
- 请求帧还可带 `tenantId` / `sessionId`。`connection.open` 会把 `tenantId` 记成这条连接的归属,
  后续 `query.execute`、`metadata.*`、`connection.close`、事务都必须带**同一个** `tenantId`,
  否则返回 `FORBIDDEN`;`connection.list` 会带出 `tenantId`
- **注意这是"防误操作",不是身份认证**:任何持有共享 token 的人都可以自己填一个 `tenantId`,
  也能从 `connection.list` 看到别人的 `tenantId`。要把它当安全边界,需要在上层做认证,或者在桥前面
  加一层真正的认证/TLS 网关
- **`--token` 走命令行会出现在 `ps` 里**,能不用命令行就别用(例如用包装脚本从文件读入);链路本身
  是明文 TCP,只在可信网络里开,或自己套 TLS / SSH 隧道

### 事务

四个方法,状态绑在 `connectionId` 上:

- `connection.beginTransaction` —— 参数 `connectionId`、可选 `timeoutSeconds`;超时自动回滚
- `connection.commitTransaction` —— 提交
- `connection.rollbackTransaction` —— 回滚
- `connection.transactionStatus` —— 查询是否活跃

事务激活期间,该连接的 `query.execute` 自动路由到被钉住的那条物理连接;关闭连接会先回滚未提交的事务。
驱动不支持事务(`DatabaseMetaData.supportsTransactions` 返回 false)时直接报错,不会悄悄降级成
"每条语句自动提交"。VS Code 扩展界面暂未使用这组 API,它面向的是自研客户端。
事务设置了 `timeoutSeconds` 后,桥会在后台定时检查并主动回滚已超时的空闲事务(无需等到下一次请求);
有语句正在该连接上执行时,回滚会等语句结束,不会从语句下面抽走连接。

### 断开清理

`--listen` 模式下,某个客户端断开(EOF 或 socket 关闭)时,桥会清理该连接自己打开的 DB 连接:
先取消这些连接上仍在运行的查询并释放缓存结果,再回滚事务并关闭连接;该连接的健康订阅同时移除。
清理按“哪条 TCP 连接打开了哪些 `connectionId`”归属,不依赖 `tenantId`,所以两个客户端共用同一个
`tenantId` 也不会互相清掉对方的连接。

---

## 命令与快捷键

按 `Ctrl+Shift+P` 输入 `DB Client` 可以看到全部命令。

| 命令 | 说明 |
|---|---|
| **连接** | |
| Add / Edit / Duplicate / Delete Connection | 增改复制删连接 |
| Test Connection | 只测连通性,不建立池 |
| Connect / Disconnect | 连接与断开 |
| Attach This File to a Connection | 把当前 SQL 文件绑到某连接 |
| **查询** | |
| New Query | 新建 SQL 编辑并绑定连接 |
| Run Query | 执行选中 / 光标处语句 / 整个文件 |
| Run This Statement | 执行指定的一条语句(每条 SQL 上方的 Run 按钮用它) |
| Run All Queries | 执行整个文件所有语句 |
| Cancel Running Query | 取消正在跑的查询 |
| Select Top 200 Rows | 从树上直接预览表数据 |
| Run Custom Action... | 在表/视图/列上跑自定义 SQL 动作 |
| Show Query Variables | 把「SQL 脚本变量」页签切到前台 |
| Rescan Script Variables | 重新扫描当前脚本的 `${...}` 占位符 |
| Install Metadata SQL Examples | 把示例的元数据 SQL 规则写进用户设置 |
| **导出** | |
| Export Result... | 导出当前结果网格 |
| Export Table... | 不查询,直接导出整张表 |
| **表结构** | |
| Show Columns / Show Indexes / Generate DDL | 列、索引、建表语句 |
| Copy Name | 复制节点名 |
| **驱动** | |
| Add Driver Jar... / Open Driver Folder | 添加本地驱动 |
| Download Driver from Maven Central... | 按坐标下载驱动 |
| List Loaded Drivers | 查看已加载驱动 |
| **其它** | |
| Show JDBC Health | 打开健康报告 |
| Show SQL Lineage | 在底部「血缘图」页签显示当前 SQL 的交互式表级/列级血缘（依赖 SQL 分析器） |
| Scan SQL Repository | 扫描工作区 SQL 文件并建立跨脚本血缘索引，在「血缘图」页签打开仓库图 |
| Analyze SQL Impact | 查询上游/下游/影响面/搜索/孤儿节点（需先扫描仓库），输出 Markdown 报告 |
| Restart JDBC Bridge | 重启 Java 桥 |
| Filter Tables and Views / Clear Table Filter | 按名称筛选或清除筛选 |
| Refresh Metadata Cache / Refresh / Refresh All | 刷新缓存与树 |
| Query History 相关 | 插入 / 删除 / 清空历史 |

快捷键:

| 快捷键 | 命令 | 生效条件 |
|---|---|---|
| `Ctrl+Enter` / `Cmd+Enter` | Run Query | SQL 文件且已绑定连接 |
| `Ctrl+Shift+Enter` / `Cmd+Shift+Enter` | Run All Queries | 同上 |

---

## 配置项

全部位于 `open-dbclient.*`。

### Java 与驱动

| 设置 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `javaHome` | string | `""` | JDK 目录;留空则自动查找 |
| `javaArgs` | array | `[]` | 传给桥进程的额外 JVM 参数 |
| `jvmMaxHeap` | string | `"1g"` | 桥进程的 `-Xmx` |
| `driverPaths` | array | `[]` | 额外的驱动目录或 jar 路径 |
| `driverClassNames` | array | `[]` | 强制指定的驱动类名 |

### 连接与查询

| 设置 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `connection.poolSize` | number | `1` | 每个连接的池大小 |
| `query.fetchSize` | number | `200` | JDBC fetch size |
| `query.maxRows` | number | `100000` | 每次执行的最大取数行数;`0` 表示不限。命中上限会标记为截断 |
| `query.codeLens` | boolean | `true` | 是否在每条 SQL 上方显示「Run」按钮 |
| `variables.pattern` | string | `\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}` | 变量匹配正则,需带一个捕获组作为变量名 |
| `query.confirmDangerous` | boolean | `true` | 破坏性语句执行前确认 |
| `result.openIn` | string | `"below"` | 结果面板位置:`below`(上下分屏)或 `beside`(左右分屏) |
| `result.columnRemarks` | boolean | `true` | 是否读列注释(每个表一次 `getColumns`);慢库可关,关掉后结果与导出只显示物理列名 |
| `result.maxCacheBytes` | number | `536870912` | 磁盘结果缓存上限(512 MiB),超出按 LRU 淘汰 |

### 智能补全

| 设置 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `intellisense.enabled` | boolean | `true` | 总开关 |
| `intellisense.prefetchTables` | boolean | `true` | 连接后后台预取表名 |
| `intellisense.columnCacheLimit` | number | `500` | 列信息缓存的表数量上限 |
| `intellisense.commentOnCompletion` | boolean | `false` | 接受列补全时,把列注释作为 `/* … */` 一并插入 |

### 元数据读取

| 设置 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `metadata.queries` | array | `[]` | 自己写的模式/表/列/索引/目录/表类型查询 SQL(可带回表注释与附加字段),见[树里的模式/表/列/索引查询都可以自己写](#树里的模式表列索引查询都可以自己写推荐给慢库) |
| `metadata.timeoutSeconds` | number | `30` | 等元数据读取多久后放弃;`0` 表示一直等 |
| `metadata.cacheMinutes` | number | `5` | 树与补全的元数据缓存有效分钟数;`0` 表示直到断开连接或手动刷新 |

### 健康监控

| 设置 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `health.enabled` | boolean | `true` | 总开关 |
| `health.refreshInterval` | number | `2000` | 刷新间隔(毫秒,最小 500) |
| `health.showStatusBar` | boolean | `true` | 是否显示状态栏 |

### 导出与日志

| 设置 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `export.csv.delimiter` | string | `","` | CSV 字段分隔符;最长 8 个字符,例如 `~@~` |
| `export.csv.quoting` | string | `"minimal"` | CSV 引号策略:`minimal`(仅必要时)/ `always` / `never` |
| `export.csv.writeBom` | boolean | `true` | CSV 是否写 UTF-8 BOM |
| `export.excel.maxRowsPerSheet` | number | `1048576` | xlsx 单 sheet 行数上限 |
| `export.includeHeader` | boolean | `true` | 是否输出表头 |
| `export.useColumnRemarks` | boolean | `true` | CSV/Excel 表头用列的注释(中文名)而非物理列名 |
| `logLevel` | string | `"info"` | 桥日志级别 |

### DDL 与自定义动作

| 设置 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `ddl.queries` | array | `[]` | 自己写的取 DDL 语句,按连接 URL 匹配,见[取 DDL 的 SQL 可以自己写](#取-ddl-的-sql-可以自己写推荐) || `ddl.ifNotExists` | boolean | `false` | 内置生成器:生成 `CREATE TABLE IF NOT EXISTS` |
| `ddl.indent` | string | `"    "` | 内置生成器:列定义的缩进;空格、tab 或留空都行 |
| `ddl.includeIndexes` | boolean | `true` | 内置生成器:是否在表后追 `CREATE INDEX` |
| `ddl.quoteIdentifiers` | boolean | `true` | 内置生成器:标识符是否加数据库上报的引号字符 |
| `actions` | array | `[]` | 自定义 SQL 动作,见[自定义动作](#自定义动作) |

---

## 架构与设计取舍

```
VS Code 扩展进程 (TypeScript)            Java 桥进程 (零依赖)
├── 连接/查询/导出 编排                    ├── 驱动加载   (URLClassLoader)
├── 树视图、结果 webview                   ├── 连接池     (自研)
├── SQL 补全      ← 本地计算,不走 IPC      ├── 元数据读取 (DatabaseMetaData)
└── 健康监控      ←─ NDJSON over stdio ──→ ├── 查询执行   (分页/取消/落盘)
                                          ├── 导出       (CSV/JSON/SQL/XLSX)
                                          └── JMX 指标
```

桥默认由扩展以子进程方式拉起、只走 stdio;加上 `--listen` 它也能常驻运行,供多个客户端共用一个
JVM(见[共享桥服务](#共享桥服务))。

**为什么用外挂 Java 进程而不是纯 Node?**

JDBC 是 Java 的东西。要在 Node 里连任意数据库,得为每个数据库引一个原生驱动包 —— 那就违背了
「驱动由用户自备、不绑定数据库」的前提。桥进程让「任意 JDBC 驱动」这件事原样成立。

**为什么桥是零依赖的?**

用户的驱动 jar 常常是含 shade 的 fat jar,自己带着一堆库。桥一旦也引入 HikariCP、POI 之类,
classpath 上的版本冲突就成了用户的问题。所以:连接池自己写,xlsx 自己写,JSON 编解码自己写。
代价是代码量,收益是 `bridge.jar` 只有约 175 KiB,且几乎不可能和任何驱动冲突。

**为什么不用方言?**

能力探测(`DatabaseMetaData.getIdentifierQuoteString()`、`supportsXxx()`)能回答绝大多数问题,
而且新数据库天然可用。方言层留到需要写数据库私有 SQL 时再说 —— 目前只有健康监控需要,而那部分
被明确划出了范围。

**其它几个取舍:**

| 决定 | 收益 | 代价 |
|---|---|---|
| 大结果集落盘、按页取,不跨 IPC | 内存不随结果集增长 | 需要临时文件与 LRU 淘汰 |
| 补全放在 TypeScript 侧 | 零 IPC 延迟 | 元数据缓存要在两边各维护一份 |
| 健康面板做成 Markdown 报告而非 webview | 白拿编辑器的选中/搜索/复制,代码量极小 | 不能画图表 |
| 连接表单用 webview 单页表单 | 能先测试再保存,URL/凭据/参数同屏可见 | 比输入框链多一份前端代码,且需要单独打包 |

---

## 安全说明

- **密码存在 VS Code 的 `SecretStorage` 里**,不写进任何配置文件
- 连接档案(主机、端口、用户名等)存在扩展的 `globalStorage` 下的 JSON 文件里
- **权限提示**:任何能写这个 JSON 文件或能调用扩展命令的人,就相当于能连你配置的那些库 ——
  请按此评估共享机器上的使用
- **默认没有网络监听端口**:扩展与桥通过子进程 stdio 通信。`bridge.jar --listen` 可显式开启 TCP,
  此时只有可选的共享密钥鉴权、链路是明文,适合可信网络;细节与注意事项见[共享桥服务](#共享桥服务)
- 共享桥的 `tenantId` 由客户端自报,`--token` 是共享密钥而非身份认证 —— 它防误操作,不防恶意客户端
- 桥进程的日志打到 stderr,不会污染协议流

---

## 从源码开发

```bash
git clone https://github.com/livebug/open-dbclient.git
cd open-dbclient
npm install
```

### 构建

```bash
npm run compile         # 打包扩展与 webview → out/extension.js, media/*/main.js
npm run bridge:compile  # 编译 Java 桥      → resources/bridge.jar
npm run icon            # 重新生成扩展图标   → media/icon/icon.png
```

### 在 VS Code 里调试

用 VS Code 打开本仓库,按 `F5` 启动「Run Extension」,会新开一个装好了本扩展的窗口。

### 测试

```bash
npm test        # 类型检查 + lint + 文档/文案检查 + 127 项 Java 测试 + 261 项 TS 单测(无需数据库)
npm run verify  # 上面全部 + 构建桥 + 冒烟检查
```

上面的测试都在进程内跑,不验证 VS Code 的命令注册、结果面板和虚拟文档。要验证这些,
需要本机装有 VSCodium(或 VS Code)与 JDK,再把一个含 SQLite 驱动的目录传进去:

```bash
npm run test:integration -- --drivers /path/to/jdbc-drivers
```

它会在一个临时用户目录里起一个真实的 VSCodium 窗口,加载本仓库为开发扩展,用预置的
SQLite 连接跑一遍:命令注册、SQL 文件绑定与执行、结果 webview、DDL/列清单、健康报告、
New Query。临时目录在 `.build/integration`,失败后可直接查看。

冒烟检查需要一个放了驱动的目录。不传目录时它会打印提示并**直接跳过**(退出码 0),
所以别把它当成跑过了 —— 想真正跑那 131 项检查要这样:

```bash
mkdir -p /tmp/dbclient-drivers && cd /tmp/dbclient-drivers
curl -O https://repo1.maven.org/maven2/org/xerial/sqlite-jdbc/3.47.1.0/sqlite-jdbc-3.47.1.0.jar
curl -O https://repo1.maven.org/maven2/org/slf4j/slf4j-api/2.0.16/slf4j-api-2.0.16.jar

cd - && npm run smoke -- /tmp/dbclient-drivers
```

这里用 Node 24 自带的 `node:sqlite` 造 fixture 库,不需要装任何数据库。

`scripts/check-docs.mjs` 会校验 README 里写的设置名、命令面板标签、快捷键、视图和链接是否
真的存在,并校验 `package.nls.json` / `package.nls.zh-cn.json` 与清单里的 `%键%` 是否一一对应
—— 这些都是不会让构建报错、但用户一用就撞上的错误。

`scripts/check-i18n.mjs` 拦另一类同样的错:界面文案以**英文原文为键**,漏译不会报错,只会让中文
用户在一句中文里看到一句英文。它扫遍 `src/**` 与 `media/**` 里每个 `t('...')` 字面量,要求
`src/util/messages.zh-cn.ts` 里都有对应条目;读不出来的调用(变量、拼接)必须列进脚本里的白名单,
否则算失败 —— 白名单里连它可能产生哪几个键都要写清楚,所以它不会变成一句谁也看不懂的 `eslint-disable`。
目录里多余的键只警告不失败(`npm run i18n` 单独跑即可,`npm test` 走 `npm run checks`)。

### 内网 / 离线开发

整个流程里**只有 `npm install` 需要联网**,其余(Java 桥构建、扩展打包、全部测试)都是本地的。
所以拿进内网只需要把 `npm ci` 需要的 tarball 带进去:

```bash
# 在有网的机器上(注意:要在与目标机器相同的 OS/CPU 架构上打)
npm run bundle:offline -- --drivers /path/to/jdbc-drivers
# → build/open-dbclient-offline-<版本>-<平台>.tar.gz,约 40 MB
```

包里有源码、npm 缓存、已构建好的产物、驱动 jar、以及一份说明。拿到内网后先跑体检,再照说明走:

```bash
node scripts/offline-doctor.mjs --cache ../npm-cache   # 检查 Node/npm/JDK 是否齐备
npm ci --offline --cache ../npm-cache
```

完整步骤、内网里哪些功能不能用(如"从 Maven Central 下载驱动")、以及二开时的注意事项,
见 **[docs/offline.md](docs/offline.md)**。

### 离线 SQL 分析器(可选)

`sql-analyzer --mode serve` 是一个**不连库、不联网**的旁路进程(见 [sql-analyzer.md](docs/sql-analyzer.md)),
负责扩展自己做不到的语法/方言检查。默认关闭,打开后:

| 能力 | 触发 | 说明 |
|---|---|---|
| Problems 诊断 | 编辑 SQL 文件(300ms 防抖) | `PARSE_ERROR` / `UNKNOWN_TABLE` / `UNKNOWN_COLUMN` 等;方言未知时不猜、不报 |
| 写回 SQL 校验 | 结果网格复制 `INSERT/UPDATE/DELETE` 前 | 只查语法;2s 超时或进程不可用 → **放行**,不阻断复制 |

打开方式:设置 `open-dbclient.analyzer.enabled` 为 `true`,并让 `open-dbclient.analyzer.path` 指向
`sql-analyzer` 二进制(或放到扩展的 `resources/bin/<platform>/` 下)。命令面板里的
`检查 SQL 分析器` 用于确认进程与协议是否就绪。

降级是显式的:没有二进制、握手失败、方言未知、文件过大(>200k 字符)时,诊断**清空**而不是保留旧红点,
其余功能不受影响。目前只诊断**当前活动文档**,不扫描整个工作区。

### 目录结构

```
bridge/src/main/java/com/opendbclient/bridge/
├── json/       手写 JSON 编解码(NaN、大整数、代理对都处理了)
├── rpc/        NDJSON 协议:并发派发、串行写入、取消、错误分类
├── conn/       驱动加载、连接注册表、事务、能力探测
├── pool/       自研连接池
├── metadata/   表/列/索引读取 + DDL 生成
├── result/     值转换、结果落盘、分页
├── export/     CSV / JSON / INSERT / XLSX
├── health/     JMX 指标
└── handler/    RPC 方法实现

src/
├── features/   按能力切片:一个目录自带它的面板/服务/命令辅助
│   ├── completion/        补全上下文、元数据缓存、预取计划、限定名
│   ├── result-writeback/  结果网格面板、写回语句、行标识(identity)
│   ├── metadata-tree/     连接树、节点类型、catalog 层级
│   ├── history/           查询历史存储与历史树
│   ├── variables/         脚本变量解析、变量服务、变量视图
│   ├── lineage/           交互式血缘图：脚本/仓库图模型、布局、底部 Lineage 视图
│   ├── health/            JDBC 健康监控
│   └── connection-form/   连接表单、连接模板
├── bridge/     桥进程客户端(帧解析、请求关联、Java 探测、进程生命周期)
├── model/      连接档案与存储、驱动属性文本的解析
├── driver/     驱动发现/下载
├── service/    连接、元数据、导出、SQL 编辑器绑定
├── sql/        元数据规则与行解析、code lens、动作模板、写回校验
├── webview/    webview 消息类型
├── commands/   命令注册(组合层:把 features 与 core 接起来)
└── util/       日志、SQL 语句切分、虚拟文档、文案目录(i18n)
```

`features/` 按"一个用户可见能力"聚合,而不是按技术类型摊平:补全、结果写回、元数据树、查询历史、
脚本变量、健康监控、连接表单都已按能力落位;每迁一片都要求 `npm test` 与 VSCodium 功能测试保持全绿。
命令注册留在 `commands/` 作为组合层,避免能力之间互相 import。


### 契约(contracts/)

桥协议的名字被手抄了三份:TypeScript 绑定、Java 常量、端到端脚本。`contracts/` 是这份名单的
唯一出处,`npm run contracts` 把每一份副本与它对拍 —— 任何一边加了方法、改了错误码而另一边
没跟上,`npm test` 直接失败。分析器(Go)的协议也以同样方式先固定下来,等实现时两端都照它写。

改协议时:先改 `contracts/*.json`,再改三处副本,最后跑检查。字段级 schema 不在这里重复:
桥的 payload 以 `src/bridge/protocol.ts` 的接口为准(契约只钉住接口名),分析器是新协议所以
契约里直接带字段表。细节与检查器读的文件见 **[contracts/README.md](contracts/README.md)**。

---

## 已知限制

- **没有方言层**。全部走标准 JDBC;某个数据库的私有语法、私有元数据、`\d` 之类的元命令都不支持
- **交互式血缘图目前是表级 DAG + 节点详情里的列级列表**；没有列级 DAG、`Preview CTE` 或独立模型资源列表。仓库图不包含 CTE（临时表以 `TMP` 保留），且 `repoScan.graph` 需要 `sql-analyzer` v0.6.1+（v0.6.0 已有 Model/Source/View 图，v0.6.1 起保留临时表）；旧分析器会回退推导，类型可能不精确。
- **健康监控不含数据库服务端指标**(连接数上限、锁等待、复制延迟等),只覆盖 JDBC 层与桥进程
- **SQL 补全不做子查询 / CTE 作用域**,别名解析只在当前语句的顶层生效
- **共享桥只有共享密钥鉴权**:没有 TLS、没有身份认证与令牌轮换,`tenantId` 由客户端自报,
  适合可信网络内多个工具共用一个 JVM
- **不支持 SSH 隧道**(可以用本地端口转发绕过)
- 驱动由用户自备,**扩展不校验驱动与目标数据库是否匹配**

路线图(未承诺):SSH 隧道、方言层、应用市场发布、共享桥的 TLS 与身份认证。

---

## 发布流程

发版是**打 tag 即自动完成**的:

```bash
# 1. 更新版本号与 CHANGELOG(把 <版本> 换成新版本,例如 0.7.0)
npm version <版本> --no-git-tag-version

# 2. 提交
git add -A && git commit -m "chore: release <版本>"

# 3. 打 tag 并推送 —— 这一步会触发自动发版
git tag v<版本>
git push origin main --tags
```

推 tag 之后,`.github/workflows/release.yml` 会自动:

1. 装 Node 24 与 JDK 17,校验 tag 与 `package.json` 的版本一致
2. `npm ci` → `npm test`(类型检查、文档/文案校验、Java 桥测试、TS 单测)
3. 下载 SQLite 驱动,`npm run smoke` 跑真实的端到端检查
4. 构建桥与扩展,用 `vsce package` 打出 `.vsix`
5. 从 `CHANGELOG.md` 取本版本的小节作为发布说明
6. 在 GitHub 上创建 Release,把 `open-dbclient-<版本>.vsix` 作为附件挂上去

tag 名必须是 `v` 开头的语义化版本(`v0.7.0`)。发布产物里的版本号取自
`package.json`,所以**先改 `package.json` 再打 tag**;workflow 会校验两者一致,不一致直接失败。

手动打包(本地):

```bash
npm run package                                    # 先跑测试,再打包
npm run package -- --no-verify                     # 跳过测试,只打包
# → build/open-dbclient-<版本>.vsix
```

---

## 许可

[MIT](LICENSE)
