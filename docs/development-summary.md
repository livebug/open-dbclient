# 开发过程中的 Skills 与 Agents

> 记录：2026-12-13 ｜ 范围：open-dbclient 0.7.2 审计→整改→拆分→功能测试 全流程
> 用途：沉淀本次开发怎么拆任务、怎么并行、怎么收口，供后续复现与复盘。

## 一、Skills

| 类型 | 名称 | 在本项目中的作用 |
|---|---|---|
| 会话目录（未加载） | `dsh-doc`、`office`、`office-docx/pptx/xlsx`、`diagnose-windows-sandbox-acl` | 与「代码审计 + 整改 + 拆分」不匹配，全程未调用 |
| 用户全局偏好 | `~/.dsh/AGENTS.md`（图优先、少散文） | 全程遵循：结构用 Mermaid/表格，文字只做注脚 |
| **本次新增** | `github-cli` | 把「本机装了 gh、不在 PATH、用 GCM token 走 GH_TOKEN 鉴权」固化成机器级技能，已被本机技能目录实时识别 |

结论：本项目没有依赖任何现成技能——审计/整改靠子 agent 拆解，而非技能；唯一产出一个新技能 `github-cli`。

## 二、Agents（11 个子 agent + 根 agent `lead`）

```mermaid
flowchart LR
  subgraph 审计[阶段1 · 审计 4 agents]
    A1[bridge-client] A2[java-core] A3[java-result] A4[sql-webview]
  end
  subgraph 整改[阶段2 · 整改 4 agents]
    B1[java-export-fix] B2[java-core-fix] B3[ts-bridge-fix] B4[ts-ui-fix]
  end
  subgraph 重构与测试[阶段3 · 3 agents]
    C1[features-migration] C2[split-query-commands] C3[java-tenant-hardening]
  end
  审计 --> 整改 --> 重构与测试
```

| 名称 | 阶段 | 职责 | 产出 / 验证 |
|---|---|---|---|
| `bridge-client` | 审计 | TS 桥客户端、进程生命周期、下载安全 | P0/P1 清单 |
| `java-core` | 审计 | Java RPC、连接/事务/池、租户隔离 | P0/P1/P2 清单 |
| `java-result` | 审计 | 结果落盘、导出、DDL、JSON | P0-P3 清单 |
| `sql-webview` | 审计 | TS SQL 层、webview、命令/存储 | P0-P3 清单 |
| `java-export-fix` | 整改 | 无损导出、CSV 注入、DDL、游标/pin | 127 Java 测试 |
| `java-core-fix` | 整改 | open 原子化、池 Error、RPC 帧上限、close 顺序 | 137 Java 测试 |
| `ts-bridge-fix` | 整改 | EPIPE、stop/start 互斥、超时、下载加固 | tsc + 30 单测 |
| `ts-ui-fix` | 整改 | identity 列名、catalog、缓存语义、lint | tsc + 261 单测 |
| `features-migration` | 拆分 | 元数据树/历史/变量/健康/连接表单迁移 | tsc + 335 单测 |
| `split-query-commands` | 拆分 | `queryCommands.ts` 1057→83 行 | tsc/lint/335 单测 |
| `java-tenant-hardening` | 加固 | query 结果/取消按租户鉴权 | 137 Java 测试 |

根 agent `lead` 独立完成：契约单一真相源 + `check-contracts`、VSCodium 集成测试 harness（含 CDP 截图）、SQLite/H2 双 fixture、功能测试报告、58 条用例清单、打包清理、GitHub issue 批量创建。

## 三、协作模式

- **拆分原则**：审计/整改用 4 路并行，每路只读或只写自己声明的文件前缀（`write_scopes`）；Java 侧两个 agent 用私有 `javac -d` 目录避免冲突，TS 侧只跑只读 `tsc`/`node --test`。
- **收口**：所有并行产物由 `lead` 合并后统一 `npm test`、打包、装进 VSCodium 跑功能测试，最后按主题分提交推送到 `origin/main`。
