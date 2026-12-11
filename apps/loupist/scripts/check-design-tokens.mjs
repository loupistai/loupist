#!/usr/bin/env node
import ts from "typescript";
import { realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// PB-W10.4 acceptance item 2; exact CSS identifiers avoid matching successors
// such as --gg-shadow-sm or unrelated names such as --paperwork.
// `--muted` stays forbidden. The installed shadcn surface token is `--shadcn-muted`.
const legacy = /--(?:ink|ink-soft|muted|muted-strong|line|line-strong|app-bg|navigation-bg|paper|paper-soft|surface-[a-z]+|user-bubble|overlay|primary-bg|primary-ink|danger|danger-soft|warning-soft|code-bg|focus-ring|accent-soft|shadow)(?![\w-])/g;
const largeIconSize = /\b(?:width|height|inline-size|block-size)\s*:\s*(?:(?:[2-9]\d|\d{3,})(?:\.\d+)?px|var\(--gg-(?:size-control-(?:sm|md|lg)|size-field|space-(?:[5-9]|10))\))/gi;
const colors = /#[\da-f]{8}\b|#[\da-f]{6}\b|#[\da-f]{4}\b|#[\da-f]{3}\b|\b(?:rgba?|hsla?|oklch)\s*\(/gi;

export function inspectDesignTokens(file, text) {
  file = file.replaceAll("\\", "/");
  const css = file.endsWith(".css");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const exceptions = new Set();
  const comments = [];
  function comment(start, end) {
    comments.push([start, end]);
    const value = text.slice(start, end);
    // The reason must be on the same physical line as the flagged value.
    for (const match of value.matchAll(/(?:\/\*|\/\/)\s*token-exception:\s*([^\r\n]*?)(?:\*\/|$)/g)) {
      if (match[1].trim()) exceptions.add(source.getLineAndCharacterOfPosition(start + match.index).line + 1);
    }
  }
  if (css) {
    for (const match of text.matchAll(/\/\*[\s\S]*?\*\//g)) comment(match.index, match.index + match[0].length);
  } else {
    // Use parsed node boundaries so template substitutions and regex literals
    // cannot confuse a standalone scanner into treating string text as comments.
    const seen = new Set();
    function collect(node) {
      const ranges = [...(ts.getLeadingCommentRanges(text, node.pos) ?? []), ...(ts.getTrailingCommentRanges(text, node.end) ?? [])];
      if (ts.isJsxExpression(node)) ranges.push(...(ts.getTrailingCommentRanges(text, node.getStart(source) + 1) ?? []));
      for (const range of ranges) {
        if (!seen.has(range.pos)) { seen.add(range.pos); comment(range.pos, range.end); }
      }
      ts.forEachChild(node, collect);
    }
    collect(source);
  }
  let clean = text;
  for (const [start, end] of comments.sort((a, b) => b[0] - a[0])) clean = clean.slice(0, start) + clean.slice(start, end).replace(/[^\r\n]/g, " ") + clean.slice(end);
  const findings = [];
  function report(rule, position, value) {
    const line = source.getLineAndCharacterOfPosition(position).line + 1;
    if (rule !== "design-tokens/legacy-alias" && exceptions.has(line)) return;
    findings.push({ file, line, rule, value });
  }
  for (const match of clean.matchAll(legacy)) report("design-tokens/legacy-alias", match.index, match[0]);
  // Aliases are forbidden even in the token file; raw token definitions are not.
  if (file === "src/styles/tokens.css") return findings;
  function scanColors(value, offset) {
    for (const match of value.matchAll(colors)) report("design-tokens/raw-color", offset + match.index, match[0]);
  }
  function scanCss(value, offset) {
    scanColors(value, offset);
    for (const match of value.matchAll(/\bz-index\s*:\s*([+-]?\d+(?:\.\d+)?)(?![\w.%])/gi)) report("design-tokens/literal-z-index", offset + match.index, match[0]);
    // Owner rule (tokens.md §5.1): icons are functional and small; an svg sized
    // at 20px or more is a decorative icon unless the line carries an exception.
    for (const rule of value.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      if (!/\bsvg\b/i.test(rule[1])) continue;
      const body = offset + rule.index + rule[1].length + 1;
      for (const match of rule[2].matchAll(largeIconSize)) report("design-tokens/decorative-icon-size", body + match.index, match[0].trim());
    }
  }
  if (css) scanCss(clean, 0);
  else {
    function visit(node) {
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
        scanCss(clean.slice(node.getStart(source), node.end), node.getStart(source));
      }
      if (ts.isPropertyAssignment(node) && ["zIndex", "z-index"].includes(node.name.text)) {
        const value = node.initializer.getText(source);
        if (/^(?:[+-]?\d+(?:\.\d+)?|["'][+-]?\d+(?:\.\d+)?["'])$/.test(value)) report("design-tokens/literal-z-index", node.initializer.getStart(source), value);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return findings.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

const LEGACY_CSS_EXEMPT = new Set([
  "src/styles/tokens.css",
  "src/styles/charts.css",
  "src/styles/print.css",
  "src/styles/reply-motion.css",
  "src/styles/prose.css",
  "src/styles/map-canvas.css",
]);

// Line counts of non-exempt stylesheets on main at v0.2.4 (273c4b4fa).
// Shrinking or deleting a file passes. Growing it, or adding a non-exempt
// stylesheet, fails. Exempt files have no ceiling.
export const LEGACY_CSS_CEILINGS = {
  "src/components/chat/deepResearch.css": 120,
  "src/components/chat/memoryRow.css": 223,
  "src/components/map/figures.css": 23,
  "src/components/onboarding/notice.css": 5,
  "src/components/ui/panel-resize-handle.css": 28,
  "src/styles.css": 89,
  "src/styles/activity-sheet.css": 137,
  "src/styles/agents.css": 139,
  "src/styles/answer-checks.css": 175,
  "src/styles/artifacts.css": 1172,
  "src/styles/asset-rows.css": 21,
  "src/styles/bot-cards.css": 534,
  "src/styles/bot-thread.css": 350,
  "src/styles/briefings.css": 498,
  "src/styles/chat.css": 2135,
  "src/styles/composer.css": 316,
  "src/styles/connect.css": 156,
  "src/styles/connections.css": 64,
  "src/styles/context-title.css": 3,
  "src/styles/evidence.css": 76,
  "src/styles/following.css": 767,
  "src/styles/grid.css": 226,
  "src/styles/knowledge.css": 411,
  "src/styles/lens-link.css": 5,
  "src/styles/loupist-face.css": 29,
  "src/styles/map.css": 499,
  "src/styles/market.css": 30,
  "src/styles/marketplace.css": 128,
  "src/styles/memory-page.css": 144,
  "src/styles/memory-shell.css": 77,
  "src/styles/memory.css": 221,
  "src/styles/navigation.css": 173,
  "src/styles/onboarding.css": 128,
  "src/styles/page-reader.css": 78,
  "src/styles/page.css": 44,
  "src/styles/responsive.css": 57,
  "src/styles/settings.css": 289,
  "src/styles/sharing.css": 299,
  "src/styles/shell.css": 368,
  "src/styles/skills.css": 25,
  "src/styles/standing-sheet.css": 42,
  "src/styles/surfaces.css": 72,
  "src/styles/updates.css": 456,
  "src/styles/workspace-readers.css": 140,
};

export function isExemptLegacyCss(file) {
  file = file.replaceAll("\\", "/");
  if (file.startsWith("src/styles/vendor/")) return true;
  if (LEGACY_CSS_EXEMPT.has(file)) return true;
  const base = file.split("/").pop();
  return base === "prose.css" || base === "map-canvas.css";
}

export function cssLineCount(text) {
  if (text.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") count++;
  if (!text.endsWith("\n")) count++;
  return count;
}

export function inspectLegacyCssRatchet(files) {
  const findings = [];
  for (const entry of files) {
    const file = entry.file.replaceAll("\\", "/");
    if (!file.endsWith(".css") || isExemptLegacyCss(file)) continue;
    const ceiling = LEGACY_CSS_CEILINGS[file];
    if (ceiling === undefined) findings.push({ file, line: 1, rule: "design-tokens/new-css", value: file });
    else if (entry.lines > ceiling) findings.push({ file, line: 1, rule: "design-tokens/css-growth", value: `${entry.lines} > ${ceiling}` });
  }
  return findings.sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule));
}

export async function checkLegacyCssRatchet(root) {
  const files = [];
  async function scan(directory) {
    let entries;
    try { entries = await readdir(join(root, directory), { withFileTypes: true }); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = `${directory}/${entry.name}`;
      if (entry.isDirectory()) await scan(file);
      else if (entry.name.endsWith(".css")) files.push({ file, lines: cssLineCount(await readFile(join(root, file), "utf8")) });
    }
  }
  await scan("src");
  return inspectLegacyCssRatchet(files);
}

export async function checkDesignTokens(root) {
  const findings = [];
  async function scan(directory) {
    for (const entry of (await readdir(join(root, directory), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = `${directory}/${entry.name}`;
      if (entry.isDirectory()) await scan(file);
      // Tests assert concrete computed values, so they may contain raw colors and sizes.
      else if (/\.(?:css|tsx?)$/.test(file) && !/\.test\.tsx?$/.test(file)) findings.push(...inspectDesignTokens(file, await readFile(join(root, file), "utf8")));
    }
  }
  await scan("src");
  return findings;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] ?? "--report";
  if (!["--report", "--enforce"].includes(mode) || process.argv.length > 3) {
    console.error("Usage: check-design-tokens.mjs [--report|--enforce]");
    process.exitCode = 2;
  } else {
    const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const findings = [...await checkDesignTokens(appRoot), ...await checkLegacyCssRatchet(appRoot)];
    findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
    for (const hit of findings) console.log(`${hit.file}:${hit.line}: ${hit.rule}: ${hit.value}`);
    console.log(`Design tokens (${mode.slice(2)}): ${findings.length} violation(s)`);
    if (mode === "--enforce" && findings.length) process.exitCode = 1;
  }
}
