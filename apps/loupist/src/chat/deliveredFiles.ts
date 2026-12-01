import { useSyncExternalStore } from "react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { workspaceFileLink } from "../lib/workspaceFileLink";
import type { ChatMessage, ChatProgress } from "../types";

const MAX_WRITE_VERSIONS = 500;
const writeVersions = new Map<string, number>();
const writeListeners = new Set<() => void>();

export function normalizeWorkspaceFilePath(path: string): string {
  return path.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "").replace(/\/+/gu, "/");
}

function writeKey(loupistId: string, path: string): string {
  return `${loupistId}\0${normalizeWorkspaceFilePath(path)}`;
}

/**
 * Publish confirmed owner-scoped workspace file writes (native file tools or Python `writtenPaths`)
 * from any active stream (current chat, background sibling chat, or scheduled run) so open Work/Files
 * readers refetch immediately without touching other owners' paths.
 */
export function publishWorkspaceFileWrites(loupistId: string, paths: readonly string[]): void {
  if (!loupistId || !paths.length) return;
  let changed = false;
  for (const rawPath of paths) {
    const normalized = normalizeWorkspaceFilePath(rawPath);
    if (!normalized) continue;
    const key = writeKey(loupistId, normalized);
    const next = (writeVersions.get(key) ?? 0) + 1;
    // Refresh insertion order for FIFO/LRU bounding.
    writeVersions.delete(key);
    writeVersions.set(key, next);
    if (writeVersions.size > MAX_WRITE_VERSIONS) {
      const oldest = writeVersions.keys().next().value;
      if (oldest !== undefined) writeVersions.delete(oldest);
    }
    changed = true;
  }
  if (changed) {
    for (const listener of writeListeners) listener();
  }
}

/** Extract confirmed write entries `(signature, path)` from a live `ChatProgress` snapshot. */
export function confirmedProgressWriteEntries(progress: ChatProgress | undefined): Array<{ signature: string; path: string }> {
  if (!progress?.items?.length) return [];
  const entries: Array<{ signature: string; path: string }> = [];
  for (const item of progress.items) {
    if (item.kind !== "tool") continue;
    const stamp = item.finishedAtMs ?? item.startedAtMs;
    if (item.toolName === "run_python") {
      for (const path of item.writtenPaths ?? []) {
        const normalized = normalizeWorkspaceFilePath(path);
        if (!normalized) continue;
        entries.push({ signature: `${item.id}:${item.status}:${stamp}:${normalized}`, path: normalized });
      }
    } else if (item.status === "succeeded" && (item.operation === "write" || item.operation === "edit") && item.filePath) {
      const normalized = normalizeWorkspaceFilePath(item.filePath);
      if (normalized) entries.push({ signature: `${item.id}:${item.status}:${stamp}:${normalized}`, path: normalized });
    }
  }
  return entries;
}

const subscribeWriteVersions = (listener: () => void) => {
  writeListeners.add(listener);
  return () => { writeListeners.delete(listener); };
};

/** Subscribe to live confirmed write revisions for one `(loupistId, filePath)` pair. */
export function useWorkspaceFileWriteVersion(loupistId: string, filePath?: string): number {
  const key = loupistId && filePath ? writeKey(loupistId, filePath) : null;
  return useSyncExternalStore(
    subscribeWriteVersions,
    () => (key ? (writeVersions.get(key) ?? 0) : 0),
    () => 0,
  );
}

/** Test-only helper to clear the bounded in-memory write version bus between tests. */
export function resetWorkspaceFileWriteVersionsForTest(): void {
  writeVersions.clear();
}

/** Confirmed workspace file paths written by an assistant message (native file tools + Python `writtenPaths`). */
export function writtenPathsForMessage(message: ChatMessage): string[] {
  if (message.role !== "assistant") return [];
  const seen = new Set<string>();
  const paths: string[] = [];
  const add = (path: string) => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    paths.push(path);
  };
  for (const item of message.progress?.items ?? []) {
    if (item.kind !== "tool") continue;
    if (item.toolName === "run_python") {
      // A timed-out Python run can still write files; a retained filePath alone does not record a write.
      for (const path of item.writtenPaths ?? []) add(path);
    } else if (item.status === "succeeded" && (item.operation === "write" || item.operation === "edit") && item.filePath) {
      add(item.filePath);
    }
  }
  return paths;
}

export type WrittenWorkspaceFile = {
  path: string;
  updatedAtMs: number;
  /** Advances on every confirmed write or edit so open file readers refresh reliably (P2-10). */
  identity: string;
};

/** Files the host confirms these assistant turns wrote, with their latest write timestamp and write identity. */
export function writtenWorkspaceFiles(messages: readonly ChatMessage[]): Map<string, WrittenWorkspaceFile> {
  const writes = new Map<string, { updatedAtMs: number; count: number; lastId: string }>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const item of message.progress?.items ?? []) {
      if (item.kind !== "tool") continue;
      const time = item.finishedAtMs ?? item.startedAtMs;
      const remember = (path: string) => {
        if (!path) return;
        const previous = writes.get(path);
        const count = (previous?.count ?? 0) + 1;
        const updatedAtMs = previous ? Math.max(time, previous.updatedAtMs) : time;
        writes.set(path, { updatedAtMs, count, lastId: `${message.id}:${item.id}:${item.status}:${time}` });
      };
      if (item.toolName === "run_python") {
        for (const path of item.writtenPaths ?? []) remember(path);
      } else if (item.status === "succeeded" && (item.operation === "write" || item.operation === "edit") && item.filePath) {
        remember(item.filePath);
      }
    }
  }
  const result = new Map<string, WrittenWorkspaceFile>();
  for (const [path, info] of writes) {
    result.set(path, { path, updatedAtMs: info.updatedAtMs, identity: `${info.count}:${info.lastId}` });
  }
  return result;
}

/** Deterministic refresh key covering published artifacts AND confirmed workspace file writes. */
export function workWriteRefreshKey(messages: readonly ChatMessage[] | undefined): string {
  if (!messages?.length) return "0";
  let artifactCount = 0;
  let lastArtifact = "";
  for (const message of messages) {
    for (const artifact of message.artifact_refs ?? []) {
      artifactCount += 1;
      lastArtifact = `${artifact.artifact_id}:${artifact.revision}:${artifact.digest}`;
    }
  }
  const files = writtenWorkspaceFiles(messages);
  const fileSig = [...files.values()].map((item) => `${item.path}=${item.identity}`).join("|");
  return `${artifactCount}:${lastArtifact}:${fileSig}`;
}

/** A file becomes a deliverable when the answer links it, not merely when a tool writes it. */
export function deliveredFiles(markdown: string, workspacePath?: string): Set<string> {
  const tree = fromMarkdown(markdown);
  type Node = { type: string; url?: string; identifier?: string; children?: Node[] };
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: Node) => {
    if (node.type === "definition" && node.identifier && node.url) definitions.set(node.identifier, node.url);
    node.children?.forEach(collectDefinitions);
  };
  collectDefinitions(tree);
  const paths = new Set<string>();
  const visit = (node: Node) => {
    const href = node.type === "link" ? node.url
      : node.type === "linkReference" && node.identifier ? definitions.get(node.identifier) : undefined;
    const path = href ? workspaceFileLink(href, workspacePath) : null;
    if (path) paths.add(path);
    node.children?.forEach(visit);
  };
  visit(tree);
  return paths;
}
