# 交互式血缘图（Lineage）

> 借鉴 dbt 的 Lineage 图：底部面板一个 **血缘图** 页签，脚本级/仓库级两种视图共用同一套图组件。
> 目标是先补上"能看、能搜、能点、能跳"的交互，再考虑列级 DAG、模型列表等更重的能力。

## 1. 数据流

```mermaid
flowchart LR
  subgraph Commands["命令入口"]
    A["Show SQL Lineage"]
    B["Scan SQL Repository"]
  end
  A --> C["analyzer.lineage"]
  B --> D["analyzer.repoScan<br/>files + graph"]
  C --> E["buildScriptGraph()"]
  D --> F["buildProjectGraph()"]
  E --> G["layoutGraph()<br/>分层 + barycenter"]
  F --> G
  G --> H["LineageView (WebviewViewProvider)<br/>media/lineage/main.ts"]
  H --> I["SVG 节点/边 + 图例 + 搜索<br/>缩放/平移/适配 + 详情抽屉"]
```

| 层 | 文件 | 职责 |
|---|---|---|
| 纯模型/布局 | `src/features/lineage/lineageGraphModel.ts` | 协议 → 统一 `LineageGraphPayload`；表级边聚合；分层布局；纯函数，Node 单测 |
| Webview 宿主 | `src/features/lineage/LineageView.ts` | 注册底部页签；推状态；刷新、打开报告、打开脚本、空态命令 |
| Webview 前端 | `media/lineage/main.ts` + `style.css` | 手写 SVG DAG；图例/搜索/缩放平移/详情；不使用第三方图库 |
| 命令接线 | `lineageCommand.ts` / `repoLineageCommand.ts` | 取数并构造报告，交给 `LineageView` |
| 项目图数据 | `antlr4-sql-go/cli/serve/repo.go` | `repoScan.graph`：资源节点 + 表级边；CTE 过滤、临时表作为 TMP 保留 |

## 2. dbt 能力对照

| dbt Lineage（截图） | open-dbclient 实现 | 说明 |
|---|---|---|
| 底部面板 `LINEAGE` 页签 | 底部 `open-dbclient-panel` 的 **血缘图** 页签 | 与「SQL 脚本变量」同排；不抢编辑器列 |
| 节点类型图标 + 颜色 | 卡片徽标 `SRC/MDL/VIEW/CTE/TMP` + 色块 | 颜色：源表青、模型紫、视图蓝、CTE 金、临时表橙 |
| 资源类型图例开关 | 底部图例按钮，按类型隐藏/显示；边随节点过滤 | 只列当前图里出现的类型；带数量 |
| 搜索 | 顶部搜索框匹配 id/表名/schema/列/脚本；命中高亮、其余变淡 | 显示匹配数；无匹配时居中提示 |
| 缩放 / 平移 / 适配 | 空白处拖拽、滚轮缩放、底部 Fit/±/百分比 | 选择节点或打开详情后，如未手动移动过会自动适配 |
| 点节点看详情 | 右侧详情抽屉 | 类型、schema、脚本、列、表级连接；脚本级模式额外列列级血缘 |
| 打开模型/脚本 | 详情里脚本块 → `openScript` | 仓库模式按 `files[].script → path` 解析；脚本模式开当前文件 |
| 报告 | 右上角 **报告** 按钮 | 原 Markdown 报告（`sql-lineage` / `sql-repo-scan`）保留 |
| 刷新 | 底部刷新按钮 | 仓库模式重跑 `repoScan`，脚本模式重跑 `lineage` |
| `Preview CTE` / 模型列表 | **未做**（见 §5） | 下一步可接编辑器 CodeLens / 资源树 |

## 3. 资源类型口径

| `kind` | 来源 | 脚本图 | 项目图 |
|---|---|---|---|
| `source` | 只读外部物理表 | 只读物理表 | 非脚本产出的物理表 |
| `model` | 脚本写出的物理表（INSERT/CTAS/…） | 写目标物理表 | 脚本产出的物理表 |
| `view` | `TableKindView` / 后端 `kind=view` | ✅ | ✅ |
| `cte` | `WITH` 定义的 CTE | ✅ | ❌（脚本内中间物） |
| `temp` | 临时表（`CREATE TEMPORARY TABLE` 等） | ✅ | ✅（`TMP`，跨脚本可见） |

- 脚本图：`analyzer.lineage` 的节点 kind 由 CLI 在 `buildLineageResult` 里用 Astdict 的 `WITH`/临时表声明补正，避免 CTE/临时表显示成 `physical`；表级边由列级边聚合，自环只留在列级详情里。
- 项目图：CLI `buildProjectGraph` 从 `CrossScriptLineage` 取表级依赖；**CTE 按脚本内声明过滤，临时表保留为 `temp`**；`TableLineage.SourceTables` 已展开 CTE 的上游外部表，因此过滤 CTE 后外部来源边仍在。
- 已发布/需要升级：`repoScan.graph` 与 CTE/temp kind 补正需要 `sql-analyzer` **v0.6.0+**；临时表进项目图自 **v0.6.1** 起。旧分析器没有 `graph` 时，扩展从 `files[].inputs/outputs` 回退推导（CTE/临时表可能显示成 Model）。

### `analyzer.repoScan` 新增结果字段

```json
{
  "graph": {
    "nodes": [
      { "id": "ods.src", "name": "src", "schema": "ods", "kind": "source", "consumers": ["a"] },
      { "id": "dws.mid", "name": "mid", "schema": "dws", "kind": "model", "producer": "a", "consumers": ["b"] }
    ],
    "edges": [{ "from": "ods.src", "to": "dws.mid", "columnCount": 2 }]
  }
}
```

- `graph` 字段已在 `contracts/analyzer.json`、`src/analyzer/protocol.ts`、`docs/sql-analyzer.md` 中登记；旧版结果缺省可接受（TS 为可选字段）。
- `columnCount` 是该表对之间的列级边数（含条件边），供详情/权重展示。

## 4. 布局与交互实现

- **布局**：Kahn 拓扑求最长路径分层；环用"已解析前驱 +1"的兜底层级；每层按前驱/后继位置做 4 轮 barycenter 排序；左→右、层内垂直居中。节点 210×56、列距 80、行距 22。
- **渲染**：SVG 内一个 `translate/scale` 视口；边为三次贝塞尔（回边向下绕行），箭头用 marker；节点/边/图例/详情全部用 DOM API 创建，数据文本一律 `textContent`。
- **详情**：选中节点后边高亮其关联边、邻接节点高亮、其余变淡；详情为侧栏（窄屏改为底部浮层），不遮挡图；打开/关闭详情会触发 ResizeObserver 自动适配（用户未手动缩放/平移时）。
- **状态**：刷新/重新打开页签由宿主重推 `state`；Webview 不持久化，避免文件变化后的陈旧图。
- **安全**：`default-src 'none'` + nonce；无 inline style/script；无外部依赖/网络请求。

## 5. 当前边界与后续候选

| 项 | 现状 | 候选 |
|---|---|---|
| 列级 DAG | 仅详情列表展示列级边 | 画布可切列级/表级视图 |
| `Preview CTE` | 无 | 编辑器 CodeLens / 节点上的 CTE 预览 |
| 模型资源列表 | 依赖编辑器的文件列表 | 侧栏或图内搜索足够前暂不做 |
| 仓库图列级血缘 | 只显示表级边与 `columnCount` | 点节点再按需 `analyze` 对应脚本 |
| 仓库级报告 | `Report` 仍为原 Markdown；不含图 | 可导出 SVG/PNG 或带图的 HTML 报告 |
| 项目图 CTE | CTE 被过滤（脚本内中间物） | 需要时加图例开关或"展开脚本内节点"；临时表已作为 TMP 保留 |
| 孤立产出表（无列级边） | 脚本图只能靠节点 kind 推断；`INSERT ... VALUES` 等无列边的目标可能显示成 Source | `analyzer.lineage` 节点补 `produced` 标记（与 `repoScan.graph` 一致），见 [#41](https://github.com/livebug/antlr4-sql-go/issues/41) |
| 旧分析器 | 回退推导，类型近似 | 文档提示升级 |

## 6. 测试

- `src/features/lineage/lineageGraphModel.test.ts`：脚本图聚合、CTE/temp 类型、项目图（后端 graph/回退）、链/菱形/环/缺失端点布局、确定性。
- `antlr4-sql-go/cli/serve/repo_test.go`：`TestRepoScanProjectGraph`（model/source/view/temp、跨脚本边、CTE 过滤、`producer`/`consumers`/`columnCount`）；`lineage_test.go`：`TestLineageCTEKind`。
- 交互冒烟：用 `media/lineage/main.js` + mock `acquireVsCodeApi` 在 Edge headless 渲染（项目图、脚本图、搜索、空态、类型过滤）；截图在 `docs/images/lineage/`。

## 7. 效果预览（mock 数据）

| 仓库级总览（含 TMP 临时表） | 节点详情 + 列级血缘 |
|---|---|
| ![仓库级总览](images/lineage/01-project-overview.png) | ![仓库级节点详情](images/lineage/02-project-details.png) |
| **脚本级（CTE/Temp）** | **搜索** |
| ![脚本级血缘](images/lineage/03-script-details.png) | ![搜索](images/lineage/04-search.png) |

