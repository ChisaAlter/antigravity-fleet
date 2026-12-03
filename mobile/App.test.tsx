import { expect, open, test } from "nsh/test";
import type { PairedHostRecord } from "./src/transport/relayClient";
import type { EventRecord, RemoteStatus, StateSnapshot } from "./src/types/protocol";

function encodeBase64Url32(fillByte: number): string {
  const table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const bytes = new Uint8Array(32).fill(fillByte);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += table[(triple >> 18) & 0x3f];
    out += table[(triple >> 12) & 0x3f];
    if (i + 1 < bytes.length) out += table[(triple >> 6) & 0x3f];
    if (i + 2 < bytes.length) out += table[triple & 0x3f];
  }
  return out;
}

test("空主机空态引导、配对 URI 校验与合法链接解析预览", async () => {
  const app = await open("./App.tsx");

  await app.waitFor("id:empty-hosts-state");
  const initialTexts = app.texts();
  expect(initialTexts).toContain("还没有已绑定的电脑");
  expect(initialTexts).toContain("扫码绑定新电脑");

  await app.press("id:btn-open-pair");
  await app.waitFor("id:input-pair-uri");

  // 1. 非法协议应报错
  await app.type("id:input-pair-uri", "https://evil.example/pair");
  await app.press("id:btn-parse-uri");
  await app.waitFor("id:pair-error-banner");
  expect(app.texts().join("\n")).toContain("不支持的配对协议");

  // 2. 已过期链接应拒绝
  const hostPub = encodeBase64Url32(0x11);
  const psk = encodeBase64Url32(0x22);
  const expiredUri = `agycap://pair?v=1&r=wss%3A%2F%2Frelay.whitehole.bot%2Fws&h=h_old&p=${hostPub}&i=p_old&k=${psk}&e=1000&n=ExpiredPC`;
  await app.clear("id:input-pair-uri");
  await app.type("id:input-pair-uri", expiredUri);
  await app.press("id:btn-parse-uri");
  await app.waitFor("id:pair-error-banner");
  expect(app.texts().join("\n")).toContain("配对二维码已过期");

  // 3. 合法未过期配对链接应成功解析并展示预览卡片
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const validUri = `agycap://pair?v=1&r=wss%3A%2F%2Frelay.whitehole.bot%2Fws&h=h_demo_pc&p=${hostPub}&i=p_demo_01&k=${psk}&e=${futureExp}&n=MyMacStudio`;
  await app.clear("id:input-pair-uri");
  await app.type("id:input-pair-uri", validUri);
  await app.press("id:btn-parse-uri");
  await app.waitFor("id:pair-preview-card");

  const previewTexts = app.texts().join("\n");
  expect(previewTexts).toContain("MyMacStudio");
  expect(previewTexts).toContain("wss://relay.whitehole.bot/ws");
  expect(previewTexts).toContain("开始端到端配对");
});

test("已连接主机 5 Tab 全功能导航与 M3 核心视图渲染", async () => {
  const now = "2026-12-02T12:00:00Z";
  const hostRecord: PairedHostRecord = {
    hostId: "h_test_pc",
    hostName: "WhiteholeWorkstation",
    relayUrl: "wss://relay.whitehole.bot/ws",
    hostNoisePubB64: encodeBase64Url32(0x33),
    deviceId: "dev_mobile_01",
    deviceName: "测试手机",
    pairedAt: now,
    lastConnectedAt: now,
  };

  let askAnswered = false;

  const buildSnapshot = (): StateSnapshot => ({
    schemaVersion: 3,
    latestSeq: 12,
    captains: [
      {
        jamId: "cap_demo",
        alias: "旗舰主脑",
        avatar: "preset:helm",
        description: "统筹移动端与桌面端全栈联调",
        defaultWorkspacePath: "C:\\AI\\demo-repo",
        additionalDirs: [],
        driveDir: "C:\\AI\\demo-repo\\.drive",
        paused: false,
        crewIds: [],
        createdAt: now,
        updatedAt: now,
      },
    ],
    jams: [
      {
        id: "cap_demo",
        code: "CAP-01",
        role: "captain",
        captainId: "cap_demo",
        title: "旗舰主脑",
        titleSource: "manual",
        workspacePath: "C:\\AI\\demo-repo",
        additionalDirs: [],
        model: "gemini-2.5-pro",
        acpMode: "auto",
        availableCommands: [],
        configOptions: [],
        status: "idle",
        lastSummary: "等待移动端新指令",
        unread: false,
        createdAt: now,
        updatedAt: now,
      },
    ],
    cards: [],
    tasks: [
      {
        id: "task_1",
        code: "T-01",
        captainId: "cap_demo",
        title: "实现 E2EE 移动端 5-Tab 协同工作台",
        description: "覆盖流式对话、权限审批、任务看板、Worktree 与设置管理",
        status: "in_progress",
        priority: "high",
        assigneeHuman: false,
        blockedBy: [],
        comments: [],
        createdAt: now,
        updatedAt: now,
      },
    ],
    asks: [
      {
        id: "ask_1",
        jamId: "cap_demo",
        captainId: "cap_demo",
        kind: "permission",
        status: askAnswered ? "answered" : "live",
        title: "允许修改 src/app.ts 核心入口",
        description: "将版本号更新并启用移动端校验",
        command: "apply_patch src/app.ts",
        locations: [{ path: "src/app.ts", line: 12 }],
        diffPreview: {
          path: "src/app.ts",
          oldText: "export const version = 1;\n",
          newText: "export const version = 2;\n",
        },
        options: [],
        createdAt: now,
      },
    ],
    worktrees: [
      {
        id: "wt_1",
        jamId: "cap_demo",
        captainId: "cap_demo",
        repoRoot: "C:\\AI\\demo-repo",
        wtPath: "C:\\AI\\demo-repo\\.wt-mobile",
        branch: "feat/mobile-m3",
        baseBranch: "main",
        status: "active",
        reviewStatus: "passed",
        reviewSummary: "独立代码审查已通过",
        createdAt: now,
      },
    ],
    eventsByJam: {},
    eventsOmitted: true,
    settings: {
      themePreference: "system",
      defaultModel: "gemini-2.5-pro",
      defaultThoughtLevel: "medium",
      defaultMode: "auto",
      dispatchMode: "auto_async",
      autoWakeCaptain: true,
      maxConcurrentCrew: 3,
      autoCompactAt: 80,
      knownProjects: [
        {
          path: "C:\\AI\\demo-repo",
          name: "demo-repo",
          isGit: true,
          branch: "main",
        },
      ],
      customModels: [
        {
          id: "cm_1",
          name: "私有 Claude Relay",
          protocol: "anthropic",
          baseUrl: "https://llm.internal.example",
          apiKey: "",
          hasApiKey: true,
          apiKeyHint: "sk-***9999",
          modelId: "claude-sonnet-4",
          enabled: true,
        },
      ],
    },
    runtimeStatus: {
      acpReady: true,
      acpVersion: "2.4.0",
      pstackDetected: true,
      pstackSkillCount: 1,
    },
    models: [
      {
        id: "gemini-2.5-pro",
        displayName: "Gemini 2.5 Pro",
        group: "Google",
        supportsThinking: true,
      },
    ],
    recentWorkspaces: [
      {
        path: "C:\\AI\\demo-repo",
        name: "demo-repo",
        isGit: true,
        branch: "main",
      },
    ],
  });

  const initialEvents: EventRecord[] = [
    {
      seq: 1,
      jamId: "cap_demo",
      ts: now,
      type: "message",
      payload: {
        actor: { type: "user" },
        text: "请帮我检查移动端 M3 架构。",
      },
    },
    {
      seq: 2,
      jamId: "cap_demo",
      ts: now,
      type: "assistant",
      payload: {
        actor: { type: "agent", jamId: "cap_demo" },
        blocks: [{ type: "text", text: "### 检查完毕\n\n端到端 **Noise_IK** 信道一切正常。" }],
        stopReason: "end_turn",
      },
    },
  ];

  const mockRemoteStatus: RemoteStatus = {
    enabled: true,
    relayUrl: "wss://relay.whitehole.bot/ws",
    hostId: "h_test_pc",
    hostName: "WhiteholeWorkstation",
    hostNoisePubB64: hostRecord.hostNoisePubB64,
    closeToTray: true,
    keepAwakeWhileActive: true,
    relayState: "connected",
    activeConnections: 1,
    onlineDeviceIds: ["dev_mobile_01"],
    devices: [
      {
        deviceId: "dev_mobile_01",
        deviceName: "测试手机",
        platform: "ios",
        noisePubB64: encodeBase64Url32(0x44),
        pairedAt: now,
        lastSeenAt: now,
      },
    ],
  };

  const rpcCalls: string[] = [];
  const previewedPaths: string[] = [];

  const app = await open("./App.tsx", {
    host: {
      params: {
        __mockSession: {
          host: hostRecord,
          snapshot: buildSnapshot(),
          eventsByJam: { cap_demo: initialEvents },
        },
      },
      handlers: {
        rpc: (raw: unknown) => {
          const req = (raw ?? {}) as { method: string; params?: Record<string, unknown> };
          rpcCalls.push(req.method);
          switch (req.method) {
            case "state.snapshot":
              return buildSnapshot();
            case "chat.events":
              return { jamId: "cap_demo", events: initialEvents, hasMore: false };
            case "chat.markRead":
              return { jam: buildSnapshot().jams[0] };
            case "chat.queue.list":
              return { jamId: "cap_demo", items: [] };
            case "ask.respond": {
              askAnswered = true;
              return {
                ask: { ...buildSnapshot().asks[0], status: "answered", resolvedAt: now },
              };
            }
            case "workspace.listFiles":
              return {
                root: "C:\\AI\\demo-repo",
                files: [
                  { path: "src/app.ts", name: "app.ts", isDir: false, size: 512 },
                ],
              };
            case "desktop.readFilePreview": {
              const targetPath = String(req.params?.path ?? "");
              previewedPaths.push(targetPath);
              return {
                path: targetPath,
                name: "app.ts",
                size: 512,
                isImage: false,
                text: "export const version = 2;\n",
              };
            }
            case "drive.list":
              return {
                captainId: "cap_demo",
                files: [
                  { path: "notes/m3.md", category: "notes", size: 128, isDir: false, updatedAt: now },
                ],
              };
            case "skills.list":
              return {
                skills: [
                  {
                    name: "noise-e2ee",
                    description: "Noise 端到端加密协议规范",
                    path: "skills/noise-e2ee/SKILL.md",
                    source: "drive",
                    category: "workflow",
                    readOnly: true,
                  },
                ],
                pstack: { detected: true, skillCount: 1 },
              };
            case "remote.listDevices":
              return {
                devices: mockRemoteStatus.devices,
                onlineDeviceIds: mockRemoteStatus.onlineDeviceIds,
              };
            default:
              return {};
          }
        },
      },
    },
  });

  // 1. 舰队首页：在线横幅 + Captain 卡片 + 待办提醒
  await app.waitFor("id:fleet-e2ee-banner");
  await app.waitFor("id:captain-card-cap_demo");
  const fleetText = app.texts().join("\n");
  expect(fleetText).toContain("旗舰主脑");
  expect(fleetText).toContain("待审批请求");

  // 2. 点击进入 ChatScreen：验证消息渲染与返回工作台
  await app.press("id:btn-open-chat-cap_demo");
  await app.waitFor("id:chat-screen");
  await app.waitFor("id:chat-msg-1");
  await app.waitFor("id:chat-assistant-2");
  expect(app.texts().join("\n")).toContain("请帮我检查移动端 M3 架构");
  await app.press("id:btn-nav-back");
  await app.waitFor("id:workspace-shell");

  // 3. 切换至确认 Tab：验证 Ask 卡片 + Diff 预览 + 批准 RPC
  await app.press("id:tab-asks");
  await app.waitFor("id:asks-screen");
  await app.waitFor("id:ask-card-ask_1");
  expect(app.texts().join("\n")).toContain("允许修改 src/app.ts 核心入口");
  await app.press("id:btn-ask-approve-ask_1");
  await app.waitFor("id:empty-asks-state");
  expect(rpcCalls).toContain("ask.respond");

  // 4. 切换至任务看板 Tab：验证任务卡片渲染
  await app.press("id:tab-tasks");
  await app.waitFor("id:tasks-screen");
  await app.waitFor("id:task-card-task_1");
  expect(app.texts().join("\n")).toContain("实现 E2EE 移动端 5-Tab 协同工作台");

  // 5. 切换至代码与知识库 Tab：验证 Worktree 与子页签切换
  await app.press("id:tab-code");
  await app.waitFor("id:code-screen");
  await app.waitFor("id:worktree-card-wt_1");
  expect(app.texts().join("\n")).toContain("feat/mobile-m3");

  await app.press("id:code-tab-files");
  await app.waitFor("text:src/app.ts");
  expect(rpcCalls).toContain("workspace.listFiles");
  await app.press("text:预览");
  await app.waitFor("text:export const version = 2;");
  expect(previewedPaths).toContain("C:\\AI\\demo-repo\\src\\app.ts");
  await app.press("text:关闭");

  await app.press("id:code-tab-knowledge");
  await app.waitFor("text:notes/m3.md");
  expect(rpcCalls).toContain("drive.list");
  expect(rpcCalls).toContain("skills.list");

  // 6. 切换至设置 Tab：验证自定义模型密钥脱敏展示、已绑定设备列表与安全保险库后端状态
  await app.press("id:tab-settings");
  await app.waitFor("id:settings-screen");
  await app.waitFor("id:vault-protector-badge");
  await app.waitFor("id:custom-model-card-cm_1");
  await app.waitFor("text:测试手机");
  expect(rpcCalls).toContain("remote.listDevices");
  const settingsText = app.texts().join("\n");
  expect(settingsText).toContain("Windows DPAPI");
  expect(settingsText).toContain("私有 Claude Relay");
  expect(settingsText).toContain("sk-***9999");
  expect(settingsText).toContain("测试手机");
});
