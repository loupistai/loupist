import type { ComponentProps } from "react";
import type { Chat } from "@ai-sdk/react";
import i18n from "@/i18n";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../bridge/mockBridge";
import type { LoupistUIMessage } from "../chat/ai-sdk";
import { MOCK_LOUPISTS } from "../bridge/mock/fixtures";
import type { ChatDraft } from "../app/useChatDrafts";
import { composerChipInlineText, quoteChip } from "../chat/composerChips";
import { validInlineReferences } from "../chat/composerInlineReferences";
import type { ChatMessage, ChatThread } from "../types";
import { TooltipProvider } from "./ui/tooltip";
import { ChatView } from "./ChatView";
import * as messageRenderer from "./chat/SafeMessageResponse";
import { renderWithOpen, destinations } from "../test/open";
import { evidenceFixture } from "../test/evidenceFixtures";

const actions = vi.hoisted(() => ({
  submit: vi.fn(), steer: vi.fn(), abort: vi.fn(), retryLast: vi.fn(),
}));

vi.mock("../chat/useLoupistChat", () => ({
  useLoupistChat: ({ activeThread }: { activeThread?: ChatThread }) => ({
    messages: activeThread?.messages ?? [],
    messageKeys: activeThread?.messages.map((message) => message.id) ?? [],
    isRunning: activeThread?.messages.at(-1)?.status === "streaming", isStopping: false, announcement: "", error: null,
    ...actions,
  }),
}));

beforeEach(() => { actions.submit.mockReset(); });

function viewProps(messages: ChatMessage[], extra: Partial<ComponentProps<typeof ChatView>> = {}): ComponentProps<typeof ChatView> {
  const thread: ChatThread = { id: "chat", loupist_id: "loupist-quality", title: "Research", updated_at: "2026-10-03T00:00:00Z", use_memory: false, update_memory: false, messages };
  return {
    bridge: new MockLoupistBridge({ delay_ms: 0 }), chat: { id: thread.id, messages: [] } as unknown as Chat<LoupistUIMessage>, loupist: MOCK_LOUPISTS[0]!,
    threads: [thread], setThreads: vi.fn(), activeThreadId: thread.id, setActiveThreadId: vi.fn(),
    onCreateThread: vi.fn(), knowledgePins: [], onRemoveKnowledgePin: vi.fn(),
    modelCatalog: null, modelSelection: { model_profile_id: "", thinking_level: "off", run_options: {} },
    onModelSelectionChange: vi.fn(), modelIsDefault: true, onChooseDefault: vi.fn(), onModelUsed: vi.fn(), onAbortRecoveredRun: vi.fn(),
    ...extra,
  };
}

describe("a learning request forwarded to Bot", () => {
  // jsdom exposes Crypto without SubtleCrypto. Use the test host's implementation
  // without bringing Node globals into the renderer's TypeScript configuration.
  let webcrypto: Crypto;
  const loupistId = MOCK_LOUPISTS[0]!.id;
  const at = "2026-11-28T00:00:00Z";
  const title = "Learning program request";
  const question = "Shall I draft a learning program for this? Say how often it should run if you have a preference; nothing runs until you turn it on.";
  const request = "  Follow *shipping rates*.\nKeep the route between Busan and Rotterdam.  ";
  const subjects = '[{"name":"Drewry World Container Index"},{"asset":"asset-maersk"}]';
  const subjectPrefix = "\n\nSubjects for the program: ";

  async function fixture(original: string, suffix = "", sourceId = "message-source") {
    const hash = await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(`${loupistId}\0${sourceId}\0${original}`));
    const id = `bot-learning-${Array.from(new Uint8Array(hash).slice(0, 16), byte => byte.toString(16).padStart(2, "0")).join("")}`;
    const receipt = Object.freeze({ task_id: id, title, question });
    const post: ChatMessage = Object.freeze({ id, role: "assistant", status: "complete", host_composed: true, created_at: at,
      content: `${original}${suffix}\n\n${question}` });
    const source: ChatMessage = { id: sourceId, role: "assistant", status: "complete", created_at: at,
      content: "I sent your request to Bot.", schedule_receipts: [receipt] };
    return { post, source };
  }

  function show(posts: ChatMessage[], sources: ChatMessage[], bot = true) {
    const props = viewProps(posts);
    const session = { ...props.threads[0]!, messages: sources };
    const home = { ...props.threads[0]!, id: `home-${loupistId}`, home: true };
    const bridge = props.bridge as MockLoupistBridge;
    const pending = new Set(posts.map(post => post.id));
    for (const source of sources) {
      for (const receipt of source.schedule_receipts ?? []) {
        if ("question" in receipt) pending.add(receipt.task_id);
      }
    }
    bridge.attentionItems = [...pending].map(id => ({
      kind: "handoffQuestion", loupistId, loupistName: props.loupist.name, recordId: id,
      chatId: home.id, messageId: id, title: question, atMs: Date.parse(at),
    }));
    vi.spyOn(bridge, "assetsList").mockResolvedValue([
      { assetId: "asset-maersk", name: "Maersk", reference: null, followedAtMs: 0, createdAtMs: 0 },
    ]);
    const view = render(<TooltipProvider><ChatView {...props} activeThreadId={bot ? home.id : session.id} threads={[home, session]} /></TooltipProvider>);
    return (post: ChatMessage) => view.container.querySelector<HTMLElement>(`[data-message-id="${post.id}"] .message-content`)!;
  }

  beforeEach(async () => {
    ({ webcrypto } = await vi.importActual<{ webcrypto: Crypto }>("node:crypto"));
    vi.stubGlobal("crypto", webcrypto);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await act(() => i18n.changeLanguage("en"));
  });

  it.each([
    { language: "en", title, question, named: "Subjects for the program: Drewry World Container Index and Maersk" },
    { language: "ko", title: "학습 프로그램 요청",
      question: "이 요청으로 학습 프로그램 초안을 작성할지 알려 주십시오. 원하는 실행 주기가 있으면 함께 말씀해 주십시오. 직접 켜기 전에는 아무것도 실행되지 않습니다.",
      named: "프로그램 대상: Drewry World Container Index 및 Maersk" },
  ])("reads the forwarded request and its subjects in $language while copying the stored bytes", async expected => {
    await act(() => i18n.changeLanguage(expected.language));
    const named = await fixture(request, subjectPrefix + subjects);
    const plain = await fixture("Keep learning about credit spreads.", "", "message-plain");
    const post = show([named.post, plain.post], [named.source, plain.source]);
    await waitFor(() => expect(within(post(named.post)).getByText(expected.named)).toBeVisible());
    for (const message of [named.post, plain.post]) {
      expect(within(post(message)).getByText(expected.title)).toBeVisible();
      expect(within(post(message)).getByText(expected.question)).toBeVisible();
    }
    expect(post(named.post).querySelector("p")?.textContent).toBe(request);
    expect(post(named.post)).not.toHaveTextContent(subjects);
    expect(post(plain.post).querySelectorAll("p")).toHaveLength(2);

    const reader = userEvent.setup({ skipHover: true });
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const card = within(post(named.post).closest("article")!);
    await reader.click(card.getByRole("button", { name: i18n.t("chat:chatMessageCard.copyAnswer") }));
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0]![0]).not.toContain(subjects);
    expect(write.mock.calls[0]![0]).toContain(expected.title);
    expect(write.mock.calls[0]![0]).toContain(expected.question);
    expect(named.source.schedule_receipts).toEqual([{ task_id: named.post.id, title, question }]);
  });

  it("localizes only the typed receipt title for a learning hand-off in research", async () => {
    await act(() => i18n.changeLanguage("ko"));
    const { source } = await fixture(request);
    const unrelated = { ...source, id: "ordinary-schedule", schedule_receipts: [{ task_id: "bot-handoff-schedule", title, question }] };
    show([], [source, unrelated], false);
    const receipts = await screen.findAllByText("봇에서 답변");
    expect(receipts).toHaveLength(2);
    expect(screen.getByText("학습 프로그램 요청")).toBeVisible();
    expect(screen.getByText(title)).toBeVisible();
  });

  it("omits unverifiable legacy fields without painting raw suffixes and keeps a subject-shaped part of a verified request", async () => {
    await act(() => i18n.changeLanguage("ko"));
    const malformed = await fixture("Old request.", `${subjectPrefix}[{"name":7}]`);
    const unverified = await fixture("Request whose originating chat was removed.", subjectPrefix + subjects, "message-removed");
    const ambiguous = await fixture(`Keep this example verbatim.${subjectPrefix}${subjects}`, "", "message-example");
    const legacy = { ...(await fixture("Old question.")).post, content: "  *Old request.*\n\nShall I draft a learning program for this?" };
    const other: ChatMessage = { ...malformed.post, id: "bot-handoff-schedule", content: `Which weekday should I use?\n\n${question}` };
    const post = show([malformed.post, unverified.post, ambiguous.post, legacy, other], [malformed.source, ambiguous.source]);
    await waitFor(() => expect(post(ambiguous.post).querySelector("p")?.textContent).toBe(`Keep this example verbatim.${subjectPrefix}${subjects}`));
    expect(post(ambiguous.post).querySelectorAll("p")).toHaveLength(2);
    for (const unverifiable of [malformed.post, unverified.post, legacy]) {
      expect(within(post(unverifiable)).getByText("학습 프로그램 요청")).toBeVisible();
      expect(post(unverifiable).textContent).not.toContain('[{"name"');
      expect(post(unverifiable).textContent).not.toContain(subjectPrefix);
    }
    expect(await within(post(other)).findByText("Which weekday should I use?")).toBeVisible();
    expect(within(post(other)).getByText(question)).toBeVisible();
  });
});

const composer = () => screen.getByRole("textbox", { name: "Message Loupist" }) as HTMLTextAreaElement;

it.each([false, true])("queues a retry while offline and keeps the saved exchange (reload: %s)", async (reload) => {
  const props = viewProps([
    { id: "question", role: "user", content: "Compare margins", created_at: "2026-11-01T00:00:00Z" },
    { id: "stopped", role: "assistant", content: "Gross margin increased", status: "aborted", created_at: "2026-11-01T00:00:02Z" },
  ]);
  props.modelCatalog = await props.bridge.modelCatalogGet();
  props.modelSelection.model_profile_id = "model-test";
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const pair = { user_message_id: "question", assistant_message_id: "stopped" };
  actions.retryLast.mockReset().mockResolvedValue({ prompt: "Compare margins", files: [], replaceLastExchange: pair });
  actions.submit.mockResolvedValue({ accepted: true, runId: "new-run" });
  const legacyRetry = vi.spyOn(props.bridge, "chatRetryLast");
  const show = () => render(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
  try {
    const view = show();
    const retry = await screen.findByRole("button", { name: "Try again" });
    // The old render still reports online when the retry is clicked.
    online.mockReturnValue(false);
    await userEvent.click(retry);
    expect(await screen.findByText("Waiting to send until you're back online.")).toBeVisible();
    expect(actions.submit).not.toHaveBeenCalled();
    expect(legacyRetry).not.toHaveBeenCalled();
    act(() => { window.dispatchEvent(new Event("offline")); });
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
    expect(screen.getByText("Gross margin increased")).toBeVisible();
    if (reload) {
      view.unmount();
      show();
      expect(await screen.findByText("Compare margins")).toBeVisible();
      expect(screen.getByText("Gross margin increased")).toBeVisible();
    }
    online.mockReturnValue(true);
    act(() => { window.dispatchEvent(new Event("online")); });
    if (reload) expect(actions.submit).not.toHaveBeenCalled();
    else {
      await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
      expect(actions.submit.mock.calls[0]?.[11]).toEqual(pair);
    }
  } finally {
    online.mockRestore();
  }
});

it("retries the stopped exchange without applying an open edit", async () => {
  const props = viewProps([
    { id: "earlier", role: "user", content: "Use annual reports", created_at: "2026-10-31T00:00:00Z" },
    { id: "earlier-reply", role: "assistant", content: "Annual reports selected", status: "complete", created_at: "2026-10-31T00:00:02Z" },
    { id: "question", role: "user", content: "Compare margins", created_at: "2026-11-01T00:00:00Z" },
    { id: "stopped", role: "assistant", content: "Gross margin increased", status: "aborted", created_at: "2026-11-01T00:00:02Z" },
  ]);
  props.modelCatalog = await props.bridge.modelCatalogGet();
  props.modelSelection.model_profile_id = "model-test";
  const pair = { user_message_id: "question", assistant_message_id: "stopped" };
  actions.retryLast.mockReset().mockResolvedValue({ prompt: "Compare margins", files: [], replaceLastExchange: pair });
  actions.submit.mockResolvedValue({ accepted: true, runId: "new-run" });
  const branch = vi.spyOn(props.bridge, "chatBranch");
  render(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
  await userEvent.click(screen.getAllByRole("button", { name: "Edit message" })[0]!);
  expect(composer()).toHaveValue("Use annual reports");
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
  expect(actions.submit.mock.calls[0]?.[11]).toEqual(pair);
  expect(branch).not.toHaveBeenCalled();
  expect(composer()).toHaveValue("Use annual reports");
});

it("does not draw a running session when the one just opened is not in the list yet", () => {
  const props = viewProps([{ id: "running-request", role: "user", status: "streaming", content: "Still working on the first session", created_at: "2026-10-03T00:00:00Z" }]);
  render(<TooltipProvider><ChatView {...props} activeThreadId="chat-next" /></TooltipProvider>);
  expect(screen.queryByText("Still working on the first session")).not.toBeInTheDocument();
});

it("releases loaded images when leaving a conversation", async () => {
  const props = viewProps([{ id: "image-question", role: "user", status: "complete", content: "Review this", created_at: "2026-10-03T00:00:00Z", attachments: [
    { id: "image", filename: "chart.png", media_type: "image/png", size_bytes: 12 },
  ] }]);
  const read = vi.spyOn(props.bridge, "chatAttachmentRead").mockResolvedValue({ data_url: "data:image/png;base64,aTE=" });
  const other = { ...props.threads[0]!, id: "other", messages: [] };
  props.threads.push(other);
  const view = render(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  view.rerender(<TooltipProvider><ChatView {...props} activeThreadId={other.id} chat={{ id: other.id } as Chat<LoupistUIMessage>} /></TooltipProvider>);
  view.rerender(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
});

it("keeps historical ticker messages and new dollar text ordinary without fetching assets or the watchlist", async () => {
  const text = "$AAPL:NASDAQ (Apple) What changed? It cost $5.";
  const props = viewProps([
    { id: "ticker-question", role: "user", status: "complete", content: text, created_at: "2026-10-03T00:00:00Z" },
    { id: "ticker-answer", role: "assistant", status: "complete", content: "Operating margin increased.", created_at: "2026-10-03T00:00:01Z" },
  ]);
  const watchlist = vi.spyOn(props.bridge, "assetsList");
  const asset = vi.spyOn(props.bridge, "assetPageGet");
  render(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
  expect(await screen.findByText(text)).toBeVisible();
  expect(await screen.findByText("Operating margin increased.")).toBeVisible();
  expect(screen.queryByRole("region", { name: "About Apple" })).not.toBeInTheDocument();
  expect(screen.queryByTitle("AAPL:NASDAQ")).not.toBeInTheDocument();
  await userEvent.setup().type(composer(), "Compare $NVDA and $5");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(watchlist).not.toHaveBeenCalled();
  expect(asset).not.toHaveBeenCalled();
});

it("opens a linked page the Loupist already kept as its retained copy, and other links as pages", async () => {
  const kept = evidenceFixture({ id: "ev_kept", url: "https://hanul.example/q3" });
  const props = viewProps([
    { id: "question", role: "user", status: "complete", content: "What changed?", created_at: "2026-10-03T00:00:00Z" },
    { id: "answer", role: "assistant", status: "complete", created_at: "2026-10-03T00:00:01Z", evidence_refs: [kept],
      content: "See [the quarter](https://hanul.example/q3#margin) and [the peer](https://other.example/)." },
  ]);
  const { open } = renderWithOpen(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
  await userEvent.click(await screen.findByRole("link", { name: "the quarter" }));
  expect(destinations(open).at(-1)).toEqual({ kind: "evidence", evidence: kept });
  await userEvent.click(screen.getByRole("link", { name: "the peer" }));
  expect(destinations(open).at(-1)).toEqual({ kind: "link", url: "https://other.example/" });
});

it("keeps a saved Chat readable without a model and opens settings instead of sending", async () => {
  const user = userEvent.setup();
  const onOpenModelSettings = vi.fn();
  const onDraftChange = vi.fn();
  const props = viewProps([{ id: "saved-answer", role: "assistant", status: "complete", content: "This saved answer remains available.", created_at: "2026-10-03T00:00:00Z" }],
    { modelSetupMessage: "Connect or show a model to send messages.", onOpenModelSettings, initialPrompt: "Draft", onDraftChange });
  const create = vi.spyOn(props.bridge, "chatCreate");
  const view = render(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
  // The renderer may replace its plain fallback after it loads; check the node that stays.
  await waitFor(() => expect(screen.getByText("This saved answer remains available.")).toBeVisible());
  expect(composer()).toHaveValue("Draft");
  await user.type(composer(), " more");
  expect(onDraftChange).toHaveBeenLastCalledWith("Draft more");
  expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
  expect(screen.getByTestId("composer-model-menu")).toHaveAccessibleName("No AI account");
  await user.click(screen.getByRole("button", { name: "Open Settings" }));
  expect(onOpenModelSettings).toHaveBeenCalledOnce();
  expect(actions.submit).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  view.rerender(<TooltipProvider><ChatView {...props} modelSetupMessage={undefined} /></TooltipProvider>);
  expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
});

it("does not rerender an unchanged earlier answer while typing or streaming another answer", async () => {
  const rendered = vi.spyOn(messageRenderer, "SafeMessageResponse").mockImplementation(({ text }) => <p>{text}</p>);
  const messages: ChatMessage[] = [
    { id: "earlier-answer", role: "assistant", status: "complete", content: "Earlier saved answer", created_at: "2026-10-03T00:00:00Z" },
    { id: "streaming-answer", role: "assistant", status: "streaming", content: "Current answer", created_at: "2026-10-03T00:00:01Z" },
  ];
  const props = viewProps(messages);
  const catalogs = [vi.spyOn(props.bridge, "skillsList"), vi.spyOn(props.bridge, "loupistCapabilityList"), vi.spyOn(props.bridge, "marketplaceSnapshot")];
  try {
    const view = render(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
    await screen.findByText("Earlier saved answer");
    await waitFor(() => { for (const read of catalogs) expect(read).toHaveBeenCalled(); });
    await act(async () => { await Promise.all(catalogs.flatMap((read) => read.mock.results.map((result) => result.value))); });
    const earlierRenders = () => rendered.mock.calls.filter(([input]) => input.text === "Earlier saved answer").length;
    const before = earlierRenders();
    await userEvent.setup().type(composer(), "follow up");
    view.rerender(<TooltipProvider><ChatView {...props} threads={[{ ...props.threads[0]!, messages: [messages[0]!, { ...messages[1]!, content: "Current answer with another token" }] }]} /></TooltipProvider>);
    // The reveal governor shows the new words a moment later, at an even pace.
    expect(await screen.findByText("Current answer with another token")).toBeVisible();
    expect(earlierRenders()).toBe(before);
  } finally {
    rendered.mockRestore();
  }
});

it.each([false, true])("loads a legacy-rated answer and takes corrections through the composer (Bot: %s)", async home => {
  const props = viewProps([{
    id: "legacy-answer", role: "assistant", status: "complete", content: "Profit rose 12%.", created_at: "2026-10-18T00:00:00Z",
    feedback: { rating: "down", correction: "Original saved correction.", updatedAt: 1 },
  }]);
  props.threads[0]!.home = home;
  actions.submit.mockResolvedValue({ accepted: true });
  render(<TooltipProvider><ChatView {...props} modelCatalog={await props.bridge.modelCatalogGet()}
    modelSelection={{ model_profile_id: "model-test", thinking_level: "low", run_options: {} }} /></TooltipProvider>);
  expect(await screen.findByText("Profit rose 12%.")).toBeVisible();
  expect(screen.queryByText("Original saved correction.")).toBeNull();
  for (const name of ["Helpful", "Not helpful", "Suggest a correction", "Teach the Loupist"]) {
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
  const user = userEvent.setup();
  await user.type(composer(), "Use consolidated profit.");
  await user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
  expect(actions.submit.mock.calls[0].slice(0, 2)).toEqual(["chat", "Use consolidated profit."]);
});

describe("a link's Look into it in Bot", () => {
  const link = (connectionId: string): ChatMessage => ({
    id: `link-${connectionId}`, role: "assistant", status: "complete", content: "New link.", created_at: "2026-11-18T09:00:00Z", host_composed: true,
    link: { connectionId, seedName: `Seed ${connectionId}`, farName: "Far", path: [{ name: "Far", relation: "SUPPLIES" }], nodeIds: ["a", "b"] },
  });
  const botProps = async (extra: Partial<ComponentProps<typeof ChatView>> = {}) => {
    const props = viewProps([link("con_1"), link("con_2")], { initialPrompt: "Unsent draft", ...extra });
    props.threads = [{ ...props.threads[0]!, home: true }];
    return { ...props, modelCatalog: await props.bridge.modelCatalogGet(), modelSelection: { model_profile_id: "model-test", thinking_level: "low", run_options: {} }, modelIsDefault: false, ...extra };
  };
  const lookInto = (seed: string) => within(screen.getByRole("article", { name: `New link: ${seed} and Far` })).getByRole("button", { name: "Look into it" });

  it("runs with the composer's model, level and Memory choice, not the draft, and follows a changed choice", async () => {
    const user = userEvent.setup();
    const props = await botProps();
    const start = vi.spyOn(props.bridge, "researchHandoffStart").mockResolvedValue({ chatId: "chat-9", handoffId: "handoff-9" });
    const view = render(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
    await user.type(composer(), " changed");
    await user.click(await screen.findAllByRole("button", { name: "Look into it" }).then(() => lookInto("Seed con_1")));
    // The Bot thread saves to Memory off (use_memory/update_memory false): false is sent as false.
    expect(start).toHaveBeenLastCalledWith({ loupistId: "loupist-quality", connectionId: "con_1",
      modelProfileId: "model-test", thinkingLevel: "low", runOptions: {}, useMemory: false, updateMemory: false });
    expect(composer()).toHaveValue("Unsent draft changed");
    expect(actions.submit).not.toHaveBeenCalled();

    view.rerender(<TooltipProvider><ChatView {...props} modelSelection={{ model_profile_id: "model-test", thinking_level: "high", run_options: { verbosity: "low" } }} /></TooltipProvider>);
    await user.click(lookInto("Seed con_2"));
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: "con_2", thinkingLevel: "high", runOptions: { verbosity: "low" } }));
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("reads a link whose session is at work as opened, though Bot posts nothing for it yet", async () => {
    const props = await botProps();
    props.threads = [...props.threads, { ...props.threads[0]!, id: "chat-link", home: false, title: "Link: Seed con_1 and Far", messages: [],
      handoff_run: { handoff_id: "handoff-7", run_id: "handoff-7a8b9c0d", connection_id: "con_1" } }];
    render(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
    const working = screen.getByRole("article", { name: "New link: Seed con_1 and Far" });
    expect(within(working).getByText("Researching it. The result will arrive here.")).toBeVisible();
    expect(within(working).queryByRole("button", { name: "Look into it" })).toBeNull();
    expect(within(working).queryByRole("button", { name: "Not useful" })).toBeNull();
    expect(lookInto("Seed con_2")).toBeVisible();
    expect(screen.queryByRole("article", { name: /^Research: / })).toBeNull();
  });

  it("keeps the model unset on a default send", async () => {
    const props = await botProps({ hostAuto: true, modelIsDefault: true });
    const start = vi.spyOn(props.bridge, "researchHandoffStart").mockResolvedValue({ chatId: "chat-9", handoffId: "handoff-9" });
    render(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
    await userEvent.setup().click(await screen.findAllByRole("button", { name: "Look into it" }).then(() => lookInto("Seed con_1")));
    expect(start).toHaveBeenCalledExactlyOnceWith({ loupistId: "loupist-quality", connectionId: "con_1",
      modelProfileId: "", thinkingLevel: "", runOptions: {}, useMemory: false, updateMemory: false });
  });
});

describe("a research session Bot handed off", () => {
  const RUN = "handoff-1a2b3c4d";
  // While it runs, the host reports the run on the session and Bot posts nothing; once it ends, Bot posts the result.
  const result: ChatMessage = {
    id: "handoff-card", role: "assistant", status: "complete", content: "HBM4 supply widens in 2027.", created_at: "2026-11-18T09:10:00Z", host_composed: true,
    handoff: { handoffId: "handoff-1", chatId: "chat", title: "Hynix HBM supply", status: "done" },
  };
  const sessionProps = (status: "running" | "done", watch = vi.fn<NonNullable<ComponentProps<typeof ChatView>["onWatchHostedRun"]>>()) => {
    const props = viewProps([{ id: "request", role: "user", status: "complete", content: "How tight is HBM4 supply into 2027?", created_at: "2026-11-18T09:00:00Z" }], { onWatchHostedRun: watch });
    const bot: ChatThread = { ...props.threads[0]!, id: "home-loupist-quality", home: true, messages: status === "done" ? [result] : [] };
    const session: ChatThread = { ...props.threads[0]!, ...(status === "running" ? { handoff_run: { handoff_id: "handoff-1", run_id: RUN } } : {}) };
    return { ...props, threads: [bot, session] };
  };
  const botView = (props: ComponentProps<typeof ChatView>) => <TooltipProvider><ChatView {...props} activeThreadId="home-loupist-quality" chat={{ id: "home-loupist-quality" } as Chat<LoupistUIMessage>} /></TooltipProvider>;

  it("links only the originating Bot reply to its session through running, completion and removal", async () => {
    const props = sessionProps("running", vi.fn());
    const [bot, session] = props.threads;
    const reply: ChatMessage = { id: "origin", role: "assistant", content: "Handed off.", created_at: result.created_at, research_session_id: session!.id };
    const home = { ...bot!, messages: [{ ...reply, id: "unrelated", content: "Earlier reply.", research_session_id: undefined }, reply] };
    const show = (sessions: ChatThread[]) => botView({ ...props, threads: [home, ...sessions] });
    const view = renderWithOpen(show([session!]));
    const buttonInReply = () => within(screen.getByText("Handed off.").closest("article")!);
    const card = buttonInReply().getByRole("button", { name: `${session!.title} Researching it. The result will arrive here.` });
    expect(within(screen.getByText("Earlier reply.").closest("article")!).queryByText(session!.title)).toBeNull();
    const user = userEvent.setup();
    card.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    await user.click(card);
    expect(destinations(view.open)).toEqual(Array(3).fill({ kind: "chat", threadId: session!.id }));

    view.rerender(show([{ ...session!, title: "Revised title", handoff_run: undefined }]));
    expect(buttonInReply().getByRole("button", { name: "Revised title" })).toBeVisible();
    expect(buttonInReply().queryByText(/Researching it/)).toBeNull();
    view.rerender(show([]));
    expect(buttonInReply().getByRole("button", { name: "Research session" })).toBeVisible();
  });

  it("shows distinct siblings in stored order before hydration and opens the chosen child", async () => {
    const props = sessionProps("running", vi.fn());
    const [bot, hydrated] = props.threads;
    const reply: ChatMessage = {
      id: "siblings", role: "assistant", content: "I opened both sessions.", created_at: result.created_at,
      research_sessions: [
        { chatId: hydrated!.id, handoffId: "first", title: "HBM" },
        { chatId: "dram-sibling", handoffId: "second", title: "DRAM" },
      ],
    };
    const home = { ...bot!, messages: [reply] };
    const show = (sessions: ChatThread[]) => botView({ ...props, threads: [home, ...sessions] });
    const view = renderWithOpen(show([]));
    const inReply = () => within(screen.getByText(reply.content).closest("article")!);
    const first = inReply().getByRole("button", { name: "HBM" });
    const second = inReply().getByRole("button", { name: "DRAM" });
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(view.open).not.toHaveBeenCalled();

    const user = userEvent.setup();
    await user.click(second);
    view.rerender(show([
      { ...hydrated!, id: "dram-sibling", title: "DRAM", loupist_id: "other-owner" },
      { ...hydrated!, title: "HBM capacity", handoff_run: undefined,
        research_handoff: { handoffId: "first", status: "created", createdAtMs: 1 } },
    ]));
    expect(inReply().getByRole("button", { name: "DRAM" })).toBe(second);
    expect(inReply().getByRole("button", { name: "HBM capacity Waiting to start." })).toBe(first);
    await user.click(first);
    expect(destinations(view.open)).toEqual([
      { kind: "chat", threadId: "dram-sibling" },
      { kind: "chat", threadId: hydrated!.id },
    ]);
  });

  it("keeps an unsent Bot draft and its inline reference when Compare results adds its request", async () => {
    const props = sessionProps("done");
    const [bot, sample] = props.threads;
    const chip = quoteChip("figures", "Q3 margin");
    const token = composerChipInlineText(chip);
    const notes = `Unsent research notes. Keep my original question and figures. ${token}`;
    const start = notes.indexOf(token);
    const draft: ChatDraft = {
      prompt: notes, pins: [], files: [], chips: [chip],
      inlineReferences: [{ key: `chip:${chip.key}`, kind: "quote", text: token, start, end: start + token.length }],
    };
    const reply: ChatMessage = {
      id: "batch", role: "assistant", status: "complete", content: "I opened both sessions.", created_at: result.created_at,
      research_sessions: [
        { chatId: "child-a", handoffId: "handoff-a", title: "HBM" },
        { chatId: "child-b", handoffId: "handoff-b", title: "DRAM" },
      ],
    };
    const child = (id: string, handoffId: string, title: string): ChatThread => ({
      ...sample!, id, home: false, title, messages: [],
      research_handoff: { handoffId, status: "done", createdAtMs: 1 },
    });
    render(<TooltipProvider><ChatView {...props} activeThreadId={bot!.id} threads={[
      { ...bot!, messages: [reply] }, child("child-a", "handoff-a", "HBM"), child("child-b", "handoff-b", "DRAM"),
    ]} initialPrompt={notes} draft={draft} onDraftChange={(prompt) => { draft.prompt = prompt; }} /></TooltipProvider>);
    const field = composer();
    expect(field).toHaveValue(notes);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Compare results" }));
    expect(field.value.startsWith(`${notes}\n\n`)).toBe(true);
    expect(field.value).toContain("handoff-a, handoff-b");
    expect(validInlineReferences(field.value, draft.inlineReferences ?? [])).toEqual(draft.inlineReferences);
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
    await user.type(field, " Edited.", { skipClick: true });
    expect(field.value.startsWith(notes)).toBe(true);
    expect(field.value).toContain("Edited.");
    expect(field.value).toContain("handoff-a, handoff-b");
  });

  it("joins the run while the session is shown and leaves it, still running, when Bot is shown again", async () => {
    const release = vi.fn();
    const watch = vi.fn<NonNullable<ComponentProps<typeof ChatView>["onWatchHostedRun"]>>((_threadId, onPhase) => { onPhase("live"); return release; });
    const view = render(<TooltipProvider><ChatView {...sessionProps("running", watch)} /></TooltipProvider>);
    await waitFor(() => expect(watch).toHaveBeenCalledOnce());
    expect(watch).toHaveBeenCalledWith("chat", expect.any(Function));
    // The host stops reporting the run before the stream's own last event: the join stays to finish it.
    view.rerender(<TooltipProvider><ChatView {...sessionProps("done", watch)} /></TooltipProvider>);
    expect(release).not.toHaveBeenCalled();
    view.rerender(botView(sessionProps("done", watch)));
    expect(release).toHaveBeenCalledOnce();
    expect(watch).toHaveBeenCalledOnce();
  });

  it("guides the run from the composer while joining, with no model chosen, and stops it by its id", async () => {
    const user = userEvent.setup();
    actions.steer.mockImplementation(async (prompt, clientId) => ({
      message_id: "guide", prompt, created_at: "2026-11-18T09:02:00Z", mode: "steer",
      steering: { clientId, runId: RUN, answerId: "result", answerByteOffset: 0, deliveryState: "delivered" },
    }));
    const props = sessionProps("running", vi.fn(() => () => {}));
    const abort = vi.spyOn(props.bridge, "chatAbort").mockResolvedValue();
    render(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
    await user.type(composer(), "Focus on Samsung too.");
    await user.click(screen.getByRole("button", { name: "Guide now" }));
    await waitFor(() => expect(actions.steer).toHaveBeenCalledExactlyOnceWith("Focus on Samsung too.", expect.any(String), RUN));
    await waitFor(() => expect(document.querySelector('[data-steer-state="delivered"]')).toHaveTextContent("Focus on Samsung too."));
    expect(actions.submit).not.toHaveBeenCalled();
    await waitFor(() => expect(composer()).toHaveValue(""));
    await user.click(screen.getByRole("button", { name: "Stop response" }));
    expect(abort).toHaveBeenCalledExactlyOnceWith(RUN);
    expect(props.onAbortRecoveredRun).not.toHaveBeenCalled();
  });

  it("shows the stored session without joining when the run finished, and once the join found nothing running", async () => {
    const watch = vi.fn<NonNullable<ComponentProps<typeof ChatView>["onWatchHostedRun"]>>();
    const view = render(<TooltipProvider><ChatView {...sessionProps("done", watch)} /></TooltipProvider>);
    expect(await screen.findByText("How tight is HBM4 supply into 2027?")).toBeVisible();
    expect(watch).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull();
    watch.mockImplementation((_threadId, onPhase) => { onPhase("attaching"); onPhase("idle"); return () => {}; });
    view.rerender(<TooltipProvider><ChatView {...sessionProps("running", watch)} /></TooltipProvider>);
    await waitFor(() => expect(watch).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull();
  });

  it("never joins Bot itself", () => {
    const watch = vi.fn<NonNullable<ComponentProps<typeof ChatView>["onWatchHostedRun"]>>();
    render(botView(sessionProps("running", watch)));
    expect(watch).not.toHaveBeenCalled();
  });
});

it("keeps Bot task cards in sync with Schedule through pauses and deletion", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loupistId = MOCK_LOUPISTS[0]!.id;
  const task = await bridge.proposeScheduledTask({
    loupist_id: loupistId, title: "Compare inventory days", prompt: "Compare inventory days",
    schedule: { kind: "daily", hour: 8, minute: 0, timezone: "Asia/Seoul" }, target: { kind: "new_chat" },
    model_profile_id: "model", thinking_level: "medium", run_options: {}, use_memory: true, update_memory: false, status: "active",
  });
  const identity = { loupist_id: loupistId, task_id: task.id };
  const active = await bridge.scheduledTaskConfirm({ ...identity, expected_revision: task.revision });
  const props = viewProps([{ id: "answer", role: "assistant", status: "complete", created_at: "2026-10-03T00:00:00Z", content: "Scheduled.",
    schedule_receipts: [{ ...active, task_id: task.id, action: "created" }] }], { bridge });
  Object.assign(props.threads[0]!, { home: true, update_memory: true, use_memory: true });
  renderWithOpen(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
  const card = within(screen.getByRole("article", { name: "Scheduled task: Compare inventory days" }));
  expect(card.queryByText("Active")).toBeNull();
  expect(await card.findByText("Active")).toBeVisible();
  expect(card.getByText(/^Next run /)).toBeVisible();
  const paused = await act(() => bridge.scheduledTaskSetStatus({ ...identity, expected_revision: active.revision, status: "paused" }));
  expect(await card.findByText("Paused")).toBeVisible();
  expect(card.queryByText(/^Next run /)).toBeNull();
  await act(() => bridge.scheduledTaskDelete({ ...identity, expected_revision: paused.revision }));
  expect(await card.findByText("Deleted")).toBeVisible();
  expect(card.getByText(task.title)).toBeVisible();
  expect(card.queryByRole("button")).toBeNull();
});

it("uses Schedule's localized title on Bot cards and keeps a custom task with the same title", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const task = await bridge.proposeScheduledTask({
    loupist_id: MOCK_LOUPISTS[0]!.id, title: "Briefings", prompt: "Report", schedule: { kind: "interval", every_minutes: 60 },
    target: { kind: "new_chat" }, model_profile_id: "model", thinking_level: "medium", run_options: {}, use_memory: true, update_memory: false, status: "active",
  });
  bridge.installScheduledTask({ ...task, kind: "briefing", id: "built-in" });
  const props = viewProps([{ id: "answer", role: "assistant", status: "complete", created_at: "2026-10-03T00:00:00Z", content: "Scheduled.",
    schedule_receipts: [task.id, "built-in"].map(id => ({ ...task, task_id: id, action: "viewed" })) }], { bridge });
  Object.assign(props.threads[0]!, { home: true, update_memory: true, use_memory: true });
  await i18n.changeLanguage("ko");
  const view = renderWithOpen(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
  try {
    expect(await screen.findByText("브리핑", { selector: ".message-schedule-title" })).toBeVisible();
    expect(screen.getByText("Briefings", { selector: ".message-schedule-title" })).toBeVisible();
  } finally {
    view.unmount();
    await i18n.changeLanguage("en");
  }
});

it("keeps finished answers readable during a run and disables editing", async () => {
  const created_at = "2026-10-03T00:00:00Z";
  const source = evidenceFixture({ id: "ev_filing", title: "Annual filing", excerpt: "The closing price was $42.30." });
  const props = viewProps([
    { id: "question", created_at, role: "user", content: "What is a closing price?", status: "complete" },
    { id: "finished", created_at, role: "assistant", content: "The final traded price was [$42.30](#evidence-ev_filing).", status: "complete",
      memory_update: { status: "applied", commitId: "save", changes: [{ kind: "Source", recordId: "filing", title: "Saved filing", operation: "create",
        lesson: "", basis: "", futureUse: "", knowledge: { kind: "source", recordId: "filing", revisionId: "rev", objectId: "filing" } }] },
      evidence_refs: [source], number_checks: [{ text: "$42.30", evidence_id: source.id, link_index: 0, status: "matched", kind: "passage" }] },
    { id: "followup", created_at, role: "user", content: "And last year?", status: "complete" },
    { id: "running", created_at, role: "assistant", content: "Looking at last year.", status: "streaming" },
  ]);
  Object.assign(props.threads[0]!, { home: true, update_memory: true, use_memory: true });
  const user = userEvent.setup();
  const { open } = renderWithOpen(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
  const earlier = within((await screen.findByTestId("number-chip")).closest("article")!);
  expect(await screen.findByText("Looking at last year.")).toBeVisible();
  await user.click(earlier.getByRole("button", { name: "Copy answer" }));
  expect(await navigator.clipboard.readText()).toContain("$42.30");
  const edit = screen.getAllByRole("button", { name: "Edit message" })[0]!;
  expect(edit).toBeDisabled();
  expect(edit).toHaveAttribute("title", "Available when the current reply finishes.");
  await user.click(earlier.getByTestId("number-chip"));
  expect(await screen.findByRole("dialog")).toHaveTextContent("Annual filing");
  await user.keyboard("{Escape}");
  await user.click(earlier.getByRole("button", { name: "Memory · 1 learned" }));
  await user.click(earlier.getByRole("button", { name: "Saved 1 source" }));
  expect(earlier.getByRole("list", { name: "Saved in this answer" })).toHaveTextContent("Saved filing");
  await user.click(earlier.getByRole("button", { name: "1 figure checked · 1 source" }));
  const activity = await screen.findByTestId("activity-sheet");
  const sources = within(activity).getByRole("heading", { name: /What it read/ }).closest("section")!;
  await user.click(within(sources).getByRole("button", { name: /Annual filing/ }));
  expect(destinations(open).at(-1)).toMatchObject({ kind: "evidence", evidence: { id: source.id } });
});

describe("a request another surface sends to Bot (plan 4.4)", () => {
  const botProps = async (extra: Partial<ComponentProps<typeof ChatView>> = {}) => {
    const props = viewProps([], { initialPrompt: "Unsent draft", ...extra });
    props.threads = [{ ...props.threads[0]!, home: true }];
    return { ...props, modelCatalog: await props.bridge.modelCatalogGet(), modelSelection: { model_profile_id: "model-test", thinking_level: "low", run_options: {} }, modelIsDefault: false,
      knowledgePins: [{ kind: "world_node" as const, loupistId: "loupist-quality", objectId: "node-1", label: "Composer pin" }], ...extra };
  };

  it("sends the request once as written, without the composer's draft or pins, and reports it sent", async () => {
    actions.submit.mockResolvedValue({ accepted: true });
    const done = vi.fn();
    const pendingSend = { id: 7, threadId: "chat", text: "Propose a learning program about Danica Rail that keeps what you know about it current." };
    const props = await botProps({ pendingSend, onPendingSendDone: done });
    const view = render(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
    await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
    const [threadId, text, , , , , files, pins, artifact, asOf] = actions.submit.mock.calls[0]!;
    expect([threadId, text, files, pins, artifact, asOf]).toEqual(["chat", pendingSend.text, [], [], undefined, undefined]);
    await waitFor(() => expect(done).toHaveBeenCalledWith(7));
    expect(composer()).toHaveValue("Unsent draft");
    view.rerender(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
    expect(actions.submit).toHaveBeenCalledOnce();
  });

  it("waits while another thread is open", async () => {
    const props = await botProps({ pendingSend: { id: 8, threadId: "home-elsewhere", text: "Keep my Lens page current." } });
    render(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
    await act(async () => { await Promise.resolve(); });
    expect(actions.submit).not.toHaveBeenCalled();
  });

  it("queues a pending Bot request when Bot is already streaming", async () => {
    const done = vi.fn();
    const pendingSend = { id: 9, threadId: "chat", text: "Keep my NVIDIA page current." };
    const props = await botProps({ pendingSend, onPendingSendDone: done });
    props.threads = [{
      ...props.threads[0]!,
      messages: [{ id: "m-stream", role: "assistant", status: "streaming", content: "Working…", created_at: "2026-10-03T00:00:00Z" }],
    }];
    render(<TooltipProvider><ChatView {...props} /></TooltipProvider>);
    await waitFor(() => expect(done).toHaveBeenCalledWith(9));
    expect(actions.submit).not.toHaveBeenCalled();
    expect(await screen.findByText("Keep my NVIDIA page current.")).toBeVisible();
  });
});

it("keeps Send retryable after a transient configuration read failure in the same mounted Chat", async () => {
  actions.submit.mockResolvedValue({ accepted: true });
  const base = viewProps([]);
  const catalog = await base.bridge.modelCatalogGet();
  const resolveSelection = vi.fn()
    .mockRejectedValueOnce(new Error("Temporary config read error"))
    .mockResolvedValueOnce({ model_profile_id: "model-test", thinking_level: "low", run_options: {} });
  const user = userEvent.setup();
  render(<TooltipProvider><ChatView
    {...base}
    modelCatalog={catalog}
    modelSelection={{ model_profile_id: "model-test", thinking_level: "low", run_options: {} }}
    modelIsDefault={false}
    onResolveModelSelection={resolveSelection}
  /></TooltipProvider>);
  const input = screen.getByRole("textbox", { name: "Message Loupist" });
  await user.type(input, "Check Q4 margins");
  const sendButton = screen.getByRole("button", { name: "Send" });
  expect(sendButton).toBeEnabled();
  await user.click(sendButton);
  expect(await screen.findByRole("alert")).toHaveTextContent("Temporary config read error");
  expect(actions.submit).not.toHaveBeenCalled();
  // The transient failure must leave Send enabled so retrying in the same Chat succeeds.
  expect(sendButton).toBeEnabled();
  await user.click(sendButton);
  await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
  expect(actions.submit.mock.calls[0]![1]).toBe("Check Q4 margins");
  await waitFor(() => expect(screen.queryByText("Temporary config read error")).toBeNull());
});
