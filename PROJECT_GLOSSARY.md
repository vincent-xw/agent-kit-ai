# Agent Kit 项目术语表（面试复习版）

> 一句话解释项目里容易忘记的冷门名词。按主题分组，最后附“容易混淆的三组概念”。

## 1. 产品与系统

| 名词 | 一句话含义 |
| --- | --- |
| **Prism / 棱镜** | 这套面向真机测试与知识治理的 Agent 产品体系。 |
| **Prism Client** | 桌面客户端，负责启动/管理本机 Runtime、连接工作台和本地服务。 |
| **Agent Kit** | 整个 Agent 运行时框架的统称。 |
| **Agent Runtime / Runtime** | 真正执行 Agent 循环、工具、Workflow、TestRun 的本机服务。 |
| **Runtime BFF** | Runtime 的后端聚合层，承接 HTTP/SSE、会话、工具、Workflow 和测试路由。 |
| **BFF** | Backend for Frontend，面向客户端的后端聚合层，不直接等同业务后端。 |
| **Gate** | 知识治理、审核、发布、授权和 IAM 控制面。 |
| **agenticRAG / RAG** | 内网检索增强生成知识服务，负责文档、索引、检索。 |
| **Walle / 瓦力** | 原外部需求与测试 Case 平台；当前本地架构用 Gate Case 平台保留其数据语义。 |
| **Gate Case 平台** | Gate 内置的本地需求/Case/执行计划平台，替代外部 Walle 的产品入口。 |
| **Companion / 灵犀** | 安装在 Android 手机上的伴生应用，Runtime 的设备侧“眼睛和手”；灵犀是旧产品名。 |
| **Test APP / prismTestApp** | 用于自动化测试的旅行退改业务示例 App（Flutter + WebView + Mock Server）。 |
| **Mock Server** | Test APP 配套的 Hono + SQLite 测试后端，提供登录、订单、退改、库存接口。 |
| **APK** | Android 安装包；Companion 和 Test APP 都以 APK 形式安装到真机。 |

## 2. Runtime 基础运行体系

| 名词 | 一句话含义 |
| --- | --- |
| **Agent Harness** | Runtime 的模型—工具循环骨架，负责 Prompt、Tool、Session、Context 和运行事实。 |
| **Tool** | 模型可调用的动作能力，例如点击、读屏、检索、文件操作。 |
| **Tool Registry** | 工具注册表，统一管理 Schema、权限、超时、重试和结果归一化。 |
| **Prompt Registry** | Prompt 版本注册表，保证 Prompt 版本可追踪。 |
| **Session** | 一次对话/任务的工作上下文，包含消息、状态和归属。 |
| **Session Manager** | 管理 Session 创建、恢复、历史归属和 owner 校验的组件。 |
| **Context Manager** | 管理单次模型调用的消息窗口：加载、裁剪、保留 tool 配对、生成摘要。 |
| **Token Context Manager** | Context Manager 的 token 水位实现，按 token 上限触发裁剪。 |
| **SSE** | Server-Sent Events，服务端向浏览器单向推送事件的协议；Runtime 的 `/api/events` 使用它。 |
| **Last-Event-ID** | SSE 断线重连时携带的最后事件序号，用于从断点续传。 |
| **Heartbeat** | 周期心跳/续租，证明 Worker 或连接仍存活。 |
| **CDP** | Chrome DevTools Protocol，Runtime 通过它观察/操作 Android WebView 的 DOM、JS、Console、Network。 |
| **WebView** | Android 内嵌 H5 页面容器；Hybrid 测试里 Flutter 原生外壳 + WebView 子页面。 |
| **UIAutomator** | Android 原生 UI 自动化框架，Companion 不可用时的备用页面观察方式。 |
| **AccessibilityService** | Android 无障碍服务；Companion 通过它读取节点和执行部分操作。 |
| **Touch Exploration** | Android 无障碍的触摸探索模式，开启后部分虚拟控件才会暴露完整语义。 |
| **ADB** | Android Debug Bridge，连接设备、安装 APK、端口转发和执行基础控制。 |
| **ADB forward** | 把本机端口转发到设备上的某个 socket/端口；CDP 和 Companion 都依赖这种通道。 |
| **Port Lease** | 端口转发租约，记录本地端口、设备、forward ID 和过期/清理归属。 |
| **QR Code / 配对** | 部分设备连接/授权场景的配对方式；本项目当前主要用 USB/ADB。 |

## 3. 设备与隔离

| 名词 | 一句话含义 |
| --- | --- |
| **Device Serial** | Android 设备序列号，是设备身份的第一层标识。 |
| **Runtime Instance ID** | 一次 Runtime 运行上下文的实例 ID；USB 重连后会变化。 |
| **Device Generation** | 设备生命周期代次，用来识别设备重连后的新旧状态。 |
| **Transport Generation** | Companion/CDP 通道代次，用来区分新旧连接或重建的通道。 |
| **CDP Generation** | WebView/CDP 连接代次，CDP 重建后旧事件和旧连接失效。 |
| **Device Lease** | 某次执行对设备的独占租约，防止两个任务同时操作同一台手机。 |
| **Resource Lease** | 对通用资源（设备、WebView、业务流）的带 TTL 租约。 |
| **Fence Token** | 租约每次续租递增的令牌；旧 Worker 携带旧令牌写入会被拒绝。 |
| **Device Execution Guard** | 单设备内的短操作锁，串行化 ADB、UIAutomator、Companion、CDP 等真实调用。 |
| **Multi-Agent** | 一个 Runtime 内多个子 Agent 协作；不是多个 Runtime Worker。 |
| **Subagent** | 由父 Agent 派生的子 Agent 运行，拥有独立预算和工具权限。 |
| **childRunId** | 子 Agent 运行的稳定 ID。 |
| **parentLogicalRunId** | 子 Agent 所属的父逻辑运行 ID。 |
| **delegationGroupId** | 一组子 Agent 委托的关联 ID。 |
| **Capability Grant** | 给子 Agent/工具的能力授权，限定可调用能力和资源范围。 |

## 4. Workflow 与状态机

| 名词 | 一句话含义 |
| --- | --- |
| **Workflow** | 用 Definition/DSL 编排的步骤化执行流程，是 TestRun 的内部执行底座。 |
| **Workflow Definition** | Workflow 的 JSON 定义，描述节点、边、能力、策略。 |
| **Workflow Version** | 已发布的不可变 Workflow 版本。 |
| **Workflow Draft** | 编辑中的 Workflow 草稿，可校验后发布版本。 |
| **Workflow Runner** | 真正推进 Workflow 节点、调度任务、处理重试和收口的执行器。 |
| **Workflow Run** | 某个 Workflow 版本的一次具体运行。 |
| **Workflow Node** | Workflow 图中的一个节点，例如 call_tool、agent_task、wait。 |
| **Workflow Task** | 节点在 Run 中的一次任务执行记录，带 attempt 和状态。 |
| **Agent Task** | 由 Agent 模型多轮推理完成的一个子任务节点。 |
| **Calibration** | 用样本运行验证 Workflow 是否可发布/可执行的过程。 |
| **Checkpoint** | 步骤边界的持久化进度，故障恢复从这里继续。 |
| **Node Boundary Checkpoint** | 当前支持的检查点粒度：节点完成边界，不是节点内部任意指令。 |
| **wait / Wait Job** | Workflow 的等待节点和持久化等待任务，到期或满足条件后继续。 |
| **waiting_for_decision** | 需要人工确认/决策的等待状态。 |
| **blocked** | 环境、权限或依赖不满足，当前无法继续。 |
| **paused** | 运行显式暂停，保留后续恢复能力。 |
| **interrupted** | 进程/Worker 中断后的可恢复状态，不代表业务失败。 |

## 5. 执行可靠性 / Durable Execution

| 名词 | 一句话含义 |
| --- | --- |
| **Run ID** | 一次完整任务/运行的标识（TestRun 或 WorkflowRun）。 |
| **Step ID** | 一个逻辑步骤的稳定标识，重试/恢复不变。 |
| **Attempt ID** | 一次真正执行尝试的标识，每次重试都新建。 |
| **Idempotency Key** | 同一逻辑动作跨重试保持不变的幂等键。 |
| **Execution Ledger** | 执行账本，持久化 Run/Step/Attempt、幂等意图和检查点。 |
| **Idempotency Intent** | 一次业务动作的幂等意图记录，状态从 prepared 到 succeeded/failed/unknown。 |
| **Dispatch Boundary** | 外部请求是否已经可能发出的边界；过了这个边界就不能盲目重试。 |
| **dispatch_possible** | 已经越过派发边界，外部系统可能已经收到请求。 |
| **not_dispatched** | 可以确定外部请求还没发出，安全重试的前提。 |
| **unknown / uncertain** | 已派发但结果不可知；不能当成成功或失败。 |
| **Reconciliation / 对账** | 通过查询业务状态确认未知操作是否已经发生。 |
| **Retry Policy** | 重试策略：只读可重试、副作用需核验、未知需人工对账。 |
| **safe_to_retry** | 可以安全重试的能力声明。 |
| **unsafe_to_retry** | 不能自动重试的能力声明。 |
| **requires_reconciliation** | 必须先对账再决定是否重试的能力声明。 |
| **Side Effect** | 对外部世界的真实修改，例如下单、支付、发消息、设备操作。 |
| **Backoff** | 重试间隔退避，例如指数退避并设置上限。 |
| **Dead Letter** | 多次重试仍失败、需要人工处理的终态任务。 |
| **Human-in-the-loop** | 流程中需要人工确认、审批或对账的环节。 |

## 6. TestRun / TestPreparation

| 名词 | 一句话含义 |
| --- | --- |
| **TestRun** | 产品级测试执行聚合，管理 Case、设备、准备、执行、证据和报告。 |
| **TestSession** | 固定用途为 test 的会话，不能与普通 Chat/Workflow Session 互转。 |
| **Test Preparation** | TestRun 执行前的准备阶段：Case 清单、知识、充分性、契约生成。 |
| **Preparation Attempt** | 一次准备尝试；重试会生成新的 Attempt ID。 |
| **Case** | 一条测试用例，包含步骤、预期、数据和来源。 |
| **Case Snapshot** | Case 在某一 revision 的冻结快照，执行期间不可变。 |
| **Source Batch** | 一批冻结的 Case 来源，执行范围不能由模型临时扩大。 |
| **ExecutionContractV2** | 每个 Case 的执行契约：动作、观察、断言、知识引用和资源。 |
| **DSL** | Workflow/测试的可执行领域语言，Runner 按它执行。 |
| **Capability Manifest** | Run 启动时冻结的能力清单和版本摘要。 |
| **Execution Fact** | Runner 产生的不可变执行事实，例如动作完成、断言、环境阻塞。 |
| **Evidence / Evidence Registry** | 证据及其注册表：截图、观测、文档引用、摘要和闭包。 |
| **Assertion** | 独立断言，产生 passed/failed/undetermined，不靠文本总结伪装通过。 |
| **Outcome** | 业务结论：passed / failed / undetermined / blocked / not-executed。 |
| **Run Status** | 运行生命周期，和业务 Outcome 分开表达。 |
| **Report Revision** | 不可变报告修订版。 |
| **Report Package / ZIP** | 报告打包产物，包含 HTML/JSON/截图等证据。 |
| **Human Review** | 人工复核报告或断言，产生新的报告修订。 |

## 7. Gate / 知识治理

| 名词 | 一句话含义 |
| --- | --- |
| **Knowledge Candidate** | 待审核的知识草稿/候选。 |
| **Review / Approve / Reject** | 审核、批准、驳回知识候选。 |
| **Publish** | 批准后把知识写入 agenticRAG 的动作。 |
| **Platform Document ID** | agenticRAG 返回的平台文档标识。 |
| **Index Status** | RAG 索引状态，pending/processing/indexed 等；不等于审核状态。 |
| **Scope** | 授权范围，例如 team/project/path/AppUK。 |
| **AppUK** | RAG 侧的应用唯一键/过滤维度，具体值由部署配置。 |
| **Tag** | Scope 下的标签过滤维度。 |
| **IAM** | Identity and Access Management，身份与权限治理。 |
| **SSO** | Single Sign-On，公司统一登录。 |
| **Principal** | 已认证的员工/工作区身份主体。 |
| **Permission Summary** | 会话和“我的权限”共用的实时权限摘要。 |
| **Knowledge Gap** | Agent 在运行中发现的缺失知识，可回流为候选。 |
| **RAG BM25** | 基于词项匹配的检索算法，适合精确关键词。 |
| **RAG Vector** | 向量语义检索，适合语义相近但用词不同的内容。 |
| **Hybrid Retrieval** | 混合检索，结合 BM25 + 向量/重排。 |
| **QMD** | 项目内实验性本地记忆检索器（`@tobilu/qmd`），默认仍以 SQLite 为回退。 |
| **Artifact Publisher** | 独立的制品发布 CLI，文件直传公司 S3，Gate 不转发正文。 |

## 8. 工程/交付

| 名词 | 一句话含义 |
| --- | --- |
| **Hono** | Node/TypeScript 的轻量 Web 框架，Runtime BFF 的主要 HTTP 框架。 |
| **Zod** | TypeScript Schema 校验库，用于接口、配置和持久化数据校验。 |
| **node:sqlite** | Node 22 内置 SQLite 模块，Runtime 本地持久化使用。 |
| **SQLite** | 单机嵌入式数据库，保存 Session、记忆、Workflow、测试事实。 |
| **scrypt** | 密码哈希算法，Test APP 用户密码使用它加盐存储。 |
| **Token Hash** | 服务端只保存 token 的 SHA-256 摘要，不保存原始 token。 |
| **Feature Flag** | 灰度开关，控制新能力是否启用。 |
| **Cutover Verdict** | 切换到新并发/新执行模式前的硬性判定（CLEAN/MIGRATED/BLOCKED 等）。 |
| **Durable Execution** | 可持久化、可恢复、可幂等的执行模型。 |
| **Shadow Read** | 新旧路径并行读取对比，先验证再切换。 |
| **Rollout / Rollback** | 灰度发布与回退到旧路径。 |
| **SDD** | Spec-Driven Development，本项目采用的设计/计划/实施文档流程。 |
| **ADR** | Architecture Decision Record，架构决策记录。 |

## 9. 最容易混淆的三组

| 概念 A | 概念 B | 区别 |
| --- | --- | --- |
| **Run Status** | **Outcome** | 前者是生命周期（running/completed），后者是业务结论（passed/failed/undetermined）。 |
| **Attempt ID** | **Idempotency Key** | Attempt 每次重试都变；Idempotency Key 同一逻辑动作重试不变。 |
| **Companion** | **CDP** | Companion 管 Android 原生控件；CDP 管 WebView/H5 内部 DOM/JS。 |

## 10. 面试一句话版本

> Agent Kit 是一个以 Runtime 为核心、以 Workflow 为执行底座、以 Companion 操作真机、以 Gate 治理知识、以 TestRun 承载自动化测试的 Agent 工程体系；核心难点是长流程状态机、真机资源租约、测试证据链和副作用幂等。
