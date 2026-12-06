import {
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { constants, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { spawn } from "node:child_process";
import { access, mkdir, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const WORKSPACE_ENVIRONMENT_KEYS = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP",
  "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_NUMERIC", "LC_TIME",
  "LC_COLLATE", "LC_MONETARY", "LC_MESSAGES", "LC_PAPER", "LC_NAME",
  "LC_ADDRESS", "LC_TELEPHONE", "LC_MEASUREMENT", "LC_IDENTIFICATION", "TZ",
  "TERM", "COLORTERM", "NO_COLOR",
  "OS", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT",
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA",
]);

/** Keep ordinary host execution settings without forwarding app credentials or shell startup hooks. */
export function allowedWorkspaceEnvironment(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key, value]) =>
    WORKSPACE_ENVIRONMENT_KEYS.has(key.toUpperCase()) && typeof value === "string",
  ));
}

const UNICODE_SPACES = /[  -   　]/gu;

function windowsShellPath(path) {
  if (process.platform !== "win32" || !path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
    return path;
  }
  const match = path.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/iu);
  return match ? `${match[1].toUpperCase()}:\\${match[2]?.replaceAll("/", "\\") ?? ""}` : path;
}

/** The absolute file a native tool targets, resolved the way Pi's file tools
 * resolve their `path` argument against the workspace. */
export function nativeTargetPath(workspaceRoot, input) {
  if (typeof input !== "string") return undefined;
  let path = windowsShellPath(input.replace(UNICODE_SPACES, " ").replace(/^@/u, ""));
  if (path === "~") path = homedir();
  else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
    path = join(homedir(), path.slice(2));
  } else if (/^file:\/\//u.test(path)) path = fileURLToPath(path);
  return isAbsolute(path) ? resolve(path) : resolve(workspaceRoot, path);
}

/** Symlink hops a target may take before it counts as a loop (as Rust's resolver). */
const MAX_LINK_HOPS = 40;

const isSymlink = (path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

/** The form Rust pins a write to: the longest existing ancestor's real path
 * plus the parts not yet on disk, so a link swapped in later changes it. A
 * dangling link is followed to where it points, since that is where a write
 * through it lands; a chain that loops or cannot be read throws. */
export function canonicalTargetPath(path) {
  let pending = resolve(path);
  for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
    const rest = [];
    let existing = pending;
    let real;
    for (;;) {
      try {
        real = realpathSync.native(existing);
        break;
      } catch {
        if (isSymlink(existing)) break;
        const parent = dirname(existing);
        if (parent === existing) return pending;
        rest.push(basename(existing));
        existing = parent;
      }
    }
    if (real !== undefined) {
      // `..` left in `rest` comes from a link's target and applies after the links before it.
      return rest.reverse().reduce((target, part) => part === ".." ? dirname(target) : join(target, part), real);
    }
    const target = readlinkSync(existing);
    const parent = realpathSync.native(dirname(existing));
    pending = rest.reverse().reduce((target, part) => `${target}${sep}${part}`, isAbsolute(target) ? target : `${parent}${sep}${target}`);
  }
  throw new Error("Native file target cannot be resolved");
}

const sameTarget = (left, right) => left === right;

async function verifyDirectoryIdentity(parent) {
  if (
    !parent ||
    typeof parent.path !== "string" ||
    parent.identity == null ||
    typeof parent.identity !== "object"
  ) {
    throw new Error("Native parent directory identity is unavailable");
  }
  const info = await stat(parent.path, { bigint: true });
  if (
    !info.isDirectory() ||
    info.dev !== BigInt(parent.identity.dev) ||
    info.ino !== BigInt(parent.identity.ino)
  ) {
    throw new Error("Native file target changed after authorization");
  }
}

/** File operations that write only the target Rust authorized, re-resolved at write time. */
function authorizedFileOperations(name, expected, identity, parent, requireIdentity = false) {
  const write = async (path, content) => {
    if (!sameTarget(canonicalTargetPath(path), expected) || !sameTarget(canonicalTargetPath(expected), expected)) {
      throw new Error("Native file target changed after authorization");
    }
    if (requireIdentity && identity === undefined) {
      throw new Error("Native file identity is unavailable");
    }
    if (parent != null || (requireIdentity && identity === null)) {
      await verifyDirectoryIdentity(parent);
    }
    const flags = identity === null ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
      : constants.O_WRONLY | (identity === undefined ? constants.O_CREAT : 0);
    const handle = await open(expected, flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      await verifyHandle(handle, identity, requireIdentity && identity !== null);
      await handle.truncate(0);
      await handle.writeFile(content, "utf-8");
    } finally { await handle.close(); }
  };
  return name === "write"
    ? { writeFile: write, mkdir: async (directory) => {
      if (!sameTarget(canonicalTargetPath(directory), dirname(expected))) {
        throw new Error("Native file target changed after authorization");
      }
      if (parent != null || requireIdentity) {
        await verifyDirectoryIdentity(parent);
      }
      await mkdir(dirname(expected), { recursive: true });
      if (!sameTarget(canonicalTargetPath(expected), expected)) {
        throw new Error("Native file target changed after authorization");
      }
    } }
    : {
      readFile: () => pinnedReadOperations(expected, identity, requireIdentity).readFile(),
      writeFile: write,
      access: async (path) => {
        if (!sameTarget(canonicalTargetPath(path), expected)) {
          throw new Error("Native file target changed after authorization");
        }
        if (requireIdentity && identity === undefined) {
          throw new Error("Native file identity is unavailable");
        }
        await access(expected, constants.R_OK | constants.W_OK);
      },
    };
}

async function verifyHandle(handle, identity, requireIdentity = false) {
  if (requireIdentity && (identity == null || typeof identity !== "object")) {
    throw new Error("Native file identity is unavailable");
  }
  const stat = await handle.stat({ bigint: true });
  if (!stat.isFile() || stat.nlink > 1n || (identity != null &&
    (stat.dev !== BigInt(identity.dev) || stat.ino !== BigInt(identity.ino)))) {
    throw new Error("Native file target changed after authorization");
  }
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWithBytes(buffer, offset, expected) {
  if (buffer.length < offset + expected.length) return false;
  return expected.every((byte, index) => buffer[offset + index] === byte);
}

function startsWithAscii(buffer, offset, text) {
  if (buffer.length < offset + text.length) return false;
  for (let index = 0; index < text.length; index++) {
    if (buffer[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function detectImageMimeTypeFromBuffer(buffer) {
  if (startsWithBytes(buffer, 0, [0xff, 0xd8, 0xff])) {
    return buffer[3] === 0xf7 ? null : "image/jpeg";
  }
  if (startsWithBytes(buffer, 0, PNG_SIGNATURE)) {
    if (buffer.length < 16 || buffer.readUInt32BE(8) !== 13 || !startsWithAscii(buffer, 12, "IHDR")) {
      return null;
    }
    let offset = PNG_SIGNATURE.length;
    while (offset + 8 <= buffer.length) {
      const length = buffer.readUInt32BE(offset);
      const chunkType = buffer.subarray(offset + 4, offset + 8).toString("ascii");
      if (chunkType === "acTL") return null;
      if (chunkType === "IDAT") break;
      const next = offset + 8 + length + 4;
      if (next <= offset || next > buffer.length) break;
      offset = next;
    }
    return "image/png";
  }
  if (startsWithAscii(buffer, 0, "GIF87a") || startsWithAscii(buffer, 0, "GIF89a")) {
    return "image/gif";
  }
  if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "WEBP")) {
    return "image/webp";
  }
  if (startsWithAscii(buffer, 0, "BM") && buffer.length >= 26) {
    const declaredFileSize = buffer.readUInt32LE(2);
    const pixelDataOffset = buffer.readUInt32LE(10);
    const dibHeaderSize = buffer.readUInt32LE(14);
    if (declaredFileSize !== 0 && declaredFileSize < 26) return null;
    if (pixelDataOffset < 14 + dibHeaderSize) return null;
    if (declaredFileSize !== 0 && pixelDataOffset >= declaredFileSize) return null;
    if (dibHeaderSize === 12) {
      const planes = buffer.readUInt16LE(22);
      const bpp = buffer.readUInt16LE(24);
      return planes === 1 && [1, 4, 8, 16, 24, 32].includes(bpp) ? "image/bmp" : null;
    }
    if (dibHeaderSize >= 40 && dibHeaderSize <= 124 && buffer.length >= 30) {
      const planes = buffer.readUInt16LE(26);
      const bpp = buffer.readUInt16LE(28);
      return planes === 1 && [1, 4, 8, 16, 24, 32].includes(bpp) ? "image/bmp" : null;
    }
  }
  return null;
}

/** Read operations pinned to the file Rust authorized: the canonical path is
 * opened, the open descriptor's `(dev, ino)` must match what Rust saw, and the
 * bytes come through that descriptor, so a link swapped in after
 * authorization cannot redirect the read. `identity` is null when no file was
 * at the path when Rust decided, so nothing that appears later is read. */
function pinnedReadOperations(expected, identity, requireIdentity = false) {
  const missing = () => Object.assign(new Error(`ENOENT: no such file or directory, open '${expected}'`), { code: "ENOENT" });
  const ensureIdentityKnown = () => {
    if (requireIdentity && identity === undefined) {
      throw new Error("Native file identity is unavailable");
    }
  };
  return {
    access: async () => {
      ensureIdentityKnown();
      if (identity === null) throw missing();
    },
    detectImageMimeType: async () => {
      ensureIdentityKnown();
      if (identity === null) throw missing();
      const handle = await open(expected, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        await verifyHandle(handle, identity, requireIdentity);
        const header = Buffer.alloc(4100);
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        return detectImageMimeTypeFromBuffer(header.subarray(0, bytesRead));
      } finally { await handle.close(); }
    },
    readFile: async () => {
      ensureIdentityKnown();
      if (identity === null) throw missing();
      const handle = await open(expected, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        await verifyHandle(handle, identity, requireIdentity);
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    },
  };
}

const FILE_WRITERS = { write: createWriteToolDefinition, edit: createEditToolDefinition };
const SEARCHERS = new Set(["ls", "find", "grep"]);

const MAX_SEARCH_BYTES = 50 * 1024;
const MAX_BROKERED_READ_BYTES = 2 * 1024 * 1024;

function missingTargetError(expected) {
  return Object.assign(new Error(`ENOENT: no such file or directory, open '${expected}'`), {
    code: "ENOENT",
  });
}

async function readViaBroker(
  authorize,
  toolName,
  path,
  expectedIdentity,
  grantId,
  noteUntrusted,
  signal,
  id,
  maxTotalBytes = Infinity,
) {
  if (typeof grantId !== "string" || !grantId) {
    throw new Error("Native brokered I/O grant is unavailable");
  }
  const chunks = [];
  let offset = 0;
  let totalRead = 0;
  for (;;) {
    if (signal?.aborted) throw new Error("Operation aborted");
    const remaining = maxTotalBytes === Infinity
      ? MAX_BROKERED_READ_BYTES
      : Math.min(MAX_BROKERED_READ_BYTES, maxTotalBytes - totalRead);
    if (remaining <= 0) break;
    const response = await authorize(
      toolName,
      {
        path,
        io: {
          op: "read",
          grant_id: grantId,
          offset,
          max_bytes: remaining,
          expected_identity: expectedIdentity,
        },
      },
      signal,
      id,
    );
    noteUntrusted?.(response?.untrusted_text);
    const io = response?.io;
    if (!io || typeof io.content_base64 !== "string") {
      throw new Error("Native brokered read failed");
    }
    const chunk = Buffer.from(io.content_base64, "base64");
    chunks.push(chunk);
    totalRead += chunk.length;
    offset += chunk.length;
    if (io.eof === true || chunk.length === 0 || totalRead >= maxTotalBytes) {
      break;
    }
  }
  return Buffer.concat(chunks);
}

function brokeredReadOperations(expected, identity, grantId, authorize, noteUntrusted, signal, id) {
  const ensureIdentity = () => {
    if (typeof grantId !== "string" || !grantId) {
      throw new Error("Native brokered I/O grant is unavailable");
    }
    if (identity === undefined) throw new Error("Native file identity is unavailable");
    if (identity === null) throw missingTargetError(expected);
  };
  return {
    access: async () => {
      ensureIdentity();
      await readViaBroker(authorize, "read", expected, identity, grantId, noteUntrusted, signal, id, 1);
    },
    detectImageMimeType: async () => {
      ensureIdentity();
      const header = await readViaBroker(authorize, "read", expected, identity, grantId, noteUntrusted, signal, id, 4100);
      return detectImageMimeTypeFromBuffer(header.subarray(0, 4100));
    },
    readFile: async () => {
      ensureIdentity();
      return await readViaBroker(authorize, "read", expected, identity, grantId, noteUntrusted, signal, id);
    },
  };
}

function brokeredFileOperations(name, expected, identity, parent, grantId, authorize, noteUntrusted, signal, id) {
  const ensureWritableGrant = () => {
    if (typeof grantId !== "string" || !grantId) {
      throw new Error("Native brokered I/O grant is unavailable");
    }
    if (identity === undefined) throw new Error("Native file identity is unavailable");
  };
  const write = async (path, content) => {
    if (!sameTarget(canonicalTargetPath(path), expected)) {
      throw new Error("Native file target changed after authorization");
    }
    ensureWritableGrant();
    if (
      identity === null &&
      (!parent ||
        typeof parent.path !== "string" ||
        parent.identity == null ||
        typeof parent.identity !== "object")
    ) {
      throw new Error("Native parent directory identity is unavailable");
    }
    const contentBase64 = Buffer.from(content, "utf-8").toString("base64");
    const io = {
      op: "write",
      grant_id: grantId,
      expected_identity: identity,
      ...(parent != null ? { expected_parent: parent } : {}),
      content_base64: contentBase64,
      create_parents: name === "write",
    };
    await authorize(
      name,
      {
        path: expected,
        io,
      },
      signal,
      id,
    );
  };
  return name === "write"
    ? {
        writeFile: write,
        mkdir: async (directory) => {
          if (!sameTarget(canonicalTargetPath(directory), dirname(expected))) {
            throw new Error("Native file target changed after authorization");
          }
          // Missing parent directories are created atomically inside Rust during anchored write.
        },
      }
    : {
        readFile: async () => {
          ensureWritableGrant();
          if (identity === null) throw missingTargetError(expected);
          return await readViaBroker(authorize, "edit", expected, identity, grantId, noteUntrusted, signal, id);
        },
        writeFile: write,
        access: async (path) => {
          if (!sameTarget(canonicalTargetPath(path), expected)) {
            throw new Error("Native file target changed after authorization");
          }
          ensureWritableGrant();
          if (identity === null) throw missingTargetError(expected);
          await authorize(
            "edit",
            {
              path: expected,
              io: {
                op: "access",
                grant_id: grantId,
                expected_identity: identity,
              },
            },
            signal,
            id,
          );
        },
      };
}

/** Rust admits every entry, including ignore files, before any content search.
 * rg receives either an identity-checked descriptor or broker-read stream on
 * stdin, never a host path to walk. A stale or missing manifest fails closed. */
async function searchWorkspace(name, input, permission, signal, authorize, id, noteUntrusted) {
  const scope = permission?.search;
  if (!scope || !Array.isArray(scope.entries) || typeof permission.resolved !== "string") {
    throw new Error("Native search scope is unavailable");
  }
  if (signal?.aborted) throw new Error("Operation aborted");
  if (name === "ls" && !scope.directory) throw new Error("Not a directory");
  const root = permission.resolved;
  const limit = Math.min(10000, Math.max(1, input.limit ?? (name === "grep" ? 100 : name === "ls" ? 500 : 1000)));
  const lines = [];
  let bytes = 0;
  let count = 0;
  let truncated = scope.truncated === true;
  const glob = name === "find" ? input.pattern : input.glob;
  const matches = (path) => !glob || matchesGlob(glob.includes("/") ? relative(root, path) : basename(path), glob);
  const requireIdentity = scope.require_identity === true;
  const useBrokeredGrep = permission?.brokered_io === true && typeof authorize === "function";
  if (name === "grep" && useBrokeredGrep && (typeof permission?.grant_id !== "string" || !permission.grant_id)) {
    throw new Error("Native brokered I/O grant is unavailable");
  }
  for (const entry of scope.entries) {
    if (signal?.aborted) throw new Error("Operation aborted");
    if (count >= limit || bytes >= MAX_SEARCH_BYTES) { truncated = true; break; }
    if (typeof entry.path !== "string" || !matches(entry.path)) continue;
    const label = scope.directory ? relative(root, entry.path).replaceAll("\\", "/") : basename(entry.path);
    if (name !== "grep") {
      const line = label + (name === "ls" && entry.directory ? "/" : "");
      lines.push(line); bytes += Buffer.byteLength(line) + 1; count++;
      continue;
    }
    if (entry.directory) continue;
    const args = ["--no-config", "--json", "--color=never", "--max-count", String(limit - count)];
    if (input.ignoreCase) args.push("--ignore-case");
    if (input.literal) args.push("--fixed-strings");
    if (input.context > 0) args.push("--context", String(Math.min(100, input.context)));
    args.push("--", input.pattern, "-");
    const remaining = MAX_SEARCH_BYTES - bytes;
    let result;
    if (useBrokeredGrep) {
      if (requireIdentity && (entry.identity == null || typeof entry.identity !== "object")) {
        throw new Error("Native file identity is unavailable");
      }
      result = await grepBrokered(args, signal, remaining, async (writeChunk, stopRequested) => {
        let offset = 0;
        for (;;) {
          if (stopRequested() || signal?.aborted) break;
          const response = await authorize(
            "grep",
            {
              path: entry.path,
              io: {
                op: "read",
                grant_id: permission.grant_id,
                offset,
                max_bytes: MAX_BROKERED_READ_BYTES,
                expected_identity: entry.identity,
              },
            },
            signal,
            id,
          );
          noteUntrusted?.(response?.untrusted_text);
          const io = response?.io;
          if (!io || typeof io.content_base64 !== "string") {
            throw new Error("Native brokered read failed");
          }
          const chunk = Buffer.from(io.content_base64, "base64");
          if (chunk.length > 0) {
            await writeChunk(chunk);
          }
          offset += chunk.length;
          if (io.eof === true || chunk.length === 0) break;
        }
      });
    } else {
      const handle = await open(entry.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        await verifyHandle(handle, entry.identity, requireIdentity);
        result = await grepDescriptor(handle.fd, args, signal, remaining);
      } finally { await handle.close(); }
    }
    for (const event of result.events) {
      if (event.type !== "match" && event.type !== "context") continue;
      const text = event.data?.lines?.text;
      if (typeof text !== "string") continue;
      const line = `${label}:${event.data.line_number}: ${text.replace(/\r?\n$/, "").slice(0, 2000)}`;
      lines.push(line); bytes += Buffer.byteLength(line) + 1;
      if (event.type === "match") count++;
    }
    truncated ||= result.truncated;
  }
  let text = lines.join("\n") || (name === "grep" ? "No matches found" : name === "find" ? "No files found matching pattern" : "(empty directory)");
  if (Buffer.byteLength(text) > MAX_SEARCH_BYTES) { text = Buffer.from(text).subarray(0, MAX_SEARCH_BYTES).toString("utf8"); truncated = true; }
  if (truncated || count >= limit) text += `\n\n[Search limit reached; narrow the path or pattern.]`;
  return { content: [{ type: "text", text }], details: {
    ...(count >= limit ? { resultLimitReached: limit } : {}),
    ...(truncated ? { truncated: true } : {}),
  } };
}

function runRg(stdinMode, args, signal, maxBytes, onChild) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Operation aborted"));
    const child = spawn(process.platform === "win32" ? "rg.exe" : "rg", args, {
      stdio: [stdinMode, "pipe", "pipe"], env: allowedWorkspaceEnvironment(), windowsHide: true,
    });
    let output = "", errors = "", truncated = false, timedOut = false, settled = false;
    const kill = () => child.kill("SIGKILL");
    const timer = setTimeout(() => { timedOut = true; kill(); }, 10000);
    signal?.addEventListener("abort", kill, { once: true });
    child.stdout.on("data", (chunk) => {
      // JSON framing can exceed rendered text size; cap both independently.
      if (Buffer.byteLength(output) + chunk.length > Math.max(maxBytes * 4, 16384)) { truncated = true; kill(); }
      else output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => { errors = (errors + chunk).slice(0, 4096); });
    const cleanup = () => { settled = true; clearTimeout(timer); signal?.removeEventListener("abort", kill); };
    child.once("error", (error) => { cleanup(); reject(error); });
    child.once("close", (code) => {
      cleanup();
      if (signal?.aborted) return reject(new Error("Operation aborted"));
      if (timedOut) return reject(new Error("Native search timed out"));
      if (!truncated && code !== 0 && code !== 1) return reject(new Error(errors || "Native search failed"));
      const events = output.split("\n").filter(Boolean).flatMap((line) => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      resolve({ events, truncated });
    });
    if (onChild) {
      onChild(child, () => settled || truncated || timedOut).catch((error) => {
        if (!settled) {
          kill();
          cleanup();
          reject(error);
        }
      });
    }
  });
}

function grepDescriptor(fd, args, signal, maxBytes) {
  return runRg(fd, args, signal, maxBytes);
}

function grepBrokered(args, signal, maxBytes, streamFn) {
  return runRg("pipe", args, signal, maxBytes, async (child, stopRequested) => {
    let stdinClosed = false;
    child.stdin.on("error", () => { stdinClosed = true; });
    child.stdin.on("close", () => { stdinClosed = true; });
    const writeChunk = (chunk) => new Promise((resolve) => {
      if (stdinClosed || stopRequested()) return resolve();
      if (child.stdin.write(chunk)) return resolve();
      const done = () => {
        child.stdin.removeListener("drain", done);
        child.stdin.removeListener("close", done);
        resolve();
      };
      child.stdin.once("drain", done);
      child.stdin.once("close", done);
    });
    try {
      await streamFn(writeChunk, () => stdinClosed || stopRequested());
    } finally {
      if (!stdinClosed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
    }
  });
}

/** What `native.authorize` is told about one call: the resolved file for read,
 * write and edit; the resolved search root for ls, find and grep (the
 * workspace by default, as Pi resolves it). */
export function nativeRequest(workspaceRoot, name, input) {
  if (FILE_WRITERS[name] || name === "read") {
    const path = nativeTargetPath(workspaceRoot, input?.path);
    return path === undefined ? {} : { path };
  }
  if (SEARCHERS.has(name)) return { path: nativeTargetPath(workspaceRoot, input?.path || ".") };
  return {};
}

function admissionInput(name, input) {
  if (name !== "write" || !input || typeof input !== "object") {
    return input;
  }
  const { content, ...rest } = input;
  if (typeof content !== "string") {
    return rest;
  }
  const bytes = Buffer.from(content, "utf8");
  return {
    ...rest,
    content_bytes: bytes.length,
    content_sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/** Native Pi file tools operate on the selected workspace while Pi itself keeps a private runtime CWD.
 * `authorize(name, request, signal, id)` asks Rust before every execution with the
 * `nativeRequest` above plus the complete `input` for argument-text validation;
 * Rust owns the permission policy, exported-text trust, the
 * canonical target (`resolved`) a read, write or edit is pinned to and the
 * `identity` a read must find. Analysis runs through the broker tool `run_python`. */
export function registerWorkspaceTools(pi, workspaceRoot, authorize, reportUntrustedText) {
  const awaitingDelivery = new Map();
  if (reportUntrustedText) {
    // Pi has added the final tool result to its transcript at message_end.
    // It awaits the hook before continuing to the next model request.
    pi.on("message_end", async ({ message }) => {
      if (message.role !== "toolResult") return;
      const delivery = awaitingDelivery.get(message.toolCallId);
      if (!delivery) return;
      awaitingDelivery.delete(message.toolCallId);
      const { boundary, signal } = delivery;
      if (message.isError || signal?.aborted) return;
      const parts = message.content
        .filter((part) => part.type === "text" &&
          part.text.startsWith(boundary.prefix) && part.text.endsWith(boundary.suffix))
        .map((part) => part.text.slice(boundary.prefix.length, -boundary.suffix.length));
      if (parts.length) await reportUntrustedText(parts, signal, message.toolCallId);
    });
    pi.on("agent_end", () => awaitingDelivery.clear());
  }
  const definitions = [
    createReadToolDefinition(workspaceRoot),
    createWriteToolDefinition(workspaceRoot),
    createEditToolDefinition(workspaceRoot),
    createLsToolDefinition(workspaceRoot),
    createFindToolDefinition(workspaceRoot),
    createGrepToolDefinition(workspaceRoot),
  ];

  for (const definition of definitions) {
    pi.registerTool({
      ...definition,
      async execute(id, input, signal, onUpdate, ctx) {
        const writer = FILE_WRITERS[definition.name];
        const request = nativeRequest(workspaceRoot, definition.name, input);
        const permission = authorize ? await authorize(definition.name, { ...request, input: admissionInput(definition.name, input) }, signal, id) : undefined;
        let boundary = permission?.untrusted_text;
        const noteUntrusted = (candidate) => {
          if (
            !boundary &&
            candidate &&
            typeof candidate.prefix === "string" &&
            typeof candidate.suffix === "string"
          ) {
            boundary = candidate;
          }
        };
        const wrapResult = (result) => boundary ? {
          ...result,
          content: result.content.map((part) => part.type === "text"
            ? { ...part, text: `${boundary.prefix}${part.text}${boundary.suffix}` } : part),
        } : result;
        const finish = (result) => {
          if (boundary && reportUntrustedText) {
            if (signal?.aborted) throw new Error("Tool call aborted");
            awaitingDelivery.set(id, { boundary, signal });
          }
          return wrapResult(result);
        };
        const expected = typeof permission?.resolved === "string"
          ? permission.resolved : request.path === undefined ? undefined : canonicalTargetPath(request.path);
        const requireIdentity = permission?.require_identity === true;
        if (SEARCHERS.has(definition.name)) {
          return finish(await searchWorkspace(definition.name, input, permission, signal, authorize, id, noteUntrusted));
        }
        if (requireIdentity && (permission?.identity === undefined || typeof permission?.resolved !== "string")) {
          throw new Error("Native file identity is unavailable");
        }
        // A search runs on the canonical root Rust decided about, and a
        // read/write/edit uses brokered handle-anchored I/O when advertised by
        // the host, or pinned handle verification for unit-test mocks.
        if (writer && expected !== undefined && !sameTarget(canonicalTargetPath(request.path), expected)) {
          throw new Error("Native file target changed after authorization");
        }
        const useBrokeredIo = permission?.brokered_io === true && typeof authorize === "function";
        if (useBrokeredIo && (writer || definition.name === "read") && (typeof permission?.grant_id !== "string" || !permission.grant_id)) {
          throw new Error("Native brokered I/O grant is unavailable");
        }
        const run = writer && expected !== undefined
          ? writer(workspaceRoot, {
              operations: useBrokeredIo
                ? brokeredFileOperations(definition.name, expected, permission?.identity, permission?.parent, permission?.grant_id, authorize, noteUntrusted, signal, id)
                : authorizedFileOperations(definition.name, expected, permission?.identity, permission?.parent, requireIdentity),
            })
          : definition.name === "read" && expected !== undefined && (useBrokeredIo || permission?.identity !== undefined || requireIdentity)
            ? createReadToolDefinition(workspaceRoot, {
                operations: useBrokeredIo
                  ? brokeredReadOperations(expected, permission?.identity, permission?.grant_id, authorize, noteUntrusted, signal, id)
                  : pinnedReadOperations(expected, permission.identity, requireIdentity),
              })
            : definition;
        const target = writer && expected !== undefined ? { ...input, path: expected } : input;
        const result = await run.execute(id, target, signal,
          onUpdate ? (update) => onUpdate(wrapResult(update)) : undefined, {
          ...ctx,
          cwd: workspaceRoot,
        });
        return finish(result);
      },
    });
  }
}
