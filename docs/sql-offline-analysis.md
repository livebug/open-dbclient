# 离线优先的 SQL 编辑：脚本分析、临时表补全与本地元数据缓存

> 状态：设计稿 v1 · 2026-12-13 · 配套图 [sql-offline-analysis.svg](sql-offline-analysis.svg)
> 需求来源：离线环境；**不连数据库也能分析脚本**；补全覆盖**本脚本的临时表与字段**；**元数据可本地缓存**。

---

## 0. 结论

把补全的依赖从「连接」改成「文本 + 本地缓存」，连接退化为增强项；诊断仍只由 analyzer 出，缺失时明确关闭而不是假装。

| 需求 | 落地方式 | 需要连库 | 需要 Go 工具链 |
|---|---|---|---|
| 不连库也能分析脚本 | 脚本符号表（TS，P0）+ analyzer 诊断（P2） | 否 | 符号表否；诊断是 |
| 临时表 / 字段补全 | 文档符号表：CTE / TEMP / CTAS / `SELECT INTO` / 派生表 / 别名 | 否 | 否 |
| 元数据本地缓存 | `globalStorage` 快照 + 连接指纹 | 否 | 否 |

P0 + P1 是纯 TypeScript，不引入新依赖、不改桥、不需要网络。

---

## 1. 现状差距（关键发现）

| 现象 | 证据 | 后果 |
|---|---|---|
| **没有连接就一条补全都不给** | [completionProvider.ts:60-63](../src/features/completion/completionProvider.ts#L60-L63) 无 profile 或未连接直接 `return undefined` | 断网 / 未连接时连关键字都没有，离线等于退回记事本 |
| **CTE 名被当成真实表去查库** | [metadataCache.ts:531-538](../src/features/completion/metadataCache.ts#L531-L538) 明确把 `WITH x` 的 `x` 当表名 | 每敲一键一次无效查询；「这个表没有列」还被缓存 5 分钟 |
| **断开连接就清空一切** | [extension.ts:80-89](../src/extension.ts#L80-L89)、[metadataCache.ts:282-308](../src/features/completion/metadataCache.ts#L282-L308) | 重启窗口或断线后必须重新连库，否则补全归零 |
| **没有本地持久化** | `MetadataCache` 全部是内存 `Map` | 上次读到的表 / 列用完即弃，离线无从复用 |
| **没有 analyzer 实现** | [contracts/analyzer.json:10-16](../contracts/analyzer.json#L10-L16) 自述 "There is no client implementation yet" | 离线诊断没有任何来源 |

结论：三条需求各对应一处结构缺口，加开关解决不了。

---

## 2. 四个决策

| # | 决策 | 理由 | 代价 |
|---|---|---|---|
| D1 | 脚本符号表放 **TS 扫描器**，不放 analyzer | 补全热路径必须 0 IPC；符号随每次按键重建；离线天然可用 | 扫描器不完备，需要 golden 用例把行为钉死 |
| D2 | 候选固定三层：**脚本 > 缓存 > 在线** | 同名 CTE 必须压过真实表；缓存让离线可用；在线只做增强 | 三来源要合并、去重、标注来源 |
| D3 | 缓存按**连接指纹**落盘 | 断网 / 重启可用；连接改了 URL 不误用 | 用户数据落盘，需要容量与淘汰 |
| D4 | **诊断只由 analyzer 出**，缺失即零诊断 | 不做假诊断，与「未绑定方言零诊断」的承诺一致 | 离线且二进制缺失时没有红点 |

P2 之后 analyzer 也能给 `scopes`，但**热路径仍读 TS 符号表**：一条按键等一次 IPC 与现有设计冲突，analyzer 只做交叉校验。

---

## 3. 数据模型

### 3.1 脚本符号表（P0）

```ts
export interface ScriptColumn {
  readonly name: string;
  readonly type?: string;
  readonly primaryKey?: boolean;
}

export interface ScriptTable {
  readonly name: string;
  readonly kind: 'cte' | 'temp' | 'derived' | 'alias';
  readonly columns: readonly ScriptColumn[];
  /** false：select 里有 `*` 或基表未知，列不完整；宁可少给，不给错 */
  readonly complete: boolean;
  /** 别名 / 派生表指向的真实表，用来回落到缓存或在线元数据 */
  readonly base?: string;
}

export interface ScriptSymbols {
  /** 本语句可见的 CTE：按语句边界重建 */
  readonly ctes: ReadonlyMap<string, ScriptTable>;
  /** 本脚本顺序可见的临时表：跨语句保留 */
  readonly temporaries: ReadonlyMap<string, ScriptTable>;
  /** 当前语句的别名与派生表 */
  readonly aliases: ReadonlyMap<string, ScriptTable>;
}
```

| 写法 | 产出 | 规则 |
|---|---|---|
| `WITH x AS (SELECT a, b FROM t)` | `x → {a,b}` | 列取 select 列表；`*` 时基表已知才展开 |
| `WITH x(a, b) AS (...)` | `x → {a,b}` | 显式列名优先 |
| `WITH a AS (...), b AS (SELECT ... FROM a)` | `b` 依赖 `a` | 顺序解析，前面的 CTE 可见 |
| `CREATE TEMP TABLE t (a int, b text)` | `t → {a,b}` | 声明列，保留类型 |
| `CREATE TEMP TABLE t AS SELECT ...` | `t → select 列表` | 不查库 |
| `SELECT ... INTO t FROM ...` | `t → select 列表` | SQL Server / PostgreSQL 写法 |
| `(SELECT a, b FROM t) d` | `d → {a,b}` | 派生表 |
| `FROM users u` | `u → users` | 别名；补全插入 `u.` |
| `WITH orders AS (...) SELECT orders.` | 用 CTE，不用真实 `orders` | 遮蔽优先 |
| `SELECT * FROM t`，且 `t` 未知 | `complete = false` | 不猜列，只提示关键字 |

生命周期：CTE 仅本语句；临时表按脚本**顺序**向后可见；跨文件不可见（不猜会话状态）。

### 3.2 缓存快照（P1）

```jsonc
// <globalStorage>/metadata-cache/<urlHash>.json
{
  "version": 1,
  "connectionName": "生产库只读",
  "fingerprint": "sha256(connectionId|url|driverClass)",
  "productName": "PostgreSQL 16.2",
  "updatedAt": "2026-12-13T10:00:00Z",
  "schemas": ["public", "sales"],
  "tables": [{ "schema": "public", "name": "orders", "remarks": "订单" }],
  "columns": { "public.orders": [{ "name": "id", "type": "int8", "pk": true }] }
}
```

| 字段 | 用途 |
|---|---|
| `fingerprint` | URL / 驱动变了就不命中，旧快照删除 |
| `connectionName` | 文件里只有 `-- @connection: 名字` 时按名字找快照，换机器也能用 |
| `tables` | 全量；表名与限定名补全 |
| `columns` | 按表懒存 + LRU，只存真正读过的表 |
| `remarks` | `result.columnRemarks = false` 时不写，减小体积 |

---

## 4. 补全怎么选来源

`u.|` 的解析顺序（命中即返回，不再向下）：

| 序 | 来源 | 例 |
|---|---|---|
| 1 | 本语句 CTE | `WITH recent AS (...) SELECT recent.` |
| 2 | 本脚本临时表 | `CREATE TEMP TABLE tmp (...); SELECT tmp.` |
| 3 | 当前语句别名 → 基表 | `FROM users u` 后写 `u.` |
| 4 | 派生表别名 | `(SELECT a, b FROM t) d` 后写 `d.` |
| 5 | 缓存里的 schema / catalog | `public.` |
| 6 | 缓存或在线真实表 | `users` |
| 7 | 关键字与片段 | 永远兜底 |

表名补全（`FROM |`）是**合并**而不是回退：CTE 名 + 临时表名 + 缓存表名，去重后脚本符号排前。

来源写进补全项的 detail 第二行：`脚本 · CTE`、`脚本 · 临时表`、`缓存 · 2 天前`、`实时`。用户得知道这条建议是「刚写的」还是「上次读的」。

---

## 5. 离线能力矩阵

| 环境 | 本脚本符号 | 真实表 / 列 | 诊断 | 血缘 |
|---|---|---|---|---|
| 在线（桥就绪） | 可用 | 实时 | 可用\* | 可用\* |
| 已连接但库不可达 | 可用 | 上次缓存 | 关闭 | 关闭 |
| 未连接、有缓存 | 可用 | 上次缓存 | 关闭 | 关闭 |
| 全新环境、无缓存 | 可用 | 不可用 | 关闭 | 关闭 |
| analyzer 缺失 | 可用 | 同上 | 关闭（不假装） | 关闭 |
| analyzer 就绪（离线） | 可用 | 缓存 | 可用\* | 可用\* |

\* 需要 analyzer 二进制随 VSIX 分发且方言已确定；「关闭」= 不产生红点、不弹错误。

---

## 6. 缓存的写、淘汰与失效

| 项 | 规则 |
|---|---|
| 写入时机 | 表清单每批发布后 2 s 去抖；列读取成功后 5 s 去抖；`deactivate` 时 flush |
| 原子性 | 写 `.tmp` 再 `rename`；解析失败只丢该连接，不影响其它快照 |
| 容量 | `intellisense.cacheMaxBytes`（默认 64 MiB），超限按 `lastUsedAt` 删整文件 |
| 失效 | 指纹不符 / 手动 Refresh Metadata Cache / 删除连接 / 关闭列注释时清 `remarks` |
| 多窗口 | 索引 merge，快照最后写入胜出（同源数据，冲突无害）；不做文件锁 |
| 安全 | 明文落盘，与 `connections.json` 同目录同权限；不加密——离线环境的密钥管理不可行，写进文档比假安全好 |

---

## 7. 文件级改动

| 文件 | 类型 | 内容 | 期 |
|---|---|---|---|
| `src/features/completion/documentSymbols.ts` | 新 | 语句边界、CTE、临时表、CTAS、`INTO`、派生表、别名 | P0 |
| `src/features/completion/documentSymbols.test.ts` | 新 | 12 条 golden（见 §9） | P0 |
| `src/features/completion/completionProvider.ts` | 改 | 去掉无连接 early-return；三层合并；来源标注 | P0/P1 |
| `src/features/completion/metadataStore.ts` | 新 | 快照读写、指纹、LRU、原子写 | P1 |
| `src/features/completion/metadataCache.ts` | 改 | 写快照；`invalidate` 只清内存；离线查询入口 | P1 |
| `src/extension.ts` | 改 | 构造 store；连接状态变化不清磁盘层 | P1 |
| `package.json` / `package.nls.*` / `README.md` | 改 | 3 个设置 + 说明（随 P1 一起进，避免文档校验红） | P1 |
| `src/analyzer/*` | 新 | 进程、客户端、诊断发布 | P2 |
| `contracts/analyzer.json` | 不变 | 诊断沿用已固定协议 | P2 |

设置（P1 引入）：

| 设置 | 默认 | 说明 |
|---|---|---|
| `intellisense.documentSymbols` | `true` | 本脚本 CTE / 临时表 / 派生表参与补全 |
| `intellisense.offlineCache` | `true` | 断网 / 未连接时用本地快照补全 |
| `intellisense.cacheMaxBytes` | `67108864` | 本地元数据快照总容量（64 MiB） |

---

## 8. 分期

| 期 | 内容 | 工期 | 完成定义（DoD） |
|---|---|---|---|
| **P0** | 脚本符号表 + 补全接入 | 1–2 天 | §9 的 1–7 条在单测里过；无连接也有补全；`npm test` 全绿 |
| **P1** | 元数据快照 + 容量 + 失效 | 2–3 天 | §9 的 8–10 条过；重启 + 断网仍能补真实表；超限淘汰可测 |
| **P2** | analyzer（诊断 / 血缘）入 VSIX | 3–5 天 + 制品 | 离线装 VSIX 即出诊断；缺失时零诊断、补全不受影响 |
| **P3** | analyzer `scopes` 与 TS 符号表交叉校验 | 视 P2 | 差异只记日志，不改变热路径 |

---

## 9. 验收用例（可直接落成单测）

| # | 输入（无连接、无缓存） | 期望 |
|---|---|---|
| 1 | `WITH recent AS (SELECT id, amount FROM orders) SELECT recent.\|` | `id`、`amount` |
| 2 | `WITH a AS (SELECT id FROM t), b AS (SELECT id FROM a) SELECT b.\|` | `id` |
| 3 | `CREATE TEMP TABLE tmp (id int, name text); SELECT tmp.\|` | `id`、`name` |
| 4 | `CREATE TEMP TABLE tmp AS SELECT id, name FROM users; SELECT tmp.\|` | `id`、`name` |
| 5 | `SELECT * INTO tmp2 FROM users; SELECT tmp2.\|` | 不猜列，只给关键字 + 提示 |
| 6 | `SELECT * FROM (SELECT a, b FROM t) d WHERE d.\|` | `a`、`b` |
| 7 | `WITH orders AS (SELECT 1 AS x) SELECT orders.\|` | `x`，不是真实 `orders` 的列 |
| 8 | 上次连过 → 断网重启 → `SELECT * FROM ord\|` | 出真实表名，标 `缓存 · …` |
| 9 | 改连接 URL 后 | 旧快照不命中，不出现另一个库的表 |
| 10 | 无 analyzer | Problems 为空、不报错，补全与 1–7 一致 |

---

## 10. 风险与未决

| 风险 | 处理 |
|---|---|
| 扫描器误判（把注释 / 字符串里的 `CREATE` 当真） | 复用 `splitStatements` 的字符串与注释跳过逻辑；用例覆盖 |
| `SELECT *` 的列无从得知 | `complete=false`，不猜；只在基表已知（缓存 / 同脚本）时展开 |
| 大库快照过大 | 只存表清单 + 读过的列；64 MiB 上限 + LRU |
| 用户数据落盘 | 与 `connections.json` 同权限；文档写明「可读 profile 即可读缓存」 |
| 两套解析（TS 符号表 / analyzer scopes） | P3 交叉校验只记日志；不合并，避免热路径变慢 |
| 多窗口同时写快照 | 最后写入胜出；索引 merge；同源数据冲突无害 |

---

## 11. 下一步

先落 **P0**：纯 TS，不碰 Go、不碰桥、不碰协议，7 条用例可在 `npm test` 里离线验证。
确认后再做 P1 的落盘层；P2 需要 Go 构建机产出三平台二进制并进离线包。
