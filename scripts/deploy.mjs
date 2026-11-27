import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const MAX_UI_BYTES = 5 * 1024 * 1024; // 5 MiB
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 5;

function assertSupportedNodeVersion() {
  const [majorStr = '0', minorStr = '0'] = (process.versions.node || '0.0.0').split('.');
  const major = Number(majorStr);
  const minor = Number(minorStr);
  if (
    !Number.isFinite(major) ||
    !Number.isFinite(minor) ||
    major < MIN_NODE_MAJOR ||
    (major === MIN_NODE_MAJOR && minor < MIN_NODE_MINOR)
  ) {
    throw new Error(
      `Captain requires Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 (for built-in node:sqlite). Current version: ${process.versions.node}`,
    );
  }
}

function isFileLockError(err) {
  const code = err && typeof err === 'object' ? err.code : '';
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY';
}

function formatWindowsLockHint(targetPath, err) {
  const msg = err instanceof Error ? err.message : String(err);
  if (process.platform === 'win32' && isFileLockError(err)) {
    return (
      `Windows file lock prevented updating ${targetPath} (${msg}). ` +
      `Please stop or temporarily disable the running "captain" MCP plugin in Antigravity Plugins Manager (or close processes locking plugins/captain) and retry "npm run deploy".`
    );
  }
  return msg;
}

async function rmWithRetry(targetPath, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await fs.rm(targetPath, { recursive: true, force: true });
      return;
    } catch (err) {
      if (!isFileLockError(err) || i === attempts - 1) {
        throw new Error(formatWindowsLockHint(targetPath, err));
      }
      await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    }
  }
}

function assertInsideDir(targetPath, baseDir) {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedBase = path.resolve(baseDir);
  if (
    resolvedTarget !== resolvedBase &&
    !resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)
  ) {
    throw new Error(`Refusing unsafe path outside ${resolvedBase}: ${resolvedTarget}`);
  }
}

async function copyFileEnsureDir(src, dest, attempts = 5) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  for (let i = 0; i < attempts; i += 1) {
    try {
      await fs.copyFile(src, dest);
      return;
    } catch (err) {
      if (!isFileLockError(err) || i === attempts - 1) {
        throw new Error(formatWindowsLockHint(dest, err));
      }
      await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    }
  }
}

async function checkPluginCollisions(pluginsRoot, targetDirName, targetPluginName) {
  if (!fsSync.existsSync(pluginsRoot)) return;
  const entries = await fs.readdir(pluginsRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === targetDirName) continue;
    const manifestPath = path.join(pluginsRoot, entry.name, 'plugin.json');
    if (!fsSync.existsSync(manifestPath)) continue;
    try {
      const raw = await fs.readFile(manifestPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.name === targetPluginName) {
        throw new Error(
          `Plugin name collision: "${targetPluginName}" is already claimed by ${manifestPath}`,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Plugin name collision:')) {
        throw err;
      }
      // Ignore unparseable JSONC/non-JSON third-party manifests unless exact collision
    }
  }
}

async function main() {
  assertSupportedNodeVersion();

  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
  const version = typeof pkg.version === 'string' ? pkg.version : '0.1.0';

  const serverBundle = path.join(rootDir, 'dist', 'server', 'index.mjs');
  const ctlBundle = path.join(rootDir, 'dist', 'server', 'captain-ctl.mjs');
  const uiBundle = path.join(rootDir, 'dist', 'ui', 'index.html');
  const logoSvg = path.join(rootDir, 'assets', 'logo.svg');
  const skillsSrcDir = path.join(rootDir, 'skills');

  if (!fsSync.existsSync(serverBundle)) {
    throw new Error(`Missing server bundle: ${serverBundle}. Run "npm run build:server" first.`);
  }
  if (!fsSync.existsSync(ctlBundle)) {
    throw new Error(`Missing captain-ctl bundle: ${ctlBundle}. Run "npm run build:server" first.`);
  }
  if (!fsSync.existsSync(uiBundle)) {
    throw new Error(`Missing UI bundle: ${uiBundle}. Run "npm run build:ui" first.`);
  }
  if (!fsSync.existsSync(logoSvg)) {
    throw new Error(`Missing logo asset: ${logoSvg}`);
  }

  const uiStat = await fs.stat(uiBundle);
  if (uiStat.size === 0) {
    throw new Error(`UI bundle is empty: ${uiBundle}`);
  }
  if (uiStat.size >= MAX_UI_BYTES) {
    throw new Error(
      `UI bundle exceeds 5 MiB limit (${(uiStat.size / (1024 * 1024)).toFixed(2)} MiB): ${uiBundle}`,
    );
  }

  const pluginsRoot = path.join(os.homedir(), '.gemini', 'config', 'plugins');
  const pluginDir = path.join(pluginsRoot, 'captain');

  await checkPluginCollisions(pluginsRoot, 'captain', 'captain');
  await fs.mkdir(pluginDir, { recursive: true });

  // Clean stale runtime subdirs inside plugins/captain before copying minimal artifacts
  for (const sub of ['dist', 'assets', 'skills', 'node_modules', 'src']) {
    const subPath = path.join(pluginDir, sub);
    assertInsideDir(subPath, pluginDir);
    await rmWithRetry(subPath);
  }

  // Copy minimal runtime artifacts (never node_modules or src)
  await copyFileEnsureDir(serverBundle, path.join(pluginDir, 'dist', 'server', 'index.mjs'));
  await copyFileEnsureDir(ctlBundle, path.join(pluginDir, 'dist', 'server', 'captain-ctl.mjs'));
  await copyFileEnsureDir(uiBundle, path.join(pluginDir, 'dist', 'ui', 'index.html'));
  await copyFileEnsureDir(logoSvg, path.join(pluginDir, 'assets', 'logo.svg'));

  if (fsSync.existsSync(skillsSrcDir)) {
    await fs.cp(skillsSrcDir, path.join(pluginDir, 'skills'), { recursive: true });
  }

  // Write plugin.json with strictly valid top-level fields only
  const pluginManifest = {
    name: 'captain',
    displayName: 'Captain',
    description:
      'Captain 跨项目智能船长工作台：船长 Bot Home 协同中枢、船员 Git Worktree 隔离交付、需要你人工审批与 Diff 审查。',
    version,
    logo: 'assets/logo.svg',
    suggestedPrompts: [
      '打开 Captain 船长工作台，规划并派发跨项目任务',
      '将当前项目需求拆解为船长与 Git Worktree 船员协作执行',
      '查看 Captain 工作台中的待审批事项与船员代码 Diff',
    ],
  };

  await fs.writeFile(
    path.join(pluginDir, 'plugin.json'),
    `${JSON.stringify(pluginManifest, null, 2)}\n`,
    'utf8',
  );

  // Write mcp_config.json
  const mcpConfig = {
    mcpServers: {
      captain: {
        command: 'node',
        args: [
          '${PLUGIN_ROOT}/dist/server/index.mjs',
          '--data-dir=${PLUGIN_DATA}',
        ],
      },
    },
  };

  await fs.writeFile(
    path.join(pluginDir, 'mcp_config.json'),
    `${JSON.stringify(mcpConfig, null, 2)}\n`,
    'utf8',
  );

  console.log(`[deploy] Deployed Captain plugin v${version} to ${pluginDir}`);
  console.log(
    `[deploy] UI bundle size: ${(uiStat.size / 1024).toFixed(1)} KiB (< 5 MiB)`,
  );

  // Trigger live reload of running Antigravity MCP server process when inside Antigravity
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
  if (csrfToken) {
    try {
      const resp = await fetch(
        `http://${lsAddr}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-codeium-csrf-token': csrfToken,
          },
          body: JSON.stringify({ serverName: 'captain_captain' }),
        },
      );
      const bodyText = await resp.text().catch(() => '');
      console.log(
        `[deploy] RefreshMcpServers(captain_captain) -> HTTP ${resp.status}${bodyText ? ` (${bodyText.slice(0, 120)})` : ''}`,
      );
    } catch (err) {
      console.warn(
        `[deploy] RefreshMcpServers failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  } else {
    console.log('[deploy] ANTIGRAVITY_CSRF_TOKEN not set; restart captain_captain from Plugins Manager to reload.');
  }
}

main().catch((err) => {
  console.error('[deploy] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
