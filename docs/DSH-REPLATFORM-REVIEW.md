# agy-captain 全面审查与 dsh 重构地基调研

> 2026-12-01 · 双路实证审查（agy-captain 本体审计 + dsh 生态架构调研）
> 结论先行：**项目不是样子货，是"只跑通过一次 happy path 的重度半成品"；重构应把编排语义搬进 DSH Host 的 dsh-captain 插件，桌面层复用 WhaleIsle-MyGo 的宿主监督管线，而不是在 Go 里继续手写编排引擎。**

---

## 一、agy-captain 本体审计结论

### 1.1 真实度裁定

| 维度 | 实证 |
|---|---|
| 代码真实性 | desktop/ 约 4 万行 Go（含 ~7 千行测试）+ src/ui 3.2 万行 React/TS，**零 TODO/stub/mock**——问题从来不是"没写"，是"没跑过" |
| 端到端证据 | `%APPDATA%\AgyCaptainDesktop\state.json` 证明 2026-11-27 真实跑通过一次完整船长→船员闭环（真实 acpSessionId/token 用量/任务板 TSK-5 完成/船员报告归档） |
| 实战覆盖面 | **仅那一次**：official 引擎 + 单船员 + 调研任务。pi 自定义引擎、worktree 合并、审查门禁、多船员并发、远程 SSH **全部零实战**——"样子货"观感的真正来源 |
| 仓库卫生 | 单压缩提交无演化史；node_modules 已删；`src/core/` 不存在导致 `npm run build` 必然失败；scripts/ 半数服务已死架构；skills/ 5 个模板引用废弃词汇会误导船员 |

### 1.2 模块评级

| 模块 | 评级 | 备注 |
|---|---|---|
| internal/acp | 完整 | 完整 NDJSON JSON-RPC stdio 客户端，但协议面是 antigravity 私有扩展 |
| internal/piagent | 完整未实战 | **关键资产**：证明了"子进程 RPC → ACPClient 接口"的第二引擎适配范式 |
| internal/server（acp_manager/rpc/mcp_http/ws） | 完整 | **精华所在**：~1.5 万行引擎中立编排主干，64 RPC 方法、wake buffer 防抖、冬眠回收、原子回滚 dispatch、HMAC 船员隔离 |
| internal/store / worktree | 完整未实战 | 真实原子持久化与 git worktree 引擎，worktrees 从未真实创建 |
| third_party/mygo | 完整外部资产 | 从 WhaleIsle-MyGo 复制的成熟库 |
| src/ui | 完整 | 引擎耦合集中于模型目录与设置页，易剥离 |
| src/server + scripts 半数 + skills/ | **死代码/有害** | 建议删除或重写 |

### 1.3 antigravity 耦合的关键洞察

耦合最深的不是进程启动（那是皮），而是 **`_meta.antigravity.systemPrompt.append` 私有扩展**——整个船长/船员编排依赖它注入系统提示词，标准 ACP 无此能力。 piagent 已示范替代路径（agent 原生 flag 或首轮注入）。其余耦合点（gemini 族模型映射、session/resume、tier、auth）均需按目标引擎降级或能力化。

---

## 二、dsh 生态架构调研结论

### 2.1 生态版图与可复用性

| 资产 | 角色 | 复用评级 |
|---|---|---|
| `dsh/dsh-acp`（v0.4.9） | Cordis 插件：Claude/Codex/Antigravity/Devin 经 ACP 接入 DSH——多实例账号、子代理委派、durable task receipts、MCP 注入、Agent Teams 集成 | **极高**——作为 pin 进产品的插件直接搭载 |
| `Deepseek-Harness-Desktop/vendor/deepseek-harness` | **上游 DSH 本体**：durable session、compaction、permissions、subagent 服务、Agent Teams、MCP、gateway——全插件 Cordis harness | **极高**——编排地基 |
| `WhaleIsle-MyGo/internal/harness` + `internal/dsh` | Go 原生壳监督 DSH Host 子进程 + JSON-RPC/mux/$events  typed client | **极高**——桌面层直接复用 |
| `Captain-Go`（旧项目） | Capy 协议逆向的编排模型：jam/captain/crew/wake/report 语义 | 语义高、实现低——**移植概念不移植引擎** |
| `dsh-antigravity` | 最小插件示例，已被 dsh-acp 取代 | 低（教学参考） |

### 2.2 关键架构事实

1. **dsh-subagent 服务就是 captain/crew 的接缝**：named provider 注册、`startActivation({provider,label,prompt,parent,delivery})`、容量/深度策略、slash 路径命名树、`sendMessage` 父子通信、`subagent/start|end` 事件——编排原语全部现成
2. **dsh-acp 已是一个工作的小型编排器**：委派外部 agent、持久化收据、重启恢复、完工回递、MCP 注入让子代理反向协调——证明宿主承载得住 captain/crew
3. **LLM adapter 与 subagent provider 是两个不同能力**——captain 脑用原生 DSH agent（DeepSeek/llm-pi-ai 路由），crew 用 `configured-acp` 委派路径，不要混用
4. **宿主+插件必须版本 pin 在一起升级**（host-contract.js 的存在原因）

---

## 三、架构裁定：两条路径与一个推荐

### 路径 A：保留 agy-captain，换引擎
再写一个 ACPClient 适配器直接 spawn 各 agent ACP 进程，保留 Go 编排主干。
- 优点：保留 1.5 万行编排精华；单 Go 二进制自包含
- 致命伤：**与 DSH 已有能力全面重复**（compaction、permissions、durable session、task board 全部手写简化版），每写一个特性都在重造上游轮子，且永远追不上

### 路径 B：重构地基到 DSH Host（**推荐，且符合"基于 dsh"的指令**）
```
captain.exe（Go + MyGo 原生壳，自 WhaleIsle-MyGo harness/dsh 管线）
  └── 子进程：vendored node + DSH Host（web --no-open profile）
        ├── dsh-captain 插件（新写：captain/crew 领域语义）
        ├── dsh-acp-agents 插件（外部 crew 执行桥）
        ├── subagent 服务（编排骨架）
        └── Agent Teams（共享任务板）
```

**agy-captain 资产的处置**：
- **移植语义**：wake buffer 防抖唤醒船长、批量合并 wake prompt、原子回滚 dispatch、冬眠回收、`[SILENT]` 内务协议、confirm 审批管线、crew HMAC 隔离——这些设计决策是该项目最深的积累，全部搬进 dsh-captain
- **直接复用**：mygo 库（本就是 WhaleIsle 的）、React UI 可经 webview 层或重写为 MyGo 原生（决策点）、mcp-bridge-ext.mjs 注入范式
- **删除**：src/server 死代码、半数 scripts、过时 skills（按 dsh 工具面重写）
- **不移植**：手写 agent loop、简化版 compaction/permission、durable store——全部让位给 DSH 原生能力

---

## 四、实施里程碑（推荐序列）

1. **M1 宿主壳验证**：Go app 起内嵌 DSH Host，RPC/mux 列/建 session——复用 WhaleIsle-MyGo `internal/harness` + `internal/dsh`，零 Electron、app 自有 DSH_HOME
2. **M2 组合 captain profile**：pin 宿主 + LLM provider + subagent + Teams + dsh-acp-agents，先 `web --no-open` 后瘦身
3. **M3 dsh-captain 插件**：promote/demote、crew 增减、spawn/message/interrupt/report、charter/notes、任务分派——建在 ctx.subagents + Teams 上，移植 agy-captain 的 wake/dispatch/冬眠语义
4. **M4 外部 crew 后端**：Claude（claude-acp 现成）→ Codex（现成）→ Pi（需 ACP 兼容性验证里程碑）→ Antigravity/Devin 可选
5. **M5 原生 Captain UI**：captain 列表/crew 树/时间线/任务板/审批收件箱——MyGo 原生（或决策保留 React-webview）
6. **M6 迁移导入**（如需）：agy-captain state.json → 存档表示，不承诺活会话延续

## 五、首要风险

- **递归委派必须硬策略**：MCP 注入让子代理可再委派——深度/容量/权限继承规则先于功能开放
- **Pi 引擎未验证**：架构兼容但无现成 preset，列为验证里程碑而非发射假设
- **权限语义不可降级**：ACP 策略从宿主沙盒映射，禁止 blanket auto-approve（旧 antigravity 适配器的原型病）
- **版本 pin 纪律**：host-contract 存在即证明宿主契约漂移是常态

---

*调研方法：双路并行实证审计（agy-captain 全模块评级 + dsh 生态架构追踪），全部结论有文件:行级证据支撑；未执行构建/测试（如需交付级验证应实跑 `go test ./internal/...` 与宿主组合冒烟）。*

---

## 六、用户决策锁定（2026-12-01）

1. **UI 路径：保持现状**——React-webview（src/ui 3.2 万行复用，MyGo webview2 后端承载）
2. **crew 后端：原生 dsh**——crew 全部用 DSH 宿主原生 agent（DeepSeek/llm-pi-ai 路由），不依赖外部 ACP coding agent 为首发路径；dsh-acp 降级为后续可选扩展
3. **去除反重力**——antigravity 不作为后端（连可选也不保留）；internal/acp 的 antigravity 私有协议面整体废弃

### 决策对架构的简化

- crew 原生 dsh 意味着 M4（外部 crew 后端）不再是发射阻塞项——首发零外部进程依赖，真正自包含
- 去除反重力意味着 `_meta.antigravity.systemPrompt.append` 依赖链整体消解——船长系统提示词注入改走 DSH 原生 agent 的 instructions/system 面，无需私有扩展
- internal/acp、internal/piagent 双双失去存在意义——编排全部进 DSH Host 内的 dsh-captain 插件
