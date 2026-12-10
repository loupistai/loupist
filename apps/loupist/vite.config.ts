import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";
import { loupistFaceSvg } from "./src/lib/loupistAvatar";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";

// These are the versions admitted by this build. The health command returns evidence only.
function schemaVersion(path: string, constant: string) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const version = source.match(new RegExp(`^pub(?:\\(crate\\))? const ${constant}: i64 = (\\d+);`, "m"))?.[1];
  if (!version) throw new Error(`Missing ${constant} in ${path}`);
  return Number(version);
}

// These packages distribute their CSS inside their ES modules. Extract the two
// static sheets so the lazy World chunk loads them under Tauri's style CSP.
function graphStylesheets(): Plugin {
  const sheets = new Map<string, string>();
  return {
    name: "loupist-graph-stylesheets",
    apply: "build",
    transform(source, id) {
      const pkg = /\/node_modules\/(force-graph|float-tooltip)\/dist\/\1\.mjs$/.exec(id)?.[1];
      if (!pkg) return;
      const injected = /var (\w+) = ("(?:[^"\\]|\\.)*");\s*styleInject\(\1\);/.exec(source);
      if (!injected) this.error("Review the stylesheet in " + id);
      const sheet = "virtual:loupist/" + pkg + ".css";
      sheets.set(sheet, JSON.parse(injected[2]));
      return source.replace(injected[0], () => "import " + JSON.stringify(sheet) + ";");
    },
    resolveId(id) { if (sheets.has(id)) return "\0" + id; },
    load(id) { if (id.startsWith("\0")) return sheets.get(id.slice(1)); },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), graphStylesheets(), {
    name: "loupist-launch-mark",
    transformIndexHtml(html) {
      return html.replace("<!-- loupist-face -->", () =>
        loupistFaceSvg("var(--launch-face)", "var(--launch-ink)", "white"));
    },
  }],
  define: {
    __WORLD_STORAGE_REPORT_VERSIONS__: JSON.stringify({
      appVersion: JSON.parse(readFileSync(new URL("./src-tauri/tauri.conf.json", import.meta.url), "utf8")).version,
      knowledgeVersion: schemaVersion("./src-tauri/src/knowledge/schema.rs", "KNOWLEDGE_SCHEMA_VERSION"),
      storeVersion: schemaVersion("./src-tauri/src/store/schema.rs", "STORE_SCHEMA_VERSION"),
    }),
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  clearScreen: false,
  // Scan only the app's pages: ignored e2e artifacts hold stale HTML whose failed scan makes Vite reload mid-run.
  optimizeDeps: {
    entries: ["index.html", "preview.html"],
    // Discover the lazy answer renderer before a streaming conversation is mounted.
    include: ["streamdown", "@streamdown/cjk", "@streamdown/code", "@streamdown/math", "@streamdown/mermaid"],
  },
  server: {
    port: 1420,
    strictPort: true,
  },
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    environment: "jsdom",
    globals: true,
    setupFiles: "./src/test/setup.ts",
    // No test relies on SWR; see src/test/swr.ts. Inlining `@ai-sdk/react` lets the alias reach its import.
    alias: { swr: fileURLToPath(new URL("./src/test/swr.ts", import.meta.url)) },
    server: { deps: { inline: ["@ai-sdk/react"] } },
    css: true,
    // Leaves room for the widened testing-library async window under load.
    testTimeout: 60_000,
    // jsdom renders of the whole app are CPU-bound; half the cores keeps each
    // file responsive when the gate's cargo lane shares the machine.
    maxWorkers: "50%",
  },
});
