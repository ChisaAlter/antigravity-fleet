# Replatform 进度检查点（跨会话恢复用）

> 最新更新：2026-12-01 M1 完成后。读这个文件恢复现场。

## 已完成

- **M1（已提交 da4bf5c 之后的新 commit）**：宿主监督层 + RPC/mux client + hostprobe 实证。
  - `desktop/internal/harness`（Supervisor/launch/auth/proc/restart）
  - `desktop/internal/dshrpc`（rpc/mux/events/session client）
  - `desktop/internal/paths`（runtime 解析：CAPTAIN_DSH_ROOT → app 同目录 runtime/ → dev fallback `C:/AI/Deepseek-Harness-Desktop/vendor/deepseek-harness` 只读零拷贝）
  - `desktop/cmd/hostprobe`（实证入口：boot host→session/list+create→mux $events→清理）
  - 上游坑：`session/list` 必须带 `_request: {}`
- **设计文档**：`docs/DSH-REPLATFORM-REVIEW.md`（决策锁定）、`docs/DSH-CAPTAIN-DESIGN.md`（插件架构+M3 验证题）、`docs/RPC-BRIDGE-MAP.md`（64 方法桥分类）
- **persona 移植稿**：`docs/personas/captain.md` + `crew.md`（反重力工具名已改 DSH 原生 bash/read/write/edit/apply_patch/glob/grep；crew 澄清改 blocked 上报制）

## 进行中（两子代理并行，本检查点写入时）

1. **Go 接线**（agent 42c62791）：harness 接入 `cmd/captain-desktop` 生命周期。已产出 `cmd/captain-desktop/dsh_host.go` + `internal/server/dsh_host.go`，构建过，冒烟验证中（`%TEMP%/agy-captain-m2-wire-smoke`）
2. **M3 骨架**（agent 33306e70）：`plugins/dsh-captain/` TS 插件包（src/index.ts 11KB，已 build 出 lib/，overlay/ 有挂载 patch）。验证中

## 待办（按优先级）

- M1b：repo 清理（src/server 死代码删除——npm build 修复、半数 scripts、过时 skills 模板）
- M2 收尾：captain profile 生产组合（DSH_HOME 用户态稳定路径、补丁层成品化、maxActiveSubagents/maxDepth 配置）
- M3 全语义：wake buffer 防抖聚合（delivery:'caller' 模式）、冬眠冷恢复、原子回滚 dispatch、confirm 审批接线、worktree 桥（Go 层服务经 RPC 暴露）
- M5：React UI 桥（按 RPC-BRIDGE-MAP 分类接线）
- 整合提交：两子代理完成后统一 commit（它们被指示不 commit）

## 关键技术事实（防重查）

- cordis patch 格式：`- insert: - id/name/config/disabled`，id 寻址后写胜；`!!js` 仅 config/disabled
- 插件铁律：service 包 default-export class XOR 函数插件 named-export（混用丢命名空间）；可选服务 ctx.get；注册走 ctx.effect；waterfall 必须 next()
- 上游默认 profile 已含 subagent/spawn-in-process/fork/tool-subagent/llm-pi-ai/deepseek-account——编排骨架现成
- DSH 原生工具名：bash/pwsh（shell）、read/write/edit/apply_patch/read_image（tool-fs）、glob/grep（tool-fs-search）
- whaleisle 挂载法：runtime/vendor/<pkg> junction 进 profile node_modules + --patch overlay.yml
- vendored 树全预构建（lib/ 在），DeepSeek-Harness-Desktop 只读
- llm 路由：llm-deepseek-account / llm-deepseek-api-key / llm-pi-ai 三选；用户已有 ~/.dsh 凭证面
- Node 要求 ^24.22.3 || >=26.13.1，本机 v24.22.3 可用
