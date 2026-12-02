// Assemble a self-contained dsh Host runtime into dist/runtime for the packaged
// captain-desktop.exe layout:
//
//   dist/captain-desktop.exe
//   dist/runtime/deepseek-harness/   apps/cli/lib/bin.js boot closure, pnpm link graph recreated as junctions
//   dist/runtime/node/node.exe       vendored Node.js runtime
//
// The assembler never writes to the vendored source tree. It computes the
// static dependency closure of apps/cli (dependencies + optionalDependencies +
// resolvable peerDependencies), copies every reached package verbatim except
// node_modules link farms and top-level tests/ directories, then recreates the
// exact symlinks the resolution walk used as NTFS junctions. Junctions are
// absolute-path reparse points, so a relocated tree must be re-linked with
// `--relink` (the manifest dist/runtime/captain-runtime-links.json travels with
// the tree for that purpose). See docs/PACKAGING.md.
//
// Usage:
//   node scripts/assemble-runtime.mjs [--source <harness-tree>] [--dest <runtime-dir>]
//                                     [--node-bin <node.exe>] [--include-office-native]
//   node scripts/assemble-runtime.mjs --relink <runtime-dir>
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');

const DEFAULT_SOURCE = 'C:/AI/Deepseek-Harness-Desktop/vendor/deepseek-harness';
const DEFAULT_NODE_BIN = 'C:/Program Files/nodejs/node.exe';
// office-to-pdf falls back to the WASM engine when the per-platform native
// engine package is absent (verified in @deepseek-ai/libreoffice-kit lib/index.js
// resolveEngine: MODULE_NOT_FOUND on the native package continues to the wasm
// engine). The native win32-x64 engine is ~190 MiB; the WASM engine stays.
const OFFICE_NATIVE_UNIT_PATTERN = /^node_modules\/\.pnpm\/@deepseek-ai\+libreoffice-kit-win32-x64@/;
const MIN_C_FREE_GIB = 50;

function parseArgs(argv) {
  const args = { source: DEFAULT_SOURCE, dest: path.join(repoRoot, 'dist', 'runtime'), nodeBin: DEFAULT_NODE_BIN, includeOfficeNative: false, relink: null };
  for (let i = 2; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--include-office-native') { args.includeOfficeNative = true; continue; }
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    i += 1;
    if (flag === '--source') args.source = value;
    else if (flag === '--dest') args.dest = value;
    else if (flag === '--node-bin') args.nodeBin = value;
    else if (flag === '--relink') args.relink = value;
    else throw new Error(`unknown flag ${flag}`);
  }
  return args;
}

const posix = (p) => p.split(path.sep).join('/');
function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}
function readPkg(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); }
  catch { return null; }
}

/** Node-style resolution of dep from importer dir, walking node_modules up to the harness root. */
function resolveDep(harnessRoot, fromDir, dep) {
  let dir = fromDir;
  while (inside(harnessRoot, dir)) {
    const candidate = path.join(dir, 'node_modules', ...dep.split('/'));
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Static dependency closure from apps/cli. Returns visited package real dirs,
 * the exact resolution links used, and diagnostics. Missing optional deps are
 * foreign-platform packages pnpm never installed on this machine; missing
 * peers are genuinely optional. Both are reported, neither is fatal.
 */
function walkClosure(harnessRoot) {
  const visited = new Map();
  const resolutions = new Map(); // root-relative linkPath -> {target, dep, kind, from}
  const missing = [];
  const queue = [path.join(harnessRoot, 'apps/cli')];
  while (queue.length) {
    const pkgDir = queue.shift();
    let real;
    try { real = fs.realpathSync(pkgDir); } catch { continue; }
    if (visited.has(real)) continue;
    const pkg = readPkg(real);
    if (!pkg) { missing.push({ from: posix(path.relative(harnessRoot, real)), dep: '(package.json)', kind: 'manifest' }); continue; }
    visited.set(real, pkg);
    for (const [field, kind] of [['dependencies', 'dep'], ['optionalDependencies', 'optional'], ['peerDependencies', 'peer']]) {
      for (const dep of Object.keys(pkg[field] ?? {})) {
        const linkPath = resolveDep(harnessRoot, real, dep);
        if (!linkPath) { missing.push({ from: posix(path.relative(harnessRoot, real)), dep, kind }); continue; }
        let target;
        try { target = fs.realpathSync(linkPath); } catch { missing.push({ from: posix(path.relative(harnessRoot, real)), dep, kind: `${kind}-dangling` }); continue; }
        if (!inside(harnessRoot, target)) { missing.push({ from: posix(path.relative(harnessRoot, real)), dep, kind: `${kind}-external`, target }); continue; }
        const relLink = posix(path.relative(harnessRoot, linkPath));
        if (!resolutions.has(relLink)) resolutions.set(relLink, { target: posix(path.relative(harnessRoot, target)), dep, kind, from: posix(path.relative(harnessRoot, real)) });
        if (!visited.has(target)) queue.push(target);
      }
    }
  }
  return { visited, resolutions, missing };
}

function measureDir(dir) {
  let bytes = 0, files = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) { files += 1; try { bytes += fs.lstatSync(p).size; } catch { /* race with rebuild */ } }
    }
  }
  return { bytes, files };
}

async function rmWithRetry(target, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try { await fsp.rm(target, { recursive: true, force: true }); return; }
    catch (err) {
      const code = err?.code ?? '';
      if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(code) || i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
}

/** Parallel file copy pool. */
async function copyFiles(tasks, concurrency = 48) {
  let index = 0, copied = 0;
  async function worker() {
    while (index < tasks.length) {
      const task = tasks[index]; index += 1;
      await fsp.mkdir(path.dirname(task.to), { recursive: true });
      await fsp.copyFile(task.from, task.to);
      copied += 1;
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  return copied;
}

/**
 * Inventory one package dir for copying. Files under node_modules are skipped
 * (the pnpm link farm is recreated from resolution records); real nested
 * directories are kept; top-level tests/ is dropped. Package-internal symlinks
 * outside node_modules must target locations inside the same package and are
 * reported for recreation.
 */
function inventoryPackage(srcRoot, pkgDir, skipTests) {
  const files = [];
  const strayLinks = [];
  const root = path.join(srcRoot, pkgDir);
  const stack = [{ abs: root, rel: '' }];
  while (stack.length) {
    const { abs, rel } = stack.pop();
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const entryAbs = path.join(abs, entry.name);
      const entryRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        if (entryRel.split('/')[0] === 'node_modules') continue; // link farm: recreated from resolution records
        strayLinks.push({ pkgDir, rel: entryRel });
        continue;
      }
      if (entry.isDirectory()) {
        if (entryRel === 'node_modules') {
          // Copy only real (non-symlink) subtrees inside the link farm; pnpm
          // never creates those, but published packages occasionally ship one.
          for (const sub of fs.readdirSync(entryAbs, { withFileTypes: true })) {
            if (sub.isSymbolicLink()) continue;
            if (sub.isDirectory()) stack.push({ abs: path.join(entryAbs, sub.name), rel: `${entryRel}/${sub.name}` });
            else if (sub.isFile()) files.push({ pkgDir, rel: `${entryRel}/${sub.name}` });
          }
          continue;
        }
        if (skipTests && entryRel === 'tests') continue;
        stack.push({ abs: entryAbs, rel: entryRel });
        continue;
      }
      if (entry.isFile()) files.push({ pkgDir, rel: entryRel });
    }
  }
  return { files, strayLinks };
}

/** Rewrite pnpm workspace: dependency ranges in the staged CLI manifest to
 * published semver strings, matching `pnpm pack`. Ported from WhaleIsle
 * scripts/session-runtime.mjs: DSH's officialBundleInstallTarget() treats any
 * @deepseek-ai/dsh manifest with a workspace: dependency as a complete monorepo
 * source checkout and fails on-demand official bundle installs because the slim
 * runtime intentionally omits unrelated workspace packages. */
function normalizePackagedCliManifest(destHarnessRoot) {
  const manifestPath = path.join(destHarnessRoot, 'apps/cli/package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.name !== '@deepseek-ai/dsh' || !manifest.dependencies || typeof manifest.dependencies !== 'object') return { rewritten: 0 };
  let rewritten = 0;
  const next = { ...manifest.dependencies };
  for (const [depName, spec] of Object.entries(manifest.dependencies)) {
    if (typeof spec !== 'string' || !spec.startsWith('workspace:')) continue;
    const depManifestPath = path.join(destHarnessRoot, 'apps/cli/node_modules', ...depName.split('/'), 'package.json');
    let version = manifest.version;
    try {
      const depManifest = JSON.parse(fs.readFileSync(fs.realpathSync(depManifestPath), 'utf8'));
      if (typeof depManifest.version === 'string' && depManifest.version.trim() !== '') version = depManifest.version.trim();
    } catch { /* fall back to the CLI version, matching workspace:* semantics */ }
    if (spec === 'workspace:*') next[depName] = version;
    else if (spec === 'workspace:~') next[depName] = `~${version}`;
    else if (spec === 'workspace:^') next[depName] = `^${version}`;
    else next[depName] = spec.slice('workspace:'.length);
    rewritten += 1;
  }
  if (rewritten > 0) {
    manifest.dependencies = next;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return { rewritten };
}

function checkNodeVersion(version) {
  const match = /^v(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  if (major === 24) return minor > 22 || (minor === 22 && patch >= 3);
  if (major === 26) return minor > 13 || (minor === 13 && patch >= 1);
  return major > 26;
}

function scanLinks(root) {
  const links = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) links.push(p);
      else if (entry.isDirectory()) stack.push(p);
    }
  }
  return links;
}

/** Verify every junction in the tree resolves to a location inside the tree. */
function verifyLinksClosed(root) {
  const problems = [];
  const realRoot = fs.realpathSync(root);
  for (const link of scanLinks(root)) {
    let real;
    try { real = fs.realpathSync(link); } catch { problems.push(`dangling: ${posix(path.relative(root, link))}`); continue; }
    if (!inside(realRoot, real)) problems.push(`escapes tree: ${posix(path.relative(root, link))} -> ${real}`);
  }
  return problems;
}

function freeBytesOf(volumePath) {
  const stat = fs.statfsSync(volumePath);
  return stat.bfree * stat.bsize;
}

async function waitForHarnessReady(source, attempts = 12) {
  const required = ['apps/cli/lib/bin.js', 'apps/web/dist/index.html', 'apps/cli/package.json', 'package.json'];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const missingBefore = required.filter((rel) => !fs.existsSync(path.join(source, rel)));
    if (missingBefore.length === 0) return;
    if (attempt === attempts - 1) throw new Error(`source tree is incomplete (concurrent rebuild?): missing ${missingBefore.join(', ')}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
}

function createJunction(targetAbs, linkAbs) {
  fs.mkdirSync(path.dirname(linkAbs), { recursive: true });
  fs.symlinkSync(targetAbs, linkAbs, 'junction');
}

function relinkRuntime(runtimeDir) {
  const harnessDir = path.join(runtimeDir, 'deepseek-harness');
  const manifestPath = path.join(runtimeDir, 'captain-runtime-links.json');
  if (!fs.existsSync(manifestPath)) throw new Error(`link manifest missing: ${manifestPath}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.links)) throw new Error('unsupported link manifest');
  let recreated = 0, removed = 0;
  for (const link of scanLinks(harnessDir)) {
    fs.rmSync(link, { force: true, recursive: false });
    removed += 1;
  }
  for (const entry of manifest.links) {
    const linkAbs = path.join(harnessDir, ...entry.path.split('/'));
    const targetAbs = path.join(harnessDir, ...entry.target.split('/'));
    if (!inside(harnessDir, linkAbs) || !inside(harnessDir, targetAbs)) throw new Error(`unsafe manifest link: ${entry.path}`);
    if (!fs.existsSync(targetAbs)) throw new Error(`manifest link target missing in this tree: ${entry.target}`);
    createJunction(targetAbs, linkAbs);
    recreated += 1;
  }
  const problems = verifyLinksClosed(harnessDir);
  if (problems.length) throw new Error(`relink left broken links:\n${problems.slice(0, 10).join('\n')}`);
  console.log(`relink: removed ${removed}, recreated ${recreated} junctions under ${harnessDir}; tree verified closed`);
}

async function assemble(args) {
  const source = fs.realpathSync(path.resolve(args.source));
  const destRuntime = path.resolve(args.dest);
  const destHarness = path.join(destRuntime, 'deepseek-harness');
  const destNodeDir = path.join(destRuntime, 'node');
  if (inside(source, destRuntime) || inside(destRuntime, source)) throw new Error('destination overlaps the source tree');
  if (!inside(repoRoot, destRuntime)) throw new Error(`destination must stay inside the repo dist tree (${repoRoot}); got ${destRuntime}`);

  console.log(`[1/7] checking source tree ${source}`);
  await waitForHarnessReady(source);

  console.log('[2/7] computing dependency closure from apps/cli');
  const { visited, resolutions, missing } = walkClosure(source);
  const missingRequired = missing.filter((m) => m.kind === 'dep' || m.kind === 'manifest' || m.kind.endsWith('-external'));
  const missingTolerated = missing.filter((m) => !missingRequired.includes(m));
  if (missingRequired.length) {
    for (const m of missingRequired.slice(0, 20)) console.error(`  MISSING ${m.dep} (${m.kind}) required by ${m.from}`);
    throw new Error(`closure has ${missingRequired.length} missing required dependencies; the source tree is incomplete or the walk is wrong`);
  }
  const prunedUnits = new Set();
  if (!args.includeOfficeNative) {
    for (const real of visited.keys()) {
      const rel = posix(path.relative(source, real));
      if (OFFICE_NATIVE_UNIT_PATTERN.test(rel)) prunedUnits.add(rel);
    }
  }
  const isPruned = (targetRel) => [...prunedUnits].some((unit) => targetRel === unit || targetRel.startsWith(`${unit}/`));
  const keptResolutions = new Map([...resolutions].filter(([, r]) => !isPruned(r.target)));
  const keptPackages = [...visited.keys()].filter((real) => !isPruned(posix(path.relative(source, real))));
  console.log(`  closure: ${visited.size} packages (${keptPackages.length} kept), ${resolutions.size} resolution links (${keptResolutions.size} kept)`);
  console.log(`  tolerated missing: ${missingTolerated.length} (foreign-platform optional deps and optional peers)`);
  if (prunedUnits.size) console.log(`  slimmed: ${[...prunedUnits].join(', ')} (WASM fallback verified in loader)`);

  console.log('[3/7] measuring runtime payload and checking disk');
  let estimatedBytes = 0, estimatedFiles = 0;
  for (const real of keptPackages) {
    const m = measureDir(real);
    estimatedBytes += m.bytes; estimatedFiles += m.files;
  }
  console.log(`  payload estimate: ${(estimatedBytes / 1024 / 1024).toFixed(1)} MiB in ~${estimatedFiles} files`);
  const free = freeBytesOf('C:/');
  const afterGiB = (free - estimatedBytes) / 1024 ** 3;
  console.log(`  C: free ${(free / 1024 ** 3).toFixed(1)} GiB, ~${afterGiB.toFixed(1)} GiB after assembly (floor ${MIN_C_FREE_GIB} GiB)`);
  if (afterGiB < MIN_C_FREE_GIB) throw new Error(`C: free space would fall below the ${MIN_C_FREE_GIB} GiB floor; aborting before any copy`);

  console.log(`[4/7] assembling ${destHarness}`);
  await rmWithRetry(destHarness);
  await rmWithRetry(destNodeDir);
  fs.mkdirSync(destHarness, { recursive: true });

  const copyTasks = [];
  const strayLinks = [];
  for (const real of keptPackages) {
    const rel = posix(path.relative(source, real));
    const inv = inventoryPackage(source, rel, true);
    for (const file of inv.files) {
      copyTasks.push({ from: path.join(source, rel, ...file.rel.split('/')), to: path.join(destHarness, rel, ...file.rel.split('/')) });
    }
    strayLinks.push(...inv.strayLinks);
  }
  // Root metadata: version reads and license travel with the tree.
  for (const extra of ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const src = path.join(source, extra);
    if (fs.existsSync(src) && fs.lstatSync(src).isFile()) copyTasks.push({ from: src, to: path.join(destHarness, extra) });
  }
  const copied = await copyFiles(copyTasks);
  console.log(`  copied ${copied} files`);

  console.log('[5/7] recreating resolution links as junctions');
  const linkManifest = [];
  let linkCount = 0;
  const createStagedJunction = (linkRel, targetRel) => {
    const linkAbs = path.join(destHarness, ...linkRel.split('/'));
    const targetAbs = path.join(destHarness, ...targetRel.split('/'));
    createJunction(targetAbs, linkAbs);
    linkManifest.push({ path: linkRel, target: targetRel, kind: 'directory' });
    linkCount += 1;
  };
  for (const [linkRel, record] of [...keptResolutions.entries()].sort()) {
    const linkAbs = path.join(destHarness, ...linkRel.split('/'));
    const targetAbs = path.join(destHarness, ...record.target.split('/'));
    if (!fs.existsSync(targetAbs)) {
      // Target outside the kept set should be impossible; fail loud rather than shipping a dangling link.
      throw new Error(`resolution target not staged: ${record.target} (needed by ${record.dep} from ${record.from})`);
    }
    if (fs.existsSync(linkAbs)) {
      // A real directory already occupies the link seat (package-shipped nested
      // node_modules content). Node resolution prefers it just like in the source.
      continue;
    }
    createJunction(targetAbs, linkAbs);
    linkManifest.push({ path: linkRel, target: record.target, kind: 'directory' });
    linkCount += 1;
  }
  // pnpm hoists every workspace dependency into the hidden `.pnpm/node_modules`
  // link farm so dynamic and undeclared requires still resolve. Runtime loaders
  // depend on it: node-addon-native-custom-loader resolves its platform engine
  // package by name from its own module context, which reaches the hoisted link
  // only through the parent-chain fallback. Recreate hoisted links whose targets
  // the closure kept; the rest are dev-time dependencies and stay out.
  const keptRelSet = new Set(keptPackages.map((real) => posix(path.relative(source, real))));
  const hoistDir = path.join(source, 'node_modules', '.pnpm', 'node_modules');
  let hoisted = 0, hoistSkipped = 0;
  if (fs.existsSync(hoistDir)) {
    const hoistEntries = [];
    for (const entry of fs.readdirSync(hoistDir, { withFileTypes: true })) {
      if (entry.name.startsWith('@') && entry.isDirectory() && !entry.isSymbolicLink()) {
        for (const sub of fs.readdirSync(path.join(hoistDir, entry.name))) hoistEntries.push(`${entry.name}/${sub}`);
      } else {
        hoistEntries.push(entry.name);
      }
    }
    for (const name of hoistEntries) {
      const srcLink = path.join(hoistDir, ...name.split('/'));
      if (!fs.lstatSync(srcLink).isSymbolicLink()) continue; // .bin and plain files stay out
      let real;
      try { real = fs.realpathSync(srcLink); } catch { hoistSkipped += 1; continue; }
      const targetRel = posix(path.relative(source, real));
      if (!inside(source, real) || !keptRelSet.has(targetRel) || isPruned(targetRel)) { hoistSkipped += 1; continue; }
      const linkRel = posix(path.relative(source, srcLink));
      if (fs.existsSync(path.join(destHarness, ...linkRel.split('/')))) continue;
      createStagedJunction(linkRel, targetRel);
      hoisted += 1;
    }
  }
  console.log(`  hoisted .pnpm/node_modules links recreated: ${hoisted}, skipped outside closure: ${hoistSkipped}`);

  const packageInternalLinks = [];
  for (const stray of strayLinks) {
    const srcLink = path.join(source, stray.pkgDir, ...stray.rel.split('/'));
    let real;
    try { real = fs.realpathSync(srcLink); } catch { continue; }
    const targetRel = posix(path.relative(source, real));
    if (!inside(source, real) || isPruned(targetRel) || !fs.existsSync(path.join(destHarness, ...targetRel.split('/')))) {
      console.warn(`  warn: dropping package-internal link ${stray.pkgDir}/${stray.rel} (target outside staged tree)`);
      continue;
    }
    const linkAbs = path.join(destHarness, stray.pkgDir, ...stray.rel.split('/'));
    if (fs.existsSync(linkAbs)) continue;
    createJunction(path.join(destHarness, ...targetRel.split('/')), linkAbs);
    linkManifest.push({ path: posix(path.join(stray.pkgDir, stray.rel)), target: targetRel, kind: 'directory' });
    packageInternalLinks.push(stray);
    linkCount += 1;
  }
  console.log(`  created ${linkCount} junctions (${packageInternalLinks.length} package-internal)`);

  const normalized = normalizePackagedCliManifest(destHarness);
  console.log(`  cli manifest workspace: specs rewritten: ${normalized.rewritten}`);

  console.log('[6/7] vendoring node runtime');
  if (!fs.existsSync(args.nodeBin)) throw new Error(`node.exe not found: ${args.nodeBin}`);
  fs.mkdirSync(destNodeDir, { recursive: true });
  fs.copyFileSync(args.nodeBin, path.join(destNodeDir, 'node.exe'));
  const nodeVersion = execFileSync(path.join(destNodeDir, 'node.exe'), ['--version'], { encoding: 'utf8' });
  if (!checkNodeVersion(nodeVersion)) throw new Error(`vendored node ${nodeVersion.trim()} does not satisfy ^24.22.3 || >=26.13.1`);
  console.log(`  node.exe ${nodeVersion.trim()} verified`);

  console.log('[7/7] verifying the assembled tree is closed');
  const problems = verifyLinksClosed(destHarness);
  if (problems.length) {
    for (const p of problems.slice(0, 15)) console.error(`  ${p}`);
    throw new Error(`assembled tree has ${problems.length} broken or escaping links`);
  }
  // Re-run the resolution walk inside the staged tree: every non-pruned
  // resolution of the source closure must resolve identically in the copy.
  const verify = walkClosure(destHarness);
  const verifyMissing = verify.missing.filter((m) => m.kind === 'dep' || m.kind === 'manifest');
  if (verifyMissing.length) {
    for (const m of verifyMissing.slice(0, 15)) console.error(`  unresolved in staging: ${m.dep} from ${m.from}`);
    throw new Error(`staged tree fails to resolve ${verifyMissing.length} required dependencies`);
  }

  const manifest = {
    schemaVersion: 1,
    assembledAt: new Date().toISOString(),
    source,
    harnessVersion: readPkg(destHarness)?.version ?? null,
    nodeVersion: nodeVersion.trim(),
    links: linkManifest,
  };
  fs.writeFileSync(path.join(destRuntime, 'captain-runtime-links.json'), `${JSON.stringify({ schemaVersion: 1, links: linkManifest }, null, 2)}\n`);
  const finalMeasure = measureDir(destHarness);
  const report = {
    ...manifest,
    links: linkManifest.length,
    stats: {
      packages: keptPackages.length,
      resolutionLinks: linkCount,
      files: finalMeasure.files,
      bytes: finalMeasure.bytes,
      mib: Math.round(finalMeasure.bytes / 1024 / 1024),
      officeNativeSlimmed: prunedUnits.size > 0,
      toleratedMissing: missingTolerated.length,
    },
  };
  fs.writeFileSync(path.join(destRuntime, 'assembly-manifest.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`assembly complete: ${report.stats.mib} MiB, ${finalMeasure.files} files, ${linkCount} junctions`);
  console.log(`  manifest: ${path.join(destRuntime, 'assembly-manifest.json')}`);
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.relink) {
    relinkRuntime(path.resolve(args.relink));
    return;
  }
  await assemble(args);
}

main().catch((err) => {
  console.error(`assemble-runtime: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
});
