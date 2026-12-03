import {
  Text,
  UrlScheme,
  View,
  appInfo,
  cleanup,
  effect,
  host,
  lifecycle,
  mount,
  network,
  signal,
  wakeCount,
} from "nsh";
import { createNavStack, NavPage, NavStack } from "nsh/base";
import { Window } from "nsh/desktop";
import { BackHandler, isAvailable as mobileFeaturesAvailable } from "nsh/mobile";
import { initPushAndNotifications } from "./src/platform/push";
import { AsksScreen } from "./src/screens/AsksScreen";
import { ChatScreen } from "./src/screens/ChatScreen";
import { CodeScreen } from "./src/screens/CodeScreen";
import { FleetScreen } from "./src/screens/FleetScreen";
import { HostsScreen } from "./src/screens/HostsScreen";
import { PairScreen } from "./src/screens/PairScreen";
import { SettingsScreen } from "./src/screens/SettingsScreen";
import { TasksScreen } from "./src/screens/TasksScreen";
import {
  applyMobileAppearance,
  getActiveHost,
  getCaptainsList,
  getJamsList,
  getLiveAsksList,
  handleAppForegroundOrNetworkResume,
  hydrateMockSessionForTest,
  initVault,
  localAppearance,
  previewPairingUri,
  resetPairingFlow,
  selectedJamId,
  snapshot,
} from "./src/store/captainStore";
import { AppButton } from "./src/ui/components";
import { safeAreaContainerStyle, uiTokens } from "./src/ui/theme";

type MobileRoute = "hosts" | "pair" | "workspace" | `chat:${string}`;
type WorkspaceTab = "fleet" | "asks" | "tasks" | "code" | "settings";

const WORKSPACE_TABS: readonly { key: WorkspaceTab; label: string; title: string; testID: string }[] = [
  { key: "fleet", label: "舰队", title: "Captain 舰队", testID: "tab-fleet" },
  { key: "asks", label: "确认", title: "待办确认", testID: "tab-asks" },
  { key: "tasks", label: "任务", title: "任务看板", testID: "tab-tasks" },
  { key: "code", label: "代码", title: "代码与知识库", testID: "tab-code" },
  { key: "settings", label: "设置", title: "设置与模型", testID: "tab-settings" },
];

function MobileHeader(props: {
  title: string;
  subtitle?: string;
  canGoBack: boolean;
  onBack: () => void;
}) {
  return (
    <View class="h-12 px-4 flex-row items-center justify-between border-b border-border bg-card">
      <View class="w-16 flex-row items-center justify-start">
        <If when={props.canGoBack}>
          <AppButton label="返回" variant="ghost" compact onPress={props.onBack} testID="btn-nav-back" />
        </If>
      </View>
      <View class="flex-1 items-center justify-center px-2">
        <Text class="text-sm font-semibold text-foreground" style={{ numberOfLines: 1 }}>
          {props.title}
        </Text>
        <If when={props.subtitle}>
          {(sub) => (
            <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
              {sub()}
            </Text>
          )}
        </If>
      </View>
      <View class="w-16" />
    </View>
  );
}

function WorkspaceBottomBar(props: {
  activeTab: WorkspaceTab;
  onSelect: (tab: WorkspaceTab) => void;
}) {
  const liveAskCount = () => getLiveAsksList().length;
  const captainCount = () => getCaptainsList().length;

  const badgeText = (tab: WorkspaceTab) => {
    if (tab === "asks" && liveAskCount() > 0) return ` (${liveAskCount()})`;
    if (tab === "fleet" && captainCount() > 0) return ` (${captainCount()})`;
    return "";
  };

  return (
    <View
      testID="workspace-tab-bar"
      class="flex-row items-center justify-between px-2 py-2 border-t border-border bg-card gap-1"
    >
      {WORKSPACE_TABS.map((tab) => {
        const selected = () => props.activeTab === tab.key;
        return (
          <View class="flex-1">
            <AppButton
              testID={tab.testID}
              label={`${tab.label}${badgeText(tab.key)}`}
              variant={selected() ? "primary" : "ghost"}
              compact
              fullWidth
              onPress={() => props.onSelect(tab.key)}
            />
          </View>
        );
      })}
    </View>
  );
}

function App() {
  const devParams = appInfo().development
    ? (host.params as Record<string, unknown> | null | undefined)
    : null;
  const mockSession = devParams?.__mockSession as
    | (Omit<Parameters<typeof hydrateMockSessionForTest>[0], "rpcHandler"> & {
        initialTab?: WorkspaceTab;
        initialRoute?: MobileRoute;
      })
    | undefined;

  if (mockSession) {
    hydrateMockSessionForTest({
      host: mockSession.host,
      snapshot: mockSession.snapshot,
      eventsByJam: mockSession.eventsByJam,
      remoteStatus: mockSession.remoteStatus,
      rpcHandler: (method, params) => host.call("rpc", { method, params }) as Promise<any>,
    });
    const pref = mockSession.snapshot.settings?.themePreference;
    if (pref) {
      applyMobileAppearance(pref);
    }
  }

  const activeTab = signal<WorkspaceTab>(mockSession?.initialTab ?? "fleet");
  const initialRoutes: MobileRoute[] = mockSession
    ? mockSession.initialRoute && mockSession.initialRoute !== "hosts"
      ? ["hosts", "workspace", mockSession.initialRoute]
      : ["hosts", "workspace"]
    : ["hosts"];
  const nav = createNavStack<MobileRoute>(initialRoutes);

  const openPairScreen = (incomingUri?: string) => {
    if (incomingUri && incomingUri.trim().startsWith("agycap://")) {
      previewPairingUri(incomingUri);
    } else {
      resetPairingFlow();
    }
    const routes = nav.routes();
    if (routes[routes.length - 1] !== "pair") {
      nav.push("pair");
    }
  };

  const openWorkspace = (tab: WorkspaceTab = "fleet") => {
    activeTab.set(tab);
    nav.setRoutes(["hosts", "workspace"]);
  };

  const openChat = (jamId: string) => {
    selectedJamId.set(jamId);
    const nextRoute: MobileRoute = `chat:${jamId}`;
    const current = nav.routes();
    const last = current[current.length - 1];
    if (typeof last === "string" && last.startsWith("chat:")) {
      nav.setRoutes([...current.slice(0, -1), nextRoute]);
    } else {
      nav.push(nextRoute);
    }
  };

  if (!mockSession) {
    void initVault().then(() => {
      applyMobileAppearance(snapshot()?.settings?.themePreference ?? localAppearance());
      const initialUrl = UrlScheme.url();
      if (initialUrl && initialUrl.startsWith("agycap://pair")) {
        openPairScreen(initialUrl);
      }
    });

    const stopPush = initPushAndNotifications({
      onOpenAsks: () => openWorkspace("asks"),
      onWakeReconnect: () => handleAppForegroundOrNetworkResume(),
    });
    cleanup(stopPush);
  }

  let prevLifecycle = lifecycle();
  let prevWakeCount = wakeCount();
  let prevOnline = network().online;
  effect(() => {
    const lc = lifecycle();
    const wk = wakeCount();
    const online = network().online;
    const resumed =
      (lc === "active" && prevLifecycle !== "active") ||
      wk > prevWakeCount ||
      (online && !prevOnline);
    prevLifecycle = lc;
    prevWakeCount = wk;
    prevOnline = online;
    if (resumed) {
      handleAppForegroundOrNetworkResume();
    }
  });

  if (mobileFeaturesAvailable) {
    const stopBack = BackHandler.on("press", () => {
      const current = nav.routes();
      const top = current[current.length - 1];
      if (typeof top === "string" && (top.startsWith("chat:") || top === "pair")) {
        nav.pop();
        return true;
      }
      if (top === "workspace" && activeTab() !== "fleet") {
        activeTab.set("fleet");
        return true;
      }
      return false;
    });
    cleanup(stopBack);
  }

  const stopUrlWatch = UrlScheme.on("open", (ev) => {
    if (ev.url && ev.url.startsWith("agycap://pair")) {
      openPairScreen(ev.url);
    }
  });
  cleanup(stopUrlWatch);

  const routeTitle = (route: MobileRoute): string => {
    if (route === "hosts") return "Whitehole 电脑主机";
    if (route === "pair") return "扫码配对设备";
    if (route === "workspace") {
      const found = WORKSPACE_TABS.find((t) => t.key === activeTab());
      return found?.title ?? "Captain 工作台";
    }
    if (route.startsWith("chat:")) {
      const jamId = route.slice("chat:".length);
      const jam = getJamsList().find((j) => j.id === jamId);
      const cap = getCaptainsList().find((c) => c.jamId === jamId);
      return cap?.alias || jam?.title || "实时对话";
    }
    return "Whitehole";
  };

  const routeSubtitle = (route: MobileRoute): string | undefined => {
    if (route === "workspace") {
      return getActiveHost()?.hostName || undefined;
    }
    if (route.startsWith("chat:")) {
      const jamId = route.slice("chat:".length);
      const jam = getJamsList().find((j) => j.id === jamId);
      return jam?.workspacePath || undefined;
    }
    return undefined;
  };

  return (
    <View class={uiTokens.screenBg} style={safeAreaContainerStyle()}>
      <NavStack state={nav} style={{ flex: 1 }}>
        {(route, index) => (
          <NavPage
            title={routeTitle(route)}
            header={
              <MobileHeader
                title={routeTitle(route)}
                subtitle={routeSubtitle(route)}
                canGoBack={index() > 0}
                onBack={() => nav.pop()}
              />
            }
          >
            {route === "hosts" ? (
              <HostsScreen
                onOpenPair={() => openPairScreen()}
                onOpenFleet={() => openWorkspace("fleet")}
              />
            ) : route === "pair" ? (
              <PairScreen
                onPairedAndConnect={() => openWorkspace("fleet")}
                onBack={() => nav.pop()}
              />
            ) : route.startsWith("chat:") ? (
              <ChatScreen
                jamId={route.slice("chat:".length)}
                onSelectJam={(nextJamId) => openChat(nextJamId)}
                onBack={() => nav.pop()}
              />
            ) : (
              <View testID="workspace-shell" style={{ flex: 1 }}>
                <View style={{ flex: 1 }}>
                  <If when={activeTab() === "fleet"}>
                    <FleetScreen
                      onOpenChat={(jamId) => openChat(jamId)}
                      onOpenAsks={() => activeTab.set("asks")}
                      onSwitchHost={() => nav.popToRoot()}
                    />
                  </If>
                  <If when={activeTab() === "asks"}>
                    <AsksScreen onOpenChat={(jamId) => openChat(jamId)} />
                  </If>
                  <If when={activeTab() === "tasks"}>
                    <TasksScreen />
                  </If>
                  <If when={activeTab() === "code"}>
                    <CodeScreen />
                  </If>
                  <If when={activeTab() === "settings"}>
                    <SettingsScreen onSwitchHost={() => nav.popToRoot()} />
                  </If>
                </View>
                <WorkspaceBottomBar
                  activeTab={activeTab()}
                  onSelect={(tab) => activeTab.set(tab)}
                />
              </View>
            )}
          </NavPage>
        )}
      </NavStack>
    </View>
  );
}

mount(() => (
  <Window id="main">
    <App />
  </Window>
));
