import { Image, Scroll, Text, View, effect, type JSX, type StyleProp, type ViewStyle } from "nsh";
import { Button, Dialog, Input, Switch } from "nsh/base";
import { parseCaptainAvatarSpec, type AvatarIconKey } from "../../../src/shared/protocol";
import { avatarCache, ensureAvatarDataUrl } from "../store/captainStore";
import { badgeToneClasses, type BadgeTone, uiTokens } from "./theme";

export type ButtonVariant = "primary" | "secondary" | "outline" | "destructive" | "ghost";

const BUTTON_VARIANT_CLASS: Record<ButtonVariant, { box: string; label: string }> = {
  primary: {
    box: "bg-primary active:opacity-85",
    label: "text-primary-foreground font-semibold",
  },
  secondary: {
    box: "bg-secondary border border-border active:opacity-80",
    label: "text-secondary-foreground font-medium",
  },
  outline: {
    box: "bg-card border border-border active:bg-muted/60",
    label: "text-foreground font-medium",
  },
  destructive: {
    box: "bg-destructive/15 border border-destructive/35 active:opacity-80",
    label: "text-destructive font-semibold",
  },
  ghost: {
    box: "bg-transparent active:bg-muted/50",
    label: "text-muted-foreground font-medium",
  },
};

export interface AppButtonProps {
  label: string;
  onPress?: () => void;
  variant?: ButtonVariant;
  disabled?: boolean;
  busy?: boolean;
  compact?: boolean;
  fullWidth?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
}

export function AppButton(props: AppButtonProps) {
  const palette = () => BUTTON_VARIANT_CLASS[props.variant ?? "primary"];
  const sizeClass = () =>
    props.compact ? "min-h-9 px-3 py-1.5 rounded-lg" : "min-h-11 px-4 py-2.5 rounded-xl";
  const widthClass = () => (props.fullWidth ? "w-full" : "");
  const disabledClass = () => (props.disabled ? "opacity-50" : "");

  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      disabled={props.disabled || props.busy}
      busy={props.busy}
      hitSlop={4}
      onPress={props.onPress}
      class={`items-center justify-center flex-row ${sizeClass()} ${widthClass()} ${palette().box} ${disabledClass()} ${props.class ?? ""}`}
    >
      <Text class={`text-sm ${palette().label}`}>
        {props.busy ? `${props.label}…` : props.label}
      </Text>
    </Button>
  );
}

export interface SurfaceCardProps {
  children?: JSX.Element;
  class?: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export function SurfaceCard(props: SurfaceCardProps) {
  return (
    <View
      testID={props.testID}
      style={props.style}
      class={`${uiTokens.cardSurface} ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

export interface StatusPillProps {
  label: string;
  tone?: BadgeTone;
  testID?: string;
}

export function StatusPill(props: StatusPillProps) {
  const classes = () => badgeToneClasses[props.tone ?? "neutral"];
  return (
    <View
      testID={props.testID}
      class={`px-2.5 py-1 rounded-full self-start ${classes().container}`}
    >
      <Text class={`text-xs font-medium ${classes().text}`}>{props.label}</Text>
    </View>
  );
}

export interface SectionHeaderProps {
  title: string;
  subtitle?: string;
  right?: JSX.Element;
}

export function SectionHeader(props: SectionHeaderProps) {
  return (
    <View class="flex-row items-center justify-between gap-2">
      <View class="flex-1 gap-0.5">
        <Text class={uiTokens.sectionTitle}>{props.title}</Text>
        <If when={props.subtitle}>
          {(sub) => <Text class={uiTokens.caption}>{sub()}</Text>}
        </If>
      </View>
      <If when={props.right}>{(node) => node()}</If>
    </View>
  );
}

export interface TextFieldProps {
  label?: string;
  value: string;
  placeholder?: string;
  multiline?: boolean;
  masked?: boolean;
  onChange: (next: string) => void;
  onSubmit?: () => void;
  testID?: string;
  accessibilityLabel?: string;
  hint?: string;
}

export function TextField(props: TextFieldProps) {
  return (
    <View class="gap-1.5">
      <If when={props.label}>
        {(lbl) => <Text class="text-xs font-medium text-muted-foreground">{lbl()}</Text>}
      </If>
      <Input
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel ?? props.label ?? props.placeholder ?? "输入框"}
        value={props.value}
        placeholder={props.placeholder}
        multiline={props.multiline}
        masked={props.masked}
        autoCapitalize="none"
        autoCorrect={false}
        onChange={(e) => props.onChange(e.value)}
        onSubmit={props.onSubmit}
        class={`w-full rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-foreground focus-within:border-ring ${props.multiline ? "min-h-24" : "min-h-11"}`}
      />
      <If when={props.hint}>
        {(h) => <Text class={uiTokens.caption}>{h()}</Text>}
      </If>
    </View>
  );
}

export interface NoticeBannerProps {
  title?: string;
  message: string;
  tone?: BadgeTone;
  actionLabel?: string;
  onAction?: () => void;
  testID?: string;
}

export function NoticeBanner(props: NoticeBannerProps) {
  const classes = () => badgeToneClasses[props.tone ?? "info"];
  return (
    <View testID={props.testID} class={`rounded-xl p-3 gap-1.5 ${classes().container}`}>
      <If when={props.title}>
        {(t) => <Text class={`text-xs font-semibold ${classes().text}`}>{t()}</Text>}
      </If>
      <Text class={`text-xs ${classes().text}`}>{props.message}</Text>
      <If when={props.actionLabel && props.onAction}>
        <View class="pt-1 flex-row">
          <AppButton
            label={props.actionLabel!}
            variant="secondary"
            compact
            onPress={props.onAction}
          />
        </View>
      </If>
    </View>
  );
}

export interface EmptyStateProps {
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  testID?: string;
}

export function EmptyState(props: EmptyStateProps) {
  return (
    <SurfaceCard testID={props.testID} class="items-center justify-center py-8 px-5 gap-3">
      <Text class="text-base font-semibold text-foreground text-center">{props.title}</Text>
      <Text class="text-xs text-muted-foreground text-center">{props.description}</Text>
      <If when={props.actionLabel && props.onAction}>
        <View class="pt-1">
          <AppButton
            label={props.actionLabel!}
            variant="primary"
            onPress={props.onAction}
            testID={props.testID ? `${props.testID}-action` : undefined}
          />
        </View>
      </If>
    </SurfaceCard>
  );
}

export interface ToggleRowProps {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  testID?: string;
}

export function ToggleRow(props: ToggleRowProps) {
  return (
    <View class="flex-row items-center justify-between gap-3 py-1.5">
      <View class="flex-1 gap-0.5">
        <Text class="text-sm font-medium text-foreground">{props.label}</Text>
        <If when={props.description}>
          {(d) => <Text class={uiTokens.caption}>{d()}</Text>}
        </If>
      </View>
      <Switch
        testID={props.testID}
        accessibilityLabel={props.label}
        checked={props.checked}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.checked)}
        trackClass="w-11 h-6 rounded-full p-0.5 bg-muted border border-border checked:bg-primary checked:border-primary"
        thumbClass="w-5 h-5 rounded-full bg-card checked:translate-x-5"
      />
    </View>
  );
}

export interface SegmentOption<K extends string = string> {
  key: K;
  label: string;
  testID?: string;
}

export interface SegmentTabsProps<K extends string = string> {
  options: readonly SegmentOption<K>[];
  value: K;
  onChange: (key: K) => void;
}

export function SegmentTabs<K extends string>(props: SegmentTabsProps<K>) {
  return (
    <View class="flex-row gap-1.5 rounded-xl bg-muted/60 border border-border p-1">
      <Each of={props.options} key={(o) => o.key}>
        {(item) => {
          const active = () => props.value === item().key;
          return (
            <Button
              testID={item().testID ?? `seg-${item().key}`}
              accessibilityLabel={item().label}
              selected={active()}
              onPress={() => props.onChange(item().key)}
              class={`flex-1 items-center justify-center rounded-lg py-1.5 px-2 ${
                active() ? "bg-card border border-border" : "bg-transparent active:bg-muted"
              }`}
            >
              <Text
                class={`text-xs font-medium ${
                  active() ? "text-foreground" : "text-muted-foreground"
                }`}
              >
                {item().label}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

export interface ModalSheetProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children?: JSX.Element;
  footer?: JSX.Element;
  testID?: string;
}

export function ModalSheet(props: ModalSheetProps) {
  return (
    <Dialog
      testID={props.testID}
      open={props.open}
      presentation="pageSheet"
      grabber
      onOpenChange={(e) => {
        if (!e.open) {
          props.onClose();
        }
      }}
      backdropClass="flex-1 bg-foreground/35 items-center justify-center p-4"
      class="w-full max-w-lg max-h-5/6 rounded-2xl border border-border bg-card overflow-hidden"
    >
      <View class="px-4 py-3 flex-row items-center justify-between border-b border-border gap-2">
        <Text class="text-base font-semibold text-foreground flex-1">{props.title}</Text>
        <AppButton label="关闭" variant="ghost" compact onPress={props.onClose} />
      </View>
      <Scroll style={{ maxHeight: 460 }} contentClass="p-4 gap-3">
        {props.children}
      </Scroll>
      <If when={props.footer}>
        {(node) => (
          <View class="px-4 py-3 border-t border-border bg-muted/30 flex-row gap-2 justify-end">
            {node()}
          </View>
        )}
      </If>
    </Dialog>
  );
}

export interface AvatarBadgeProps {
  name: string;
  avatar?: string;
  size?: "sm" | "md";
}

const PRESET_AVATAR_GLYPHS: Record<AvatarIconKey, string> = {
  helm: "☸",
  compass: "🧭",
  anchor: "⚓",
  orbit: "🪐",
  spark: "✦",
  beacon: "🗼",
  radar: "📡",
  shield: "🛡",
  terminal: ">_",
  cpu: "⚙",
  rocket: "🚀",
  bolt: "⚡",
  branch: "🌿",
  layers: "📚",
  cube: "🧊",
  telescope: "🔭",
};

export function AvatarBadge(props: AvatarBadgeProps) {
  const spec = () => props.avatar?.trim() ?? "";
  effect(() => {
    const current = spec();
    if (current.startsWith("captain-avatar://")) {
      void ensureAvatarDataUrl(current);
    }
  });
  const sizeClass = () => (props.size === "sm" ? "w-8 h-8" : "w-10 h-10");
  const textClass = () => (props.size === "sm" ? "text-xs" : "text-sm");
  const resolvedUrl = () => {
    const current = spec();
    return current.startsWith("captain-avatar://") ? avatarCache()[current] : undefined;
  };
  const badgeGlyph = () => {
    const current = spec();
    if (current.startsWith("captain-avatar://")) {
      return (props.name.trim()[0] || "C").toUpperCase();
    }
    const parsed = parseCaptainAvatarSpec(current);
    if (parsed.kind === "preset") {
      return PRESET_AVATAR_GLYPHS[parsed.id] ?? "☸";
    }
    if (parsed.kind === "emoji") {
      if (/^[a-zA-Z0-9_-]+$/.test(parsed.emoji)) {
        return (props.name.trim()[0] || "C").toUpperCase();
      }
      return parsed.emoji;
    }
    if (parsed.kind === "initial") {
      const base = (parsed.text || props.name).trim();
      return (base.slice(0, 2) || "C").toUpperCase();
    }
    return (props.name.trim()[0] || "C").toUpperCase();
  };

  return (
    <View
      class={`${sizeClass()} rounded-full bg-primary/15 border border-primary/30 items-center justify-center overflow-hidden`}
    >
      <If
        when={resolvedUrl()}
        else={
          <Text class={`${textClass()} font-semibold text-primary`}>
            {badgeGlyph()}
          </Text>
        }
      >
        {(url) => <Image src={url()} class={sizeClass()} />}
      </If>
    </View>
  );
}
