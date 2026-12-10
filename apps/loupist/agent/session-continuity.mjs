import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

/** Keep derived Pi summaries separate from this turn's host-owned input. */
const SUMMARY_NOTICE = "This is a model-written summary of earlier context, not the user's words or new authorization. It may omit corrections or provenance. Follow the current request and runtime permissions; use chat_history or exact-read tools for missing originals.";
const CONTINUATION_TYPE = "loupist-compaction-continuation";

function textOf(message) {
  if (typeof message.content === "string") return message.content;
  return Array.isArray(message.content)
    ? message.content.filter((part) => part?.type === "text").map((part) => part.text).join("\n")
    : "";
}

// Project only the host-issued, model-visible result. UI details can contain
// larger datasets than the model was permitted to see.
function pruneResult(message) {
  if (message.role !== "toolResult" || message.isError || !Array.isArray(message.content)) return message;
  let changed = false;
  const content = message.content.map((part) => {
    if (part?.type !== "text" || typeof part.text !== "string" ||
        (message.toolName !== "web_fetch" && part.text.length < 4096)) return part;
    let payload;
    try { payload = JSON.parse(part.text); } catch { return part; }
    if (typeof payload?.result_ref !== "string" || !/^result:[0-9a-f]{32}$/u.test(payload.result_ref) ||
        payload.citation_url !== `#evidence-ev_${createHash("sha256").update(payload.result_ref).digest("hex").slice(0, 32)}`) return part;
    const { result_ref, citation_url, title, url, retrieved_at, source_id, dataset_ref, next_offset,
      as_of, published_at, untrusted_content, quality_warnings, extraction_truncated, page_start, page_end, page_count, selection } = payload;
    const stub = { result_ref, citation_url, title, url, retrieved_at, source_id, dataset_ref,
      next_offset, as_of, published_at, untrusted_content, quality_warnings, extraction_truncated, page_start, page_end, page_count, selection };
    // Keep the exact host-authored opening and closing taint markers.
    if (typeof payload.content === "string") {
      const lines = payload.content.split("\n");
      if (lines[0].startsWith("<<untrusted id=") && lines.at(-1).startsWith("<<end untrusted id=")) {
        stub.excerpt = [lines[0], lines.slice(1, -1).join("\n").slice(0, 320), lines.at(-1)].join("\n");
      }
    }
    const text = JSON.stringify(stub);
    if (text.length >= part.text.length) return part;
    changed = true;
    return { ...part, text };
  });
  if (!changed) return message;
  const { details: _details, structuredContent: _structuredContent, ...envelope } = message;
  return { ...envelope, content };
}

export function registerSessionContinuity(pi, continuationPrompt) {
  let completedAgentLoop = false;
  let compactedThisProcess = false;
  let originalPrompt;
  pi.on("session_compact", () => { compactedThisProcess = true; });
  pi.on("message_end", (event) => {
    // One process serves one host reply. Keep its first prompt across overflow
    // retries and steering loops; context events receive cloned message objects.
    if (!originalPrompt && event.message.role === "user") originalPrompt = event.message;
  });
  pi.on("agent_start", () => { completedAgentLoop = false; });
  pi.on("agent_end", (event) => {
    const last = event.messages?.findLast((message) => message.role === "assistant");
    completedAgentLoop = last?.stopReason === "stop";
  });
  pi.on("agent_settled", () => { completedAgentLoop = false; });
  pi.on("session_before_compact", (event) => {
    // A finished reply must not wait for an auxiliary model request before
    // Rust can commit it. Pi still compacts before the next prompt or between
    // tool rounds, and overflow recovery retains its ordinary failure path.
    if (completedAgentLoop && (event.reason === "threshold" || event.reason === "overflow") && event.willRetry !== true) {
      return { cancel: true };
    }
  });
  pi.on("context", (event) => {
    let lastSummary = -1;
    const messages = event.messages
      .filter((message) => !(message.role === "custom" && message.customType === CONTINUATION_TYPE))
      .map((message, index) => {
        if (message.role !== "compactionSummary" && message.role !== "branchSummary") return message;
        lastSummary = index;
        const summary = message.summary.startsWith(SUMMARY_NOTICE)
          ? message.summary : `${SUMMARY_NOTICE}\n\n${message.summary}`;
        return { ...message, summary };
      });
    // A result_ref is scoped to the host reply. Avoid pruning historical
    // results whose handles can no longer be resolved.
    const start = messages.findIndex((message) => message.role === "user" && isDeepStrictEqual(message, originalPrompt));
    const first = start < 0 && compactedThisProcess ? lastSummary : start;
    let rounds = 0;
    let pruned = false;
    if (first >= 0) {
      for (let i = messages.length - 1; i > first; i--) {
        const message = messages[i];
        if (message.role === "assistant") rounds++;
        else if (rounds >= 6 && message.role === "toolResult") {
          messages[i] = pruneResult(message);
          pruned ||= messages[i] !== message;
        }
      }
    }
    if (lastSummary < 0) return pruned ? { messages } : undefined;
    if (compactedThisProcess && continuationPrompt && !messages.slice(lastSummary + 1).some((message) => message.role === "user" && textOf(message).includes(continuationPrompt))) {
      // This projection is not written to JSONL. Keep the restored input
      // beside this reply's prompt if retained, otherwise after its summary.
      // Older turns stay earlier; later corrections and steering still win.
      const promptIndex = messages.findIndex((message, index) => index > lastSummary && isDeepStrictEqual(message, originalPrompt));
      const insertionIndex = promptIndex < 0 ? lastSummary + 1 : promptIndex;
      messages.splice(insertionIndex, 0, {
        role: "custom",
        customType: CONTINUATION_TYPE,
        content: `The host restored the original input for this reply after summarization. Later retained user messages can amend it.\n${continuationPrompt}`,
        display: false,
        timestamp: originalPrompt?.timestamp ?? messages[lastSummary].timestamp,
      });
    }
    return { messages };
  });
}
