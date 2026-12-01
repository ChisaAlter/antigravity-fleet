# dsh-captain 插件架构设计

> 2026-12-01 · M3 前置设计 · 基于上游契约实证（dsh-subagent README / dsh-acp 实现 / agy-captain 编排语义审计）
> 状态：设计稿，待 M1 宿主壳验证后实施

---

## 一、核心映射（决策已锁定：crew 原生 dsh、零 antigravity）

| agy-captain 概念 | DSH 原生映射 | 需要 dsh-captain 自建的 |
|---|---|---|
| 船长（Captain） | 长寿 native DSH root agent + captain preset | captain persona/charter 组合、唤醒策略 |
| 船员（Crew） | **spawn-in-process local children**——continuable、可冷恢复、可后续消息 | crew 角色 preset 族 |
| dispatch_crew | `ctx.subagents.startActivation({provider:'spawn', delivery:'parent'})` | 原子回滚语义、角色装配、并发策略 |
| 完工唤醒船长 | **上游内建**：delivery:'parent' 完工通知自动回递父代理 | **wake buffer 防抖/批量合并**（agy 语义移植的关键件） |
| 任务板 TSK-n | Agent Teams task board | captain 级任务语义投影 |
| 船员隔离 token | 子代理 catalog/authority 内建 | — |
| 冬眠回收 | 无内建对应 | idle 冬眠定时器（移植） |
| `[SILENT]` 内务协议 | 无内建对应 | 移植：内务轮不触发唤醒链 |
| CREW.md/NOTES.md/Drive | workspace 文件 + skill/resource 面 | captain 共享卷语义 |
| worktree 隔离 | 无内建对应 | **独立模块**（agy 的 worktree 引擎可移植为 dsh 插件或宿主外 Go 层服务） |
| confirm 审批 | 宿主 interaction/approval 服务 | 接线上游 |

## 二、进程与权威边界

```
DSH Host（唯一编排真相源）
  └── dsh-captain 插件
        ├── 领域服务：captain 注册表、crew 成员籍、唤醒策略、冬眠
        ├── 模型面工具：captain_dispatch / captain_message / captain_report / captain_task_*
        ├── preset 组合：captain preset + crew 角色 preset 族
        └── 投影：captain/crew 状态投影（UI 经 RPC 消费）
Go 壳（agy-captain desktop）
  └── 只是宿主监督 + RPC/mux client + UI 投影渲染——不做编排裁决
```

## 三、船长唤醒语义移植（最深设计点）

agy 实证语义：crew 完工 → wake buffer 收集 → 防抖窗口后批量合并为一个 wake prompt 唤醒船长（`formatBatchedWakePrompt`）——避免多船员齐完工时船长被连续打断 N 次。

上游机制：`delivery:'parent'` 每个完工各自回递。**dsh-captain 的增值层**：
- `delivery` 选 parent，但在 captain agent 的输入收口处装 **waterfall 拦截/聚合器**（cordis waterfall 语义——监听器必须 next() 委托）
- 或：delivery 的 completion notice 进 captain 收件箱后，由 captain 侧的输入合并层在 agent loop 口合并——**需实证上游 inbox 合并点**，这是 M3 的第一个技术验证题
- 备选：用 `delivery:'caller'` 由插件接管完工结果，自行批量后以一条消息 sendMessage 给 captain——更可控但失去内建回递语义。**推荐这个**：dsh-captain 作为 caller 持有 result promise，批量聚合后一次性送达，防抖窗口可配置（默认沿用 agy 的 2-5s 经验值）

## 四、captain/crew 工具面（模型视角设计）

船长可用：
- `crew_dispatch` — 派船员执行任务（role+brief+cwd+worktree?）
- `crew_message` — 给活动船员发消息/打断
- `crew_list` — 船员状态（catalog 投影）
- `task_create/list/update` — Agent Teams 任务板
- `drive_read/write` — captain 共享卷
- `user_ask` — Needs-you 澄清（接宿主 interaction）

船员可用（受限集）：
- `report_to_captain` — 完工/阻塞报告（state: final|blocked|progress）
- `task_update` — 自己任务的状态
- `drive_read`（只读 captain 卷）+ 自己 worktree 全写
- **不可用**：crew_dispatch（深度策略 maxDepth 控制，crew 默认不可再派）、user_ask（须上报船长转达）

## 五、preset 族设计

- `captain` preset：编排工具全集 + 船长铁律（移植 agy 船长系统提示词，**剥离 antigravity 工具名**——改写为 DSH 原生工具面 shell/fs/lsp 等）
- `crew-research` / `crew-code` / `crew-review` 角色 preset：各配工具子集与角色宪章
- crew-code 可配 worktree 强制策略

## 六、冬眠与容量

- 上游容量：`maxActiveSubagents`（默认 8）按树共享——captain 并发配额直接继承
- 冬眠：船员 idle 超阈值（agy 经验 30min）→ dispose activation 但保留 session（local children 可冷恢复！）——醒来时 cold-resume 继续。这是 agy 语义在上游能力上的自然映射
- `[SILENT]`：内务消息（心跳/状态同步）不触发船长唤醒链——在唤醒聚合器里打标过滤

## 七、UI 投影面（React 现状保持）

Go 壳经 RPC/mux 消费：
- `$events` 的 subagent/start|end、session 事件流 → ChatPane 实时渲染
- dsh-captain 投影 RPC：captain 列表/crew 树/任务板/Needs-you 收件箱
- 协议替代映射：旧 64 个 WS RPC 方法逐条映射到 Host RPC 面，桥在 Go 层做适配（UI 改动最小化）

## 八、M3 技术验证题（开工即验）

1. delivery:'caller' 的 result promise 语义与取消传播
2. crew 冷恢复（session persistence + resume）在 spawn-in-process 的实际行为
3. waterfall 拦截点能否实现完工通知聚合（备选方案可行性）
4. agentPreset 在 spawn 的实际装配面（persona+工具限制）
5. worktree 层放哪：dsh 插件内（node 侧 git 调用）还是 Go 层服务经 RPC 暴露——**倾向后者**：agy 的 Go worktree 引擎成熟且 C 盘水位守卫/仓锁已实战，经宿主 MCP 或 RPC 桥接给 crew
