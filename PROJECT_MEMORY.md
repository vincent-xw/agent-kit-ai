# Agent Kit 项目级记忆

> 本文件记录 Agent Kit 当前整体技术框架、仓库边界、关键链路与进行中的设计，供后续 Agent/工程师在进入仓库时快速建立上下文。规则细节仍以根 `AGENTS.md` 和各子仓库文档为准。
>
> 最后更新：2026-11-30
>
> 面试/复习用术语表：[PROJECT_GLOSSARY.md](PROJECT_GLOSSARY.md)

## 1. 项目定位

Agent Kit 是面向真实设备与知识型任务的 Agent 运行时框架，核心目标不是“聊天”，而是把 Agent 的规划、工具、技能、Workflow、真机操作、测试准备与执行、证据、报告和知识回流串成闭环。

当前配套系统：

- **Agent Kit**：核心运行时与通用 BFF。
- **Agent Runtime BFF**：私有 Runtime 子模块，负责实际桌面/浏览器 Runtime 服务。
- **Companion Android**：设备端 APK，提供点击、输入、读屏、截图等真机能力。
- **Gate**：知识治理、审核、发布、授权与 IAM 控制面。
- **agenticRAG**：内网 RAG 知识服务。
- **prismTestApp**：旅行退改业务 Test APP，用于自动化测试回归。
- **瓦力 / 本地 Case 平台**：测试来源与 Case/计划数据；当前产品入口以 TestRun 为主，Workflow 是内部底座。

## 2. 仓库与包边界

主仓库根：`~/ai-lab/travelAgenticAutoTestGroup/agent-kit`

```text
packages/
  core/              @agentkit-ai/core
  bff-hono/          @agentkit-ai/bff-hono
  adapter-sqlite/    @agentkit-ai/adapter-sqlite

examples/
  browser-extension-bff/   公开浏览器扩展 BFF
  agent-runtime-bff/       私有 Git submodule（Runtime 主服务）

companion-android/   私有 Git submodule（设备 Companion APK）
docs/                设计、验收、运营与共享资料
scripts/             构建/发布辅助脚本
planning/            内部规划资料（不入公开文档）
```

版本参考（以仓库实际 package.json 为准）：

```text
agent-kit VERSION: 2026.11.0
@agentkit-ai/core: 1.9.0-beta.0
@agentkit-ai/bff-hono: 1.0.0
@agentkit-ai/adapter-sqlite: 1.3.0-beta.0
agent-runtime-bff: 2.1.0-beta.0
```

### 仓库边界

- `packages/core`、`bff-hono`、`adapter-sqlite` 是共享基础包。
- `examples/browser-extension-bff` 随主仓库公开。
- `examples/agent-runtime-bff` 是私有 Git submodule，源文件与内部设计不要加入主仓库。
- `companion-android` 是私有 submodule。
- 根 `.gitignore` 忽略 `docs/superpowers/`、`docs/acceptance/`、`docs/investigations/` 等内部记录；Runtime 的设计/计划应放在 `examples/agent-runtime-bff/docs/` 下（私有子模块）。

## 3. 整体运行架构

```text
Web UI / 浏览器
  └─ HTTP + SSE (/api/events)
       ↓
Agent Runtime BFF（Node 22 · Hono · TypeScript）
  ├─ Session Manager / Session 历史
  ├─ Context Manager（窗口裁剪、配对保留、摘要）
  ├─ Agent Harness（模型、Prompt、Tool 循环）
  ├─ Tool Registry / 内置工具 / MCP Client
  ├─ Skill 加载与 skill-authoring
  ├─ Workflow Runner / Workflow Store
  ├─ TestRun / TestPreparations / TestStore
  ├─ ExecutionContractV2 / DSL 编译与校验
  ├─ Assertions / Observations / Evidence / Report
  ├─ Gate 集成 / knowledge-search 代理
  └─ Companion / 设备租约
       ↓
Android Companion / 真机
```

### 3.1 Runtime BFF

主文件：

- `examples/agent-runtime-bff/src/server.ts`
- `examples/agent-runtime-bff/src/setup/`
- `examples/agent-runtime-bff/src/services/`
- `examples/agent-runtime-bff/src/workflows/`
- `examples/agent-runtime-bff/src/testing/`
- `examples/agent-runtime-bff/src/test-preparations/`
- `examples/agent-runtime-bff/src/test-runs/`
- `examples/agent-runtime-bff/src/tools/`

核心接口：

- `/api/events`：SSE stream，使用 `streamSSE`；支持 Last-Event-ID、seq、15 秒心跳；浏览器通过 `fetch` 流式读取，不把 token 放 URL。
- `/api/sessions/*`：会话、历史、stop、恢复。
- `/api/workflows/*`、`/api/workflow-runs/*`、`/api/workflow-commands`：Workflow 管理/运行内部协议。
- `/api/testing/*`、`/api/test-runs/*`：TestRun 准备、执行、状态、报告。
- `/api/mcp/*`：MCP Server 配置、凭据、发现、审批。
- Gate 相关路由：`src/gate/`。

### 3.2 Core 包

`packages/core` 提供：

- `createAgentHarness`：Agent 循环、模型、工具、会话、Context 投影。
- `ContextManager`：按 session 保存消息、按窗口裁剪，保留 assistant/tool 调用与结果配对，生成裁剪摘要。
- `TokenContextManager`：按 token 水位裁剪。
- `createMemorySessionStore`：内存 Session 存储。
- `createToolRegistry`、`toToolSchema`、Prompt Registry。
- `LlmClient`：OpenAI-compatible / opencode-go 模型客户端，支持 SSE 流、错误分类、Trace。
- `packages/core` 的 `harness.test.ts` 是核心行为契约。

### 3.3 SQLite Adapter

`packages/adapter-sqlite` 提供持久化 Session、审计、Context Manager 适配、LLM Trace 等 SQLite 实现。Runtime BFF 通过 `node:sqlite` 使用本地 SQLite（测试和 Runtime 状态），不依赖 Gate MySQL。

## 4. Workflow 执行底座

关键文件：

- `src/workflows/types.ts`：Workflow 节点、运行、节点状态类型。
- `src/workflows/runtime-types.ts`：能力、副作用、重试策略、Tool/Skill 请求、`WorkflowExecutionContext`。
- `src/workflows/validator.ts`：Definition 解析和静态校验。
- `src/services/workflow-store.ts`：Workflow、Draft、Version、Run、Task、Wait、Calibration、Command。
- `src/services/workflow-runner.ts`：Workflow 执行、节点推进、重试、收口。
- `src/services/workflow-capability-invoker.ts`：Tool 执行边界、资源租约、timeout、dispatch 边界。
- `src/services/workflow-agent-task.ts`：Agent Task 子运行、模型多轮、Ask User。
- `src/services/workflow-resource-lease.ts`：资源 Lease、renew、fence、测试父租约校验。

### 4.1 WorkflowRun 状态

`src/workflows/types.ts` 当前状态：

```text
pending / queued / running / waiting / paused / waiting_for_decision /
cancelling / completed / completed_with_output_error / failed / cancelled / blocked
```

节点状态：

```text
pending / running / waiting / waiting_for_decision / uncertain /
completed / succeeded / failed / blocked / skipped / cancelled
```

Agent Task 状态：

```text
pending / starting / running / completed / failed / blocked / uncertain / cancelled
```

### 4.2 能力/重试

`CapabilitySideEffect`：

```text
none | device_mutation | external_mutation
```

`CapabilityReplayPolicy`：

```text
safe_to_retry | unsafe_to_retry | requires_reconciliation
```

当前普通 Tool 只对 `safe_to_retry` 自动重试一次；副作用 Tool 抛错后进入 `UNCERTAIN`，必须显式对账。`businessIdempotencyKey` 传入 Tool Context，由 `WorkflowRuntimeAdapter` 交给具体 Tool；是否真正外部幂等取决于 Tool 实现。

## 5. TestRun 与 TestPreparation

### 5.1 TestRun 关系

TestRun **复用 Workflow 执行**，不是独立执行引擎：

```text
TestRunService
  → TestWorkflowPort.prepare()
  → workflows.prepareTestVersion()
  → workflows.createTestWorkflowRun()
  → WorkflowRunner.start()
```

TestRun 负责产品级流程：Case 快照、准备、设备绑定、执行事实、证据、报告、Case 回写。

关键文件：

- `src/test-runs/service.ts`
- `src/test-runs/workflow-port.ts`
- `src/test-runs/view.ts`
- `src/test-runs/recovery.ts`
- `src/testing/store.ts`
- `src/testing/contracts.ts`
- `src/testing/migrations.ts`

TestRun 状态：

```text
preparing / running / paused / interrupted / completed / cancelling / cancelled
```

业务结果单独表达：

```text
passed / failed / undetermined / blocked / not-executed
```

### 5.2 TestPreparation

`src/test-preparations/` 是测试准备域：

- `PreparationTask`：`open / superseded / started`
- `PreparationAttempt`：`queued / running / needs-input / blocked / ready / cancelling / cancelled / interrupted`
- `attemptId` 是准备 attempt 的主标识，`previousAttemptId` / `retriedByAttemptId` 记录重试链。
- `ExecutionContractV2` 与 DSL 编译、证据冻结、Prerequisite 分类。

## 6. 知识与 Gate/RAG

### 6.1 Gate

Gate 是知识治理控制面：

- 登录 / SSO / 本地会话
- 知识提交、版本、审核、拒绝、发布
- IAM：组织、角色、唯一超管
- Scope 配置
- 知识删除/撤回
- Agent Kit 结构化知识同步
- 制品授权与发布

Gate 代码在 `agenticRAGGate` 仓库，部署入口：

```text
https://prism.craft-node.com/console/
http://192.168.31.90:8080/console/
```

### 6.2 agenticRAG

内网 RAG 服务：

- Gate 通过文档写入/状态接口发布知识。
- Runtime 通过 Gate 的 `knowledge-search` 代理检索；Runtime 不直连 RAG，不持有 RAG 服务令牌。
- 本地管理台：

```text
https://prism.craft-node.com/rag-api-tmp/console/
```

RAG 容器默认只绑定 `127.0.0.1:8081`，局域网需 SSH 隧道或反向代理。

### 6.3 架构图

Gate 管理台架构页：

```text
https://prism.craft-node.com/console/#/architecture
```

专题包括：测试知识检索、Case 平台到 TestRun、知识提交到检索、Runtime 执行体系、Runtime 基础运行体系、客户端授权、设备 Companion、身份/权限/Scope、工具/MCP、证据/报告、可观测性/恢复。

## 7. 多 Agent

多 Agent 代码位于：

- `src/services/subagent/`：manager、store、tools、ui-query、ui-command、result-outbox。
- `public/assets/multi-agent-*.js`：Web UI 协作面板。
- `src/multi-agent-store.test.ts`、`device-webui.test.ts`。

核心概念：

- `childRunId`：子 Agent 运行 ID。
- `parentLogicalRunId`：父逻辑运行。
- `delegationGroupId`：委托组。
- `ChildCapabilityGrant`、预算、tool allowlist、资源范围。

当前默认关闭：

```text
AGENTKIT_RUNTIME_MULTI_AGENT_CONCURRENT=0
AGENTKIT_RUNTIME_SUBAGENT_ASYNC_DISPATCH=0
```

多 Agent 是**单 Runtime 内的协作子运行**，不是 TestRun Worker 池；当前 TestRun/TestPreparation 没有接入 subagent 子运行。

## 8. Companion 与设备

`companion-android` 是独立 submodule：

- APK 提供 Android Accessibility / 设备动作 / 屏幕观测 / 截图能力。
- Runtime 通过设备租约（`ResourceLeaseHandle`）调用。
- 设备选择、冻结 `deviceId`、selectionRevision、lease 在 `test-runs` / `workflow-resource-lease` 中管理。
- Companion 修改需递增 `versionCode` / `versionName` 并运行：

```bash
cd companion-android
rtk ./gradlew :app:testDebugUnitTest :app:assembleDebug --offline
```

## 9. Test APP（prismTestApp）

独立仓库：

```text
~/ai-lab/travelAgenticAutoTestGroup/prismTestApp
```

技术栈：Flutter 3.41 + Dart 3.11 + WebView + Hono Mock Server + SQLite。

业务：机票退改 + 酒店取消/NoShow。

默认账号：`demo / Demo@123456`

Mock Server：

```text
http://192.168.31.90:8787
```

APK 构建：

```bash
cd prismTestApp/app
flutter build apk --debug \
  --dart-define=API_BASE_URL=http://192.168.31.90:8787
```

## 10. 当前进行中的 Durable TestRun 设计

设计文档：

```text
examples/agent-runtime-bff/docs/superpowers/specs/2026-11-30-durable-test-execution-design.md
```

实施计划：

```text
examples/agent-runtime-bff/docs/superpowers/plans/2026-11-30-durable-test-execution.md
```

分支：

```text
feat/durable-test-execution
```

已实现的基础模块：

- `src/services/execution-ledger.ts`
- `src/services/execution-identity.ts`
- `src/services/execution-retry-policy.ts`
- `src/services/run-lease.ts`
- `src/testing/run-status-projection.ts`
- `src/services/test-run-worker.ts`
- 迁移表：`run_leases`、`run_checkpoints`、`step_attempts`、`idempotency_intents`

核心方向：

```text
Run ID：TestRun / WorkflowRun
Step ID：run + case + phase + nodePath
Attempt ID：每次真正派发新建
Idempotency Key：step + action + canonical input，重试不变
```

状态：

- 执行账本默认受灰度开关 `AGENTKIT_RUNTIME_DURABLE_EXECUTION=1` 控制，默认关闭。
- 生产组合根已注入 Run Lease。
- Worker 调度仍是基础骨架，尚未打开多 Worker。
- 全量测试仍有 18 个既有失败，集中在 `server.test`、MCP harness、WebUI onboarding/session recovery、skill package 等；新增模块测试已通过，不能宣称全量绿。

## 11. 常用命令

```bash
cd ~/ai-lab/travelAgenticAutoTestGroup/agent-kit

# 安装
pnpm install --ignore-scripts   # 如遇 pnpm ignored builds

# 工作区
pnpm -r typecheck
pnpm -r test
pnpm -r build

# Runtime
cd examples/agent-runtime-bff
pnpm typecheck
pnpm test
pnpm dev
pnpm start
```

## 12. 关键约束

- 始终使用简体中文回答；代码中函数、变量、复杂业务逻辑加中文注释。
- 默认不做字段兜底；必须有兜底时说明原因。
- 不启动 subagent；当前工作区完成开发、审查、验证。
- UI 面向桌面端，不刻意适配移动端；仅做窗口缩放适配。
- 配置变更必须同步页面入口、校验、持久化与生效提示。
- 共享包变更需同步 sibling `../agent-doc/docs/packages/` 文档并核对版本。
- 不修改 `examples/agent-runtime-bff` 私有源码到主仓库。
- 不恢复 Workflow 独立产品入口；Workflow 作为 TestRun 内部执行底座。
- 多 Agent 不是 TestRun Worker 并发机制。

## 13. 重要地址与账号

- Gate：`https://prism.craft-node.com` / `http://192.168.31.90:8080`
- Gate RAG 管理台：`https://prism.craft-node.com/rag-api-tmp/console/`
- agenticRAG 本机：`127.0.0.1:8081`
- Test APP Mock Server：`http://192.168.31.90:8787`
- Test APP 默认账号：`demo / Demo@123456`
- 服务器：`ssh srv` → `vince@192.168.31.90`
- 运行设计/计划记录：`examples/agent-runtime-bff/docs/superpowers/{specs,plans}/`
