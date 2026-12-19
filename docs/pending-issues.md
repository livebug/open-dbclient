# 待完成内容与问题清单（issue 汇总）

> 汇总日期：2026-12-13 ｜ 基线：`main` @ `c8dea3f`
> 用途：把今天收尾后仍然开放的工作与已知问题列成可直接开 GitHub issue 的清单。
>
> **补充（2026-12-19）**：Java 桥侧的 B-2、B-3、B-4、B-5 与 I-1、I-2、I-3、I-7 已修复；
> 验证基线 `node scripts/build-bridge.mjs --test` = **151 passed**（原 137）。I-3 的扩展侧
> `statementBuilder`（结果写回语句生成）不在本次桥改动内，仍需按同一方言开关处理。下面表格保留
> 原始记录，已完成项不再作为待办。

## 一、今日已完成（不再开 issue）

| 域 | 内容 |
|---|---|
| 审计整改 | 46 项审计里 P0/P1 全部、16 项 P2/P3：无损导出、写回标识列、CSV 注入、catalog、DDL 主键索引、并发读、桥生命周期等 |
| 契约 | `contracts/{bridge,analyzer}.json` + `check-contracts`（24 项对拍进 `npm test`） |
| 能力切片 | `features/` 10 片：query-execution、schema-inspect、export、result-writeback、completion、metadata-tree、history、variables、health、connection-form |
| 补全 | 列补全带「列名+表名+注释」；可选自动追加 `/* 注释 */` |
| 测试 | VSCodium 功能测试（20 断言 / 10 截图）、58 条用例清单、smoke 131 项 |
| Java | query 结果/取消按租户隔离（+10 用例） |
| 打包 | VSIX 排除 testdata/contracts，20 文件 |

验证基线：`npm test` = typecheck + lint + docs/i18n + contracts + **137 Java** + **335 TS**，全绿；smoke 131/131。

## 二、待完成内容（backlog）

| ID | 级别 | 标题 | 说明 / 建议 |
|---|---|---|---|
| B-1 | P1 | analyzer 接入 VS Code | `AnalyzerClient` 已就绪（P0 联调已合入）；剩余：`analyzer.format` 的 `DocumentFormattingEditProvider`、`repoScan`/`query` 的 UI、方言兜底两段式元数据 |
| B-2 | P2 | listen 断线清理 | 客户端断线时取消其 DB 语句、回滚事务、关连接、回收健康订阅（当前只置取消标志） |
| B-3 | P2 | 导出路径沙箱 | `query.export` 的目标路径完全由请求决定；listen 模式加 opt-in `--export-root` 并做前缀校验 |
| B-4 | P2 | 事务超时定时器 | `TransactionRegistry` 超时目前惰性检查；加后台调度器主动回滚 |
| B-5 | P2 | 健康订阅回收 | `HealthService` 订阅表以 `EventSink` 为 key，断线不移除；连接关闭时 unsubscribe |
| B-6 | P2 | 手工用例自动化 | 58 条用例中 32 条为手工（导出对话框、连接表单、取消/断开、桥崩溃恢复）；优先 UI 自动化框架覆盖表单与导出 |
| B-7 | P2 | 跨平台集成测试 | 当前只在 Windows x64 跑 VSCodium；补 macOS/Linux 矩阵 |
| B-8 | P3 | 历史整理 | `1fd2222` 混入 analyzer + completion + docs；未推送可拆分，非必须 |

## 三、问题项（已知缺陷 / 待改进）

| ID | 级别 | 标题 | 位置 | 说明 / 建议 |
|---|---|---|---|---|
| I-1 | P2 | XLSX 数值/日期为文本单元格 | `export/XlsxExport.java` | DECIMAL/日期被写为 `inlineStr`，金额不能求和、日期不能排序；导出层补类型映射 |
| I-2 | P2 | SQL INSERT 批量内存 | `export/SqlInsertExport.java` | 整批攒 `StringBuilder`，宽 CLOB 表单批可达数百 MB；改逐行流式 |
| I-3 | P2 | 反斜杠转义 | `sql/statementBuilder`、`SqlInsertExport` | MySQL 默认 `\` 转义下 `C:\temp` 被改写；需方言开关或 hex 字面量 |
| I-4 | P2 | Maven 下载校验和 | `driver/DriverManager.ts` | 已有时限/大小/域校验，缺 `.sha1` 校验；补摘要验证 |
| I-5 | P3 | 补全缓存缺专项单测 | `features/completion/metadataCache.ts` | 失败/退避/分片重试只有类型与集成覆盖，补 node:test |
| I-6 | P3 | 文档遗留旧路径 | 注释/审计文档 | 迁移后 `src/features/variables/variables.test.ts` 等旧路径引用；批量校正 |
| I-7 | P3 | `Long.MIN_VALUE` 精度分支 | `result/ValueConverter.java` | `Math.abs` 溢出分支，虽值可精确表示但属代码异味 |

## 四、建议开 issue 的标题速查

```text
[B-1] analyzer 接入：format provider 与 repoScan/query UI
[B-2] listen 模式断线不清理会话/事务
[B-3] query.export 目标路径无沙箱（listen）
[B-4] 事务超时缺少后台触发
[B-5] 健康订阅表断线不回收
[B-6] 32 条手工用例自动化（导出/连接表单优先）
[B-7] 集成测试补 macOS/Linux
[I-1] XLSX 导出数值/日期成文本单元格
[I-2] SQL INSERT 导出整批内存不可控
[I-3] 反斜杠字符串在 MySQL 下被改写
[I-4] Maven 下载缺校验和
[I-5] 补全缓存失败语义缺单测
[I-6] 文档/注释遗留旧源码路径
[I-7] Long.MIN_VALUE 精度分支异味
```
