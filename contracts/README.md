# 契约（contracts/）

这里只放**跨进程边界上会漂移的东西**，不放代码。

| 文件 | 消费者 | 现状 |
|---|---|---|
| `bridge.json` | [src/bridge/protocol.ts](../src/bridge/protocol.ts)、`bridge/.../rpc/Protocol.java`、[scripts/smoke-test.mjs](../scripts/smoke-test.mjs) | 三处手抄，CI 已校验一致 |
| `analyzer.json` | [src/analyzer/protocol.ts](../src/analyzer/protocol.ts)、`sql-analyzer --mode serve`（Go） | 两侧手抄，CI 已校验一致；`docs/sql-analyzer.md` 另由检查器对拍 |

## 为什么是"校验"而不是"生成"

生成（从 JSON 产出 TS/Java 常量）会让 Java 侧失去 `Protocol.X` 的静态引用与注释，也会让
`protocol.ts` 的 payload 接口和常量分家。这里的目标只有一个：**防止三份手抄悄悄分叉**。
因此契约是"可执行的规范"：`scripts/check-contracts.mjs` 把契约与每一份副本对拍，任何
一边加了方法、改了名字而另一边没跟上，`npm test` 直接红。

字段级没有复制一份 schema：桥的 payload 字段以 `src/bridge/protocol.ts` 的接口为准，
`bridge.json` 的 `schemas` 只钉住这些接口的名字，检查器验证它们确实被导出。分析器是
新协议，没有既有接口可锚，所以 `analyzer.json` 直接带 `params` / `result` 字段表。

## 改一个方法时

1. 改 `contracts/bridge.json`（或 `analyzer.json`）；
2. 改三处副本：TS 的 `Methods`/`Events`/`ErrorCodes`、Java 的 `Protocol` 常量与 handler 注册、
   `smoke-test.mjs` 里的调用；
3. `npm run contracts`（`npm test` 也会跑）。

不兼容的语义变化要同时改 `version`，并在 CHANGELOG 里写明；纯增删方法只改文件。

## 检查器读什么

| 来源 | 检查 |
|---|---|
| `src/bridge/protocol.ts` | `Methods` / `Events` / `ErrorCodes` 的值集合；`schemas` 里的接口是否存在 |
| `src/analyzer/protocol.ts` | `Methods` / `Events` / `ErrorCodes` 的值集合（与 `analyzer.json` 对拍） |
| `bridge/.../rpc/Protocol.java` | `SYSTEM_*/DRIVER_*/CONNECTION_*/METADATA_*/QUERY_*/HEALTH_*/EVENT_*/ERROR_*` 常量集合与重复值 |
| `bridge/.../handler/*.java` | 每个方法都有 `register()`，且没有注册契约外的方法 |
| `scripts/smoke-test.mjs` | 它 `.call('…')` 的每个方法都在契约里（子集，不是全集） |
| `docs/sql-analyzer.md` | 契约里的分析器方法/事件/错误码都还在文档里（防止规范与文档两张皮） |

移动了上述任一文件（例如能力目录重组）时，改 `scripts/check-contracts.mjs` 顶部的路径常量，
再跑一次检查。
