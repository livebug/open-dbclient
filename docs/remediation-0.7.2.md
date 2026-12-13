# Open DB Client 0.7.2 整改与 VSCodium 功能测试报告

> 基线：[code-audit-0.7.2.md](code-audit-0.7.2.md)（提交 `85ffd03`）
> 整改后直接工作区（未提交），环境：Temurin JDK 17.0.21、Node 24.15、VSCodium 1.143.17232、SQLite JDBC 3.47.1。
> 日期：2026-12-13。

## 一、总览

```mermaid
flowchart LR
  A[审计 46 项<br/>P0=2 P1=7 P2=24 P3=13] --> B[已整改 25 项]
  A --> C[测试中新发现<br/>2 项]
  C --> B
  A --> D[显式延后<br/>listen 加固 / 格式增强]
  B --> E[验证矩阵]
  E --> E1[npm test: 127 Java + 261 TS]
  E --> E2[smoke: 131 项]
  E --> E3[VSCodium: 3 种加载方式 × 20 项]
  E --> E4[VSIX: 20 文件 / 374 KiB]
```

| 状态 | 数量 | 内容 |
|---|---|---|
| 已修复并验证 | 25 | 全部 P0、P1，以及 16 项 P2/P3 |
| 测试中新发现并修复 | 2 | 结果面板释放竞态、面板容器 id 兼容性 |
| 显式延后 | 剩余项 | 主要依赖 listen 模式威胁模型或格式策略，见第五节 |

## 二、P0/P1 整改

| # | 问题 | 修复 | 验证 |
|---|---|---|---|
| P0-1 | 导出复用显示转换，BLOB/长文本静默损坏 | `ValueConverter` 拆成 `toStoredValue`（无损：byte[] 保留、Blob→bytes、Clob 全文、64 MiB/64M 字符上限降级）与 `toDisplayValue`（截断/占位符）；落盘与导出走 raw，只有 `query.execute`/`query.fetch` 在协议边界投影；spill 用 `{"$binary":base64}` 保真 | `ValueConverterTests` 8、`QueryResultStoreTests` 5、`JsonExportTests` 3、`SqlInsertExportTests` 6、`XlsxExportTests` 4；smoke 导出 3 组检查通过 |
| P0-2 | 写回标识列缓存存的是列下标，换列序后 WHERE 落到错误列 | 新增 `identity.ts`：缓存改存列名，`remapIdentity` 按名重映射，任一缺失即作废并重新读主键/询问；`ResultPanel` 的 `primaryKeyColumns`/`askIdentityColumns` 全部返回列名 | `identity.test.ts` 6 例；`tsc`/单测通过 |
| P1-1 | CSV 公式注入 | `CsvExport` 对 `= + - @ \t \r` 开头（含表头注释）前置 `'`；二进制 base64 例外并注明原因 | `CsvExportTests` 新增 4 组 |
| P1-2 | 预览/导出/动作模板丢 catalog | 新增 `tableSqlName`：`supportsCatalogs` 时拼 `catalog.schema.table`；`actionTemplate.includeCatalog` 传入 `${qualified}`/`${quotedQualified}`；README 同步 | `tsc`、docs 检查；`actionTemplate` 既有测试 |
| P1-3 | DDL 重复生成主键索引 | `DdlBuilder` 按"唯一且列集合等于主键列集合"跳过 PK 索引，保留其它索引，`ASC_OR_DESC` 输出 `DESC` | `DdlBuilderTests` 7 例；VSCodium 实测断言"无 `CREATE UNIQUE INDEX sqlite_autoindex`" |
| P1-4 | 分页共享 FileChannel 游标 | 改为绝对定位 `channel.read(buf, position)`；`pin/unpin` + 延迟关闭；LRU 跳过 pinned；按 queryId 导出前后 pin | `QueryResultStoreTests`：并发双 offset、关闭、pin、淘汰共 5 例 |
| P1-5 | stdio 无 error 监听导致 EPIPE 崩宿主 | stdin/stdout/stderr 全部挂 `error`；错误时 dispose 通道、置 `failed`、尽力 kill | 代码路径 + 本机 EPIPE 最小复现（修复前）；VSCodium 启动/查询/关停验证 |
| P1-6 | stop 与 start 无互斥，旧 exit 拆新进程 | `stopPromise` 串行化；`teardownProcess(child)` 显式传参；`onProcessExit` 只处理自己的 child；`waitForReady` 可被拆除打断 | VSCodium 启停正常（exit 0）；无 20 s 超时日志 |
| P1-7 | `HealthMonitor.stop()` 反而启动桥 | 新增 `requestIfReady()`；退订/断开/健康订阅全部改用它；`stop()` 清理状态栏 | VSCodium 运行期无多余 JVM；日志单次启停 |

## 三、P2/P3 整改（节选）

| 问题 | 修复 |
|---|---|
| 并发 `connection.open` 泄漏池 | 每 connectionId 一把打开锁，检查/建池/probe/put 串行；失败关池；`ConnectionRegistryConcurrencyTests` 证明 4 线程仅 1 次物理连接 |
| 池 `Error` 不回滚槽位 | 单 `catch (Throwable)` 回滚并原样抛出；`ConnectionPoolTests` 用 `AssertionError`/`NoClassDefFoundError` 验证二次 borrow 成功 |
| RPC 无帧上限/深嵌套/坏帧静默 | 新增 `FrameReader`（16 MiB）、`catch Throwable`、可寻址坏帧回 `PARSE_ERROR`；6+3 项测试 |
| `connection.close` 副作用先于鉴权 | 先 `require()` 再 cancel/release/close；跨租户测试证明零副作用 |
| 建连 30 s 超时 + 重试并发 | `open()` 120 s + 同 profile 在途去重 |
| 启动失败状态卡 `starting` / spawn error 干等 | 前置步骤 try/catch 置 `failed`；`waitForReady` 监听 `error` |
| 自动重启状态与计数 | 调度即 `failed`；稳定 10 s 才清零预算 |
| 补全缓存失败语义 | 列读取失败不缓存（60 s 退避）；分片部分失败记时间戳并 60 s 重试；generation 防断连后旧发布 |
| 历史记录替换后的变量值 | 记录与日志改用替换前 SQL |
| DDL 后补全不失效 | 同时 `metadataCache.invalidate(profile.id)` |
| 失败连接菜单消失 | `when` 增加 `connection.error` |
| 协议错误码漂移 | `ErrorCodes` 补 `UNAUTHORIZED`/`FORBIDDEN` |
| 存储并发写坏档案 | `persistChain` 串行 + 随机临时名 + 失败回滚内存快照 |
| lint 失效 | 新增 `eslint.config.mjs`，`npm test` 纳入 lint；67 文件 0 error |
| 下载驱动无超时/上限/原子性 | 120 s、64 MiB、host 校验、`.download` + rename、覆盖确认 |
| JavaLocator 无缓存/路径未归一化 | 归一化引号/尾斜杠/`~`，成功结果按配置缓存，失败附原因 |
| 每次 start 泄漏 channel 订阅 | 订阅随 channel 一起 dispose |
| framer 无界缓冲 | 16 MiB 上限 + 溢出回调，12 项单测 |

## 四、测试中发现、审计未列的问题（已修）

| 问题 | 现象 | 修复 |
|---|---|---|
| 结果面板释放竞态 | 桥在查询中失败时 `closePanels()` 先 dispose，随后 `setError()` 写 `panel.title` 抛 `Webview is disposed`，掩盖真实错误 | `setError` 提前返回；`setResult` 设标题前检查 `disposed` |
| 面板容器 id 非法 | VSCodium 1.143 报 `property id ... only alphanumeric, '_' and '-'` + 容器不存在，Variables 视图退到 Explorer | `open-dbclient.panel` → `open-dbclient-panel`（views 键同步） |

## 五、验证矩阵

```mermaid
flowchart TB
  subgraph 静态
    T1[tsc --noEmit ✅]
    T2[eslint 67 文件 ✅]
    T3[check-docs / check-i18n ✅]
  end
  subgraph 单元
    U1[Java BridgeTests: 127 ✅]
    U2[TS node --test: 261 ✅]
  end
  subgraph 协议端到端
    S1[smoke 131 项 ✅<br/>真实 sqlite 驱动]
  end
  subgraph VSCodium 1.143
    V1[开发目录加载 ✅ 20 项]
    V2[VSIX 解包内容 ✅ 20 项]
    V3[codium --install-extension 后 ✅ 20 项]
  end
  T1 --> U1 --> S1 --> V1
  T2 --> U2 --> V2
  T3 --> V3
```

| 命令 | 结果 |
|---|---|
| `npm test` | exit 0：typecheck + lint + docs/i18n + 127 Java + 261 TS |
| `node scripts/smoke-test.mjs <drivers>` | 131/131 |
| `npm run test:integration -- --drivers …` | 20/20（开发目录） |
| `… --extension .build/packaged/extension` | 20/20（VSIX 解包） |
| `… --installed` | 20/20（VSCodium 已安装副本） |
| `vsce package` | `build/open-dbclient-0.7.2.vsix`，20 文件，374.6 KiB |
| `codium --install-extension … --force` | 成功，目录 `open-dbclient.open-dbclient-0.7.2` |

VSCodium 每轮检查：扩展被识别、38 条贡献命令全部注册、工作区打开、SQL 文件按 SQL 打开、
真实查询开出结果 webview（标题带连接名）、DDL 含主键且不再重复主键索引、列清单含全部列并标 PK、
健康报告有内容、New Query 生成带 `@connection` 的 SQL 文档、补全提示 `items`、变量面板列出占位符、
连接树与查询历史可见、H2 列的补全同时显示表名与注释、接受补全可追加 `/* 注释 */`。
带截图的详细报告见 **[functional-test-0.7.2.md](functional-test-0.7.2.md)**。

## 六、未整改项（显式延后）

| 项 | 原因 |
|---|---|
| listen 模式：queryId 结果/取消的租户归属、断线会话清理、导出路径沙箱、事务超时惰性、健康订阅回收 | README 已把 tenant 定义为"防误操作"而非身份认证；这些是共享桥的加固面，改动会影响自定义客户端契约，建议单独版本处理 |
| SQL INSERT 批量内存、XLSX 数值/日期类型、导出降级列汇总 | 格式层策略取舍，需产品决定（如金额是否允许 double 近似） |
| 反斜杠转义、Maven 下载校验和 | 前者无法在"零方言"前提下普适，后者需引入摘要校验流程 |
| `metadataCache` 专项单测 | 行为已有类型检查与集成路径覆盖，补测未纳入本轮 |
