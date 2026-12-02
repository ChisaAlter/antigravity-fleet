# RPC 桥映射：旧 64 方法 → 新宿主架构

> M5 前置 · 分类裁定每个旧方法的去向。UI 桥在 Go 层做适配，前端改动最小化。

## 分类

### A. 映射到 dsh-captain 插件 RPC（宿主内新建）
- captain.create/update/delete/resetContext/updateConfig
- crew.dispatch/archive/delete/unarchive/releasePerson
- session.promoteToCaptain
- task.create/list/update/delete/comment（→ Agent Teams + captain 投影）
- ask.respond/dismiss（→ 宿主 interaction + captain 收件箱语义）
- drive.list/read/write（→ captain 共享卷服务）

### B. 映射到 Host 原生 RPC（上游现成）
- session.create/delete/archive/unarchive/update（→ session controller API）
- chat.send/stop/events/markRead（→ session 控制 + $events 流）
- chat.compact（→ 宿主 compaction）
- chat.setConfig/setWorkspace（→ session config API）
- skills.list/read（→ 宿主 skill 面）
- settings.update（→ 宿主 settings）
- state.snapshot（→ 宿主查询聚合）
- models.*（→ 宿主 llm catalog——**重写为 per-engine 能力发现**）

### C. 留在 Go 壳（平台/桌面层，与编排无关）
- desktop.openExternal/openPath/pickFolder/readFilePreview/setTheme/showInFolder
- workspace.listFiles
- git.diff/info
- worktree.*（全部——Go 层 worktree 引擎实战资产，经桥暴露给宿主内 crew）

### D. 废弃（antigravity 专属，随决策 3 消亡）
- acp.logout
- runtime.probe/testRemoteSSH/status（重写为宿主健康面——部分进 B）
- runtime.clearInterruptedNotices（语义进宿主原生中断模型）

## 桥设计要点

1. Go 层 bridge.ts 对前端的协议面**保持现状**——前端零重写启动；桥内部把 A 类转发宿主 dsh-captain RPC、B 类转发 Host 原生 RPC、C 类本地服务
2. 事件流：旧 WS seq/sinceSeq 重同步语义 → mux $events + Go 层事件投影缓存（回放缓冲）
3. 第一批接通顺序：session.create/chat.send/chat.events（M5 冒烟）→ captain/crew（M3 后）→ task/drive
