#!/usr/bin/env node
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appRoot, "../..");

function git(args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}

export function changedFiles() {
  const status = git(["status", "--porcelain"]);
  if (status) {
    const tracked = git(["diff", "--name-only", "HEAD"]).split("\n").filter(Boolean);
    const untracked = git(["ls-files", "--others", "--exclude-standard"]).split("\n").filter(Boolean);
    return [...new Set([...tracked, ...untracked])];
  }
  let base = "origin/main";
  try { git(["rev-parse", "--verify", "--quiet", "origin/main"]); }
  catch { base = "main"; }
  return git(["diff", "--name-only", `${base}...HEAD`]).split("\n").filter(Boolean);
}

export function selectChecks(files) {
  const checks = new Set();
  const eslint = [];
  for (const file of files) {
    const path = file.replaceAll("\\", "/");
    const inApp = path.startsWith("apps/loupist/") ? path.slice("apps/loupist/".length) : path;
    if (/\.tsx?$/.test(inApp)) checks.add("tsc");
    if (/^src\/.*\.tsx?$/.test(inApp)) eslint.push(inApp);
    if (inApp.startsWith("src/") || /(^|\/)scripts\/check-design-tokens\./.test(path)) checks.add("tokens");
    if (inApp.startsWith("src/")) checks.add("i18n");
    if (
      path === "AGENTS.md" || path === "README.md" || path.startsWith("docs/") || path.startsWith("scripts/")
      || inApp.startsWith("scripts/")
    ) checks.add("repository");
    // Vitest's include is src/**/*.test.{ts,tsx}. Script and e2e *.test.mjs
    // files are node:test, and a package.json edit would make --changed run
    // the whole renderer suite.
    if (inApp.startsWith("src/")) checks.add("vitest");
  }
  return { checks: [...checks].sort(), eslint };
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: appRoot, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function main() {
  const files = changedFiles();
  const { checks, eslint } = selectChecks(files);
  const lint = eslint.filter((file) => existsSync(resolve(appRoot, file)));
  console.log(`check:changed: ${files.length} file(s); ${checks.join(", ") || "none"}`);
  if (checks.includes("tsc")) {
    run("./node_modules/.bin/tsc", ["--noEmit", "-p", "tsconfig.app.json"]);
    run("./node_modules/.bin/tsc", ["--noEmit", "-p", "tsconfig.node.json"]);
  }
  if (lint.length) run("./node_modules/.bin/eslint", ["--max-warnings=0", ...lint]);
  if (checks.includes("tokens")) run(process.execPath, ["./scripts/check-design-tokens.mjs", "--enforce"]);
  if (checks.includes("i18n")) {
    run(process.execPath, ["./scripts/check-i18n.mjs", "--enforce"]);
    run(process.execPath, ["./scripts/check-i18n-parity.mjs"]);
    run(process.execPath, ["./scripts/check-ui-copy.mjs"]);
  }
  if (checks.includes("repository")) run("sh", ["./scripts/check.sh", "repository"]);
  if (checks.includes("vitest")) {
    let since = "origin/main";
    if (git(["status", "--porcelain"])) since = "HEAD";
    else {
      try { git(["rev-parse", "--verify", "--quiet", "origin/main"]); }
      catch { since = "main"; }
    }
    run("./node_modules/.bin/vitest", ["run", "--changed", since, "--passWithNoTests"]);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
