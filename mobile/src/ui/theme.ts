import { colorScheme, safeArea, token } from "nsh";

export type BadgeTone = "neutral" | "success" | "warning" | "danger" | "info";

/**
 * Whitehole Mobile 语义化设计令牌辅助入口。
 *
 * 所有表现层代码均应通过此处语义类或 `token()` 读写外观，
 * 避免直接散落硬编码十六进制色值。
 */
export const uiTokens = {
  screenBg: "flex-1 bg-background",
  cardSurface: "rounded-2xl border border-border bg-card p-4",
  subtleSurface: "rounded-xl border border-border bg-muted/40 p-3",
  divider: "h-px bg-border",
  heading: "text-xl font-semibold text-foreground",
  sectionTitle: "text-sm font-semibold text-foreground",
  body: "text-sm text-foreground",
  caption: "text-xs text-muted-foreground",
  monoCode: "font-mono text-foreground",
} as const;

export const badgeToneClasses: Record<
  BadgeTone,
  { container: string; text: string }
> = {
  neutral: {
    container: "bg-secondary border border-border",
    text: "text-secondary-foreground",
  },
  success: {
    container: "bg-emerald-500/15 border border-emerald-500/30",
    text: "text-emerald-600 dark:text-emerald-400",
  },
  warning: {
    container: "bg-amber-500/15 border border-amber-500/30",
    text: "text-amber-600 dark:text-amber-400",
  },
  danger: {
    container: "bg-destructive/15 border border-destructive/30",
    text: "text-destructive",
  },
  info: {
    container: "bg-primary/15 border border-primary/30",
    text: "text-primary",
  },
};

/** 读取当前系统外观模式（"light" | "dark"）。 */
export function currentColorScheme(): "light" | "dark" {
  return colorScheme() === "dark" ? "dark" : "light";
}

/** 获取响应式设计 token 颜色值（随主题和深浅色实时更新）。 */
export function getSemanticColors() {
  return {
    background: token("background"),
    foreground: token("foreground"),
    card: token("card"),
    border: token("border"),
    primary: token("primary"),
    primaryForeground: token("primary-foreground"),
    mutedForeground: token("muted-foreground"),
    destructive: token("destructive"),
  };
}

/** 构造安全区样式对象，适配刘海屏、底部手势条与桌面窗口。 */
export function safeAreaContainerStyle() {
  const insets = safeArea();
  return {
    paddingTop: insets.top,
    paddingRight: insets.right,
    paddingBottom: insets.bottom,
    paddingLeft: insets.left,
  };
}
