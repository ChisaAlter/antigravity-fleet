// Embedded Pi extension bridging Agy Captain HTTP MCP servers and ACP permission modes.
// Uses only Node.js built-ins + global fetch so it works reliably from an isolated PI_CODING_AGENT_DIR.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PERM_PREFIX = "AGY_PERM::";
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["bash"]);
const READ_ONLY_SHELL_BINS = new Set([
	"grep", "ls", "dir", "pwd", "whoami", "which", "where", "cat", "head", "tail",
	"wc", "tree", "stat", "file", "uname", "hostname", "printenv",
]);
const DESTRUCTIVE_SHELL_BINS = new Set([
	"rm", "rmdir", "del", "erase", "format", "diskpart", "shutdown", "reboot",
	"mkfs", "dd", "sudo", "su", "runas", "powershell", "pwsh", "cmd",
	"sh", "bash", "zsh", "dash", "fish", "wsl", "env", "xargs",
]);

function splitShellTokens(cmd) {
	const trimmed = String(cmd || "").trim();
	if (!trimmed || /[\r\n]/.test(trimmed)) return null;
	const tokens = [];
	let cur = "";
	let hasToken = false;
	let inSingle = false;
	let inDouble = false;

	const flush = () => {
		if (hasToken || cur.length > 0) {
			tokens.push(cur);
			cur = "";
			hasToken = false;
		}
	};

	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i];
		if (inSingle) {
			if (ch === "'") inSingle = false;
			else cur += ch;
			continue;
		}
		if (inDouble) {
			if (ch === "\\" && i + 1 < trimmed.length) {
				const next = trimmed[i + 1];
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					cur += next;
					i++;
					continue;
				}
			}
			if (ch === '"') {
				inDouble = false;
				continue;
			}
			if (ch === "`") return null;
			if (ch === "$" && (trimmed[i + 1] === "(" || trimmed[i + 1] === "{")) return null;
			cur += ch;
			continue;
		}
		if (ch === " " || ch === "\t") {
			flush();
		} else if (ch === "'") {
			inSingle = true;
			hasToken = true;
		} else if (ch === '"') {
			inDouble = true;
			hasToken = true;
		} else if (ch === "|" || ch === "&" || ch === ";" || ch === ">" || ch === "<" || ch === "`") {
			return null;
		} else if (ch === "$" && (trimmed[i + 1] === "(" || trimmed[i + 1] === "{")) {
			return null;
		} else {
			cur += ch;
			hasToken = true;
		}
	}
	if (inSingle || inDouble) return null;
	flush();
	return tokens.length > 0 ? tokens : null;
}

function normalizeShellBin(raw) {
	const base = String(raw || "").trim().replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "";
	return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

function isReadOnlyGitArgs(args) {
	let i = 0;
	while (i < args.length) {
		const a = args[i];
		if (!a.startsWith("-")) break;
		if ((a === "-C" || a === "--git-dir" || a === "--work-tree") && i + 1 < args.length) {
			i += 2;
		} else if (
			(a.startsWith("-C") && a.length > 2) ||
			a.startsWith("--git-dir=") ||
			a.startsWith("--work-tree=") ||
			a === "--no-pager" ||
			a === "--bare" ||
			a === "--no-optional-locks" ||
			a === "--literal-pathspecs"
		) {
			i++;
		} else {
			return false;
		}
	}
	if (i >= args.length) return false;
	const sub = args[i].toLowerCase();
	const rest = args.slice(i + 1);
	for (const a of rest) {
		const al = a.toLowerCase();
		if (
			al === "--output" ||
			al.startsWith("--output=") ||
			al === "--ext-diff" ||
			al === "--textconv" ||
			al === "--open-files-in-pager" ||
			al.startsWith("--open-files-in-pager=")
		) {
			return false;
		}
	}
	const safeSubs = new Set([
		"status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "cat-file",
		"describe", "shortlog", "blame", "grep", "merge-base", "name-rev",
		"for-each-ref", "count-objects", "verify-commit", "verify-tag",
	]);
	if (sub === "grep") {
		for (const a of rest) {
			if (a === "-O" || a.startsWith("-O")) {
				return false;
			}
		}
		return true;
	}
	if (safeSubs.has(sub)) return true;
	if (sub === "reflog") {
		if (rest.length === 0) return true;
		const f = rest[0].toLowerCase();
		if (f === "show") return true;
		if (f.startsWith("-")) {
			return !rest.some((a) => {
				const al = a.toLowerCase();
				return al === "expire" || al === "delete";
			});
		}
		return false;
	}
	if (sub === "worktree") return rest.length >= 1 && rest[0].toLowerCase() === "list";
	if (sub === "branch") {
		let hasListFlag = false;
		for (const a of rest) {
			if (a === "--") break;
			if (!a.startsWith("-")) {
				if (!hasListFlag) return false;
				continue;
			}
			const al = a.toLowerCase();
			if (al === "-l" || al === "--list") {
				hasListFlag = true;
			} else if (
				al === "-a" || al === "--all" || al === "-r" || al === "--remotes" ||
				al === "-v" || al === "-vv" || al === "--verbose" || al === "--show-current" ||
				al.startsWith("--contains") || al.startsWith("--no-contains") ||
				al.startsWith("--merged") || al.startsWith("--no-merged") ||
				al.startsWith("--sort=") || al.startsWith("--format=") || al === "--points-at"
			) {
				continue;
			} else {
				return false;
			}
		}
		return true;
	}
	if (sub === "tag") {
		let hasListFlag = false;
		for (const a of rest) {
			if (!a.startsWith("-")) {
				if (!hasListFlag) return false;
				continue;
			}
			const al = a.toLowerCase();
			if (al === "-l" || al === "--list") {
				hasListFlag = true;
			} else if (
				al.startsWith("--contains") || al.startsWith("--merged") ||
				al.startsWith("--no-merged") || al.startsWith("--sort=") ||
				al.startsWith("--format=") || al === "--points-at"
			) {
				continue;
			} else {
				return false;
			}
		}
		return true;
	}
	if (sub === "remote") {
		if (rest.length === 0) return true;
		const f = rest[0].toLowerCase();
		return f === "-v" || f === "--verbose" || f === "show" || f === "get-url";
	}
	if (sub === "config") {
		let hasReadFlag = false;
		for (const a of rest) {
			const al = a.toLowerCase().trim();
			if (al === "--get" || al === "--get-all" || al === "--get-regexp" || al === "--list" || al === "-l") {
				hasReadFlag = true;
			} else if (
				al === "--unset" ||
				al === "--unset-all" ||
				al === "--remove-section" ||
				al === "--rename-section" ||
				al === "-e" ||
				al === "--edit" ||
				al === "--replace-all" ||
				al === "--add" ||
				al === "-f" ||
				al === "--file" ||
				al.startsWith("--file=") ||
				al === "set" ||
				al === "unset"
			) {
				return false;
			}
		}
		return hasReadFlag;
	}
	return false;
}

function isBareReadOnlyBin(raw) {
	const trimmed = String(raw || "").trim();
	if (!trimmed || /[\\/:]/.test(trimmed)) return false;
	const lower = trimmed.toLowerCase();
	const dotIdx = lower.lastIndexOf(".");
	return dotIdx < 0 || lower.slice(dotIdx) === ".exe";
}

function hasUnsafeReadOnlyShellChars(cmd) {
	const trimmed = String(cmd || "").trim();
	if (!trimmed) return true;
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i];
		if (ch === "\r" || ch === "\n" || ch === "|" || ch === "&" || ch === ";" || ch === ">" || ch === "<" || ch === "`" || ch === "%" || ch === "^" || ch === "!") {
			return true;
		}
		if (ch === "$") {
			if (inDouble) return true;
			if (i + 1 < trimmed.length && (trimmed[i + 1] === "(" || trimmed[i + 1] === "{")) return true;
		}
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\" && i + 1 < trimmed.length) {
				const next = trimmed[i + 1];
				if (next === '"' || next === "\\") {
					i++;
					continue;
				}
			}
			if (ch === '"') inDouble = false;
			continue;
		}
		if (ch === "'") inSingle = true;
		else if (ch === '"') inDouble = true;
		else if (ch === "(" || ch === ")" || ch === "{" || ch === "}") return true;
	}
	return inSingle || inDouble;
}

function isShadowedInDir(dir, prog) {
	const cleanDir = String(dir || "").trim();
	const cleanProg = String(prog || "").trim();
	if (!cleanDir || !cleanProg) return false;
	for (const ext of ["", ".exe", ".cmd", ".bat", ".com", ".ps1"]) {
		try {
			const cand = path.join(cleanDir, cleanProg + ext);
			const st = fs.statSync(cand);
			if (!st.isDirectory()) return true;
		} catch (err) {
			const code = err && typeof err === "object" ? err.code : "";
			if (code === "ENOENT" || code === "ENOTDIR") {
				continue;
			}
			// Fail closed on EACCES/EPERM/loop/IO errors.
			return true;
		}
	}
	return false;
}

function extractGitCFlagDirs(args) {
	const out = [];
	for (let i = 0; i < args.length; i++) {
		const a = String(args[i] || "");
		if (!a.startsWith("-")) break;
		if (a === "-C") {
			if (i + 1 < args.length) {
				out.push(args[i + 1]);
				i++;
			}
		} else if (a.startsWith("-C") && a.length > 2) {
			out.push(a.slice(2));
		} else if ((a === "--git-dir" || a === "--work-tree" || a === "--namespace") && i + 1 < args.length) {
			i++;
		}
	}
	return out;
}

const SAFE_DATE_ARGS = new Set([
	"/t",
	"-u",
	"--utc",
	"-i",
	"-idate",
	"-ihours",
	"-iminutes",
	"-iseconds",
	"-ins",
	"--iso-8601",
	"--iso-8601=date",
	"--iso-8601=hours",
	"--iso-8601=minutes",
	"--iso-8601=seconds",
	"--iso-8601=ns",
	"--rfc-3339",
	"--rfc-3339=date",
	"--rfc-3339=seconds",
	"--rfc-3339=ns",
]);

function isReadOnlyDateArgs(args) {
	for (const a of args) {
		const al = String(a || "").trim().toLowerCase();
		if (!SAFE_DATE_ARGS.has(al)) return false;
	}
	return true;
}

function isReadOnlyShellCommand(cmd, cwdInput = "") {
	if (hasUnsafeReadOnlyShellChars(cmd)) return false;
	const tokens = splitShellTokens(cmd);
	if (!tokens || !isBareReadOnlyBin(tokens[0])) return false;
	const lower0 = tokens[0].trim().toLowerCase();
	const prog = lower0.endsWith(".exe") ? lower0.slice(0, -4) : lower0;
	const args = tokens.slice(1);

	const rawDirs = Array.isArray(cwdInput) ? cwdInput : [cwdInput];
	const cleanDirs = [];
	const seenDirs = new Set();
	for (const d of rawDirs) {
		const trimmed = String(d || "").trim();
		if (!trimmed || seenDirs.has(trimmed)) continue;
		seenDirs.add(trimmed);
		cleanDirs.push(trimmed);
		if (isShadowedInDir(trimmed, prog)) return false;
	}
	if (prog === "git") {
		for (const cTarget of extractGitCFlagDirs(args)) {
			const cClean = String(cTarget || "").trim();
			if (!cClean) continue;
			if (path.isAbsolute(cClean)) {
				if (isShadowedInDir(cClean, prog)) return false;
				continue;
			}
			if (cleanDirs.length === 0) {
				if (isShadowedInDir(cClean, prog)) return false;
				continue;
			}
			for (const base of cleanDirs) {
				if (isShadowedInDir(path.join(base, cClean), prog)) return false;
			}
		}
	}
	if (prog === "git") return isReadOnlyGitArgs(args);
	if (prog === "env") return args.length === 0;
	if (prog === "rg") {
		return !args.some((a) => {
			const al = a.toLowerCase();
			return al === "--pre" || al.startsWith("--pre=") || al.startsWith("--pre-glob");
		});
	}
	if (prog === "find") {
		return !args.some((a) =>
			["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(a.toLowerCase()),
		);
	}
	if (prog === "date") {
		return isReadOnlyDateArgs(args);
	}
	return READ_ONLY_SHELL_BINS.has(prog);
}

const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const MAX_SYMLINK_HOPS = 40;

function joinUncollapsedBaseAndRelative(baseCwd, relPath) {
	let base = path.resolve(baseCwd);
	const sep = path.sep;
	if (base.length > 1 && base.endsWith(sep) && !(process.platform === "win32" && /^[A-Za-z]:\\$/.test(base))) {
		base = base.slice(0, -1);
	}
	let rel = process.platform === "win32" ? relPath.replace(/\//g, "\\") : relPath;
	rel = rel.replace(/^[\\/]+/, "");
	if (!rel) return base;
	return base.endsWith(sep) ? `${base}${rel}` : `${base}${sep}${rel}`;
}

function expandPiToolInputPath(rawPath) {
	if (typeof rawPath !== "string") return "";
	const stripped = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
	const normalized = stripped.replace(UNICODE_SPACES_RE, " ");
	if (normalized === "~") {
		return os.homedir();
	}
	if (normalized.startsWith("~/")) {
		return os.homedir() + normalized.slice(1);
	}
	return normalized;
}

// Exact parity with Pi SDK's resolveToCwd (@ prefix, ~/ only home expansion, Unicode spaces,
// preserve leading/trailing whitespace, and lexical path.resolve semantics).
export function resolvePiToolPath(rawPath, baseCwd) {
	if (typeof rawPath !== "string") return "";
	const expanded = expandPiToolInputPath(rawPath);
	if (path.isAbsolute(expanded)) {
		return expanded;
	}
	if (typeof baseCwd !== "string" || baseCwd.length === 0) return "";
	return path.resolve(baseCwd, expanded);
}

// Preserves `..` segments uncollapsed so component-by-component symlink resolution evaluates links BEFORE `..`.
export function resolvePiToolPathRaw(rawPath, baseCwd) {
	if (typeof rawPath !== "string") return "";
	const expanded = expandPiToolInputPath(rawPath);
	if (path.isAbsolute(expanded)) {
		return expanded;
	}
	if (typeof baseCwd !== "string" || baseCwd.length === 0) return "";
	return joinUncollapsedBaseAndRelative(baseCwd, expanded);
}

function stripWinLongPrefix(p) {
	if (process.platform !== "win32" || typeof p !== "string") return p;
	if (p.startsWith("\\\\?\\UNC\\")) return "\\\\" + p.slice(8);
	if (p.startsWith("\\\\?\\")) return p.slice(4);
	return p;
}

function parseAnchoredPathForWalk(rawInput) {
	const cleaned = stripWinLongPrefix(String(rawInput || ""));
	const splitSegs = (rest) =>
		String(rest || "")
			.split(process.platform === "win32" ? /[\\/]+/ : /\//)
			.filter((s) => s.length > 0 && s !== ".");

	if (process.platform === "win32") {
		const uncMatch = cleaned.match(/^(\\\\|\/\/)([^\\/]+)[\\/]+([^\\/]+)([\\/].*)?$/);
		if (uncMatch) {
			return {
				root: `\\\\${uncMatch[2]}\\${uncMatch[3]}`,
				segments: splitSegs(uncMatch[4] || ""),
			};
		}
		const driveMatch = cleaned.match(/^([A-Za-z]:)[\\/](.*)$/);
		if (driveMatch) {
			return {
				root: `${driveMatch[1]}\\`,
				segments: splitSegs(driveMatch[2]),
			};
		}
		if (/^[A-Za-z]:/.test(cleaned)) {
			const driveCwd = path.resolve(cleaned.slice(0, 2));
			const parsed = parseAnchoredPathForWalk(driveCwd);
			return {
				root: parsed.root,
				segments: parsed.segments.concat(splitSegs(cleaned.slice(2))),
			};
		}
		if (/^[\\/]/.test(cleaned)) {
			const cwdRoot = path.parse(process.cwd()).root;
			return {
				root: cwdRoot,
				segments: splitSegs(cleaned.slice(1)),
			};
		}
		const cwdParsed = parseAnchoredPathForWalk(process.cwd());
		return {
			root: cwdParsed.root,
			segments: cwdParsed.segments.concat(splitSegs(cleaned)),
		};
	}

	if (cleaned.startsWith("/")) {
		return { root: "/", segments: splitSegs(cleaned.slice(1)) };
	}
	const cwdParsed = parseAnchoredPathForWalk(process.cwd());
	return {
		root: cwdParsed.root,
		segments: cwdParsed.segments.concat(splitSegs(cleaned)),
	};
}

function resolveRealPathBestEffort(rawPath) {
	if (typeof rawPath !== "string" || rawPath.length === 0) return "";
	let root = "";
	let queue = [];
	try {
		const anchored = parseAnchoredPathForWalk(rawPath);
		root = anchored.root;
		queue = anchored.segments.slice();
	} catch {
		return "";
	}
	if (!root) return "";

	const resolvedParts = [];
	let hops = 0;

	while (queue.length > 0) {
		const seg = queue.shift();
		if (!seg || seg === ".") continue;
		if (seg === "..") {
			if (resolvedParts.length > 0) {
				resolvedParts.pop();
			}
			continue;
		}
		const candidate = path.join(root, ...resolvedParts, seg);
		let st = null;
		try {
			st = fs.lstatSync(candidate);
		} catch (err) {
			const code = err && typeof err === "object" ? err.code : "";
			if (code === "ENOENT" || code === "ENOTDIR") {
				resolvedParts.push(seg);
				continue;
			}
			return "";
		}
		if (st.isSymbolicLink()) {
			let linkTarget = "";
			try {
				linkTarget = stripWinLongPrefix(fs.readlinkSync(candidate));
			} catch {
				return "";
			}
			hops += 1;
			if (!linkTarget || hops > MAX_SYMLINK_HOPS) {
				return "";
			}
			const isRootedWin =
				process.platform === "win32" &&
				(/^(\\\\|\/\/|[A-Za-z]:)/.test(linkTarget) || /^[\\/]/.test(linkTarget));
			if (isRootedWin || path.isAbsolute(linkTarget)) {
				let targetParsed;
				if (process.platform === "win32" && /^[\\/]/.test(linkTarget) && !/^(\\\\|\/\/)/.test(linkTarget)) {
					targetParsed = {
						root: path.parse(root).root || root,
						segments: linkTarget
							.slice(1)
							.split(/[\\/]+/)
							.filter((s) => s.length > 0 && s !== "."),
					};
				} else {
					targetParsed = parseAnchoredPathForWalk(linkTarget);
				}
				root = targetParsed.root;
				resolvedParts.length = 0;
				queue = targetParsed.segments.concat(queue);
			} else {
				const relSegs = linkTarget
					.split(process.platform === "win32" ? /[\\/]+/ : /\//)
					.filter((s) => s.length > 0 && s !== ".");
				queue = relSegs.concat(queue);
			}
			continue;
		}
		resolvedParts.push(seg);
	}

	const finalCandidate = path.join(root, ...resolvedParts);
	// Canonicalize the deepest existing ancestor (for Windows 8.3 short names / macOS case normalization)
	// now that all symlinks and `..` segments have already been resolved in disk order.
	let probe = finalCandidate;
	const missingTail = [];
	while (true) {
		try {
			const realPrefix = fs.realpathSync(probe);
			return path.normalize(path.join(realPrefix, ...missingTail));
		} catch (err) {
			const code = err && typeof err === "object" ? err.code : "";
			if (code !== "ENOENT" && code !== "ENOTDIR") {
				return "";
			}
			const parent = path.dirname(probe);
			if (!parent || parent === probe) {
				return path.normalize(finalCandidate);
			}
			missingTail.unshift(path.basename(probe));
			probe = parent;
		}
	}
}

function normalizeComparableRealPath(p) {
	if (!p) return "";
	let norm = path.normalize(p);
	if (process.platform === "win32") {
		norm = norm.toLowerCase();
	}
	return norm;
}

function compareRealPathsEqual(a, b) {
	const na = normalizeComparableRealPath(a);
	const nb = normalizeComparableRealPath(b);
	if (!na || !nb) return false;
	return path.relative(na, nb) === "";
}

function isRealPathInside(rootReal, targetReal) {
	const r = normalizeComparableRealPath(rootReal);
	const t = normalizeComparableRealPath(targetReal);
	if (!r || !t) return false;
	const rel = path.relative(r, t);
	if (rel === "") return true;
	if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return false;
	return true;
}

function extractPiToolCwd(input) {
	if (!input || typeof input !== "object") return "";
	for (const k of ["cwd", "Cwd", "workdir", "workingDirectory", "working_dir", "directory"]) {
		const val = input[k];
		if (typeof val === "string" && val.length > 0) {
			return val;
		}
	}
	return "";
}

function extractPiTargetPaths(input) {
	if (!input || typeof input !== "object") return [];
	const out = [];
	const add = (raw) => {
		if (typeof raw === "string" && raw.length > 0) {
			out.push(raw);
		}
	};
	for (const k of ["path", "filePath", "file_path", "TargetFile", "targetFile", "target_path", "file", "dest", "destination", "old_path", "new_path"]) {
		add(input[k]);
	}
	for (const arrKey of ["paths", "files"]) {
		if (Array.isArray(input[arrKey])) {
			for (const item of input[arrKey]) {
				add(item);
			}
		}
	}
	return out;
}

function resolveAuthorizedPiDirs(sessionCwd, optionDirs) {
	const raw = [];
	if (sessionCwd) raw.push(sessionCwd);
	if (Array.isArray(optionDirs)) {
		for (const d of optionDirs) {
			if (typeof d === "string" && d.trim()) raw.push(d.trim());
		}
	}
	const envAdd = String(process.env.AGY_ADDITIONAL_DIRS_JSON || "").trim();
	if (envAdd) {
		try {
			const parsed = JSON.parse(envAdd);
			if (Array.isArray(parsed)) {
				for (const d of parsed) {
					if (typeof d === "string" && d.trim()) raw.push(d.trim());
				}
			}
		} catch {
			// Ignore malformed env additional dirs; session cwd still applies.
		}
	}
	const out = [];
	const seen = new Set();
	for (const d of raw) {
		const real = resolveRealPathBestEffort(d);
		if (!real) continue;
		const key = process.platform === "win32" ? real.toLowerCase() : real;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(real);
	}
	return out;
}

function isWriteTargetWithinAuthorizedDirs(input, sessionCwd, toolCwd, optionDirs) {
	const targets = extractPiTargetPaths(input);
	if (targets.length === 0) return false;
	const authRoots = resolveAuthorizedPiDirs(sessionCwd, optionDirs);
	if (authRoots.length === 0) return false;
	const baseCwd = toolCwd || sessionCwd || "";
	for (const rawTarget of targets) {
		const sdkCandidate = resolvePiToolPath(rawTarget, baseCwd);
		const rawCandidate = resolvePiToolPathRaw(rawTarget, baseCwd);
		if (!sdkCandidate || !rawCandidate) return false;
		const sdkReal = resolveRealPathBestEffort(sdkCandidate);
		const rawReal = resolveRealPathBestEffort(rawCandidate);
		if (!sdkReal || !rawReal || !compareRealPathsEqual(sdkReal, rawReal)) return false;
		if (!authRoots.some((root) => isRealPathInside(root, sdkReal))) {
			return false;
		}
	}
	return true;
}

const PI_SUBCOMMAND_TOOL_FLAGS = {
	git: new Set(["-C", "--git-dir", "--work-tree", "--namespace"]),
	npm: new Set(["--prefix", "--workspace", "-w", "--userconfig"]),
	pnpm: new Set(["-C", "--dir", "--filter", "-f", "--workspace"]),
	yarn: new Set(["--cwd"]),
	bun: new Set(["--cwd"]),
	cargo: new Set(["--manifest-path", "-p", "--package"]),
	go: new Set(["-C"]),
	docker: new Set(["-H", "--host", "--context", "-c"]),
	kubectl: new Set(["-n", "--namespace", "--context", "--kubeconfig"]),
	gh: new Set(["-R", "--repo"]),
	make: new Set(["-C", "-f", "--file"]),
	dotnet: new Set(),
	pip: new Set(),
	pip3: new Set(),
	uv: new Set(["--directory", "--project"]),
	poetry: new Set(["-C", "--directory"]),
};

function isSensitiveEnvKey(upperKey) {
	return (
		upperKey.startsWith("LD_") ||
		upperKey.startsWith("DYLD_") ||
		upperKey.startsWith("GIT_") ||
		upperKey === "PATH" ||
		upperKey === "PYTHONPATH" ||
		upperKey === "NODE_OPTIONS" ||
		upperKey === "BASH_ENV" ||
		upperKey === "ENV" ||
		upperKey === "PROMPT_COMMAND"
	);
}

function isSafeSubcommandToken(tok) {
	return tok.length > 0 && tok.length <= 48 && /^[a-z0-9][a-z0-9:_-]*$/.test(tok);
}

function derivePiGrantKey(toolName, input) {
	if (!SHELL_TOOLS.has(toolName)) {
		return { key: toolName, allowRemember: Boolean(toolName) };
	}
	const cmd = String(input?.command || input?.CommandLine || input?.cmd || "").trim();
	const tokens = splitShellTokens(cmd);
	if (!tokens) return { key: "", allowRemember: false };

	let startIdx = 0;
	while (startIdx < tokens.length) {
		const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(tokens[startIdx]);
		if (!m) break;
		if (isSensitiveEnvKey(m[1].toUpperCase())) return { key: "", allowRemember: false };
		startIdx++;
	}
	if (startIdx >= tokens.length) return { key: "", allowRemember: false };

	const prog = normalizeShellBin(tokens[startIdx]);
	if (!prog || DESTRUCTIVE_SHELL_BINS.has(prog)) {
		return { key: "", allowRemember: false };
	}
	const args = tokens.slice(startIdx + 1);
	if (prog === "git") {
		let subIdx = 0;
		while (subIdx < args.length && args[subIdx].startsWith("-")) {
			if ((args[subIdx] === "-C" || args[subIdx] === "--git-dir" || args[subIdx] === "--work-tree") && subIdx + 1 < args.length) {
				subIdx += 2;
			} else {
				subIdx++;
			}
		}
		const subCheck = subIdx < args.length ? args[subIdx].toLowerCase() : "";
		const restCheck = args.slice(subIdx + 1);
		if (subCheck === "push" && restCheck.some((a) => ["-f", "--force", "--force-with-lease", "--delete"].includes(a.toLowerCase()))) {
			return { key: "", allowRemember: false };
		}
		if (subCheck === "reset" && restCheck.some((a) => a.toLowerCase() === "--hard")) {
			return { key: "", allowRemember: false };
		}
		if (subCheck === "clean" && restCheck.some((a) => a.toLowerCase().includes("f"))) {
			return { key: "", allowRemember: false };
		}
	}

	const valueFlags = PI_SUBCOMMAND_TOOL_FLAGS[prog];
	if (!valueFlags) {
		return { key: `bash:${prog}`, allowRemember: true };
	}

	let sub = "";
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--") break;
		if (a.startsWith("-")) {
			if (prog === "git" && (a === "-c" || a === "--config-env" || a.startsWith("--config-env="))) {
				return { key: "", allowRemember: false };
			}
			const matchesFlag = valueFlags.has(a) || (a !== "-C" && a !== "-H" && a !== "-R" && valueFlags.has(a.toLowerCase()));
			if (matchesFlag && i + 1 < args.length) i++;
			continue;
		}
		const cand = a.toLowerCase().trim();
		if (isSafeSubcommandToken(cand)) sub = cand;
		break;
	}
	return {
		key: sub ? `bash:${prog}:${sub}` : `bash:${prog}`,
		allowRemember: true,
	};
}

function isBuiltInFleetMcpTool(toolName) {
	return toolName.startsWith("mcp_captain_") || toolName.startsWith("mcp_crew_");
}

function sanitizeIdentifier(raw, fallback) {
	const cleaned = String(raw || "")
		.trim()
		.replace(/[^a-zA-Z0-9_]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return cleaned || fallback;
}

function normalizeJsonSchema(schema) {
	if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
		return { type: "object", properties: {} };
	}
	const copy = { ...schema };
	if (!copy.type) {
		copy.type = "object";
	}
	if (copy.type === "object" && (!copy.properties || typeof copy.properties !== "object")) {
		copy.properties = {};
	}
	return copy;
}

function parseHeaders(headersList) {
	const out = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
	};
	if (Array.isArray(headersList)) {
		for (const item of headersList) {
			if (!item || typeof item !== "object") continue;
			const name = String(item.name || "").trim();
			if (!name) continue;
			out[name] = String(item.value ?? "");
		}
	}
	return out;
}

function parseJsonOrSseResponse(text, contentType) {
	const trimmed = String(text || "").trim();
	if (!trimmed) return null;
	if ((contentType || "").toLowerCase().includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
		const lines = trimmed.split(/\r?\n/);
		let lastJson = null;
		for (const line of lines) {
			if (line.startsWith("data:")) {
				const payload = line.slice(5).trim();
				if (!payload || payload === "[DONE]") continue;
				try {
					lastJson = JSON.parse(payload);
				} catch {
					// Ignore non-JSON SSE chunks
				}
			}
		}
		return lastJson;
	}
	return JSON.parse(trimmed);
}

function createHttpMcpClient(serverCfg) {
	const url = String(serverCfg.url || "").trim();
	const baseHeaders = parseHeaders(serverCfg.headers);
	let sessionId = "";
	let nextId = 1;

	async function postRpc(method, params, isNotification = false, signal = undefined) {
		const headers = { ...baseHeaders };
		if (sessionId) {
			headers["Mcp-Session-Id"] = sessionId;
		}
		const body = isNotification
			? { jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }
			: { jsonrpc: "2.0", id: nextId++, method, ...(params !== undefined ? { params } : {}) };

		const resp = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal,
		});

		const returnedSession = resp.headers.get("mcp-session-id") || resp.headers.get("Mcp-Session-Id");
		if (returnedSession && returnedSession.trim()) {
			sessionId = returnedSession.trim();
		}

		if (isNotification) {
			return null;
		}

		const rawText = await resp.text();
		if (!resp.ok) {
			throw new Error(`MCP HTTP ${resp.status}: ${rawText.slice(0, 300)}`);
		}

		const parsed = parseJsonOrSseResponse(rawText, resp.headers.get("content-type") || "");
		if (!parsed) {
			return null;
		}
		if (parsed.error) {
			const code = parsed.error.code !== undefined ? `[${parsed.error.code}] ` : "";
			throw new Error(`MCP RPC error ${code}${parsed.error.message || "unknown error"}`);
		}
		return parsed.result;
	}

	return {
		async initialize(signal) {
			await postRpc("initialize", {
				protocolVersion: "2025-11-25",
				capabilities: {},
				clientInfo: {
					name: "agy-pi-mcp-bridge",
					version: "1.0.0",
				},
			}, false, signal);
			try {
				await postRpc("notifications/initialized", {}, true, signal);
			} catch (err) {
				if (signal?.aborted) {
					throw err;
				}
				// Best-effort notification
			}
		},
		async listTools(signal) {
			const res = await postRpc("tools/list", {}, false, signal);
			return Array.isArray(res?.tools) ? res.tools : [];
		},
		async callTool(name, args, signal) {
			return await postRpc(
				"tools/call",
				{
					name,
					arguments: args && typeof args === "object" ? args : {},
				},
				false,
				signal,
			);
		},
	};
}

function readPermissionMode() {
	const modeFile = String(process.env.AGY_PERMISSION_MODE_FILE || "").trim();
	if (modeFile) {
		try {
			const content = fs.readFileSync(modeFile, "utf8").trim().toLowerCase();
			if (content) return content;
		} catch {
			// Fallback to env var
		}
	}
	const envMode = String(process.env.AGY_PERMISSION_MODE || "").trim().toLowerCase();
	return envMode || "default";
}

function formatMcpContent(result) {
	const items = Array.isArray(result?.content) ? result.content : [];
	const out = [];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		if (item.type === "text" && typeof item.text === "string") {
			out.push({ type: "text", text: item.text });
		} else if (item.type === "image" && typeof item.data === "string") {
			out.push({
				type: "image",
				data: item.data,
				mimeType: item.mimeType || "image/png",
			});
		} else if (typeof item.text === "string") {
			out.push({ type: "text", text: item.text });
		} else {
			out.push({ type: "text", text: JSON.stringify(item) });
		}
	}
	if (out.length === 0) {
		out.push({ type: "text", text: typeof result === "string" ? result : JSON.stringify(result ?? {}) });
	}
	return out;
}

function extractTextSummary(contentItems) {
	return contentItems
		.filter((c) => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n")
		.trim();
}

function resolveServersFromOptionsOrEnv(options) {
	if (Array.isArray(options?.mcpServers)) {
		return options.mcpServers;
	}
	const rawServers = String(process.env.AGY_MCP_SERVERS_JSON || "").trim();
	if (!rawServers) {
		return [];
	}
	try {
		const parsed = JSON.parse(rawServers);
		return Array.isArray(parsed) ? parsed : [];
	} catch (err) {
		console.error(`[agy-mcp-bridge] invalid AGY_MCP_SERVERS_JSON: ${err instanceof Error ? err.message : String(err)}`);
		return [];
	}
}

async function connectAndRegisterMcpServer(pi, serverCfg, signal = undefined) {
	if (!serverCfg || typeof serverCfg !== "object") return;
	if (signal?.aborted) {
		throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || "MCP initialization aborted"));
	}
	const url = String(serverCfg.url || "").trim();
	if (!url) return;

	const serverName = sanitizeIdentifier(serverCfg.name, "mcp");
	const client = createHttpMcpClient(serverCfg);

	try {
		await client.initialize(signal);
		if (signal?.aborted) {
			throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || "MCP initialization aborted"));
		}
		const tools = await client.listTools(signal);
		for (const tool of tools) {
			if (!tool || !tool.name) continue;
			const originalName = String(tool.name).trim();
			if (!originalName) continue;

			const safeTool = sanitizeIdentifier(originalName, "tool");
			const registeredName = `mcp_${serverName}_${safeTool}`;
			const description = String(tool.description || `MCP tool ${originalName} from ${serverName}`).trim();
			const snippet = description.split(/\r?\n/)[0].slice(0, 140);

			pi.registerTool({
				name: registeredName,
				label: `${serverName}:${originalName}`,
				description,
				promptSnippet: snippet,
				parameters: normalizeJsonSchema(tool.inputSchema),
				async execute(_toolCallId, params, signal) {
					const result = await client.callTool(originalName, params, signal);
					const content = formatMcpContent(result);
					if (result?.isError) {
						const errMsg = extractTextSummary(content) || `MCP tool ${registeredName} returned an error`;
						throw new Error(errMsg);
					}
					return {
						content,
						details: {
							mcpServer: serverName,
							mcpTool: originalName,
						},
					};
				},
			});
		}
	} catch (err) {
		if (signal?.aborted) {
			throw err;
		}
		const message = `[agy-mcp-bridge] failed to initialize MCP server "${serverName}" (${url}): ${
			err instanceof Error ? err.message : String(err)
		}`;
		console.error(message);
		if (serverName === "captain" || serverName === "crew") {
			throw new Error(message);
		}
	}
}

function registerPermissionPolicyHook(pi, options = {}) {
	const permissionModeGetter = typeof options?.getPermissionMode === "function" ? options.getPermissionMode : null;
	const alwaysAllowedTools = options?.alwaysAllowedTools instanceof Set ? options.alwaysAllowedTools : new Set();
	const authorizedDirs = Array.isArray(options?.authorizedDirs) ? options.authorizedDirs : [];
	const resolveMode = () => {
		if (permissionModeGetter) {
			return String(permissionModeGetter() || "default").trim().toLowerCase() || "default";
		}
		return readPermissionMode();
	};

	pi.on("tool_call", async (event, ctx) => {
		const mode = resolveMode();
		const toolName = String(event.toolName || "").trim();
		const cmdText = String(event.input?.command || event.input?.CommandLine || event.input?.cmd || "").trim();
		const sessionCwd = String(ctx?.cwd || process.cwd() || "").trim();
		const rawToolCwd = extractPiToolCwd(event.input);
		let resolvedToolCwd = "";
		let toolCwdValid = true;
		if (rawToolCwd) {
			try {
				const candidateToolCwd = resolvePiToolPath(rawToolCwd, sessionCwd);
				const rawCandidateToolCwd = resolvePiToolPathRaw(rawToolCwd, sessionCwd);
				if (
					candidateToolCwd &&
					rawCandidateToolCwd &&
					fs.statSync(candidateToolCwd).isDirectory()
				) {
					const sdkCwdReal = resolveRealPathBestEffort(candidateToolCwd);
					const rawCwdReal = resolveRealPathBestEffort(rawCandidateToolCwd);
					resolvedToolCwd = sdkCwdReal;
					toolCwdValid = Boolean(sdkCwdReal && rawCwdReal && compareRealPathsEqual(sdkCwdReal, rawCwdReal));
				} else {
					toolCwdValid = false;
				}
			} catch {
				toolCwdValid = false;
			}
		}

		if (mode === "auto") {
			return undefined;
		}

		if (READ_ONLY_TOOLS.has(toolName)) {
			return undefined;
		}

		if (SHELL_TOOLS.has(toolName)) {
			const dirsToCheck = resolvedToolCwd ? [sessionCwd, resolvedToolCwd] : [sessionCwd];
			if (toolCwdValid && isReadOnlyShellCommand(cmdText, dirsToCheck)) {
				return undefined;
			}
		}

		if (isBuiltInFleetMcpTool(toolName)) {
			return undefined;
		}

		if (mode === "plan") {
			return {
				block: true,
				reason: `当前处于只读计划模式 (plan)，已禁止执行 ${toolName || "未知工具"} 变更或未分类操作。请使用只读工具或只读命令查看状态与代码。`,
			};
		}

		const isWriteTool = WRITE_TOOLS.has(toolName);
		const writeInAuthorized =
			isWriteTool &&
			(!rawToolCwd || toolCwdValid) &&
			isWriteTargetWithinAuthorizedDirs(event.input, sessionCwd, resolvedToolCwd, authorizedDirs);

		if (mode === "accept-edits" && writeInAuthorized) {
			return undefined;
		}

		// "default", "accept-edits" (out-of-workspace/non-edit/unclassified), or any unknown mode: fail-closed prompt.
		// Never remember blanket session grants for out-of-workspace or missing-path file edits or invalid tool cwd.
		const toolCwdOk = !rawToolCwd || toolCwdValid;
		const grant = (isWriteTool && !writeInAuthorized) || !toolCwdOk
			? { key: "", allowRemember: false }
			: derivePiGrantKey(toolName, event.input);
		if (grant.key && toolCwdOk && alwaysAllowedTools.has(grant.key)) {
			return undefined;
		}

		if (!ctx?.ui?.select) {
			return {
				block: true,
				reason: `无法向宿主请求 ${toolName} 权限确认。`,
			};
		}

		const payload = {
			toolCallId: event.toolCallId || "",
			toolName,
			input: event.input ?? {},
		};
		const title = `${PERM_PREFIX}${JSON.stringify(payload)}`;
		const optionsList = grant.allowRemember ? ["allow_once", "allow_always", "reject_once"] : ["allow_once", "reject_once"];
		const choice = await ctx.ui.select(title, optionsList);

		if (choice === "allow_always") {
			if (grant.allowRemember && grant.key) {
				alwaysAllowedTools.add(grant.key);
			}
			return undefined;
		}
		if (choice === "allow_once") {
			return undefined;
		}

		return {
			block: true,
			reason: `用户拒绝了工具操作：${toolName}`,
		};
	});

	if (typeof options?.onRegistered === "function") {
		options.onRegistered();
	}
}

/**
 * Standalone Pi extension factory registering ONLY the fail-closed tool_call permission policy hook.
 */
export function createPermissionPolicyExtension(options = {}) {
	return async function (pi) {
		registerPermissionPolicyHook(pi, options);
	};
}

/**
 * Create a Pi extension factory for bridging HTTP MCP servers and enforcing
 * ACP permission modes. Supports in-memory injection when running inside the
 * multi-session Pi Host as well as env-var configuration for standalone CLI runs.
 */
export function createMcpBridgeExtension(options = {}) {
	const hasInlineServers = Array.isArray(options?.mcpServers);
	const inlineServers = hasInlineServers ? options.mcpServers : null;
	const shouldRegisterHook = options?.registerPermissionHook !== false;

	return async function (pi) {
		if (shouldRegisterHook) {
			registerPermissionPolicyHook(pi, options);
		}

		const servers = hasInlineServers ? inlineServers : resolveServersFromOptionsOrEnv(options);
		if (servers.length > 0) {
			await Promise.all(servers.map((serverCfg) => connectAndRegisterMcpServer(pi, serverCfg, options?.signal)));
		}
	};
}

export default async function (pi) {
	return await createMcpBridgeExtension()(pi);
}
