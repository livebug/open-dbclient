# Open DB Client 0.7.2 — 代码审计与问题梳理

> 审计对象：`C:\Repos\open-dbclient`，提交 `85ffd03`（v0.7.2），工作区干净。
> 方法：4 个只读子审计并行覆盖 TS 桥客户端 / Java 桥核心 / 结果与导出 / SQL 与 Webview，主线逐条复核 P0/P1 及全部 Java 侧严重项；同时实测构建与测试基线。
> 结论均为静态阅读 + 定点复现，未连接真实数据库。

## 一、结论先行

这是一个明显高于同类扩展平均水平的代码库：分层清楚，取舍写在注释里，协议两端都有测试，文档由脚本机检。**没有发现可远程利用的认证绕过或 RCE**；listen 模式的租户隔离缺口已被 README 明确限定为"防误操作，不是身份认证"。

真正需要优先处理的是**"静默产生错误数据"**这一类问题：

| # | 级别 | 问题 | 一句话后果 |
|---|---|---|---|
| 1 | P0 | 导出复用网格的"有损显示转换" | BLOB/CLOB/超长文本导出后是占位符或截断值，用户以为拿到了完整数据 |
| 2 | P0 | 写回语句的标识列缓存存的是"结果列下标" | 同一张表换个列序再生成 UPDATE，WHERE 会落到错误的列，可能多行误更新 |
| 3 | P1 | CSV 无公式注入防护 | 打开导出文件即可能执行单元格里的 DDE/外链公式 |
| 4 | P1 | 预览/导出/动作模板丢掉 catalog | SQL Server / MySQL 上浏览非默认库时，操作的是当前库的同名表 |
| 5 | P1 | DDL 把主键索引再生成一遍 | 生成的建表脚本在目标库必然因索引重名失败 |
| 6 | P1 | 结果分页共享一个 FileChannel 游标 | 边翻页边导出时读到错误偏移的行，且不报错 |
| 7 | P1 | 子进程 stdio 无 `error` 监听 | 桥被杀/OOM 后的窄窗口写入会以未捕获 EPIPE 崩掉扩展宿主 |

## 二、项目画像

### 2.1 架构

```
VS Code 扩展进程 (TypeScript)                Java 桥进程 (零第三方依赖)
├── 连接/查询/导出编排                       ├── 驱动加载 (URLClassLoader)
├── 树、结果网格、连接表单 (webview)          ├── 自研连接池 / 事务注册表
├── SQL 补全、写回语句生成 (纯 TS)            ├── 元数据 (DatabaseMetaData) / DDL
└── 健康监控 ←── NDJSON over stdio ────────→ ├── 结果落盘 + 分页 + 取消
                                             └── CSV/JSON/INSERT/XLSX 导出
```

- 协议：每行一个 JSON（request / response / event），方法名在 `src/bridge/protocol.ts` 与 `rpc/Protocol.java` 各写一份，刻意不生成。
- 设计核心是"能力探测代替方言"：`getIdentifierQuoteString()`、`supportsCatalogsInDataManipulation()` 等决定行为；只有健康监控和少量元数据示例 SQL 带数据库知识。
- 大结果集不跨 IPC：Java 侧写临时文件，按 checkpoint 分页；扩展侧只拿当前页。
- 手动 `-jar --listen` 可把桥当共享服务，用共享 token + 自报 `tenantId` 做"防误操作"隔离。

### 2.2 规模

| 区域 | 文件 | 行数 |
|---|---|---|
| `src/**`（扩展） | 63 | 14,879 |
| `media/**`（webview 前端） | 6 | 2,026 |
| `bridge/src/main/java` | 54 | 8,336 |
| `bridge/src/test/java` | 12 | 1,470 |
| `scripts/**` | 9 | 2,188 |

### 2.3 实测基线

| 检查 | 结果 | 备注 |
|---|---|---|
| `npm run typecheck` | ✅ 通过 | 扩展 + media 两套 tsconfig |
| `node --test src/**/*.test.ts` | ✅ 225/225 | 14 个测试文件 |
| `npm run checks`（docs + i18n） | ✅ 通过 | 命令/设置/快捷键/链接/文案逐项机检，465 条文案有中文 |
| `npm run lint` | ❌ **不可用** | ESLint 9 需要 `eslint.config.js`，仓库里没有；`.vscodeignore` 反而忽略了它 |
| Java 单元测试 | ⏸ 本机未执行 | 本机无 JDK；CI 的 `npm test` 会在 JDK 17 上跑 |
| 端到端 smoke | ⏸ 未执行 | 需要真实驱动 jar 目录 |
| 工作区 | ✅ 干净 | `npm ci` 只新增了 gitignore 的 `node_modules/` |

### 2.4 做得好的地方

- **协议两端方法表完全对齐**：32 个常量在 `Protocol.java`、`Methods` 与 32 处 `register()` 中一一对应，没有"声明了却没实现"的残留。
- **错误信息带上下文**：连接链路分段计时（Java 探测 / 进程启动 / 握手 / 建连 / 能力探测），日志里能直接回答"慢在哪一段"。
- **结果文件编码正确**：按字节切 `\n` 再整体 UTF-8 解码，绕开了 `RandomAccessFile.readLine()` 的 Latin-1 陷阱。
- **Webview 安全面封死**：三个面板都有 `default-src 'none'` + nonce CSP，单元格全部 `textContent`，`media/**` 里没有一处 `innerHTML`，查询结果无法注入 HTML。
- **凭据分层**：普通密码只进 `SecretStorage`，profile JSON 不含密码；表单不回填已存密码。
- **写回语句的"不可信值"处理**：WHERE 遇到截断值、二进制占位符、数组会整行跳过而不是猜（`unusableReason`），这是正确的方向。
- **文档可机检**：`check-docs.mjs` / `check-i18n.mjs` 把"README 写了但代码没有"这类错误挡在 CI 里，很少见。

## 三、P0 问题详解

### P0-1 导出并非无损：BLOB/CLOB/超长文本在导出文件里变成占位符或截断值

位置：[ValueConverter.java:37](../bridge/src/main/java/com/opendbclient/bridge/result/ValueConverter.java#L37)、[ValueConverter.java:104](../bridge/src/main/java/com/opendbclient/bridge/result/ValueConverter.java#L104)、[ExportHandlers.java:239](../bridge/src/main/java/com/opendbclient/bridge/handler/ExportHandlers.java#L239)

类注释明确承诺两件事：格子里的截断值"仍可通过导出拿到原文"，二进制"导出路径无损写出"。但导出走的正是同一套转换：

```java
// ValueConverter.java:104  —— 二进制只给描述
if (value instanceof byte[] bytes) {
    return describeBinary("binary", bytes.length);
}
// ValueConverter.java:211 —— 文本超过 65,536 字符被截断并追加 "… [N more characters omitted]"
private static String truncate(String text) { ... }
// ExportHandlers.java:239 —— 导出的每一行都经过 RowReader → toJsonValue
exporter.row(RowReader.read(rows, columns.size()));
```

- **触发**：导出任何含 `BINARY/VARBINARY/BLOB/CLOB` 或单列超过 65,536 字符的结果；`Export Table`（按 SQL 重跑）和导出已缓存结果（按 queryId）两条路径都命中。
- **影响**：CSV/JSON/XLSX/SQL INSERT 四种格式同时中招。用户唯一的"取出完整数据"手段，写出来的却是 `[binary 4 bytes, use Export to save it]` 或半截文本，且没有任何降级警告。网格里那句"use Export to save it"因此是错的。
- **修复**：给导出单独一条 raw 通道（`getBytes()` / `getCharacterStream()` 流式写；文本不截断），或至少在导出结果里返回"哪些列被降级"并在 UI 明示。BLOB 写 Base64/hex 需要在格式层显式声明。

### P0-2 写回语句的标识列缓存保存的是"结果列下标"，跨结果复用会生成错误的 WHERE

位置：[ResultPanel.ts:87](../src/webview/ResultPanel.ts#L87)、[ResultPanel.ts:494](../src/webview/ResultPanel.ts#L494)、[ResultPanel.ts:531](../src/webview/ResultPanel.ts#L531)

`identityCache` 的键是 `连接|catalog|schema|表名`，值是**当前结果集的列下标**：

```ts
private static readonly identityCache = new Map<string, readonly number[]>();
...
const remembered = ResultPanel.identityCache.get(key);
if (remembered) { this.identity = remembered; return remembered; }   // 直接返回旧下标
...
this.columns.forEach((column, index) => {                           // primaryKeyColumns
  if (match?.primaryKey) { keys.push(index); }                      // index 属于这一次的结果
});
```

同一面板（key = 连接 + 文档 URI）先执行 `SELECT * FROM users`（`id` 在第 0 列 → 缓存 `[0]`），再执行 `SELECT name, id FROM users`，生成 UPDATE 时缓存命中返回 `[0]`，即把 `name` 当作标识列：

```sql
UPDATE users SET ... WHERE name = 'Alice';   -- 若 name 不唯一，一次改多行
```

`rowPredicate` 只校验"值是否可信"，不校验"列名是否仍是主键"（[statementBuilder.ts:352](../src/features/result-writeback/statementBuilder.ts#L352)），所以不会拦下。DELETE 同理。缓存是 `static` 且从不清空，连接关闭、档案 URL 变化也不失效。

- **修复**：缓存列**名字**（或名字+类型），每次 `setResult` 后按名字重新映射成当前列下标；映射不到就当作"没有主键"重新询问；连接断开/关闭面板时清空。

## 四、P1 问题详解

### P1-1 CSV 公式注入：`=`/`+`/`-`/`@` 开头的单元格原样写出

位置：[CsvExport.java:180](../bridge/src/main/java/com/opendbclient/bridge/export/CsvExport.java#L180)

```java
private String field(String value) {
    boolean needsQuotes = requiresQuotes(value);
    if (options.quoting() == Quoting.MINIMAL && !needsQuotes) { return value; }  // 无任何前缀中和
    ...
}
private boolean requiresQuotes(String value) {   // 只看分隔符/引号/换行
    return value.contains(options.delimiter()) || value.indexOf(QUOTE) >= 0 ...
}
```

CSV 导出专门写 BOM 与 CRLF 以适配 Excel，却没有任何公式中和：`=HYPERLINK(...)`、`=cmd|' /C calc'!A0` 这类来自业务表的数据会在用户双击打开文件时被 Excel/LibreOffice 求值（DDE/外链）。表头同样走 `field()`，列注释也可注入。加引号并不能阻止 Excel 把 `=` 当公式。

- **修复**：对以 `= + - @ \t \r` 开头的文本加 `'` 前缀（表头同样处理），并在导出结果里说明"已中和公式"。

### P1-2 表预览 / 导出 / 自定义动作丢掉 catalog

位置：[queryCommands.ts:425](../src/commands/queryCommands.ts#L425)、[queryCommands.ts:730](../src/commands/queryCommands.ts#L730)、[actionTemplate.ts:135](../src/sql/actionTemplate.ts#L135)

```ts
const parts = [table.schema, table.table.name].filter(...);           // catalog 被丢掉
const sql = `SELECT * FROM ${parts.map((p) => quoteIdentifier(quote, p)).join('.')}`;
```

树在 MySQL（库=catalog）和 SQL Server（database）上会显示 catalog 层（[catalogLevel.ts:59](../src/tree/catalogLevel.ts#L59)），节点也带着 catalog，但预览、`Export Table`、`${qualified}`/`${quotedQualified}` 都只拼 `schema.table`。用户在非默认库的节点上右键 → 实际执行 `SELECT * FROM dbo.users`，命中的是连接 URL 当前库里的同名表：**网格显示、导出文件、生成的 INSERT、DDL 全是另一张表的**。

对比之下，网格写回用的是带 catalog 的 `qualifiedTableName`（[statementBuilder.ts:110](../src/features/result-writeback/statementBuilder.ts#L110)），说明这是遗漏而非设计。

- **修复**：`capabilities.supportsCatalogs === true` 时把 catalog 加进限定名；`${qualified}` 的语义改为"当前驱动可用的最完整限定名"，同步 README 与内置示例。

### P1-3 DDL 把主键索引再生成一遍，脚本在目标库必然失败

位置：[MetadataProvider.java:223](../bridge/src/main/java/com/opendbclient/bridge/metadata/MetadataProvider.java#L223)、[DdlBuilder.java:329](../bridge/src/main/java/com/opendbclient/bridge/metadata/DdlBuilder.java#L329)

```java
meta.getIndexInfo(catalog, schema, table, false, true)   // unique=false：连主键索引一起返回
...
statement.append("CREATE "); if (first.unique()) { statement.append("UNIQUE "); }
statement.append("INDEX ").append(identifier(quote, first.name())) ...
```

表内已经生成 `PRIMARY KEY (...)`，随后又为主键索引生成 `CREATE UNIQUE INDEX xxx_pkey ...`。PostgreSQL 报 `relation "xxx_pkey" already exists`，MySQL/Oracle/SQL Server 同样冲突。README 声称"indexes follow as separate statements, so the output stays executable everywhere"——"复制表结构到新库"这一核心用途直接失败。

- **修复**：跳过与主键列集合相同的索引（或按 `TYPE`/名称过滤），并保留 `ASC_OR_DESC`（当前收集了却未输出）。

### P1-4 结果分页共享一个 FileChannel 游标，并发读取会错位

位置：[QueryResultStore.java:187](../bridge/src/main/java/com/opendbclient/bridge/result/QueryResultStore.java#L187)

```java
channel.position(startOffset);   // 共享可变游标，无锁
...
int read = channel.read(buffer);
```

`fetch()` 先 `position(offset)` 再读，而 `FileChannel.position` 是 store 级共享状态。RpcServer 每请求一个 worker，因此"导出已缓存结果（按 5000 行/页循环 fetch）"与"用户在网格里翻页/跳行"可以同时进行：A 改掉位置后 B 从 A 的偏移继续读，轻则 JSON 撞上半行报内部错误，重则读到另一段合法行、`page.offset` 仍报请求值——**导出文件静默错行**。

同一 store 的 `close()`（LRU 淘汰或 `query.close`）也没有 pin/引用计数，正在读的 channel 会被直接关掉，退化成 `IO_ERROR`。

- **修复**：改用绝对定位重载 `channel.read(buffer, position)`；为 store 加 pin/refCount，淘汰与关闭延迟到没有读者；`fetch` 先检查 `closed` 并返回 `QUERY_NOT_FOUND`。

### P1-5 桥进程 stdio 没有 `error` 监听：窄窗口内写入会以未捕获 EPIPE 崩掉扩展宿主

位置：[JdbcBridge.ts:252](../src/bridge/JdbcBridge.ts#L252)、[JdbcBridge.ts:398](../src/bridge/JdbcBridge.ts#L398)

```ts
child.stdout.on('data', ...); child.stderr.on('data', ...);
child.on('error', ...);   // 只处理 ChildProcess 级 error，没有 stdin/stdout/stderr 的流错误
...
if (!child || child.exitCode !== null) { throw new BridgeStoppedError(); }
child.stdin.write(`${line}\n`);   // 异步 EPIPE 无人接收
```

`exitCode` 只有在 Node 收到 `exit` 事件后才置位。JVM 已被 OOM（代码自己开了 `-XX:+ExitOnOutOfMemoryError`）或被外部杀死、而 `exit` 尚未派发的毫秒级窗口里，任何请求都会写向已关闭的管道。本机 Node 24/Windows 复现：对刚 kill 的子进程连续写入 → `UNCAUGHT: EPIPE`，进程退出。在扩展宿主里即 "Extension host terminated unexpectedly"。

- **修复**：给 `child.stdin`（以及 stdout/stderr）挂 `error` 处理器，收到流错误时 `channel.dispose(BridgeStoppedError)` + `setState('failed')`；`writeLine` 捕获同步异常之外也要处理异步错误。

### P1-6 `stop()` 与 `start()` 无互斥：stopping 窗口内的请求会另起进程，旧进程的 exit 处理再把它拆掉

位置：[JdbcBridge.ts:101](../src/bridge/JdbcBridge.ts#L101)、[JdbcBridge.ts:340](../src/bridge/JdbcBridge.ts#L340)

```ts
async ensureStarted() {
  if (this.state === 'ready' && this.child) { return; }   // 'stopping' 不在短路之列 → 继续 start()
  ...
}
private onProcessExit(...) {
  this.teardownProcess();   // 拆的是「当前的」this.child，可能是刚启动的新进程
```

`stop()` 最多等 3 s 优雅退出 + 2 s 强杀。这期间任何 `bridge.request()`（分页、取消、状态栏、健康推送）都会走 `start()` 并覆盖 `this.child`；旧进程随后 `exit`，`onProcessExit` 把**新**进程的管道 `destroy()` 掉，新 `start()` 的 `waitForReady` 等满 20 s 后报"did not become ready"，状态落到 `failed`。

- **修复**：start/stop 串行化（生命周期互斥），`ensureStarted` 在 `stopping` 时先等待停止完成；`teardownProcess(child)` 显式传参，`onProcessExit` 只处理自己的 child（或引入 generation）。

### P1-7 `HealthMonitor.stop()` 通过 `bridge.request()` 发退订，而 `request()` 会启动桥

位置：[HealthMonitor.ts:102](../src/health/HealthMonitor.ts#L102)、[JdbcBridge.ts:123](../src/bridge/JdbcBridge.ts#L123)

```ts
stop(): void {
  this.latest = undefined;
  void this.bridge.request(Methods.healthUnsubscribe).catch(() => {});   // request → ensureStarted
}
```

`JdbcBridge.request()` 第一行就是 `await this.ensureStarted()`，于是"停止"类调用反而拉起 JVM：

- 桥崩溃、自动重启次数耗尽后 `setState('failed')` → 健康模块 `stop()` → **又起一个 JVM**，`MAX_AUTO_RESTARTS` 的"放弃重启"保证不成立；
- `deactivate()` 里 `await bridge.stop()` 之后同样会进入 `start()` 分支，扩展关闭期间新起 JVM；
- 用户点"Restart bridge"时，实际是新桥由健康模块先拉起、`restart()` 再 join 这次 start——结果碰巧正确，但正确性依赖副作用；
- 同理，桥已停时点"断开连接"（`ConnectionService.disconnect`）也会启动桥。

另外，`HealthMonitor` 构造函数里 `void this.start()` 会在激活时立刻触发 `unsubscribe` 请求——**所以"桥按需启动"事实上不成立，每个 VS Code 窗口激活都会拉起 JVM**（即使 `health.enabled=false`，`start()` 也是先 `stop()` 再判断开关）。

- **修复**：给 `JdbcBridge` 增加 `requestIfReady()`（不启动进程），清理/退订/关闭类调用一律用它；`stop()` 只改本地状态；`restart()` 显式负责启动。

## 五、P2 问题清单

| 级别 | 问题 | 位置 | 要点 |
|---|---|---|---|
| P2 | 建连走默认 30 s 超时 | [ConnectionService.ts:150](../src/service/ConnectionService.ts#L150)、[RpcChannel.ts:24](../src/bridge/RpcChannel.ts#L24) | `test()` 显式 60 s，真正建连的 `open()` 没传超时；慢 VPN 上超时报错但桥里连接其实已建立 |
| P2 | `connection.open` 非原子 | [ConnectionRegistry.java:82](../bridge/src/main/java/com/opendbclient/bridge/conn/ConnectionRegistry.java#L82) | get→create→put 无锁；双击连接/超时重试会建两个池，后写覆盖先写，前者物理连接泄漏 |
| P2 | 自动重启期间状态仍为 `ready` | [JdbcBridge.ts:359](../src/bridge/JdbcBridge.ts#L359) | 调度重启时不 `setState`，最长 1.5 s 内 `isReady===true`；`autoRestarts` 每次 ready 即清零，OOM 循环可无限重试 |
| P2 | 启动失败状态卡在 `starting` | [JdbcBridge.ts:206](../src/bridge/JdbcBridge.ts#L206) | `resolveBridgeJar()`/`locateJava()` 在 spawn 前抛出且无 catch；spawn 的 `error` 是异步事件，只等 20 s 超时 |
| P2 | INSERT/UPDATE 把占位符当数据写出 | [statementBuilder.ts:292](../src/features/result-writeback/statementBuilder.ts#L292) | 复制 INSERT 会把 `[binary …]`、`… [N more characters omitted]` 当字面量；只给一行注释警告 |
| P2 | 列补全失败被缓存成"没有列" | [metadataCache.ts:380](../src/features/completion/metadataCache.ts#L380) | 与刚修过的表列表问题同型；`cacheMinutes=0` 时一次瞬时失败会让表名补全在连接生命周期内不再重试 |
| P2 | 预取部分失败仍记为成功 | [metadataCache.ts:306](../src/features/completion/metadataCache.ts#L306) | 10 个分片失败 9 个、成功 1 个 → 半张表列表按新鲜缓存，直到 TTL/手动刷新 |
| P2 | 元数据示例规则与 catalog 模型冲突 | [metadataQueries.ts:369](../src/sql/metadataQueries.ts#L369) | MySQL 示例按"库=schema"写：`mysql-schemas` 无 catalog 过滤，装上后每个库下再长出所有库；`mysql-tables` 用裸 `${schema}` 塞进引号 |
| P2 | 反斜杠转义只做单引号加倍 | [statementBuilder.ts:169](../src/features/result-writeback/statementBuilder.ts#L169) | MySQL/MariaDB 默认 `\` 仍是转义符：`C:\temp` 落库变成 Tab，结尾 `\` 会吞掉收尾引号 |
| P2 | 查询历史记录"变量替换后"的 SQL | [queryCommands.ts:357](../src/commands/queryCommands.ts#L357) | `${TOKEN}` 被替换成真实值后写入明文 JSONL（最多 500 条），令牌/口令长期留盘 |
| P2 | URL 内嵌凭据明文落盘并展示 | [ConnectionFormPanel.ts:279](../src/webview/ConnectionFormPanel.ts#L279) | 表单明确引导"URL 带凭据时留空密码"；URL 原样进 `connections.json`、树 tooltip、状态栏、QuickPick、debug 日志 |
| P2 | 结果淘汰/关闭无引用计数 | [QueryRegistry.java:306](../bridge/src/main/java/com/opendbclient/bridge/result/QueryRegistry.java#L306) | LRU 只看 `lastAccessedMillis`，可能关掉正在导出/翻页的 store |
| P2 | 磁盘预算不含执行中的 spill | [QueryRegistry.java:169](../bridge/src/main/java/com/opendbclient/bridge/result/QueryRegistry.java#L169) | 只有"已发布"结果计入；N 个并发大查询在完成前可写满临时目录 |
| P2 | 协议无帧上限、坏帧静默丢弃 | [RpcServer.java:178](../bridge/src/main/java/com/opendbclient/bridge/rpc/RpcServer.java#L178)、[RpcServer.java:220](../bridge/src/main/java/com/opendbclient/bridge/rpc/RpcServer.java#L220) | `readLine()` 无长度上限；深层嵌套 JSON 递归 `StackOverflowError`；坏帧若本可解析出 id 也不回错误 |
| P2 | 取消/结果按 queryId 无归属校验 | [QueryHandlers.java:248](../bridge/src/main/java/com/opendbclient/bridge/handler/QueryHandlers.java#L248) | `query.fetch/cancel/close/export/list` 只认 id；listen 模式下"防误操作"对查询对象不成立（README 已说明 token 租户不是安全边界） |
| P2 | `connection.close` 先副作用后鉴权 | [ConnectionHandlers.java:54](../bridge/src/main/java/com/opendbclient/bridge/handler/ConnectionHandlers.java#L54) | 先取消查询/释放结果，再 `close(..., tenantId)` 做 owner 检查；被拒的调用也完成了破坏 |
| P2 | 导出目标路径完全由请求决定 | [ExportHandlers.java:83](../bridge/src/main/java/com/opendbclient/bridge/handler/ExportHandlers.java#L83) | 绝对路径、自动建父目录、静默覆盖；listen 模式下可写 bridge 用户可写的任意文件（威胁模型是可信网络，但属纵深防御缺口） |
| P2 | listen 断线不清理会话 | [RpcServer.java:385](../bridge/src/main/java/com/opendbclient/bridge/rpc/RpcServer.java#L385) | 只置取消标志，不调 `Statement.cancel()`；连接/事务/结果永久保留，事务钉住的连接与 DB 锁直到进程退出 |
| P2 | 健康订阅表无回收 | [HealthService.java:68](../bridge/src/main/java/com/opendbclient/bridge/health/HealthService.java#L68) | `EventSink` 为 key，断线不移除；`PrintStream` 写死 socket 不抛异常，订阅表只增不减 |
| P2 | 连接池 `Error` 路径不回滚槽位 | [ConnectionPool.java:156](../bridge/src/main/java/com/opendbclient/bridge/pool/ConnectionPool.java#L156) | 只 catch `SQLException/RuntimeException`；驱动静态初始化抛 `NoClassDefFoundError` 后 `total` 永不加回，`maxSize=1` 时后续 borrow 全部超时 |
| P2 | XLSX 不校验 Excel 硬上限 | [XlsxExport.java:160](../bridge/src/main/java/com/opendbclient/bridge/export/XlsxExport.java#L160) | 单元格 >32,767 字符、列数 >16,384 无检查，生成需要"修复"的工作簿；DECIMAL/日期被写成文本单元格（金额不能求和、日期不能排序） |
| P2 | SQL INSERT 不引用标识符 | [SqlInsertExport.java:61](../bridge/src/main/java/com/opendbclient/bridge/export/SqlInsertExport.java#L61) | 列名/表名裸拼；保留字、含空格、大小写敏感、重复列标签会生成错误脚本 |
| P2 | SQL INSERT 整批攒在堆里 | [SqlInsertExport.java:76](../bridge/src/main/java/com/opendbclient/bridge/export/SqlInsertExport.java#L76) | 默认 100 行/批 × 单格 65k 字符，宽 CLOB 表单批可达数百 MB，违背"导出内存有界" |
| P2 | 测试覆盖缺口：无集成测试 | [package.json:855](../package.json#L855) | `@vscode/test-electron` 声明了但从未使用；命令编排、webview 消息、树交互只有 smoke 覆盖 |

## 六、P3 问题清单（健壮性/一致性）

- **`npm run lint` 永久失效**：仓库没有 `eslint.config.js`（`.vscodeignore` 里反而列了它），ESLint 9 直接报错退出；`npm test` 也不跑 lint，所以 CI 不会发现（[package.json:834](../package.json#L834)）。
- **启动即拉起 JVM**：`onStartupFinished` + `HealthMonitor` 构造时的 `start()` + `refreshDrivers()` 急切注册，每个窗口启动都有一个 Java 进程（约 1 GB 上限的 `-Xmx1g`），对不用数据库的用户是纯开销。
- **连接失败后菜单消失**：失败节点 `contextValue = 'connection.error'`，但 `deleteConnection`/`duplicateConnection`/`testConnection`/`connect` 都要求 `connection.disconnected`——失败的档案无法从右键菜单删除，只能去命令面板（[nodeTypes.ts:137](../src/tree/nodeTypes.ts#L137)、[package.json:384](../package.json#L384)）。
- **`ErrorCodes` 与 Java 漂移**：TS 侧缺 `UNAUTHORIZED`/`FORBIDDEN`，且 `src/` 里没有任何地方引用这两个码；目前只在 listen 模式下出现，但会让未来的错误分类漏判（[protocol.ts:67](../src/bridge/protocol.ts#L67)）。
- **帧缓冲与 stderr 缓冲无上限**：`NdjsonFramer.buffer` 只等换行、`pendingLength` 写了没人用；`stderrBuffer` 只按 `\n` 切，`\r` 刷新的驱动进度行会无界增长（[NdjsonFramer.ts:18](../src/bridge/NdjsonFramer.ts#L18)）。
- **每次 start 永久保留一个 channel 订阅**：`subscriptions` 只增不减，重启 N 次就多 N 个闭包（[JdbcBridge.ts:235](../src/bridge/JdbcBridge.ts#L235)）。
- **`javaHome` 不做归一化**：带引号或尾部斜杠的路径会拼出 `"C:\…\jdk"\bin\java.exe`；`locateJava` 每次启动都串行探测，失败项最坏每个等 10 s（[JavaLocator.ts:63](../src/bridge/JavaLocator.ts#L63)）。
- **Maven 下载无校验和/无大小上限/无超时**：`fetch` 全量 `arrayBuffer()` 入内存，跟随重定向，不比对 `.sha1`，覆盖同名 jar 时不确认也不走临时文件（[DriverManager.ts:305](../src/driver/DriverManager.ts#L305)）。
- **`ConnectionStore.persist()` 共用同一个 `.tmp`**：并发保存（复制 + 删除、快速连续保存）会互相覆盖或 `rename` ENOENT，可能损坏全部连接档案（[ConnectionStore.ts:184](../src/model/ConnectionStore.ts#L184)）。
- **执行 DDL 后只失效树缓存**：新建/删除表在补全里最长 `cacheMinutes` 不可见（[queryCommands.ts:383](../src/commands/queryCommands.ts#L383)）。
- **重复执行不释放旧结果**：`setRunning` 直接清空 `queryId` 而不 `queryClose`，同一面板连续执行会累积 spill 文件，直到 LRU 挤掉正在看的结果（[ResultPanel.ts:183](../src/webview/ResultPanel.ts#L183)）。
- **分页响应无代际标识**：旧 `fetch` 的响应可以覆盖新结果的 rows，形成"新列 + 旧值"，再生成 SQL 就是错行（[ResultPanel.ts:334](../src/webview/ResultPanel.ts#L334)）。
- **`sqlContext` 不识别 PG dollar-quoting 与 `]]`**：函数体里的分号被当语句边界，补全在 DDL/函数体内失效（[sqlContext.ts:354](../src/features/completion/sqlContext.ts#L354)）；执行侧的 `sqlStatementParser` 是支持 dollar-quote 的，两套扫描器应合并。
- **自连接结果被当作单表**：`sourceTableOf` 只看去重后的表名，`FROM users a JOIN users b` 会被判定可写回（[statementBuilder.ts:201](../src/features/result-writeback/statementBuilder.ts#L201)）。
- **`Long.MIN_VALUE` 的 `Math.abs` 溢出**：条件判断会走"可精确"分支，但 −2^63 恰好能被 double 精确表示，实际不产生精度损失——记录为代码异味，不是 bug。

## 七、建议的修复顺序

**第一批（数据正确性/安全，建议一个版本内完成）**

1. 导出 raw 通道（P0-1）——这是"工具会悄悄弄坏我的数据"里最伤信任的一条。
2. identity 缓存改存列名并重映射（P0-2）。
3. CSV 公式前缀中和（P1-1）。
4. 限定名补 catalog（P1-2）。
5. DDL 跳过主键索引（P1-3）。
6. `QueryResultStore` 绝对定位读 + pin（P1-4）。

**第二批（进程与协议健壮性）**

7. stdio 流错误监听 + `requestIfReady()`（P1-5、P1-7）。
8. start/stop 串行化与 child 代际（P1-6）。
9. `connection.open` 超时可配 + Java 侧 open 原子化（P2）。
10. 帧长度/嵌套深度上限，坏帧回错误（P2）。

**第三批（体验与工程化）**

11. 补全缓存失败语义（不缓存空列、失败退避、预取失败分片可重试）。
12. 失败连接节点的 `when` 条件与菜单（允许删除/重试）。
13. 历史与 URL 的敏感信息处理（记录替换前文本、URL 脱敏）。
14. 补 `eslint.config.mjs` 让 `npm run lint` 真正进 CI；加最小集成测试（命令注册、webview 消息、树节点菜单）。
15. 延后 JVM 启动（首次使用时再起），或至少让 `health.enabled=false` 时不拉起桥。

## 八、审计方法与局限

- **并行只读审计**：4 个子审计分别覆盖桥客户端、Java 核心（RPC/连接/事务/池）、结果与导出（值转换/落盘/CSV/XLSX/DDL）、TS SQL 与 Webview；主线对每条 P0/P1 和 Java 侧全部 P2 重新读代码核对，剔除了 1 条误报（`Long.MIN_VALUE` 精度，见 P3 最后一条）与若干"看着像 bug 其实已处理"的点。
- **实测**：`npm ci`、`npm run typecheck`、225 项 TS 单测、`npm run checks` 全部通过；`npm run lint` 失败；EPIPE 崩溃在本机 Node 24/Windows 上最小复现。
- **未覆盖**：本机无 JDK，Java 测试与桥构建未执行；未接真实数据库，所有并发/类型问题来自静态路径推导（已尽量给出触发条件）；`media/result/main.ts` 的渲染细节、XLSX 的 OOXML 结构、`smoke-test.mjs` 的 131 项检查内部未逐行审计。
