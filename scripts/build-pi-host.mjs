#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const entryFile = path.join(repoRoot, "scripts", "pi-host", "entry.mjs");
const outDir = path.join(repoRoot, "dist", "pi-host");
const outFile = path.join(outDir, "pi-host.bundle.mjs");
const piPkgFile = path.join(repoRoot, "node_modules", "@mariozechner", "pi-coding-agent", "package.json");

const STUB_CONTENTS = `
export default {};
export const highlight = (s) => s;
export const supportsLanguage = () => false;
export const trace = { getTracer: () => ({}) };
export const propagation = {};
export const context = {};
export const SpanStatusCode = {};
export class BedrockRuntimeClient {}
export class ConverseStreamCommand {}
export class Mistral {}
export class GoogleGenAI {}
export const FinishReason = {};
export const FunctionCallingConfigMode = {};
export const ResourceScope = {};
export const ThinkingLevel = {};
export function createJiti() {
  return {
    async import() {
      throw new Error("Dynamic jiti extension loading is disabled in bundled pi-host");
    },
  };
}
`;

const STUB_EXACT = new Set([
  "cli-highlight",
  "@opentelemetry/api",
  "@mariozechner/clipboard",
  "@silvia-odwyer/photon-node",
  "koffi",
  "canvas",
  "@aws-sdk/client-bedrock-runtime",
  "@mistralai/mistralai",
  "@google/genai",
  "jiti",
  "jiti/static",
]);

function shouldStubSpecifier(spec) {
  if (STUB_EXACT.has(spec)) return true;
  if (spec.startsWith("@mariozechner/clipboard-")) return true;
  if (spec.startsWith("@aws-sdk/")) return true;
  return false;
}

const piHostStubPlugin = {
  name: "pi-host-headless-stubs",
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      if (shouldStubSpecifier(args.path)) {
        return { path: args.path, namespace: "pi-host-stub" };
      }
      return null;
    });
    build.onLoad({ filter: /.*/, namespace: "pi-host-stub" }, () => ({
      contents: STUB_CONTENTS,
      loader: "js",
    }));
  },
};

async function main() {
  const t0 = performance.now();
  if (!fs.existsSync(entryFile)) {
    throw new Error(`Missing pi-host entry script: ${entryFile}`);
  }
  if (!fs.existsSync(piPkgFile)) {
    throw new Error(`Missing @mariozechner/pi-coding-agent package.json: ${piPkgFile}`);
  }

  const piPkg = JSON.parse(fs.readFileSync(piPkgFile, "utf8"));
  const piVersion = String(piPkg.version || "0.73.1").trim();

  fs.mkdirSync(outDir, { recursive: true });

  await esbuild.build({
    entryPoints: [entryFile],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outfile: outFile,
    banner: {
      js: 'import { createRequire as __agyCreateRequire } from "node:module"; const require = __agyCreateRequire(import.meta.url);',
    },
    plugins: [piHostStubPlugin],
    logLevel: "warning",
  });

  // Minimal package.json alongside pi-host.bundle.mjs so Pi's config.js resolves
  // PACKAGE_NAME, VERSION, and CONFIG_DIR_NAME in place without scanning parent dirs.
  const bundlePkg = {
    name: "@mariozechner/pi-coding-agent",
    version: piVersion,
    private: true,
    type: "module",
    piConfig: piPkg.piConfig || { configDir: ".pi" },
  };
  fs.writeFileSync(path.join(outDir, "package.json"), JSON.stringify(bundlePkg, null, 2) + "\n", "utf8");

  const sizeKB = Math.round(fs.statSync(outFile).size / 1024);
  const elapsedMs = Math.round(performance.now() - t0);
  console.log(`[build:pi-host] Built ${outFile} (${sizeKB} KB, Pi v${piVersion}) in ${elapsedMs}ms`);
}

main().catch((err) => {
  console.error("[build:pi-host] FAILED:", err);
  process.exit(1);
});
