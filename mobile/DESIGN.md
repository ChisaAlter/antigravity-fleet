# Whitehole Mobile Design System (`mobile/DESIGN.md`)

> 适用范围：`mobile/`（Native Shell `Mixed` 模式移动端应用：TSX 表现层 + `captain-mobile-native` Rust `nshm` 原生模块）。
> 目标平台：iOS（UIKit）/ Android（原生视图）/ Windows 桌面预览与 `nsh test` 无头测试。

## 1. 视觉定位与信息层级

Whitehole Mobile 作为桌面端 Captain / Crew 舰队的端到端加密远程控制伴侣，采用 **高对比、低噪点、强安全感** 的工程工作台美学：

1. **安全凭证前置**：已连接态顶栏始终显式呈现 E2EE Noise 锁标识、主机名称与心跳延迟，让用户明确当前会话受 `Noise_IK` 端到端加密保护。
2. **明确主从层次**：每个界面仅有一个主要操作（Primary Action），其余为中性次级操作或受控破坏性操作（Disconnect / Revoke）。
3. **语义色驱动（零裸十六进制色值）**：所有 UI 组件和屏幕禁止编写硬编码十六进制色值，一律消费 `nsh.json` 的 `"theme"` / `"tailwind"` 语义 Token 以及 `nsh` 的 `token()` 响应式访问器，随系统深浅色（`appearance: "system"`）自动切换。

## 2. 语义颜色 Token 映射

| 语义角色 | Tailwind 类名 | `token()` 键 | 用途 |
|---|---|---|---|
| 画布背景 | `bg-background` / `text-foreground` | `background` / `foreground` | 页面根背景与主正文文字 |
| 卡片表面 | `bg-card` / `text-card-foreground` | `card` / `card-foreground` | 电脑卡片、舰队成员卡片、配对扫码卡片 |
| 弱化层 | `bg-muted` / `text-muted-foreground` | `muted` / `muted-foreground` | 空态容器、次要标签、工作区路径说明 |
| 主强调 | `bg-primary` / `text-primary-foreground` | `primary` / `primary-foreground` | 扫码配对、连接主机、确认关键操作 |
| 次强调 | `bg-secondary` / `text-secondary-foreground` | `secondary` / `secondary-foreground` | 辅助操作（选择相册截图、取消、切换主机） |
| 状态与警示 | `bg-destructive` / `text-destructive` | `destructive` | 断开、吊销、已过期/认证失败提示 |
| 扩展状态色 | `text-emerald-600` / `bg-emerald-500/15`、`text-amber-600` / `bg-amber-500/15` | — | 在线/E2EE 已验证、等待审批/休眠重连 |
| 分割线与焦点 | `border-border` / `border-ring` | `border` / `ring` | 1pt 细线描边、聚焦环 |

## 3. 排版、间距与圆角标尺

- **字体阶梯**：
  - 页面主标题：`text-xl font-semibold text-foreground`（20pt，粗体）
  - 分区标题：`text-sm font-semibold text-foreground`（14pt）
  - 正文/名称：`text-sm font-medium text-foreground`（14pt）
  - 辅助说明/路径：`text-xs text-muted-foreground`（12pt）
  - 加密校验码 / ID：`font-mono tracking-widest`（SAS 6 位验证码使用 28pt 等宽字体，居中高亮）
- **间距标尺（4pt 网格）**：
  - 页面安全边距：`px-4 py-3`（16pt / 12pt）+ `safeArea` 安全区边距避让刘海与底部手势条
  - 卡片内边距：`p-4`（16pt）
  - 区块垂直间距：`gap-3`（12pt）或 `gap-4`（16pt）
- **圆角规范**：
  - 卡片容器：`rounded-2xl`（16pt）或 `rounded-xl`（12pt）
  - 按钮与输入框：`rounded-xl`（12pt）
  - 状态胶囊：`rounded-full`
- **触控热区**：所有可点击控件最小高度 ≥ 40pt，小图标按钮补充 `hitSlop={8}`。

## 4. 交互状态与动效清单（Motion Inventory）

1. **按压反馈（NSH 原生，不阻塞 JS）**：所有 `AppButton` 配置 `active:opacity-85` 与禁用态 `disabled:opacity-50`。
2. **输入焦点**：`TextField` 在 `focus-within:` 时边框从 `border-border` 切换至 `border-ring`。
3. **布局过渡**：页面内配对阶段切换（解析中 → 输入 URI → 6 位 SAS 等待确认 → 配对成功）使用结构化卡片替换，并在后续 M3 接入 `LayoutAnimation.configureNext(Presets.easeInEaseOut)` 与 `Haptics.selection()` / `Haptics.notification()` 触感反馈。
4. **键盘与安全区避让**：表单输入页包裹于 `<Scroll>`，顶部与底部按 `safeArea()` 动态内边距留白，兼容手机竖屏与桌面窄窗预览。
