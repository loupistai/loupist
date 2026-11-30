import type { MutableRefObject } from "react";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { PromptInput } from "../components/ai-elements/prompt-input";
import type { ChatDraft } from "./useChatDrafts";
import type { LoupistBridge } from "../types";
import { usePersistedDraftFiles } from "./usePersistedDraftFiles";

function draft(files: ChatDraft["files"] = []): ChatDraft {
  return { prompt: "", pins: [], chips: [], files };
}

function writes(): MutableRefObject<Promise<void>> {
  return { current: Promise.resolve() };
}

describe("usePersistedDraftFiles", () => {
  it("adopts stored files only while the draft still holds the array it started with", async () => {
    let resolveRead: (files: { id: string; filename: string; mediaType: string; url: string }[]) => void = () => {};
    const read = vi.fn(() => new Promise<typeof resolveRead extends never ? never : { id: string; filename: string; mediaType: string; url: string }[]>((resolve) => {
      resolveRead = resolve;
    }));
    const refresh = vi.fn();
    const current = draft();
    const bridge = { chatDraftFilesRead: read, chatDraftFilesWrite: vi.fn() } as unknown as LoupistBridge;
    renderHook(() => usePersistedDraftFiles(bridge, current, "lou", "thread", refresh, writes(), vi.fn()));
    const started = current.files;
    current.files = [{ id: "local", type: "file", mediaType: "text/plain", url: "data:local", filename: "local.txt" }];
    await act(async () => { resolveRead([{ id: "stored", filename: "stored.txt", mediaType: "text/plain", url: "data:stored" }]); });
    expect(current.files).not.toBe(started);
    expect(current.files.map((file) => file.id)).toEqual(["local"]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("adopts a saved attachment list and refreshes the draft", async () => {
    const refresh = vi.fn();
    const current = draft();
    const bridge = {
      chatDraftFilesRead: async () => [{ id: "stored", filename: "stored.txt", mediaType: "text/plain", url: "data:stored" }],
      chatDraftFilesWrite: vi.fn(),
    } as unknown as LoupistBridge;
    renderHook(() => usePersistedDraftFiles(bridge, current, "lou", "thread", refresh, writes(), vi.fn()));
    await act(async () => { await Promise.resolve(); });
    expect(current.files).toEqual([{ id: "stored", filename: "stored.txt", mediaType: "text/plain", url: "data:stored", type: "file" }]);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("writes attachment edits one after another and reports a file that is not a data URL", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const write = vi.fn(async (_identity: { loupist_id: string; thread_id: string }, files: { id: string }[]) => {
      await gate;
      return files;
    });
    const report = vi.fn();
    const current = draft();
    const queue = writes();
    const bridge = { chatDraftFilesRead: async () => [], chatDraftFilesWrite: write } as unknown as LoupistBridge;
    renderHook(() => usePersistedDraftFiles(bridge, current, "lou", "thread", vi.fn(), queue, report));
    await act(async () => { await Promise.resolve(); });
    const file = { id: "1", type: "file" as const, mediaType: "text/plain", url: "data:one", filename: "one.txt" };
    act(() => { current.onFilesChanged?.([file]); });
    await act(async () => { await Promise.resolve(); });
    expect(write).toHaveBeenCalledTimes(1);
    act(() => { current.onFilesChanged?.([{ ...file, id: "2", url: "data:two", filename: "two.txt" }]); });
    await act(async () => { release(); await queue.current; });
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls.map((call) => call[1]?.[0]?.id)).toEqual(["1", "2"]);
    act(() => { current.onFilesChanged?.([{ ...file, url: "blob:not-data" }]); });
    await act(async () => { await queue.current; });
    expect(report).toHaveBeenCalledOnce();
    expect(String(report.mock.calls[0]?.[0])).toContain("attachment");
  });

  it("persists removal of a submitted file after the visit drops that draft's writer", async () => {
    let resolveSubmit: (accepted: boolean) => void = () => {};
    const onSubmit = vi.fn(() => new Promise<boolean>((resolve) => { resolveSubmit = resolve; }));
    const write = vi.fn(async (_identity: { loupist_id: string; thread_id: string }, _files: { id: string }[]) => undefined);
    const bridge = { chatDraftFilesRead: async () => [], chatDraftFilesWrite: write } as unknown as LoupistBridge;
    const sent = { id: "sent", type: "file" as const, mediaType: "text/plain", url: "data:text/plain,hi", filename: "sent.txt" };
    const kept = { id: "kept", type: "file" as const, mediaType: "text/plain", url: "data:text/plain,next", filename: "kept.txt" };
    const draftA = draft([sent]);
    const writesRef = { current: Promise.resolve() } as MutableRefObject<Promise<void>>;
    function Tray({ current, loupistId, threadId }: { current: ChatDraft; loupistId: string; threadId: string }) {
      usePersistedDraftFiles(bridge, current, loupistId, threadId, () => {}, writesRef, () => {});
      return (
        <PromptInput attachmentDraft={current} onSubmit={onSubmit}>
          <input name="message" aria-label="Message" defaultValue="hello" />
          <button type="submit">Send</button>
        </PromptInput>
      );
    }
    const view = render(<Tray current={draftA} loupistId="lou-a" threadId="thread-a" />);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit).toHaveBeenCalledOnce();
    draftA.files = [...draftA.files, kept];
    view.unmount();
    expect(draftA.onFilesChanged).toBeUndefined();
    await act(async () => {
      resolveSubmit(true);
      await Promise.resolve();
      await writesRef.current;
    });
    const saved = write.mock.calls.filter((call) => call[0]?.thread_id === "thread-a");
    expect(saved).toHaveLength(1);
    expect(saved[0]?.[0]).toEqual({ loupist_id: "lou-a", thread_id: "thread-a" });
    expect(saved[0]?.[1].map((file) => file.id)).toEqual(["kept"]);
  });

  it("keeps a saved attachment that finishes loading after a text-only send", async () => {
    let resolveRead: (files: { id: string; filename: string; mediaType: string; url: string }[]) => void = () => {};
    const read = vi.fn(() => new Promise<typeof resolveRead extends never ? never : { id: string; filename: string; mediaType: string; url: string }[]>((resolve) => {
      resolveRead = resolve;
    }));
    const write = vi.fn(async () => undefined);
    const bridge = { chatDraftFilesRead: read, chatDraftFilesWrite: write } as unknown as LoupistBridge;
    const current = draft();
    const started = current.files;
    const onSubmit = vi.fn(async () => true);
    function Tray() {
      usePersistedDraftFiles(bridge, current, "lou", "thread-saved", () => {}, writes(), () => {});
      return (
        <PromptInput attachmentDraft={current} onSubmit={onSubmit}>
          <input name="message" aria-label="Message" defaultValue="hello" />
          <button type="submit">Send</button>
        </PromptInput>
      );
    }
    render(<Tray />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(current.files).toBe(started);
    expect(write).not.toHaveBeenCalled();
    await act(async () => {
      resolveRead([{ id: "stored", filename: "stored.txt", mediaType: "text/plain", url: "data:stored" }]);
      await Promise.resolve();
    });
    expect(current.files.map((file) => file.id)).toEqual(["stored"]);
    expect(write).not.toHaveBeenCalled();
  });

  it("writes a file added during promotion to the saved thread after the composer leaves", async () => {
    let resolveSubmit: (accepted: boolean) => void = () => {};
    const onSubmit = vi.fn(() => new Promise<boolean>((resolve) => { resolveSubmit = resolve; }));
    const write = vi.fn(async (_identity: { loupist_id: string; thread_id: string }, _files: { id: string }[]) => undefined);
    const bridge = { chatDraftFilesRead: async () => [], chatDraftFilesWrite: write } as unknown as LoupistBridge;
    const file1 = { id: "file1", type: "file" as const, mediaType: "text/plain", url: "data:text/plain,one", filename: "one.txt" };
    const file2 = { id: "file2", type: "file" as const, mediaType: "text/plain", url: "data:text/plain,two", filename: "two.txt" };
    const current = draft([file1]);
    const writesRef = { current: Promise.resolve() } as MutableRefObject<Promise<void>>;
    function Tray({ threadId }: { threadId: string }) {
      usePersistedDraftFiles(bridge, current, "lou", threadId, () => {}, writesRef, () => {});
      return (
        <PromptInput attachmentDraft={current} onSubmit={onSubmit}>
          <input name="message" aria-label="Message" defaultValue="hello" />
          <button type="submit">Send</button>
        </PromptInput>
      );
    }
    const view = render(<Tray threadId="__empty-chat__" />);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit).toHaveBeenCalledOnce();
    view.rerender(<Tray threadId="thread-saved" />);
    await act(async () => { await Promise.resolve(); });
    act(() => {
      current.files = [...current.files, file2];
      current.onFilesChanged?.(current.files);
    });
    view.unmount();
    await act(async () => {
      resolveSubmit(true);
      await writesRef.current;
    });
    expect(write.mock.calls.some((call) => call[0]?.thread_id === "__empty-chat__")).toBe(false);
    const saved = write.mock.calls.filter((call) => call[0]?.thread_id === "thread-saved");
    expect(saved.at(-1)?.[1].map((file) => file.id)).toEqual(["file2"]);
  });

  it("releases removed saved attachment bytes after hydration and leaving the composer", async () => {
    const current = draft();
    const queue = writes();
    const saved = { id: "persisted", filename: "report.txt", mediaType: "text/plain", url: "data:text/plain;base64,cmVwb3J0" };
    const write = vi.fn(async () => undefined);
    const bridge = { chatDraftFilesRead: async () => [saved], chatDraftFilesWrite: write } as unknown as LoupistBridge;
    const view = renderHook(() => usePersistedDraftFiles(bridge, current, "lou", "thread", vi.fn(), queue, vi.fn()));
    await act(async () => { await queue.current; });
    expect(current.files.map((file) => file.id)).toEqual([saved.id]);
    act(() => {
      current.files = [];
      current.onFilesChanged?.([]);
    });
    await act(async () => { await queue.current; });
    view.unmount();
    expect(write).toHaveBeenCalledWith({ loupist_id: "lou", thread_id: "thread" }, []);
    const retained = await current.filesOwner?.pendingRead;
    expect(retained?.map((file) => file.url) ?? []).toEqual([]);
  });
});
