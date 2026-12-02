---
name: genui
description: Choose the right visual or text output format (plain Markdown, OpenUI, Mermaid, HTML widget, or embedded HTML page) and write valid openui-lang syntax. Use when presenting KPIs, status checklists, comparison cards, forms, charts, diagrams, or interactive pages.
---

# 生成式 UI 与输出选型指南

## 1. 按场景选型（克制优先）

| 场景 | 选用格式 | 禁用反模式 |
|---|---|---|
| 日常问答、简短结论、单条派发/状态更新 | **纯文本 / Markdown** | 严禁为了形式感强行套 UI 卡片 |
| KPI 指标、状态清单、方案对比决策、动态表单、柱/线/饼图、结构化表格 | **OpenUI (` ```openui `)** | 不要用纯文本手绘 ASCII 柱状图或复杂对齐表格 |
| 架构图、时序图、状态机、ER 图、依赖图 | **Mermaid (` ```mermaid `)** | 不要用代码块拼字符画流程图 |
| 复杂交互控件、模拟器、定制可视化、长篇 HTML 报告 | **HTML 挂件 (` ```widget `) 或落盘页面 (`<agent-embed>`)** | 勿塞入外部 CDN 链接；勿超过内联预览上限（512 KiB） |

---

## 2. OpenUI 规范（` ```openui ` / `openuiChatLibrary`）

### 语法铁律
1. **首行定义根容器**：始终在首行写 `root = Card([...])`，以启用流式渐进渲染；每行一条 `id = Comp(posArg1, posArg2, ...)` 声明。
2. **严格位置参数**：参数顺序固定，**严禁冒号命名参数**（如 `direction: "row"` 会静默破坏解析）；尾部可选参数可省略，跳过中间可选参数传 `null`。
3. **零死变量**：除 `root` 外，每个声明的变量都必须被 `root` 或祖先组件引用，未引用变量会被静默丢弃。
4. **动作与状态绑定**：
   - `@ToAssistant(message, context?)`：向助手发送后续指令（可附隐藏 `context` 对象），建议用于方案决策与后续追问。
   - `@OpenUrl(url)`：跳转已验证的 `http(s)://` 链接（禁止编造 URL）。
   - `Action([@step1, @step2])`：按序执行多个动作；`$var` 支持双向绑定。
5. **表单规则**：`Form(name, buttons, fields?)` 第 2 个位置参数必须传 `Buttons(...)`；`FormControl` 只能放进 `Form`；表单外可点击选项用 `Buttons` + `@ToAssistant`，不要放裸 `OptionCards` / `Chips`。

### 常用组件位置签名（`openuiChatLibrary` 实测）

- **容器与文本**
  - `Card(children, sources?)`
  - `CardHeader(title?, subtitle?)`
  - `InlineHeader(heading, description?)`
  - `TextContent(text, size?)` (`"small" | "default" | "large" | "small-heavy" | "large-heavy"`)
  - `Callout(variant, title, description, visible?)` (`"info" | "warning" | "error" | "success" | "neutral"`)
  - `CodeBlock(language, codeString)` / `Separator(orientation?, decorative?)`
- **指标、清单与对比卡片**
  - `OverviewCardBlock(items, layout?, responsive?, action?, gap?)` + `OverviewCardItem(id?, top, bottom?)` + `MetricIndicatorInline(value, subtext?, trend?)`
  - `ContextCardBlock(items, layout?, responsive?, action?, gap?)` + `ContextCardItem(id?, title, body?, bgColor?, bgImageSrc?, bgImageAlt?)`
  - `SnippetCardBlock(items, layout?, responsive?, action?, gap?)` + `SnippetCardItem(id?, lhs, rhs?)`
  - `IconText(icon, iconVariant?, iconSize?, title, subtitle?, bold?, layout?)` + `Icon(name, category?)`（kebab-case Lucide 名，如 `"circle-check"`）
  - `TagBlock(tags, size?)` / `Tag(text, icon?, size?, variant?)` / `EntityList(rows?, size?, header?, footer?)`
  - `ListBlock(items, variant?, size?)` + `ListItem(title, subtitle?, image?, actionLabel?, action?)`
  - `FollowUpBlock(items)` + `FollowUpItem(text)`
  - `Steps(items)` + `StepsItem(title, details)` / `Tabs(items)` + `TabItem(value, trigger, content)`
- **表格与图表**
  - `Table(columns)` + `Col(label, data, type?)`（`data` 为该列值数组，`type`: `"string" | "number" | "action"`）
  - `BarChart(labels, series, variant?, xLabel?, yLabel?, height?)` / `LineChart(...)` / `AreaChart(...)` / `HorizontalBarChart(labels, series, variant?, xLabel?, yLabel?)` / `RadarChart(labels, series)` + `Series(category, values)`
  - `PieChart(labels, values, variant?, appearance?)`（`variant`: `"pie" | "donut"`）
- **表单与按钮**
  - `Form(name, buttons, fields?)` + `FormControl(label, input, hint?)`
  - `Input(name, placeholder?, type?, rules?, value?)` / `TextArea(name, placeholder?, rows?, rules?, value?)`
  - `Select(name, items, placeholder?, rules?, value?, size?)` + `SelectItem(value, label)`
  - `RadioGroup(name, items, defaultValue?, rules?, value?)` + `RadioItem(label, description, value)`
  - `CheckBoxGroup(name, items, rules?, value?)` + `CheckBoxItem(label, description, name, defaultChecked?)`
  - `SwitchGroup(name, items, variant?, value?)` + `SwitchItem(label?, description?, name, defaultChecked?)`
  - `Chips(name, type?, items?, rules?, defaultValue?)` + `ChipItem(value, label, icon?, disabled?)`
  - `Buttons(buttons, direction?)` + `Button(label, action?, variant?, type?, size?)`

### 最小可用示例

KPI + 图表 + 决策按钮：
````markdown
```openui
root = Card([hdr, kpis, chart, actions])
hdr = CardHeader("发布门禁检查", "全部检查已完成")
kpis = OverviewCardBlock([k1, k2], "grid", true)
k1 = OverviewCardItem("cov", IconText(Icon("circle-check"), "success", "sm", "单测通过"), MetricIndicatorInline("48/48", "0 失败"))
k2 = OverviewCardItem("lat", IconText(Icon("activity"), "info", "sm", "P95 延迟"), MetricIndicatorInline("112 ms", "-14 ms", {direction: "down", value: 11}))
chart = BarChart(["API", "Store", "UI"], [Series("耗时 ms", [42, 18, 52])], "grouped")
actions = Buttons([b1, b2], "row")
b1 = Button("确认合并", @ToAssistant("请合并当前变更"), "primary")
b2 = Button("仅看差异", @ToAssistant("列出关键文件 Diff"), "secondary")
```
````

动态参数表单：
````markdown
```openui
root = Card([hdr, frm])
hdr = CardHeader("环境部署参数", "提交后自动触发")
frm = Form("deploy", btns, [fEnv, fDry])
btns = Buttons([Button("提交执行", @ToAssistant("按表单参数执行部署"), "primary")], "row")
fEnv = FormControl("目标环境", Select("env", [SelectItem("staging", "预发"), SelectItem("prod", "生产")], "选择环境", {required: true}))
fDry = FormControl("演练模式", SwitchGroup("opts", [SwitchItem("仅预检不落地", "启用 dry-run", "dryRun", true)]))
```
````

---

## 3. Mermaid 规范（` ```mermaid `）

- 适用类型：`flowchart TD/LR`、`sequenceDiagram`、`stateDiagram-v2`、`erDiagram`、`classDiagram`、`gantt`。
- 节点标签含括号、冒号、斜杠或空格时一律加双引号：`gw["API Gateway (HTTP/2)"]`。

---

## 4. HTML 挂件与落盘页面

- **轻量交互挂件（`<= ~150` 行）**：直接用围栏 ```` ```widget ````（沙箱 `sandbox="allow-scripts"`）。
- **长篇报告 / 交互看板**：将自包含 `.html`（内联 CSS/JS，**零外部 CDN**，建议 `<= 512 KiB`）保存至工作区或船长 Drive `reports/`，在正文**独立成行**插入：
  `<agent-embed src="reports/report.html"></agent-embed>`
- **宿主主题变量**：容器会自动同步 `data-theme="dark"|"light"` 与以下 CSS 变量（建议配合 `var(--token, fallback)`）：
  - 表面与边框：`--background`、`--content`、`--card`、`--sidebar`、`--border`、`--card-border`
  - 文本与交互色：`--foreground`、`--muted-foreground`、`--primary`、`--primary-foreground`、`--secondary`、`--secondary-foreground`、`--accent`、`--link`
  - 状态与图表：`--success`、`--warning`、`--error`、`--chart-1` ~ `--chart-6`
