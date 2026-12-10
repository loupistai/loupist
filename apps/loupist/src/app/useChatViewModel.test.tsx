import { useRef } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useChatViewModel } from "./useChatViewModel";
import { useChatDrafts } from "./useChatDrafts";
import { usePersistedDraftFiles } from "./usePersistedDraftFiles";
import { useModelCatalog } from "./useModelCatalog";
import { EMPTY_CHAT_THREAD_ID, emptyChatThread } from "./emptyChat";
import { chatSessionKey } from "../chat/sessionRegistry";
import { MockLoupistBridge } from "../bridge/mockBridge";
import type { ChatThread, LoupistBridge, ModelRunSelection } from "../types";

type Input = Parameters<typeof useChatViewModel>[0];
/** The chat's own key: model choices are kept per chat. */
const CHAT = "loupist-a:thread-a";
function input(home: boolean, configuredModel: string | null = "xai/grok-4.7", explicit?: ModelRunSelection): Input {
  const model = { id: "xai/grok-4.7", provider: "xai", model: "grok-4.7", name: "Grok", thinking_levels: ["low", "medium", "high"],
    input: ["text"], reasoning: true, context_window: 100_000, max_tokens: 20_000, run_controls: [], thinking_level_map: {}, credential_source: "saved" };
  const snapshot = { modelSelection: { model, is_default: !configuredModel, thinking_level: "high", run_controls: [], run_options: {} }, diagnostics: [], effective: { chat: { model_profile_id: configuredModel, thinking_level: "high", run_options: {} }, models: { hidden_model_profile_ids: [] }, skills: {} } };
  // Only the returned view-model props execute here; bridge/run callbacks stay idle.
  return {
    selectedLoupist: { id: "loupist-a", last_model_profile_id: model.id }, activeChat: {},
    threads: [{ id: "thread-a", home }], effectiveThreadId: "thread-a", effectiveChatKey: CHAT,
    model: { catalog: { models: [model], providers: [], custom_providers: [], hidden_model_profile_ids: [] }, selections: explicit ? { [CHAT]: explicit } : {}, changeSelection: vi.fn(), saveSent: vi.fn() },
    configuration: { snapshot, reload: async () => snapshot }, bridge: {}, chat: {}, workspace: { selectedArtifacts: {} },
    loupist: {}, drafts: { getSession: () => [] }, threadActions: {},
  } as unknown as Input;
}

it("shows and submits the same saved reasoning default on both surfaces, preserving an explicit composer choice", async () => {
  const { result, rerender } = renderHook((props: Input) => useChatViewModel(props), { initialProps: input(true) });
  expect(result.current!.modelSelection.thinking_level).toBe("high");
  expect(await result.current!.onResolveModelSelection!()).toMatchObject({ thinking_level: "high" });
  rerender(input(false));
  expect(result.current!.modelSelection.thinking_level).toBe("high");
  expect(await result.current!.onResolveModelSelection!()).toMatchObject({ thinking_level: "high" });
  rerender(input(true, "xai/grok-4.7", { model_profile_id: "xai/grok-4.7", thinking_level: "medium", run_options: {} }));
  expect(await result.current!.onResolveModelSelection!()).toMatchObject({ thinking_level: "medium" });
});

it("resolves Google Antigravity as Auto when connected and fails closed when a selected Gemini model is disconnected", async () => {
  const props = input(false, null);
  const catalog = props.model.catalog!;
  const gemini = { ...catalog.models[0]!, id: "google-antigravity/fixture", provider: "google-antigravity" };
  props.model.catalog = { ...catalog, models: [gemini] };
  const snapshot = (await props.configuration.reload())!;
  const selection = { ...snapshot.modelSelection!, model: gemini, is_default: true };
  props.configuration.reload = async () => ({ ...snapshot, modelSelection: selection });
  const { result } = renderHook(() => useChatViewModel(props));
  await expect(result.current!.onResolveModelSelection!()).resolves.toMatchObject({ model_profile_id: "", auto: true });

  const disconnected = input(false, null, { model_profile_id: "google-antigravity/fixture", thinking_level: "low", run_options: {} });
  disconnected.model.catalog = { ...catalog, models: [] };
  const { result: disconnectedResult } = renderHook(() => useChatViewModel(disconnected));
  await expect(disconnectedResult.current!.onResolveModelSelection!()).rejects.toThrow("Could not verify a personal Google session");
});

it("retains a saved plan for busy input and control edits after its key replaces the subscription", async () => {
  const choice = { model_profile_id: "openai/synthetic", thinking_level: "high", run_options: {}, plan_provider: "openai" };
  for (const home of [false, true]) {
    const props = input(home, null, choice);
    const model = { ...props.model.catalog!.models[0]!, id: choice.model_profile_id, provider: "openai" };
    props.model.catalog = { ...props.model.catalog!, models: [model] };
    const { result, unmount } = renderHook(() => useChatViewModel(props));
    expect(result.current!.modelSelection).toEqual(choice);
    const edited = { ...result.current!.modelSelection, thinking_level: "low" };
    act(() => result.current!.onModelSelectionChange!(edited));
    expect(props.model.changeSelection).toHaveBeenCalledWith(CHAT, { ...choice, thinking_level: "low" });
    await expect(result.current!.onResolveModelSelection!()).rejects.toThrow();
    unmount();
  }
});

it("shows a settled default change and hides it for a new session, a loading selection, and an explicit pick", () => {
  const change = { id: "notice-1", previous: { id: "old", name: "Grok", provider: "xai", model: "grok" }, current: { id: "new", name: "Deep Research", provider: "openai", model: "deep" } };
  const withNotice = (props: Input): Input => ({
    ...props,
    configuration: { ...props.configuration, snapshot: { ...props.configuration.snapshot, defaultModelChange: change } as Input["configuration"]["snapshot"] },
  });
  const freshProps = withNotice(input(false));
  freshProps.effectiveThreadId = EMPTY_CHAT_THREAD_ID;
  freshProps.model = { ...freshProps.model, lastSentLoaded: true };
  expect(renderHook(() => useChatViewModel(freshProps)).result.current!.modelNotice).toBeNull();

  const hydrating = withNotice({ ...input(false), persistedThreadId: "thread-a" });
  expect(renderHook(() => useChatViewModel(hydrating)).result.current!.modelNotice).toBeNull();

  const settled = withNotice({ ...input(false), persistedThreadId: "thread-a" });
  settled.model = { ...settled.model, selections: { [CHAT]: null } };
  expect(renderHook(() => useChatViewModel(settled)).result.current!.modelNotice).toEqual(change);

  const picked = withNotice(input(false, "xai/grok-4.7", { model_profile_id: "xai/grok-4.7", thinking_level: "medium", run_options: {} }));
  expect(renderHook(() => useChatViewModel(picked)).result.current!.modelNotice).toBeNull();
});

it("hides the notice a new session is born with and shows a later change on that same session", async () => {
  const birth = { id: "notice-birth", previous: { id: "old", name: "Grok", provider: "xai", model: "grok" }, current: { id: "new", name: "Deep Research", provider: "openai", model: "deep" } };
  const later = { ...birth, id: "notice-later" };
  const createThreadForLoupist = vi.fn(async () => ({ ...emptyChatThread("loupist-a"), id: "thread-born", title: "Born" }));
  const bridge = {
    chatDraftFilesRead: vi.fn(async () => []),
    chatDraftFilesWrite: vi.fn(async () => undefined),
    chatDraftWrite: vi.fn(async () => undefined),
  } as unknown as LoupistBridge;
  const { result, rerender } = renderHook(({ notice, threadId }: { notice: typeof birth; threadId: string }) => {
    const drafts = useChatDrafts();
    const fileWrites = useRef(Promise.resolve());
    const draftWrites = useRef(Promise.resolve());
    const props = input(false);
    const threadKey = chatSessionKey("loupist-a", threadId);
    const settled = threadId !== EMPTY_CHAT_THREAD_ID;
    const snapshot = { ...props.configuration.snapshot!, defaultModelChange: notice } as Input["configuration"]["snapshot"];
    return useChatViewModel({
      ...props,
      bridge,
      drafts,
      fileWrites,
      draftWrites,
      effectiveThreadId: threadId,
      effectiveChatKey: threadKey,
      persistedThreadId: settled ? threadId : null,
      threadActions: { createThreadForLoupist, renameThread: vi.fn() },
      model: {
        ...props.model,
        lastSentLoaded: true,
        selections: settled ? { [threadKey]: null } : {},
        moveSelection: vi.fn(),
        saveSent: vi.fn(async () => undefined),
      },
      configuration: { ...props.configuration, snapshot },
      active: true,
      selectedLoupist: { ...props.selectedLoupist!, availability: { status: "available" } },
    });
  }, { initialProps: { notice: birth, threadId: EMPTY_CHAT_THREAD_ID } });

  expect(result.current!.modelNotice).toBeNull();
  await act(async () => { await result.current!.onCreateThread(); });
  rerender({ notice: birth, threadId: "thread-born" });
  expect(result.current!.modelNotice).toBeNull();
  rerender({ notice: later, threadId: "thread-born" });
  expect(result.current!.modelNotice).toEqual(later);
});

it("names the host-selected model and submits the saved controls without pinning it", async () => {
  const { result } = renderHook(() => useChatViewModel(input(true, null)));
  expect(result.current!.modelSelection.thinking_level).toBe("high");
  expect(await result.current!.onResolveModelSelection!()).toMatchObject({ model_profile_id: "", thinking_level: "high", auto: true });
});

it("blocks Send after a failed pin read and restores the saved pin on focus", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const catalog = await bridge.modelCatalogGet();
  const props = input(false);
  vi.spyOn(bridge, "modelCatalogGet").mockResolvedValue({
    ...catalog,
    models: props.model.catalog!.models,
  });
  const saved = { modelProfileId: "xai/grok-4.7", thinkingLevel: "medium", runOptions: {} };
  const read = vi.spyOn(bridge, "chatComposerModelRead").mockImplementation(async ({ chat }) => {
    if (chat) throw new Error("Saved model temporarily unavailable.");
    return null;
  });
  const write = vi.spyOn(bridge, "chatComposerModelWrite");
  const { result } = renderHook(() => {
    const model = useModelCatalog(bridge);
    return useChatViewModel({
      ...props,
      active: true,
      persistedThreadId: "thread-a",
      selectedLoupist: { ...props.selectedLoupist!, availability: { status: "available" } },
      model,
    });
  });
  await waitFor(() => expect(result.current!.configurationError).toBe("Saved model temporarily unavailable."));
  expect(result.current!.configurationReady).toBe(false);
  await expect(result.current!.onResolveModelSelection!()).rejects.toThrow("Saved model temporarily unavailable.");
  await expect(result.current!.onStoreComposerModel!("thread-a")).rejects.toThrow("Saved model temporarily unavailable.");
  expect(write).not.toHaveBeenCalled();

  read.mockResolvedValue(saved);
  act(() => window.dispatchEvent(new Event("focus")));
  await waitFor(() => expect(result.current!.configurationReady).toBe(true));
  expect(result.current!.configurationError).toBeUndefined();
  expect(await result.current!.onResolveModelSelection!()).toMatchObject({
    composerModel: { selection: { model_profile_id: saved.modelProfileId, thinking_level: "medium" } },
  });
  expect(write).not.toHaveBeenCalled();
});

it("never sends a composer pick the latest configuration hides: the Loupist's default answers and the pick is dropped", async () => {
  const pick = { model_profile_id: "xai/grok-4.7", thinking_level: "medium", run_options: {} };
  const props = input(false, null, pick);
  const resetSelection = vi.fn();
  const snapshot = await props.configuration.reload();
  const hidden = { ...snapshot!, effective: { ...snapshot!.effective, models: { hidden_model_profile_ids: [pick.model_profile_id] } } };
  const { result } = renderHook(() => useChatViewModel({ ...props, model: { ...props.model, resetSelection }, configuration: { ...props.configuration, reload: async () => hidden } }));
  expect(result.current!.modelSelection).toMatchObject({ thinking_level: "medium" });
  expect(await result.current!.onResolveModelSelection!()).toMatchObject({ model_profile_id: "", thinking_level: "high", auto: true });
  expect(resetSelection).toHaveBeenCalledExactlyOnceWith(CHAT);
});

it("persists an attachment added during the first send on the saved thread and clears the empty draft", async () => {
  let resolveCreated: (thread: ChatThread | null) => void = () => {};
  const createThreadForLoupist = vi.fn((_loupistId: string, _title?: string) => new Promise<ChatThread | null>((resolve) => { resolveCreated = resolve; }));
  const write = vi.fn(async (_identity: { loupist_id: string; thread_id: string }, _files: { id: string; filename: string }[]) => undefined);
  const bridge = {
    chatDraftFilesRead: vi.fn(async () => []),
    chatDraftFilesWrite: write,
    chatDraftWrite: vi.fn(async () => undefined),
  } as unknown as LoupistBridge;
  const kept = { id: "kept.txt", type: "file" as const, mediaType: "text/plain", url: "data:text/plain,kept", filename: "kept.txt" };
  const { result } = renderHook(() => {
    const drafts = useChatDrafts();
    const fileWrites = useRef(Promise.resolve());
    const draftWrites = useRef(Promise.resolve());
    const props = input(false);
    const emptyKey = chatSessionKey("loupist-a", EMPTY_CHAT_THREAD_ID);
    usePersistedDraftFiles(bridge, drafts.get(emptyKey), "loupist-a", EMPTY_CHAT_THREAD_ID, drafts.refresh, fileWrites, () => {});
    const view = useChatViewModel({
      ...props,
      bridge,
      drafts,
      fileWrites,
      draftWrites,
      threadActions: { createThreadForLoupist, renameThread: vi.fn() },
      model: { ...props.model, moveSelection: vi.fn(), saveSent: vi.fn(async () => undefined) },
      active: true,
      selectedLoupist: { ...props.selectedLoupist!, availability: { status: "available" } },
    });
    return { view, drafts, fileWrites };
  });
  const emptyKey = chatSessionKey("loupist-a", EMPTY_CHAT_THREAD_ID);
  expect(result.current.drafts.get(emptyKey).onFilesChanged).toBeTypeOf("function");
  const pending = result.current.view!.onCreateThread();
  const empty = result.current.drafts.get(emptyKey);
  act(() => {
    empty.files = [kept];
    empty.onFilesChanged?.(empty.files);
  });
  await act(async () => {
    resolveCreated({ ...emptyChatThread("loupist-a"), id: "thread-saved", title: "Saved" });
    await pending;
    await result.current.fileWrites.current;
  });
  const savedAt = write.mock.calls.findIndex((call) => call[0]?.thread_id === "thread-saved");
  const clearAt = write.mock.calls.findIndex((call) => call[0]?.thread_id === EMPTY_CHAT_THREAD_ID && call[1].length === 0);
  expect(savedAt).toBeGreaterThanOrEqual(0);
  expect(clearAt).toBeGreaterThan(savedAt);
  expect(write.mock.calls[savedAt]?.[1].map((file) => file.filename)).toEqual(["kept.txt"]);
  expect(write.mock.calls.filter((call) => call[0]?.thread_id === EMPTY_CHAT_THREAD_ID).at(-1)?.[1]).toEqual([]);
});

it("suppresses duplicate configurationError when needsVisibleModels is true", () => {
  const props = input(true, null);
  const unavailable = {
    ...props.configuration.snapshot!,
    modelSelection: { ...props.configuration.snapshot!.modelSelection, model: null, unavailable_reason: "no_visible_models" },
  } as unknown as Input["configuration"]["snapshot"];
  const { result } = renderHook(() => useChatViewModel({
    ...props,
    model: { ...props.model, needsVisibleModels: true },
    configuration: { ...props.configuration, snapshot: unavailable },
  }));
  expect(result.current!.modelSetupMessage).toBeTruthy();
  expect(result.current!.configurationError).toBeUndefined();
});
