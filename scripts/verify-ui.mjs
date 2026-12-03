import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const DEFAULT_EXE_PATH = path.join(ROOT_DIR, 'dist', 'captain-desktop.exe');
const DEFAULT_BUNDLE_PATH = path.join(ROOT_DIR, 'dist', 'ui');
const DEFAULT_SCREENSHOT_DIR = path.join(os.tmpdir(), 'agy-captain-ui-screenshots');
const MAX_SINGLEFILE_BYTES = 5 * 1024 * 1024; // 5 MiB (5,242,880 bytes)
const MAX_INITIAL_ENTRY_BYTES = Math.round(2.5 * 1024 * 1024); // 2.5 MiB (2,621,440 bytes)
const TEMP_ROOT_PREFIX = 'captain-ui-verify-';

function log(msg) {
  console.log(`[verify-ui] ${msg}`);
}

function printHelp() {
  console.log(`Usage: node scripts/verify-ui.mjs [options]

Options:
  --suite <smoke|full>       Verification suite to run (default: smoke)
  --screenshot-dir <dir>     Directory to write PNG screenshots (default: <os.tmpdir>/agy-captain-ui-screenshots)
  --url <existingUrl>        Connect to an already-running server URL instead of spawning captain-desktop.exe
  --exe <path>               Path to captain-desktop.exe (default: dist/captain-desktop.exe)
  --bundle <path>            Path to built UI directory or singlefile HTML (default: dist/ui)
  --browser <path>           Explicit Chrome/Edge executable path override
  --scenario <id1,id2>       Run only matching scenario IDs (comma-separated)
  --skip-bundle-check        Skip dist/ui static bundle size, entry refs & external link check
  --strict-full              Fail in --suite full if any reserved scenario is not yet implemented
  --dry-run                  Validate CLI args, browser driver, bundle gate, and exe/url without launching
  --timeout <ms>             Operation timeout in milliseconds (default: 20000)
  -h, --help                 Show this help message
`);
}

export function parseCliArgs(argv) {
  const opts = {
    suite: 'smoke',
    screenshotDir: DEFAULT_SCREENSHOT_DIR,
    url: null,
    exe: DEFAULT_EXE_PATH,
    bundle: DEFAULT_BUNDLE_PATH,
    browser: null,
    scenarios: null,
    skipBundleCheck: false,
    strictFull: false,
    dryRun: false,
    timeoutMs: 20_000,
    help: false,
  };

  const readValue = (args, index, flag) => {
    const cur = args[index];
    const eqIdx = cur.indexOf('=');
    if (eqIdx >= 0) {
      return { value: cur.slice(eqIdx + 1), nextIndex: index };
    }
    const next = args[index + 1];
    if (next === undefined || next.startsWith('-')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;

    switch (flag) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--suite': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        if (res.value !== 'smoke' && res.value !== 'full') {
          throw new Error(`Invalid --suite "${res.value}": expected "smoke" or "full"`);
        }
        opts.suite = res.value;
        break;
      }
      case '--screenshot-dir': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        opts.screenshotDir = path.resolve(res.value);
        break;
      }
      case '--url': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        let parsed;
        try {
          parsed = new URL(res.value);
        } catch {
          throw new Error(`Invalid --url "${res.value}"`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error(`Invalid --url protocol "${parsed.protocol}": expected http: or https:`);
        }
        opts.url = parsed.toString();
        break;
      }
      case '--exe': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        opts.exe = path.resolve(res.value);
        break;
      }
      case '--bundle': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        opts.bundle = path.resolve(res.value);
        break;
      }
      case '--browser': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        opts.browser = path.resolve(res.value);
        break;
      }
      case '--scenario': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        const ids = res.value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (ids.length === 0) {
          throw new Error('--scenario requires at least one scenario ID');
        }
        opts.scenarios = new Set(ids);
        break;
      }
      case '--skip-bundle-check':
        opts.skipBundleCheck = true;
        break;
      case '--strict-full':
        opts.strictFull = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--timeout': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        const ms = Number(res.value);
        if (!Number.isFinite(ms) || ms < 1000) {
          throw new Error(`Invalid --timeout "${res.value}": must be >= 1000`);
        }
        opts.timeoutMs = ms;
        break;
      }
      default:
        throw new Error(`Unknown CLI option: ${arg}`);
    }
  }

  return opts;
}

function toMiB(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(3));
}

function walkFilesRecursive(dirPath, rootBase = dirPath, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const absPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFilesRecursive(absPath, rootBase, out);
    } else if (entry.isFile()) {
      const stat = fs.statSync(absPath);
      out.push({
        absPath,
        relPath: path.relative(rootBase, absPath).replace(/\\/g, '/'),
        size: stat.size,
      });
    }
  }
  return out;
}

function assertZeroExternalTagRefs(text, sourceLabel, { isCss = false } = {}) {
  const externalScripts =
    text.match(/<script\b[^>]*\bsrc\s*=\s*(?:["']\s*)?(?:https?:)?\/\/[^"'\s>]+/gi) ?? [];
  const externalLinks =
    text.match(/<link\b[^>]*\bhref\s*=\s*(?:["']\s*)?(?:https?:)?\/\/[^"'\s>]+/gi) ?? [];

  assert.equal(
    externalScripts.length,
    0,
    `${sourceLabel} contains external <script src=...>: ${externalScripts.slice(0, 3).join(', ')}`,
  );
  assert.equal(
    externalLinks.length,
    0,
    `${sourceLabel} contains external <link href=...>: ${externalLinks.slice(0, 3).join(', ')}`,
  );

  if (isCss) {
    const cssWithoutComments = text.replace(/\/\*[\s\S]*?\*\//g, '');
    const externalCssImports =
      cssWithoutComments.match(/@import\s+(?:url\s*\()?\s*["']?\s*(?:https?:)?\/\/[^"'\s)]+/gi) ??
      [];
    assert.equal(
      externalCssImports.length,
      0,
      `${sourceLabel} contains external CSS @import: ${externalCssImports.slice(0, 3).join(', ')}`,
    );
  }
}

function extractLocalHtmlAssetRefs(htmlTagsView) {
  const refs = [];
  const scriptRe = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  const linkRe = /<link\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

  for (const [tag, regex] of [
    ['script', scriptRe],
    ['link', linkRe],
  ]) {
    let match;
    while ((match = regex.exec(htmlTagsView)) !== null) {
      const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (!raw || /^(?:data:|blob:|javascript:|mailto:|#)/i.test(raw)) continue;
      assert.equal(
        /^(?:https?:)?\/\//i.test(raw),
        false,
        `index.html <${tag}> references forbidden external URL: ${raw}`,
      );
      const cleanRef = raw.split(/[?#]/)[0];
      if (cleanRef) refs.push({ tag, raw, cleanRef });
    }
  }
  return refs;
}

/**
 * Validate built UI artifacts (either multi-chunk dist/ui/ directory or legacy single-file HTML).
 * - Checks zero external http(s) <script src>/<link href> across index.html & assets/*.{js,css}
 * - Verifies all local entry assets referenced by index.html exist
 * - Enforces initial entry size < 2.5 MiB (multi-file) or < 5 MiB (single-file)
 */
export function verifyUiBundle(targetPath) {
  assert.ok(fs.existsSync(targetPath), `UI bundle/dist target not found: ${targetPath}`);
  const targetStat = fs.statSync(targetPath);
  const isDirInput = targetStat.isDirectory();
  assert.ok(
    isDirInput || targetStat.isFile(),
    `UI bundle target must be a directory or file: ${targetPath}`,
  );

  const indexPath = isDirInput ? path.join(targetPath, 'index.html') : targetPath;
  const distDir = isDirInput ? targetPath : path.dirname(targetPath);

  assert.ok(fs.existsSync(indexPath), `UI index.html not found: ${indexPath}`);
  const indexStat = fs.statSync(indexPath);
  assert.ok(indexStat.isFile(), `UI index.html is not a regular file: ${indexPath}`);
  assert.ok(indexStat.size > 0, `UI index.html is empty: ${indexPath}`);

  const html = fs.readFileSync(indexPath, 'utf8');
  // Strip inline <script> bodies (opening tags without src=) so embedded JS strings do not false-trigger.
  const htmlTagsView = html.replace(/<script\b([^>]*)>[\s\S]*?<\/script>/gi, (match, attrs) =>
    /\bsrc\s*=/i.test(attrs) ? match : '<script></script>',
  );
  assertZeroExternalTagRefs(htmlTagsView, path.basename(indexPath));

  const localRefs = extractLocalHtmlAssetRefs(htmlTagsView);
  const resolvedEntryFiles = new Map();
  for (const ref of localRefs) {
    const rel = ref.cleanRef.replace(/^\/+/, '');
    const absPath = path.resolve(distDir, rel);
    const relFromDist = path.relative(distDir, absPath);
    assert.ok(
      relFromDist && !relFromDist.startsWith('..') && !path.isAbsolute(relFromDist),
      `index.html <${ref.tag}> asset escapes dist directory: ${ref.raw}`,
    );
    assert.ok(
      fs.existsSync(absPath) && fs.statSync(absPath).isFile(),
      `index.html <${ref.tag}> referenced asset missing on disk: ${ref.raw} -> ${absPath}`,
    );
    if (!resolvedEntryFiles.has(absPath)) {
      resolvedEntryFiles.set(absPath, {
        absPath,
        relPath: relFromDist.replace(/\\/g, '/'),
        size: fs.statSync(absPath).size,
      });
    }
  }

  const assetsDir = path.join(distDir, 'assets');
  const hasAssetsDir = fs.existsSync(assetsDir) && fs.statSync(assetsDir).isDirectory();
  const isMultiFile = hasAssetsDir || resolvedEntryFiles.size > 0;

  if (!isMultiFile) {
    assert.ok(
      indexStat.size < MAX_SINGLEFILE_BYTES,
      `Single-file UI bundle exceeds 5 MiB limit: ${indexStat.size} bytes >= ${MAX_SINGLEFILE_BYTES} bytes (${indexPath})`,
    );
    return {
      mode: 'single-file',
      targetPath,
      indexPath,
      bytes: indexStat.size,
      mib: toMiB(indexStat.size),
      initialEntryBytes: indexStat.size,
      initialEntryMib: toMiB(indexStat.size),
      totalBytes: indexStat.size,
      totalMib: toMiB(indexStat.size),
      jsChunks: 0,
      cssAssets: 0,
      totalFiles: 1,
    };
  }

  const allFiles = walkFilesRecursive(distDir);
  const assetCodeFiles = allFiles.filter(
    (f) => /^assets\//i.test(f.relPath) && /\.(m?js|css)$/i.test(f.relPath),
  );
  for (const assetFile of assetCodeFiles) {
    const content = fs.readFileSync(assetFile.absPath, 'utf8');
    assertZeroExternalTagRefs(content, assetFile.relPath, {
      isCss: /\.css$/i.test(assetFile.relPath),
    });
  }

  const entryCodeFiles = [...resolvedEntryFiles.values()].filter((f) =>
    /\.(m?js|css)$/i.test(f.relPath),
  );
  const entryAssetBytes = entryCodeFiles.reduce((sum, f) => sum + f.size, 0);
  const initialEntryBytes = indexStat.size + entryAssetBytes;
  assert.ok(
    initialEntryBytes < MAX_INITIAL_ENTRY_BYTES,
    `Initial entry payload exceeds 2.5 MiB limit: ${initialEntryBytes} bytes (${toMiB(initialEntryBytes)} MiB) >= ${MAX_INITIAL_ENTRY_BYTES} bytes`,
  );

  const totalBytes = allFiles.reduce((sum, f) => sum + f.size, 0);
  const jsChunks = allFiles.filter(
    (f) => /^assets\//i.test(f.relPath) && /\.m?js$/i.test(f.relPath),
  ).length;
  const cssAssets = allFiles.filter(
    (f) => /^assets\//i.test(f.relPath) && /\.css$/i.test(f.relPath),
  ).length;

  return {
    mode: 'multi-file',
    targetPath,
    distDir,
    indexPath,
    indexBytes: indexStat.size,
    entryAssetRefs: entryCodeFiles.map((f) => ({
      relPath: f.relPath,
      bytes: f.size,
    })),
    initialEntryBytes,
    initialEntryMib: toMiB(initialEntryBytes),
    totalBytes,
    totalMib: toMiB(totalBytes),
    jsChunks,
    cssAssets,
    totalFiles: allFiles.length,
  };
}

function execFileCapture(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err) {
        resolve('');
        return;
      }
      resolve((stdout ?? '').trim());
    });
  });
}

function findPlaywrightCachedBrowser() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return null;
  const cacheDir = path.join(localAppData, 'ms-playwright');
  if (!fs.existsSync(cacheDir)) return null;
  try {
    const entries = fs
      .readdirSync(cacheDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('chromium-'))
      .sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      const candidates = [
        path.join(cacheDir, entry.name, 'chrome-win64', 'chrome.exe'),
        path.join(cacheDir, entry.name, 'chrome-win', 'chrome.exe'),
      ];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Locate an existing Chrome or Edge binary without downloading any browser packages.
 */
export async function detectBrowser(explicitPath = null) {
  assert.equal(
    typeof globalThis.WebSocket,
    'function',
    `Node ${process.version} lacks global WebSocket required for native CDP automation`,
  );
  assert.equal(
    typeof globalThis.fetch,
    'function',
    `Node ${process.version} lacks global fetch required for HTTP readiness probing`,
  );

  const override = explicitPath || process.env.CAPTAIN_UI_BROWSER || null;
  if (override) {
    const resolved = path.resolve(override);
    assert.ok(fs.existsSync(resolved), `Configured browser executable not found: ${resolved}`);
    const lower = resolved.toLowerCase();
    return {
      browserPath: resolved,
      kind: lower.includes('msedge') || lower.includes('edge') ? 'edge' : 'chrome',
      driver: 'native-cdp-websocket',
    };
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const roots = [
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.LocalAppData,
    ].filter(Boolean);
    for (const base of roots) {
      candidates.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    const whereOut = await execFileCapture('where.exe', ['chrome.exe']);
    for (const line of whereOut.split(/\r?\n/)) {
      if (line.trim()) candidates.push(line.trim());
    }
    const edgeOut = await execFileCapture('where.exe', ['msedge.exe']);
    for (const line of edgeOut.split(/\r?\n/)) {
      if (line.trim()) candidates.push(line.trim());
    }
    const cachedChromium = findPlaywrightCachedBrowser();
    if (cachedChromium) candidates.push(cachedChromium);
  } else {
    for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge']) {
      const found = await execFileCapture('which', [name]);
      if (found) candidates.push(found.split(/\r?\n/)[0].trim());
    }
  }

  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    const lower = candidate.toLowerCase();
    return {
      browserPath: candidate,
      kind: lower.includes('msedge') || lower.includes('edge') ? 'edge' : 'chrome',
      driver: 'native-cdp-websocket',
    };
  }

  throw new Error(
    'No local Chrome, Edge, or cached Chromium executable found; cannot run UI verification without downloading a browser.',
  );
}

function normalizePathForCompare(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function createOwnedTempRoot() {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_ROOT_PREFIX));
  const dataDir = path.join(runRoot, 'data');
  const browserProfileDir = path.join(runRoot, 'browser-profile');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(browserProfileDir, { recursive: true });
  return { runRoot, dataDir, browserProfileDir };
}

/**
 * Verify path ownership before deleting our run-scoped temporary root.
 */
async function cleanupOwnedTempRoot(runRoot) {
  if (!runRoot || !fs.existsSync(runRoot)) return;
  const lst = fs.lstatSync(runRoot);
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new Error(`Refusing to delete non-directory or symlink temp root: ${runRoot}`);
  }

  const realRoot = fs.realpathSync.native(runRoot);
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const baseName = path.basename(realRoot);

  if (
    !baseName.startsWith(TEMP_ROOT_PREFIX) ||
    normalizePathForCompare(realRoot) === normalizePathForCompare(realTmp) ||
    normalizePathForCompare(path.dirname(realRoot)) !== normalizePathForCompare(realTmp)
  ) {
    throw new Error(`Refusing to delete temp root outside ownership contract: ${realRoot}`);
  }

  for (let attempt = 0; attempt < 24; attempt += 1) {
    try {
      fs.rmSync(realRoot, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 23) throw err;
      await new Promise((r) => setTimeout(r, 150 * Math.min(attempt + 1, 5)));
    }
  }
}

function killPidTree(pid) {
  if (!pid || pid <= 0) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    });
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Process may have already exited
  }
  return Promise.resolve();
}

async function stopChildProcess(child, gracefulFn = null) {
  if (!child) return;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  if (alreadyExited) return;

  const waitExit = (timeoutMs) =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => {
        child.removeListener('close', onClose);
        resolve(false);
      }, timeoutMs);
      const onClose = () => {
        clearTimeout(timer);
        resolve(true);
      };
      child.once('close', onClose);
    });

  if (gracefulFn) {
    try {
      await Promise.race([gracefulFn(), new Promise((r) => setTimeout(r, 1500))]);
    } catch {
      // Fall through to process tree termination
    }
    if (await waitExit(1500)) return;
  }

  await killPidTree(child.pid);
  await waitExit(3500);
}

async function spawnHeadlessServer(exePath, dataDir, timeoutMs) {
  assert.ok(fs.existsSync(exePath), `Desktop executable not found: ${exePath}`);
  const token = crypto.randomBytes(16).toString('hex');
  const endpointFile = path.join(
    path.dirname(dataDir),
    `endpoint-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`,
  );
  const effectiveTimeoutMs = Math.max(timeoutMs, 45_000);
  const child = spawn(
    exePath,
    [
      '--headless-server',
      '--port',
      '0',
      '--token',
      token,
      '--data-dir',
      dataDir,
      '--endpoint-file',
      endpointFile,
      '--print-endpoint',
    ],
    {
      cwd: ROOT_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  let stderrTail = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-4000);
  });

  const endpoint = await new Promise((resolve, reject) => {
    let stdoutBuf = '';
    let settled = false;
    let pollTimer = null;

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pollTimer) clearInterval(pollTimer);
      child.removeListener('exit', onExit);
      fn(arg);
    };

    const tryParseEndpoint = (raw) => {
      const trimmed = String(raw || '').trim();
      if (!trimmed.startsWith('{')) return null;
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed.port === 'number' && typeof parsed.url === 'string' && parsed.token) {
          return parsed;
        }
      } catch {
        // Ignore partial or non-JSON lines
      }
      return null;
    };

    const timer = setTimeout(() => {
      finish(
        reject,
        new Error(
          `Timed out waiting for headless server endpoint (${effectiveTimeoutMs}ms, stdout=${JSON.stringify(stdoutBuf.slice(-500))}, stderr=${JSON.stringify(stderrTail)})`,
        ),
      );
    }, effectiveTimeoutMs);

    const onExit = (code, signal) => {
      finish(
        reject,
        new Error(
          `captain-desktop exited before printing endpoint (code=${code}, signal=${signal}): ${stderrTail}`,
        ),
      );
    };
    child.once('exit', onExit);

    pollTimer = setInterval(() => {
      try {
        if (!fs.existsSync(endpointFile)) return;
        const parsed = tryParseEndpoint(fs.readFileSync(endpointFile, 'utf8'));
        if (parsed) finish(resolve, parsed);
      } catch {
        // Retry on next tick if file is still being written
      }
    }, 80);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const rawLine of lines) {
        const parsed = tryParseEndpoint(rawLine);
        if (parsed) {
          finish(resolve, parsed);
          return;
        }
      }
    });
  });

  try {
    if (fs.existsSync(endpointFile)) fs.unlinkSync(endpointFile);
  } catch {
    // Cleaned with runRoot anyway
  }

  assert.equal(endpoint.token, token, 'Headless server returned mismatched auth token');
  const parsedUrl = new URL(endpoint.url);

  const deadline = Date.now() + effectiveTimeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(parsedUrl.toString());
      if (res.ok) return { child, endpoint };
    } catch {
      // Retry until ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Headless server HTTP endpoint failed readiness probe: ${endpoint.url}`);
}

async function spawnHeadlessBrowser(browserPath, browserProfileDir, timeoutMs) {
  const child = spawn(
    browserPath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-extensions',
      '--metrics-recording-only',
      '--mute-audio',
      '--remote-debugging-port=0',
      `--user-data-dir=${browserProfileDir}`,
      '--window-size=1280,720',
      'about:blank',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let errBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for headless browser DevTools endpoint: ${errBuf.slice(-2000)}`));
    }, timeoutMs);

    const onExit = (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Headless browser exited early (code=${code}, signal=${signal}): ${errBuf.slice(-2000)}`,
        ),
      );
    };
    child.once('exit', onExit);

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      errBuf += chunk;
      const match = errBuf.match(/DevTools listening on (ws:\/\/[^\s\r\n]+)/);
      if (match) {
        clearTimeout(timer);
        child.removeListener('exit', onExit);
        resolve(match[1]);
      }
    });
  });

  return { child, wsUrl };
}

class CdpClient {
  constructor(wsUrl, defaultTimeoutMs = 15_000) {
    this.ws = new WebSocket(wsUrl);
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();

    this.openPromise = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener(
        'error',
        (ev) => reject(new Error(`CDP WebSocket error: ${ev.message || 'connection failed'}`)),
        { once: true },
      );
    });

    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method} failed (${msg.error.code}): ${msg.error.message}`));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const handler of set) {
            handler(msg.params, msg.sessionId);
          }
        }
      }
    });

    this.ws.addEventListener('close', () => {
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`CDP connection closed while awaiting ${entry.method}`));
        this.pending.delete(id);
      }
    });
  }

  async open() {
    await this.openPromise;
  }

  on(method, handler) {
    if (!this.listeners.has(method)) {
      this.listeners.set(method, new Set());
    }
    this.listeners.get(method).add(handler);
    return () => {
      this.listeners.get(method)?.delete(handler);
    };
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = this.defaultTimeoutMs) {
    const id = this.nextId++;
    const payload = sessionId ? { id, sessionId, method, params } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP request timeout (${method}, ${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Ignore already-closed WebSocket
    }
  }
}

class WsRpcClient {
  constructor(url, token, timeoutMs = 15_000) {
    this.ws = new WebSocket(url);
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.pending = new Map();

    this.readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`WS auth_ok timeout (${timeoutMs}ms)`));
      }, timeoutMs);

      this.ws.addEventListener(
        'open',
        () => {
          this.ws.send(JSON.stringify({ type: 'auth', token: this.token }));
        },
        { once: true },
      );

      this.ws.addEventListener(
        'error',
        (ev) => {
          clearTimeout(timer);
          reject(new Error(`WS RPC error: ${ev.message || 'connection failed'}`));
        },
        { once: true },
      );

      this.ws.addEventListener('message', (ev) => {
        const frame = JSON.parse(String(ev.data));
        if (frame.type === 'auth_ok') {
          clearTimeout(timer);
          resolve(frame);
          return;
        }
        if (frame.type === 'rpc_result' && frame.id && this.pending.has(frame.id)) {
          const entry = this.pending.get(frame.id);
          this.pending.delete(frame.id);
          clearTimeout(entry.timer);
          if (frame.error) {
            entry.reject(new Error(`RPC ${entry.method} failed [${frame.error.code}]: ${frame.error.message}`));
          } else {
            entry.resolve(frame.result);
          }
        }
      });
    });

    this.ws.addEventListener('close', () => {
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`WS closed while awaiting ${entry.method}`));
        this.pending.delete(id);
      }
    });
  }

  async open() {
    return this.readyPromise;
  }

  rpc(method, params = {}) {
    const id = `verify_rpc_${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.ws.send(JSON.stringify({ type: 'rpc', id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Ignore already-closed WebSocket
    }
  }
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Generate a valid RGBA PNG data URI (Capy Cobalt gradient card) without external assets.
 */
function createCobaltPngDataUri(width = 96, height = 64) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const px = rowOff + 1 + x * 4;
      const border = x < 3 || y < 3 || x >= width - 3 || y >= height - 3;
      const diag = Math.abs(x * height - y * width) < width * 3;
      if (border) {
        raw[px] = 92;
        raw[px + 1] = 124;
        raw[px + 2] = 250;
      } else if (diag) {
        raw[px] = 240;
        raw[px + 1] = 244;
        raw[px + 2] = 255;
      } else {
        raw[px] = 35 + Math.round((x / width) * 40);
        raw[px + 1] = 65 + Math.round((y / height) * 55);
        raw[px + 2] = 190 + Math.round((x / width) * 45);
      }
      raw[px + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const compressed = zlib.deflateSync(raw);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

function formatRemoteObject(obj) {
  if (!obj) return '';
  if (obj.value !== undefined) return String(obj.value);
  if (obj.description) return obj.description;
  return obj.type || '[object]';
}

function createPageContext({ cdp, sessionId, screenshotDir, endpoint, opts, restartServerWithSeed = null }) {
  const consoleErrors = [];
  const uncaughtExceptions = [];
  const logErrors = [];
  const screenshots = [];
  const state = {
    seededCaptainId: null,
    extraCaptainIds: [],
    seededRichWorkspace: false,
  };

  cdp.on('Runtime.consoleAPICalled', (params, sid) => {
    if (sid !== sessionId || params.type !== 'error') return;
    const text = (params.args ?? []).map(formatRemoteObject).join(' ').trim();
    consoleErrors.push(text || 'console.error (empty)');
  });

  cdp.on('Runtime.exceptionThrown', (params, sid) => {
    if (sid !== sessionId) return;
    const details = params.exceptionDetails ?? {};
    const desc =
      details.exception?.description ||
      details.text ||
      'Uncaught Runtime.exceptionThrown';
    const loc = details.url ? ` at ${details.url}:${details.lineNumber ?? 0}:${details.columnNumber ?? 0}` : '';
    uncaughtExceptions.push(`${desc}${loc}`);
  });

  cdp.on('Log.entryAdded', (params, sid) => {
    if (sid !== sessionId || params.entry?.level !== 'error') return;
    logErrors.push(`${params.entry.source || 'log'}: ${params.entry.text || ''}`);
  });

  const evaluate = async (expression, awaitPromise = true) => {
    const res = await cdp.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise,
        returnByValue: true,
      },
      sessionId,
      opts.timeoutMs,
    );
    if (res.exceptionDetails) {
      const msg =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Page evaluation error';
      throw new Error(`Page evaluation failed: ${msg}`);
    }
    return res.result?.value;
  };

  const waitFor = async (expression, { timeoutMs = opts.timeoutMs, intervalMs = 80, label = 'condition' } = {}) => {
    const deadline = Date.now() + timeoutMs;
    let lastValue;
    while (Date.now() < deadline) {
      lastValue = await evaluate(expression);
      if (lastValue) return lastValue;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms); last value: ${JSON.stringify(lastValue)}`);
  };

  const clickSelector = async (selector, label = selector) => {
    await waitFor(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || el.disabled) return false;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.click();
        return true;
      })()`,
      { label: `visible clickable element "${label}"` },
    );
  };

  const pressKey = async (key, code = key, modifiers = 0, windowsVirtualKeyCode = undefined) => {
    const payload = {
      type: 'keyDown',
      key,
      code,
      modifiers,
      ...(windowsVirtualKeyCode !== undefined ? { windowsVirtualKeyCode } : {}),
    };
    await cdp.send('Input.dispatchKeyEvent', payload, sessionId);
    await cdp.send(
      'Input.dispatchKeyEvent',
      {
        ...payload,
        type: 'keyUp',
      },
      sessionId,
    );
  };

  const setInputValue = async (selector, value, label = selector) => {
    await waitFor(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, {
      label: `input "${label}"`,
    });
    const ok = await evaluate(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.focus();
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, ${JSON.stringify(value)});
        else el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return el.value === ${JSON.stringify(value)};
      })()`,
    );
    assert.equal(ok, true, `Failed to set value on "${label}"`);
  };

  const clickByText = async (selector, textMatch, label = `${selector}[${textMatch}]`) => {
    await waitFor(
      `(() => {
        const els = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
        const target = els.find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && !el.disabled && (el.textContent || '').includes(${JSON.stringify(textMatch)});
        });
        if (!target) return false;
        target.scrollIntoView({ block: 'center', inline: 'center' });
        target.click();
        return true;
      })()`,
      { label: `clickable "${label}"` },
    );
  };

  const setViewport = async (width, height) => {
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
    await evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  };

  const captureScreenshot = async (filename, description) => {
    fs.mkdirSync(screenshotDir, { recursive: true });
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    const buf = Buffer.from(data, 'base64');
    assert.ok(buf.length > 8, `Captured screenshot "${filename}" is empty`);
    assert.equal(
      buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
      true,
      `Captured screenshot "${filename}" lacks valid PNG header`,
    );
    const outPath = path.resolve(screenshotDir, filename);
    fs.writeFileSync(outPath, buf);
    const record = { path: outPath, description, bytes: buf.length };
    screenshots.push(record);
    return record;
  };

  const assertZeroErrors = (contextLabel) => {
    assert.equal(
      consoleErrors.length,
      0,
      `[${contextLabel}] Expected zero console.error calls, got ${consoleErrors.length}: ${consoleErrors.join(' | ')}`,
    );
    assert.equal(
      uncaughtExceptions.length,
      0,
      `[${contextLabel}] Expected zero uncaught Runtime.exceptionThrown, got ${uncaughtExceptions.length}: ${uncaughtExceptions.join(' | ')}`,
    );
  };

  return {
    cdp,
    sessionId,
    screenshotDir,
    get endpoint() {
      return endpoint;
    },
    set endpoint(nextEndpoint) {
      endpoint = nextEndpoint;
    },
    opts,
    state,
    restartServerWithSeed,
    assert,
    consoleErrors,
    uncaughtExceptions,
    logErrors,
    screenshots,
    evaluate,
    waitFor,
    clickSelector,
    clickByText,
    setInputValue,
    pressKey,
    setViewport,
    captureScreenshot,
    assertZeroErrors,
  };
}

async function applyThemeAndVerify(ctx, targetTheme) {
  const expectedAriaSnippet = targetTheme === 'light' ? '浅色' : '深色';
  const dockSelector = 'button.capy-dock-btn[aria-label^="外观："]';

  const hasDockButton = await ctx.evaluate(`Boolean(document.querySelector(${JSON.stringify(dockSelector)}))`);
  if (hasDockButton) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const state = await ctx.evaluate(
        `(() => {
          const btn = document.querySelector(${JSON.stringify(dockSelector)});
          return {
            dataTheme: document.documentElement.dataset.theme || '',
            label: btn ? (btn.getAttribute('aria-label') || '') : '',
          };
        })()`,
      );
      if (state.dataTheme === targetTheme && state.label.includes(`外观：${expectedAriaSnippet}`)) {
        break;
      }
      await ctx.clickSelector(dockSelector, `theme toggle -> ${targetTheme}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  } else {
    await ctx.clickSelector('button[aria-label="打开设置"]', 'open settings for theme');
    const cardSelector = targetTheme === 'light' ? '.capy-theme-card:has(.is-light)' : '.capy-theme-card:has(.is-dark)';
    await ctx.clickSelector(cardSelector, `settings theme card ${targetTheme}`);
  }

  await ctx.waitFor(
    `document.documentElement.dataset.theme === ${JSON.stringify(targetTheme)}`,
    { label: `data-theme="${targetTheme}"` },
  );
  await ctx.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');

  const styleInfo = await ctx.evaluate(
    `(() => {
      const docStyle = getComputedStyle(document.documentElement);
      const bodyStyle = getComputedStyle(document.body);
      return {
        dataTheme: document.documentElement.dataset.theme || '',
        colorScheme: docStyle.colorScheme || '',
        canvasBgVar: docStyle.getPropertyValue('--canvas-bg').trim(),
        bodyBg: bodyStyle.backgroundColor,
        bodyFg: bodyStyle.color,
      };
    })()`,
  );

  ctx.assert.equal(styleInfo.dataTheme, targetTheme);
  ctx.assert.ok(
    styleInfo.colorScheme.includes(targetTheme),
    `Expected color-scheme to include "${targetTheme}", got "${styleInfo.colorScheme}"`,
  );
  return styleInfo;
}

async function ensureRichWorkspaceSeeded(ctx) {
  if (ctx.state.seededRichWorkspace) return;
  assert.ok(
    typeof ctx.restartServerWithSeed === 'function',
    'Full workspace fixture seeding requires local server ownership (omit --url)',
  );

  // Create 2 additional captains + 1 task via real WS RPC
  const ws = new WsRpcClient(`ws://127.0.0.1:${ctx.endpoint.port}/ws`, ctx.endpoint.token, ctx.opts.timeoutMs);
  await ws.open();
  try {
    let cap1Id = ctx.state.seededCaptainId;
    if (!cap1Id) {
      const cap1Res = await ws.rpc('captain.create', {
        alias: '核心架构师',
        avatar: 'preset:rocket',
        accentColor: '#3b5bdb',
        pinned: true,
        groupTag: '核心引擎',
      });
      cap1Id = cap1Res.captain.jamId;
      ctx.state.seededCaptainId = cap1Id;
    }
    const cap2Res = await ws.rpc('captain.create', {
      alias: '前端渲染官',
      avatar: 'preset:spark',
      accentColor: '#7950f2',
      groupTag: '前端',
    });
    const cap3Res = await ws.rpc('captain.create', {
      alias: '代码审查员',
      avatar: 'emoji:🛡️',
      accentColor: '#22a04b',
      pinned: true,
      groupTag: '审查',
    });
    ctx.state.extraCaptainIds = [cap2Res.captain.jamId, cap3Res.captain.jamId];

    await ws.rpc('task.create', {
      captainId: cap1Id,
      title: 'Wave 4 全栈交互与渲染验收',
      description: '验证 OpenUI / Mermaid / KaTeX / PrismLight / Artifacts',
      status: 'in_progress',
      priority: 'high',
    });
  } finally {
    ws.close();
  }

  const pngDataUri = createCobaltPngDataUri(120, 72);
  const openUiBlock = [
    'root = Card([hdr, tags, tbl, btns])',
    'hdr = CardHeader("Wave 4 舰队验收看板", "OpenUI 真实交互组件 · 离线多 Chunk 渲染")',
    'tags = TagBlock(["OpenUI", "Mermaid", "KaTeX", "PrismLight"], "sm")',
    'tbl = Table([Col("模块", ["AvatarStudio", "SidebarViews", "GenUI Engine"], "string"), Col("状态", ["已就绪", "已就绪", "已就绪"], "string")])',
    'btns = Buttons([Button("注入下一步验证", @ToAssistant("继续执行下一项验证"), "primary", "normal", "small")], "row")',
  ].join('\n');

  const mermaidDiagram = [
    'flowchart LR',
    '  A["Captain 船长"] --> B["OpenUI 卡片"]',
    '  A --> C["Mermaid SVG"]',
    '  B --> D["Artifacts 产物中心"]',
    '  C --> D',
  ].join('\n');

  const tsSnippet = [
    'export interface FleetVerificationSpec {',
    '  readonly suite: "smoke" | "full";',
    '  readonly viewports: Array<[number, number]>;',
    '}',
    'export function summarizeSuite(spec: FleetVerificationSpec): string {',
    '  return `${spec.suite}:${spec.viewports.length}`;',
    '}',
  ].join('\n');

  const richMarkdown = [
    '## Wave 4 富媒体与生成式 UI 验收',
    '',
    `内联公式验证：$E = mc^2$，以及块级积分公式：`,
    '',
    '$$\\int_{0}^{\\infty} e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$',
    '',
    '```openui',
    openUiBlock,
    '```',
    '',
    '```mermaid',
    mermaidDiagram,
    '```',
    '',
    '```typescript',
    tsSnippet,
    '```',
    '',
    `![舰队架构预览图](${pngDataUri})`,
  ].join('\n');

  await ctx.restartServerWithSeed(async (dataDir) => {
    const statePath = path.join(dataDir, 'state.json');
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const cap1Id = ctx.state.seededCaptainId;
    const capMeta = st.captains.find((c) => c.jamId === cap1Id);
    const capJam = st.jams.find((j) => j.id === cap1Id);
    assert.ok(capMeta && capJam, `Seeded captain ${cap1Id} missing in state.json`);

    const now = new Date().toISOString();
    const crew1Id = 'crew_wave4_verify_01';
    const crew2Id = 'crew_wave4_verify_02';
    st.crewSeq = Math.max(st.crewSeq || 0, 2);
    st.jams.push(
      {
        id: crew1Id,
        code: 'CREW-1',
        role: 'crew',
        captainId: cap1Id,
        title: 'OpenUI 与 Mermaid 联调船员',
        titleSource: 'manual',
        workspacePath: capJam.workspacePath,
        additionalDirs: [],
        model: capJam.model || 'gemini-4-hydrogen-high',
        acpThoughtLevel: 'high',
        acpMode: 'auto',
        crewRole: 'coder',
        crewTier: 'standard',
        availableCommands: [],
        configOptions: [],
        status: 'idle',
        unread: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: crew2Id,
        code: 'CREW-2',
        role: 'crew',
        captainId: cap1Id,
        title: 'KaTeX 与 PrismLight 验证船员',
        titleSource: 'manual',
        workspacePath: capJam.workspacePath,
        additionalDirs: [],
        model: capJam.model || 'gemini-4-hydrogen-high',
        acpThoughtLevel: 'high',
        acpMode: 'auto',
        crewRole: 'reviewer',
        crewTier: 'complex',
        availableCommands: [],
        configOptions: [],
        status: 'idle',
        unread: true,
        createdAt: now,
        updatedAt: now,
      },
    );
    capMeta.crewIds = [...(capMeta.crewIds || []), crew1Id, crew2Id];

    const sessionsDir = path.join(dataDir, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    let nextSeq = (st.latestSeq || 0) + 1;
    const events = [
      {
        seq: nextSeq++,
        id: 'evt_wave4_user_01',
        jamId: cap1Id,
        ts: now,
        type: 'user',
        payload: {
          text: '请渲染 OpenUI 交互卡片、Mermaid 图表、KaTeX 公式、TypeScript 高亮与架构预览图。',
        },
      },
      {
        seq: nextSeq++,
        id: 'evt_wave4_asst_01',
        jamId: cap1Id,
        ts: now,
        type: 'assistant',
        payload: {
          turnId: 'turn_wave4_01',
          model: 'gemini-4-neon-high',
          durationMs: 1240,
          blocks: [{ type: 'text', text: richMarkdown }],
        },
      },
    ];
    fs.writeFileSync(
      path.join(sessionsDir, `${cap1Id}.jsonl`),
      events.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8',
    );
    st.latestSeq = nextSeq - 1;
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2), 'utf8');
  });

  await ctx.cdp.send('Page.navigate', { url: ctx.endpoint.url }, ctx.sessionId);
  await ctx.waitFor(
    `Boolean(document.querySelector('.capy-captain-row') && document.body.textContent.includes('核心架构师'))`,
    { label: 'seeded captains hydrated after server restart' },
  );
  await ctx.clickByText('.capy-captain-row', '核心架构师', 'select seeded captain 核心架构师');
  await ctx.waitFor('Boolean(document.querySelector(".capy-pane-tab"))', {
    label: 'active captain workspace tab',
  });
  ctx.state.seededRichWorkspace = true;
}

/**
 * Modular scenario registry.
 * Both `smoke` and `full` suites execute real interactive assertions against the live headless server.
 */
export const SCENARIOS = [
  {
    id: 'boot-and-hydration',
    title: 'Initial page load, shell hydration & zero runtime errors',
    suites: ['smoke', 'full'],
    status: 'active',
    async run(ctx) {
      await ctx.setViewport(1280, 720);
      await ctx.cdp.send('Page.navigate', { url: ctx.endpoint.url }, ctx.sessionId);

      const hydrated = await ctx.waitFor(
        `(() => {
          const root = document.getElementById('root');
          const shell = document.querySelector('.app-shell');
          const sidebar = document.querySelector('.capy-sidebar');
          const themeBtn = document.querySelector('button.capy-dock-btn[aria-label^="外观："]');
          if (!root || root.innerHTML.length === 0 || !shell || !sidebar || !themeBtn) return null;
          return {
            title: document.title,
            dataTheme: document.documentElement.dataset.theme || '',
            shellRect: shell.getBoundingClientRect().toJSON(),
            sidebarRect: sidebar.getBoundingClientRect().toJSON(),
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
          };
        })()`,
        { label: 'hydrated application shell' },
      );

      ctx.assert.ok(hydrated.dataTheme === 'light' || hydrated.dataTheme === 'dark', 'Initial data-theme must resolve to light or dark');
      ctx.assert.ok(hydrated.shellRect.width > 0 && hydrated.shellRect.height > 0, 'App shell must have positive dimensions');
      ctx.assert.ok(hydrated.sidebarRect.width > 0 && hydrated.sidebarRect.height > 0, 'Sidebar must render visibly at 1280x720');
      ctx.assert.ok(hydrated.overflowX <= 1, `Unexpected horizontal overflow at 1280x720: ${hydrated.overflowX}px`);
      ctx.assertZeroErrors('boot-and-hydration');
      return hydrated;
    },
  },
  {
    id: 'theme-toggle-and-render',
    title: 'Light & dark theme toggle, data-theme mutation & contrast verification',
    suites: ['smoke', 'full'],
    status: 'active',
    async run(ctx) {
      await ctx.setViewport(1280, 720);
      const lightInfo = await applyThemeAndVerify(ctx, 'light');
      await ctx.captureScreenshot('smoke-light-1280x720.png', '基线浅色主题 1280×720');

      const darkInfo = await applyThemeAndVerify(ctx, 'dark');
      await ctx.captureScreenshot('smoke-dark-1280x720.png', '基线深色主题 1280×720');

      ctx.assert.notEqual(
        lightInfo.bodyBg,
        darkInfo.bodyBg,
        `Body background must differ between light (${lightInfo.bodyBg}) and dark (${darkInfo.bodyBg}) themes`,
      );
      ctx.assertZeroErrors('theme-toggle-and-render');
      return { light: lightInfo, dark: darkInfo };
    },
  },
  {
    id: 'viewport-baseline-1920x1080',
    title: '1920x1080 widescreen layout check & baseline screenshot',
    suites: ['smoke', 'full'],
    status: 'active',
    async run(ctx) {
      await ctx.setViewport(1920, 1080);
      const layout = await ctx.evaluate(
        `(() => {
          const shell = document.querySelector('.app-shell');
          const main = document.querySelector('.capy-workspace-stage');
          const sidebar = document.querySelector('.capy-sidebar');
          return {
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
            shellWidth: shell ? shell.getBoundingClientRect().width : 0,
            mainWidth: main ? main.getBoundingClientRect().width : 0,
            sidebarWidth: sidebar ? sidebar.getBoundingClientRect().width : 0,
          };
        })()`,
      );

      ctx.assert.equal(layout.innerWidth, 1920);
      ctx.assert.equal(layout.innerHeight, 1080);
      ctx.assert.ok(layout.overflowX <= 1, `Unexpected horizontal overflow at 1920x1080: ${layout.overflowX}px`);
      ctx.assert.ok(layout.mainWidth > 400 && layout.sidebarWidth > 160, 'Main workspace and sidebar must fit 1920x1080');
      await ctx.captureScreenshot('smoke-dark-1920x1080.png', '基线深色主题 1920×1080');
      ctx.assertZeroErrors('viewport-baseline-1920x1080');
      return layout;
    },
  },
  {
    id: 'settings-and-command-palette',
    title: 'Settings view navigation, search filter & Command Palette open/Escape dismiss',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ctx.setViewport(1280, 720);
      await applyThemeAndVerify(ctx, 'light');
      await ctx.clickSelector('button[aria-label="打开设置"]', 'open settings');
      await ctx.waitFor('Boolean(document.querySelector(".capy-theme-grid"))', {
        label: 'settings theme grid',
      });
      await ctx.setInputValue('.capy-settings-search-input', '外观', 'settings search input');
      await ctx.waitFor('Boolean(document.querySelector(".capy-settings-search-results"))', {
        label: 'settings search results',
      });
      await ctx.setInputValue('.capy-settings-search-input', '', 'clear settings search');

      await ctx.clickSelector('button[aria-label="打开命令面板"]', 'open command palette');
      await ctx.waitFor('Boolean(document.querySelector(".cmd-palette[role=\\"dialog\\"]"))', {
        label: 'command palette dialog open',
      });
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".cmd-palette[role=\\"dialog\\"]")', {
        label: 'command palette dialog closed',
      });
      ctx.assertZeroErrors('settings-and-command-palette');
      return { verified: true };
    },
  },
  {
    id: 'avatar-workshop',
    title: 'Avatar Workshop 4 modes (Preset/Emoji/Initial/Custom Canvas Crop -> /api/avatars) & EditCaptainModal',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ctx.setViewport(1280, 720);
      await applyThemeAndVerify(ctx, 'light');
      await ctx.clickSelector('button[aria-label="新建船长"]', 'open new captain modal');
      await ctx.waitFor('Boolean(document.querySelector(".avatar-studio-tabs"))', {
        label: 'AvatarStudio tabs inside NewCaptainModal',
      });

      // Mode 1: Preset icon + accent color
      await ctx.clickSelector('.avatar-preset-tile[title="跃迁推进"]', 'preset rocket icon');
      await ctx.clickSelector('.avatar-swatch-btn', 'preset accent swatch');
      const presetKind = await ctx.evaluate(
        'document.querySelector(".avatar-preview-kind .badge")?.textContent?.trim() || ""',
      );
      ctx.assert.ok(presetKind.includes('舰队图标'), `Expected preset badge label, got "${presetKind}"`);

      // Mode 2: Emoji badge
      await ctx.clickByText('.avatar-studio-tabs [role="tab"]', 'Emoji', 'AvatarStudio Emoji tab');
      await ctx.clickSelector('.avatar-emoji-btn', 'select emoji tile');
      const emojiKind = await ctx.evaluate(
        'document.querySelector(".avatar-preview-kind .badge")?.textContent?.trim() || ""',
      );
      ctx.assert.ok(emojiKind.includes('Emoji'), `Expected Emoji badge label, got "${emojiKind}"`);

      // Mode 3: Initials text badge
      await ctx.clickByText('.avatar-studio-tabs [role="tab"]', '文字', 'AvatarStudio Initials tab');
      await ctx.setInputValue('.avatar-inline-input-row input.field-input', '架构', 'custom initials input');
      const initialKind = await ctx.evaluate(
        'document.querySelector(".avatar-preview-kind .badge")?.textContent?.trim() || ""',
      );
      ctx.assert.ok(initialKind.includes('文字'), `Expected Initials badge label, got "${initialKind}"`);

      // Mode 4: Custom image Canvas cropper -> desktop.saveAvatar -> /api/avatars/<hash>.<ext>
      await ctx.clickByText('.avatar-studio-tabs [role="tab"]', '自定义图片', 'AvatarStudio Image tab');
      await ctx.waitFor('Boolean(document.querySelector(".avatar-tab-panel input[type=\\"file\\"]"))', {
        label: 'avatar hidden file input',
      });

      const uploadedIntoCropper = await ctx.evaluate(`(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 160;
        const g = canvas.getContext('2d');
        const grad = g.createLinearGradient(0, 0, 160, 160);
        grad.addColorStop(0, '#3b5bdb');
        grad.addColorStop(1, '#5c7cfa');
        g.fillStyle = grad;
        g.fillRect(0, 0, 160, 160);
        g.fillStyle = '#ffffff';
        g.beginPath();
        g.arc(80, 80, 42, 0, Math.PI * 2);
        g.fill();
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        const file = new File([blob], 'captain-avatar.png', { type: 'image/png' });
        const input = document.querySelector('.avatar-tab-panel input[type="file"]');
        const dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      ctx.assert.equal(uploadedIntoCropper, true);

      await ctx.waitFor(
        'Boolean(document.querySelector(".avatar-cropper-shell .avatar-crop-canvas") && document.querySelector(".avatar-crop-live-thumb"))',
        { label: 'AvatarStudio Canvas cropper stage' },
      );
      await ctx.setInputValue('.avatar-zoom-row input[type="range"]', '1.35', 'crop zoom slider');
      await ctx.captureScreenshot('full-avatar-studio-cropper-1280x720.png', '头像工坊 Canvas 裁切预览 1280×720');

      await ctx.clickByText('.avatar-crop-actions button.primary', '确认裁切并保存', 'confirm crop and save avatar');
      await ctx.waitFor(
        'Boolean(document.querySelector(".avatar-saved-hint") && document.querySelector(".avatar-preview-strip img[src*=\\"/api/avatars/\\"]"))',
        { label: 'saved custom /api/avatars image preview' },
      );

      // Submit NewCaptainModal and verify created captain renders /api/avatars/<hash> image
      await ctx.setInputValue('.modal-card input[placeholder*="架构总管"]', '核心架构师', 'captain alias input');
      await ctx.clickByText('.modal-footer button[type="submit"]', '创建船长', 'submit new captain');
      await ctx.waitFor('!document.querySelector(".modal-card")', { label: 'NewCaptainModal closed' });

      const avatarLoaded = await ctx.waitFor(
        `(() => {
          const imgs = Array.from(document.querySelectorAll('img[src*="/api/avatars/"]'));
          const loaded = imgs.filter((img) => img.complete && img.naturalWidth > 0);
          return loaded.length > 0 ? { count: loaded.length, src: loaded[0].getAttribute('src') } : null;
        })()`,
        { label: 'custom avatar <img> loaded from /api/avatars/' },
      );

      // Record created captain ID via snapshot WS RPC for downstream scenarios
      if (ctx.endpoint.token) {
        const ws = new WsRpcClient(`ws://127.0.0.1:${ctx.endpoint.port}/ws`, ctx.endpoint.token, ctx.opts.timeoutMs);
        await ws.open();
        try {
          const snap = await ws.rpc('state.snapshot', {});
          const created = (snap.captains || []).find((c) => c.alias === '核心架构师');
          if (created) ctx.state.seededCaptainId = created.jamId;
        } finally {
          ws.close();
        }
      }

      // Open EditCaptainModal via top captain tab avatar and verify edit flow
      await ctx.clickSelector('.capy-pane-tab-avatar[role="button"]', 'open EditCaptainModal');
      await ctx.waitFor('Boolean(document.querySelector(".edit-captain-modal-card[role=\\"dialog\\"]"))', {
        label: 'EditCaptainModal dialog open',
      });
      await ctx.setInputValue('.edit-captain-modal-card input[placeholder*="核心引擎"]', '核心引擎', 'groupTag input');
      await ctx.clickSelector('.edit-captain-modal-card input[aria-label="置顶船长"]', 'toggle pin captain');
      await ctx.captureScreenshot('full-edit-captain-modal-1280x720.png', '编辑船长弹窗与头像预览 1280×720');
      await ctx.clickByText('.edit-captain-modal-card button[type="submit"]', '保存修改', 'save EditCaptainModal');
      await ctx.waitFor('!document.querySelector(".edit-captain-modal-card")', {
        label: 'EditCaptainModal closed after save',
      });

      ctx.assertZeroErrors('avatar-workshop');
      return { avatarLoaded };
    },
  },
  {
    id: 'sidebar-views-and-sort',
    title: 'Sidebar List / Icon Grid (upper captains + lower crew) / full collapse & sorting',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      await ctx.setViewport(1280, 720);
      await applyThemeAndVerify(ctx, 'light');

      const ensureDisplayPopoverOpen = async () => {
        const isOpen = await ctx.evaluate('Boolean(document.querySelector(".sidebar-display-popover[role=\\"dialog\\"]"))');
        if (!isOpen) {
          await ctx.clickSelector('button[aria-label="显示与筛选"]', 'open sidebar display popover');
          await ctx.waitFor('Boolean(document.querySelector(".sidebar-display-popover[role=\\"dialog\\"]"))', {
            label: 'sidebar display popover open',
          });
        }
      };

      // 1. List mode + sort toggle inside display popover
      await ensureDisplayPopoverOpen();
      await ctx.clickByText('[role="tablist"][aria-label="侧栏视图模式"] button[role="tab"]', '列表', 'sidebar list mode');
      await ctx.waitFor('document.querySelectorAll(".capy-captain-row").length >= 3', {
        label: 'at least 3 captain rows in list mode',
      });
      const orderBeforeSort = await ctx.evaluate(
        'Array.from(document.querySelectorAll(".capy-captain-row .capy-captain-name")).map((el) => el.textContent.trim())',
      );
      await ensureDisplayPopoverOpen();
      await ctx.clickSelector('[role="group"][aria-label="排序方式"] button[title="按名称"]', 'sort by name');
      await ctx.waitFor(
        'Boolean(document.querySelector("[role=\\"group\\"][aria-label=\\"排序方式\\"] button[title=\\"按名称\\"]")?.classList.contains("active"))',
        { label: 'sort by name button active' },
      );
      const orderByName = await ctx.evaluate(
        'Array.from(document.querySelectorAll(".capy-captain-row .capy-captain-name")).map((el) => el.textContent.trim())',
      );
      ctx.assert.equal(orderByName.length, orderBeforeSort.length);

      // 2. Rapid consecutive sortBy switches -> immediate Icon Grid mode switch & 450ms flicker stability check
      await ensureDisplayPopoverOpen();
      const rapidStability = await ctx.evaluate(
        `(async () => {
          const clickSortRapid = (label) => {
            const btn = document.querySelector(\`[role="group"][aria-label="排序方式"] button[title="\${label}"]\`);
            if (!btn) throw new Error('missing sort button: ' + label);
            btn.click();
          };
          const findModeTab = (text) =>
            Array.from(
              document.querySelectorAll('[role="tablist"][aria-label="侧栏视图模式"] button[role="tab"]'),
            ).find((el) => (el.textContent || '').includes(text));

          clickSortRapid('最近活跃');
          await new Promise((r) => setTimeout(r, 12));
          clickSortRapid('手动排序');
          await new Promise((r) => setTimeout(r, 8));

          const gridBtn = findModeTab('网格');
          if (!gridBtn) throw new Error('missing grid mode button');
          gridBtn.click();

          const start = Date.now();
          let sawGridMounted = false;
          const flickers = [];
          while (Date.now() - start < 450) {
            await new Promise((r) => requestAnimationFrame(r));
            const curGridBtn = findModeTab('网格');
            const gridSelected = curGridBtn?.getAttribute('aria-selected') === 'true';
            const gridCardCount = document.querySelectorAll('.sidebar-captain-card').length;
            const listRowCount = document.querySelectorAll('.capy-captain-row').length;
            const manualBtnActive = Boolean(
              document
                .querySelector('[role="group"][aria-label="排序方式"] button[title="手动排序"]')
                ?.classList.contains('active'),
            );
            if (gridSelected && gridCardCount >= 3 && listRowCount === 0 && manualBtnActive) {
              sawGridMounted = true;
            } else if (sawGridMounted) {
              flickers.push({
                elapsedMs: Date.now() - start,
                gridSelected,
                gridCardCount,
                listRowCount,
                manualBtnActive,
              });
            }
          }

          return {
            sawGridMounted,
            flickers,
            finalGridSelected: findModeTab('网格')?.getAttribute('aria-selected') === 'true',
            finalGridCardCount: document.querySelectorAll('.sidebar-captain-card').length,
            finalListRowCount: document.querySelectorAll('.capy-captain-row').length,
            finalHasCrewPanel: Boolean(document.querySelector('.sidebar-grid-crew-panel')),
            finalManualActive: Boolean(
              document
                .querySelector('[role="group"][aria-label="排序方式"] button[title="手动排序"]')
                ?.classList.contains('active'),
            ),
          };
        })()`,
      );
      ctx.assert.equal(
        rapidStability.sawGridMounted,
        true,
        `Expected grid mode to mount after rapid sortBy -> mode switch: ${JSON.stringify(rapidStability)}`,
      );
      ctx.assert.equal(
        rapidStability.flickers.length,
        0,
        `Sidebar mode flickered/reverted during 450ms settle window: ${JSON.stringify(rapidStability.flickers)}`,
      );
      ctx.assert.equal(
        rapidStability.finalGridSelected,
        true,
        `Sidebar did not stay in grid mode after rapid sortBy -> mode switch: ${JSON.stringify(rapidStability)}`,
      );
      ctx.assert.ok(
        rapidStability.finalGridCardCount >= 3 && rapidStability.finalHasCrewPanel,
        `Expected grid cards & lower crew panel after settle: ${JSON.stringify(rapidStability)}`,
      );
      ctx.assert.equal(
        rapidStability.finalManualActive,
        true,
        `Expected sortBy to settle on manual after rapid switches: ${JSON.stringify(rapidStability)}`,
      );
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".sidebar-display-popover")', {
        label: 'sidebar display popover closed',
      });

      // Select 核心架构师 card so lower panel lists CREW-1 and CREW-2
      await ctx.clickByText('.sidebar-captain-card', '核心架构师', 'select 核心架构师 grid card');
      await ctx.waitFor('document.querySelectorAll(".sidebar-grid-crew-panel .capy-crew-row").length >= 2', {
        label: 'lower grid crew panel showing 2 crew rows',
      });
      await ctx.captureScreenshot('full-sidebar-grid-light-1280x720.png', '侧栏图标网格（上下分区：大头像网格+下属船员）1280×720');

      // 3. Full sidebar collapse & expand (ce755d2)
      await ctx.clickSelector('button[aria-label="收起左侧栏"]', 'collapse sidebar completely');
      const collapsedMetrics = await ctx.waitFor(
        `(() => {
          const aside = document.querySelector('aside.capy-sidebar');
          const bodyRowClosed = document.querySelector('.capy-body-row.sidebar-closed');
          const expandBtn = document.querySelector('button[aria-label="展开左侧栏"]');
          return !aside && bodyRowClosed && expandBtn ? { collapsed: true } : null;
        })()`,
        { label: 'sidebar completely collapsed' },
      );
      await ctx.captureScreenshot('full-sidebar-collapsed-1280x720.png', '侧栏完全收起态 1280×720');

      // Expand back to List mode for downstream scenarios
      await ctx.clickSelector('button[aria-label="展开左侧栏"]', 'expand sidebar');
      await ctx.waitFor('Boolean(document.querySelector("aside.capy-sidebar"))', {
        label: 'sidebar expanded',
      });
      await ensureDisplayPopoverOpen();
      await ctx.clickByText('[role="tablist"][aria-label="侧栏视图模式"] button[role="tab"]', '列表', 'restore list view');
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".sidebar-display-popover")', {
        label: 'sidebar display popover closed after restore',
      });
      await ctx.waitFor('document.querySelectorAll(".capy-captain-row").length >= 3', {
        label: 'sidebar restored to list mode',
      });

      ctx.assertZeroErrors('sidebar-views-and-sort');
      return { orderBeforeSort, orderByName, collapsedMetrics };
    },
  },
  {
    id: 'genui-rich-rendering',
    title: 'OpenUI interactive card + Mermaid SVG + KaTeX math + PrismLight CodeBlock (Light & Dark)',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      await ctx.setViewport(1280, 720);
      await applyThemeAndVerify(ctx, 'light');
      await ctx.clickByText('.capy-captain-row', '核心架构师', 'open 核心架构师 chat');

      // Wait for all 4 lazy-loaded rich engines to finish rendering cleanly
      const genuiStats = await ctx.waitFor(
        `(() => {
          const openui = document.querySelector('.capy-openui-scope');
          const openuiError = openui?.querySelector('.genui-fallback-error');
          const openuiBtn = Array.from(openui?.querySelectorAll('button') || []).find((b) =>
            (b.textContent || '').includes('注入下一步验证')
          );
          const mermaidSvg = document.querySelector('.capy-mermaid-card .capy-mermaid-svg-wrap svg');
          const mermaidErr = document.querySelector('.capy-mermaid-card .genui-fallback-error');
          const katexNodes = document.querySelectorAll('.md-math-rendered .katex');
          const codeCard = document.querySelector('.capy-code-card');
          const mdImg = document.querySelector('.md-body img.md-image');
          if (!openui || openuiError || !openuiBtn || !mermaidSvg || mermaidErr || katexNodes.length < 2 || !codeCard || !mdImg || !mdImg.complete || mdImg.naturalWidth === 0) {
            return null;
          }
          const svgRect = mermaidSvg.getBoundingClientRect();
          if (svgRect.width < 20 || svgRect.height < 20) return null;
          return {
            openuiRendered: true,
            mermaidSvgBox: { width: Math.round(svgRect.width), height: Math.round(svgRect.height) },
            katexCount: katexNodes.length,
            codeLang: codeCard.querySelector('.md-code-lang')?.textContent?.trim() || '',
            imgNaturalWidth: mdImg.naturalWidth,
          };
        })()`,
        { label: 'OpenUI, Mermaid SVG, KaTeX, PrismLight & Markdown image rendered' },
      );

      const assertOpenUiButtonStyled = async (themeLabel) => {
        const styleCheck = await ctx.evaluate(`(() => {
          const openui = document.querySelector('.capy-openui-scope');
          const btn = Array.from(openui?.querySelectorAll('button') || []).find((b) =>
            (b.textContent || '').includes('注入下一步验证')
          );
          if (!btn) return { found: false };
          const cs = getComputedStyle(btn);
          const rect = btn.getBoundingClientRect();
          return {
            found: true,
            className: String(btn.className || ''),
            backgroundColor: cs.backgroundColor,
            color: cs.color,
            paddingTop: Number.parseFloat(cs.paddingTop) || 0,
            paddingBottom: Number.parseFloat(cs.paddingBottom) || 0,
            paddingLeft: Number.parseFloat(cs.paddingLeft) || 0,
            paddingRight: Number.parseFloat(cs.paddingRight) || 0,
            borderTopWidth: Number.parseFloat(cs.borderTopWidth) || 0,
            borderRadius: cs.borderRadius,
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          };
        })()`);
        ctx.assert.equal(styleCheck.found, true, `OpenUI <Button> not found (${themeLabel})`);
        ctx.assert.ok(
          styleCheck.backgroundColor &&
            styleCheck.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
            styleCheck.backgroundColor !== 'transparent',
          `OpenUI <Button> (${themeLabel}) must have a non-transparent backgroundColor from @layer openui, got "${styleCheck.backgroundColor}" (className="${styleCheck.className}")`,
        );
        ctx.assert.ok(
          (styleCheck.paddingTop > 0 && styleCheck.paddingLeft > 0) || styleCheck.borderTopWidth > 0,
          `OpenUI <Button> (${themeLabel}) lost padding/border (global unlayered button reset override?), got padding=${styleCheck.paddingTop}x${styleCheck.paddingLeft}, borderTop=${styleCheck.borderTopWidth}`,
        );
        ctx.assert.ok(
          styleCheck.height >= 22,
          `OpenUI <Button> (${themeLabel}) rendered too short (${styleCheck.height}px), expected >= 22px`,
        );
        return styleCheck;
      };
      const openuiBtnStyleLight = await assertOpenUiButtonStyled('light');

      // Test OpenUI interactive @ToAssistant button -> opens security confirm bar -> fill into composer
      await ctx.evaluate(`(() => {
        const openui = document.querySelector('.capy-openui-scope');
        const btn = Array.from(openui.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('注入下一步验证')
        );
        btn.scrollIntoView({ block: 'center' });
        btn.click();
      })()`);
      await ctx.waitFor(
        `(() => {
          const bar = document.querySelector('.capy-genui-confirm-bar[role="alert"]');
          return bar && (bar.textContent || '').includes('继续执行下一项验证');
        })()`,
        { label: 'OpenUI send_prompt confirmation bar' },
      );
      await ctx.clickByText('.capy-genui-confirm-actions button', '填回编辑框', 'fill OpenUI prompt into composer');
      const composerVal = await ctx.waitFor(
        `(() => {
          const ta = document.querySelector('textarea.composer-textarea');
          return ta && ta.value.includes('继续执行下一项验证') ? ta.value : null;
        })()`,
        { label: 'OpenUI prompt filled into composer textarea' },
      );
      // Dismiss any existing toast before subsequent scenarios
      await ctx.evaluate(`document.querySelectorAll('.toast-card button[aria-label="关闭通知"]').forEach((b) => b.click())`);

      // Toggle CodeHighlightBlock line numbers button
      await ctx.clickSelector('.capy-code-card button.md-code-toggle-btn', 'toggle code line numbers');

      // Capture Light theme GenUI screenshot
      await ctx.evaluate(`(() => {
        const openui = document.querySelector('.capy-openui-scope');
        openui?.scrollIntoView({ block: 'start' });
      })()`);
      await ctx.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
      await ctx.captureScreenshot('full-genui-light-1280x720.png', 'OpenUI/Mermaid/KaTeX/PrismLight 浅色主题渲染 1280×720');

      // Switch to Dark theme and verify Mermaid + OpenUI re-render cleanly
      await applyThemeAndVerify(ctx, 'dark');
      await ctx.waitFor(
        'Boolean(document.querySelector(".capy-mermaid-card .capy-mermaid-svg-wrap svg") && document.querySelector(".capy-openui-scope"))',
        { label: 'GenUI & Mermaid dark theme re-render' },
      );
      const openuiBtnStyleDark = await assertOpenUiButtonStyled('dark');
      await ctx.captureScreenshot('full-genui-dark-1280x720.png', 'OpenUI/Mermaid/KaTeX/PrismLight 深色主题渲染 1280×720');

      ctx.assertZeroErrors('genui-rich-rendering');
      return { genuiStats, openuiBtnStyleLight, openuiBtnStyleDark, composerVal };
    },
  },
  {
    id: 'artifacts-panel',
    title: 'BridgePanel Artifacts Center preview at 1920x1080 in dark & light themes',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      await ctx.setViewport(1920, 1080);

      const hasBridgePanel = await ctx.evaluate('Boolean(document.querySelector(".bridge-panel"))');
      if (!hasBridgePanel) {
        const hasBridgeToggle = await ctx.evaluate(
          'Boolean(document.querySelector("button[aria-label=\\"展开右侧分屏或舰桥面板\\"]"))',
        );
        if (hasBridgeToggle) {
          await ctx.clickSelector('button[aria-label="展开右侧分屏或舰桥面板"]', 'open bridge panel');
        }
      }

      // If split crew pane is currently active on the right, click its quick 产物 button; otherwise click BridgePanel 产物 tab
      const hasBridgeTabs = await ctx.evaluate('Boolean(document.querySelector(".bridge-panel .capy-side-tabs"))');
      if (hasBridgeTabs) {
        await ctx.clickByText('.bridge-panel .capy-side-tabs [role="tab"]', '产物', 'BridgePanel Artifacts tab');
      } else {
        await ctx.clickByText('button[role="tab"]', '产物', 'Artifacts tab');
      }

      await ctx.waitFor(
        `(() => {
          const root = document.querySelector('.capy-artifacts-root');
          const items = document.querySelectorAll('.capy-artifacts-list [role="option"]');
          const stageOpenUi = document.querySelector('.capy-artifacts-stage .capy-openui-scope');
          return root && items.length > 0 && stageOpenUi ? { itemCount: items.length } : null;
        })()`,
        { label: 'Artifacts Center list and OpenUI stage preview' },
      );
      await ctx.captureScreenshot('full-artifacts-dark-1920x1080.png', 'BridgePanel 产物中心深色主题 1920×1080');

      await applyThemeAndVerify(ctx, 'light');
      await ctx.waitFor('Boolean(document.querySelector(".capy-artifacts-stage .capy-openui-scope"))', {
        label: 'Artifacts OpenUI stage in light theme',
      });
      await ctx.captureScreenshot('full-artifacts-light-1920x1080.png', 'BridgePanel 产物中心浅色主题 1920×1080');

      ctx.assertZeroErrors('artifacts-panel');
      return { verified: true };
    },
  },
  {
    id: 'toast-notifications',
    title: 'ImageLightbox zoom & copy triggering global Toast stack + dismissal',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      await ctx.setViewport(1280, 720);
      await applyThemeAndVerify(ctx, 'light');

      await ctx.clickSelector('.md-body img.md-image', 'open ImageLightbox from markdown image');
      await ctx.waitFor(
        `(() => {
          const overlay = document.querySelector('.lightbox-overlay[role="dialog"]');
          const img = overlay?.querySelector('img.lightbox-img');
          return overlay && img && img.complete && img.naturalWidth > 0 ? true : null;
        })()`,
        { label: 'ImageLightbox dialog loaded' },
      );

      await ctx.clickSelector('.lightbox-overlay button[aria-label="放大"]', 'zoom in ImageLightbox');
      const zoomText = await ctx.evaluate(
        'document.querySelector(".lightbox-zoom-readout")?.textContent?.trim() || ""',
      );
      ctx.assert.notEqual(zoomText, '适应', `Expected zoom readout after zoomIn, got "${zoomText}"`);

      // Click copy inside ImageLightbox -> triggers real emitCaptainToast notification
      await ctx.clickByText('.lightbox-controls button.lightbox-btn', '复制', 'copy in ImageLightbox');
      const toastInfo = await ctx.waitFor(
        `(() => {
          const card = document.querySelector('.toast-card');
          const msg = card?.querySelector('.toast-message')?.textContent?.trim() || '';
          return card && msg ? { msg, classes: card.className } : null;
        })()`,
        { label: 'Toast card rendered from ImageLightbox copy action' },
      );

      // Verify .toast-viewport z-index > .lightbox-overlay z-index and toast is topmost visually
      const toastStacking = await ctx.evaluate(`(async () => {
        await new Promise((r) => setTimeout(r, 220));
        const viewport = document.querySelector('.toast-viewport');
        const card = document.querySelector('.toast-card');
        const overlay = document.querySelector('.lightbox-overlay');
        if (!viewport || !card || !overlay) {
          return {
            ready: false,
            hasViewport: Boolean(viewport),
            hasCard: Boolean(card),
            hasOverlay: Boolean(overlay),
          };
        }
        const vpZRaw = getComputedStyle(viewport).zIndex;
        const ovZRaw = getComputedStyle(overlay).zIndex;
        const vpZ = Number.parseFloat(vpZRaw);
        const ovZ = Number.parseFloat(ovZRaw);
        const rect = card.getBoundingClientRect();
        const cx = Math.round(rect.left + rect.width / 2);
        const cy = Math.round(rect.top + rect.height / 2);
        const hit = document.elementFromPoint(cx, cy);
        const visibleAboveOverlay = Boolean(hit && (card === hit || card.contains(hit)));
        return {
          ready: true,
          toastViewportZRaw: vpZRaw,
          toastViewportZ: Number.isFinite(vpZ) ? vpZ : null,
          lightboxOverlayZRaw: ovZRaw,
          lightboxOverlayZ: Number.isFinite(ovZ) ? ovZ : null,
          hitTag: hit ? hit.tagName : null,
          hitClass: hit ? String(hit.className || '') : null,
          visibleAboveOverlay,
          cardRect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        };
      })()`);
      ctx.assert.equal(toastStacking.ready, true, `Missing toast/lightbox nodes: ${JSON.stringify(toastStacking)}`);
      ctx.assert.ok(
        toastStacking.toastViewportZ !== null &&
          toastStacking.lightboxOverlayZ !== null &&
          toastStacking.toastViewportZ > toastStacking.lightboxOverlayZ,
        `.toast-viewport z-index (${toastStacking.toastViewportZRaw}) must exceed .lightbox-overlay z-index (${toastStacking.lightboxOverlayZRaw})`,
      );
      ctx.assert.equal(
        toastStacking.visibleAboveOverlay,
        true,
        `Toast card is occluded by ${toastStacking.hitTag}.${toastStacking.hitClass} above .lightbox-overlay`,
      );

      await ctx.captureScreenshot('full-lightbox-toast-1280x720.png', '图片灯箱缩放与全局 Toast 通知 1280×720');

      await ctx.clickSelector('.toast-card button[aria-label="关闭通知"]', 'dismiss toast notification');
      await ctx.waitFor('!document.querySelector(".toast-card")', { label: 'Toast dismissed' });

      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".lightbox-overlay")', { label: 'ImageLightbox closed' });

      ctx.assertZeroErrors('toast-notifications');
      return { zoomText, toastInfo, toastStacking };
    },
  },
  {
    id: 'keyboard-shortcuts',
    title: 'Ctrl+K Command Palette fuzzy highlight, Ctrl+1..2 captain switch & Ctrl+/ ShortcutsHelpModal',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      await ctx.setViewport(1280, 720);
      await applyThemeAndVerify(ctx, 'light');

      // Blur textarea before firing global shortcuts so editable-gated shortcuts trigger accurately
      await ctx.evaluate('document.activeElement && document.activeElement.blur && document.activeElement.blur()');

      // 1. Ctrl+K Command Palette + fuzzy highlight <mark class="cmd-palette-hl">
      await ctx.pressKey('k', 'KeyK', 2, 75);
      await ctx.waitFor('Boolean(document.querySelector(".cmd-palette[role=\\"dialog\\"]"))', {
        label: 'Command Palette opened via Ctrl+K',
      });
      await ctx.setInputValue('.cmd-palette-input', '核架', 'Command Palette fuzzy query');
      const markCount = await ctx.waitFor(
        `(() => {
          const marks = document.querySelectorAll('.cmd-palette mark.cmd-palette-hl');
          return marks.length > 0 ? marks.length : null;
        })()`,
        { label: 'Command Palette fuzzy highlight <mark>' },
      );
      await ctx.captureScreenshot('full-command-palette-1280x720.png', 'Ctrl+K 命令面板模糊匹配高亮 1280×720');
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".cmd-palette[role=\\"dialog\\"]")', {
        label: 'Command Palette closed via Escape',
      });

      // 2. Ctrl+2 -> switch to 2nd captain, Ctrl+1 -> switch back to 1st captain
      await ctx.pressKey('2', 'Digit2', 2, 50);
      await new Promise((r) => setTimeout(r, 150));
      await ctx.pressKey('1', 'Digit1', 2, 49);
      await new Promise((r) => setTimeout(r, 150));

      // 3. Ctrl+/ -> ShortcutsHelpModal verifying single source of truth entries
      await ctx.pressKey('/', 'Slash', 2, 191);
      const helpContent = await ctx.waitFor(
        `(() => {
          const modal = document.querySelector('.modal-card');
          if (!modal) return null;
          const txt = modal.textContent || '';
          return txt.includes('快捷键指南') ? txt : null;
        })()`,
        { label: 'ShortcutsHelpModal opened via Ctrl+/' },
      );
      ctx.assert.ok(
        helpContent.includes('Ctrl+1..9') || helpContent.includes('⌘1..9'),
        'ShortcutsHelpModal missing Ctrl+1..9 / ⌘1..9',
      );
      ctx.assert.ok(helpContent.includes('Shift + Enter'), 'ShortcutsHelpModal missing Shift + Enter');
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".modal-card")', {
        label: 'ShortcutsHelpModal closed via Escape',
      });

      ctx.assertZeroErrors('keyboard-shortcuts');
      return { markCount };
    },
  },
  {
    id: 'viewport-responsive-matrix',
    title: '1280x720 and 1920x1080 responsive layout & zero horizontal overflow across light/dark',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      const matrix = [];
      for (const [w, h] of [
        [1280, 720],
        [1920, 1080],
      ]) {
        for (const theme of ['light', 'dark']) {
          await ctx.setViewport(w, h);
          await applyThemeAndVerify(ctx, theme);
          const metrics = await ctx.evaluate(
            `(() => {
              const shell = document.querySelector('.app-shell');
              const sidebar = document.querySelector('.capy-sidebar');
              const main = document.querySelector('.capy-workspace-stage');
              return {
                width: window.innerWidth,
                height: window.innerHeight,
                overflowX: document.documentElement.scrollWidth - window.innerWidth,
                shellW: shell ? Math.round(shell.getBoundingClientRect().width) : 0,
                sidebarW: sidebar ? Math.round(sidebar.getBoundingClientRect().width) : 0,
                mainW: main ? Math.round(main.getBoundingClientRect().width) : 0,
              };
            })()`,
          );
          ctx.assert.equal(metrics.width, w);
          ctx.assert.equal(metrics.height, h);
          ctx.assert.ok(
            metrics.overflowX <= 1,
            `Horizontal overflow in ${theme} ${w}x${h}: ${metrics.overflowX}px`,
          );
          ctx.assert.ok(metrics.sidebarW > 0 && metrics.mainW > 300, `Invalid pane widths in ${w}x${h}`);
          matrix.push({ theme, ...metrics });
        }
      }
      ctx.assertZeroErrors('viewport-responsive-matrix');
      return { matrix };
    },
  },
];

function selectScenarios(opts) {
  const inSuite = SCENARIOS.filter((s) => s.suites.includes(opts.suite));
  if (!opts.scenarios) return inSuite;
  const matched = SCENARIOS.filter((s) => opts.scenarios.has(s.id));
  const missing = [...opts.scenarios].filter((id) => !SCENARIOS.some((s) => s.id === id));
  assert.equal(missing.length, 0, `Unknown scenario ID(s): ${missing.join(', ')}`);
  return matched;
}

export async function runUiVerification(opts) {
  const browser = await detectBrowser(opts.browser);
  log(`Browser driver: ${browser.kind} (${browser.browserPath}) via ${browser.driver}`);

  let bundleCheck = null;
  if (!opts.skipBundleCheck) {
    bundleCheck = verifyUiBundle(opts.bundle);
    if (bundleCheck.mode === 'multi-file') {
      log(
        `Bundle check passed (multi-file): initial entry ${bundleCheck.initialEntryBytes} bytes (${bundleCheck.initialEntryMib} MiB < 2.5 MiB; index.html + ${bundleCheck.entryAssetRefs.length} entry ref(s)), total dist/ui ${bundleCheck.totalBytes} bytes (${bundleCheck.totalMib} MiB), ${bundleCheck.jsChunks} JS chunk(s), ${bundleCheck.cssAssets} CSS asset(s), ${bundleCheck.totalFiles} file(s), zero external script/link tags`,
      );
    } else {
      log(
        `Bundle check passed (single-file): ${bundleCheck.bytes} bytes (${bundleCheck.mib} MiB < 5 MiB), zero external script/link tags`,
      );
    }
  }

  const selectedScenarios = selectScenarios(opts);
  if (opts.dryRun) {
    if (!opts.url) {
      assert.ok(fs.existsSync(opts.exe), `Desktop executable not found for --dry-run: ${opts.exe}`);
    }
    log(
      `Dry-run passed: suite=${opts.suite}, scenarios=${selectedScenarios.map((s) => `${s.id}(${s.status})`).join(', ')}, target=${opts.url || opts.exe}`,
    );
    return {
      dryRun: true,
      browser,
      bundleCheck,
      scenarios: selectedScenarios.map((s) => ({ id: s.id, status: s.status })),
      screenshots: [],
    };
  }

  const tempRoot = createOwnedTempRoot();
  let serverChild = null;
  let browserChild = null;
  let cdp = null;
  let cleaningPromise = null;

  const cleanup = async () => {
    if (cleaningPromise) return cleaningPromise;
    cleaningPromise = (async () => {
      const gracefulBrowserClose =
        cdp && cdp.ws.readyState === WebSocket.OPEN ? () => cdp.send('Browser.close') : null;
      await stopChildProcess(browserChild, gracefulBrowserClose);
      if (cdp) cdp.close();
      await stopChildProcess(serverChild);
      await cleanupOwnedTempRoot(tempRoot.runRoot);
    })();
    return cleaningPromise;
  };

  const makeSignalHandler = (signal, exitCode) => () => {
    log(`Received ${signal}, cleaning up owned subprocesses and temporary directory...`);
    cleanup()
      .catch((err) => {
        console.error(`[verify-ui] Cleanup error on ${signal}:`, err);
      })
      .finally(() => {
        process.exit(exitCode);
      });
  };

  const onSigInt = makeSignalHandler('SIGINT', 130);
  const onSigTerm = makeSignalHandler('SIGTERM', 143);
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);

  try {
    let endpoint;
    if (opts.url) {
      endpoint = { url: opts.url, port: Number(new URL(opts.url).port) || 80, token: null };
      log(`Using existing URL: ${endpoint.url}`);
    } else {
      const started = await spawnHeadlessServer(opts.exe, tempRoot.dataDir, opts.timeoutMs);
      serverChild = started.child;
      endpoint = started.endpoint;
      log(`Headless server listening at ${endpoint.url}`);
    }

    const browserStarted = await spawnHeadlessBrowser(
      browser.browserPath,
      tempRoot.browserProfileDir,
      opts.timeoutMs,
    );
    browserChild = browserStarted.child;

    cdp = new CdpClient(browserStarted.wsUrl, opts.timeoutMs);
    await cdp.open();
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);

    const restartServerWithSeed = opts.url
      ? null
      : async (seedFn) => {
          await stopChildProcess(serverChild);
          serverChild = null;
          await seedFn(tempRoot.dataDir);
          const restarted = await spawnHeadlessServer(opts.exe, tempRoot.dataDir, opts.timeoutMs);
          serverChild = restarted.child;
          endpoint = restarted.endpoint;
          ctx.endpoint = endpoint;
          log(`Headless server restarted with seeded fixtures at ${endpoint.url}`);
          return endpoint;
        };

    const ctx = createPageContext({
      cdp,
      sessionId,
      screenshotDir: opts.screenshotDir,
      endpoint,
      opts,
      restartServerWithSeed,
    });

    const results = [];
    for (const scenario of selectedScenarios) {
      if (scenario.status !== 'active' || typeof scenario.run !== 'function') {
        if (opts.strictFull) {
          throw new Error(`Reserved scenario "${scenario.id}" is not implemented (${scenario.pendingWave || 'future wave'})`);
        }
        log(`[SKIPPED/RESERVED] ${scenario.id} (${scenario.pendingWave || 'future wave'}): ${scenario.title}`);
        results.push({ id: scenario.id, status: 'reserved' });
        continue;
      }
      log(`[RUN] ${scenario.id} — ${scenario.title}`);
      const detail = await scenario.run(ctx);
      results.push({ id: scenario.id, status: 'passed', detail });
      log(`[PASS] ${scenario.id}`);
    }

    ctx.assertZeroErrors('final-suite-check');

    for (const shot of ctx.screenshots) {
      log(`Screenshot: ${shot.path} | ${shot.description} (${shot.bytes} bytes)`);
    }
    log(
      `Verification complete (suite=${opts.suite}): ${results.filter((r) => r.status === 'passed').length} passed, ${results.filter((r) => r.status === 'reserved').length} reserved, 0 console.error, 0 uncaught exceptions.`,
    );

    return {
      dryRun: false,
      browser,
      bundleCheck,
      results,
      screenshots: ctx.screenshots,
      consoleErrors: ctx.consoleErrors,
      uncaughtExceptions: ctx.uncaughtExceptions,
    };
  } finally {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    await cleanup();
    log(`Cleaned temporary root: ${tempRoot.runRoot} (exists=${fs.existsSync(tempRoot.runRoot)})`);
  }
}

const isCliEntry =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isCliEntry) {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[verify-ui] Argument error: ${err.message}`);
    process.exit(1);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  runUiVerification(opts).catch((err) => {
    console.error('[verify-ui] FAILED:', err);
    process.exit(1);
  });
}
