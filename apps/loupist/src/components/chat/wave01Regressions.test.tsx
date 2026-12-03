import { ChatExecutionProvider } from "./ChatExecutionContext";import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { chatTitle } from "../../app/chatTitle";
import { restoreWorkspaceUiState, workspaceUiSnapshot, defaultWorkspaceLayout } from "../../app/workspaceUiState";
import { useWorkspacePanel } from "../../app/useWorkspacePanel";
import { usePersistedChatDraft } from "../../app/usePersistedChatDraft";
import { answerMarkdown, publicBotHandoffOpeningText } from "../../chat/exportChat";
import { writtenPathsForMessage } from "../../chat/deliveredFiles";
import { buildTrail } from "../../chat/stepTrail";
import { workFileTab, workWorkspaceTab, WORK_TAB_ID, type ChatWorkspaceSession } from "../../chat/workspace";
import { resolveDeepPlanPath } from "./deepResearch";
import { ChatMessageCard } from "./ChatMessageCard";
import { ChatConversation } from "./ChatConversation";
import { ChatWorkspacePanel } from "../workspace/ChatWorkspacePanel";
import { WorkspaceFiles } from "../workspace/WorkspaceFiles";
import { ChatSurfaceProvider } from "./turnMotion";
import { BotScheduleTasks } from "./BotScheduleTasks";
import { TooltipProvider } from "../ui/tooltip";
import { destinations, renderWithOpen } from "../../test/open";
import { renderHook } from "@testing-library/react";
import { evidenceFixture } from "../../test/evidenceFixtures";
import type { ChatDraft } from "../../app/useChatDrafts";
import type { ChatArtifactRef, ChatArtifactView, ChatMessage } from "../../types";
import type { HandoffResolution } from "../../contracts/generated/scheduled_tasks/types";

const baseMessage = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "msg-1",
  role: "assistant",
  status: "complete",
  content: "Analysis complete.",
  created_at: "2026-11-01T00:00:00Z",
  ...overrides,
});

describe("Wave 0/1 regressions", () => {
  afterEach(async () => {
    await act(() => i18n.changeLanguage("en"));
  });

  it("renders typed learning_question synchronously on first paint and copies clean public text (Item #52 #1, Proactive #3)", async () => {
    await act(() => i18n.changeLanguage("ko"));
    const message = baseMessage({
      id: "bot-learning-0123456789abcdef0123456789abcdef",
      host_composed: true,
      content: "Track HBM4 margins weekly.",
      learning_question: {
        kind: "learning",
        request: "Track HBM4 margins weekly.",
        subjects: [{ name: "SK hynix" }, { name: "HBM4" }],
        source_chat_id: "chat-origin",
        source_message_id: "msg-origin",
        handoff_id: "bot-learning-0123456789abcdef0123456789abcdef",
      },
    });
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    renderWithOpen(
      <TooltipProvider>
        <ChatSurfaceProvider value={{ kind: "bot", loupist: { id: "loupist-a", name: "Loupist" } }}>
          <ChatMessageCard
            message={message}
            loupistId="loupist-a"
            loupistName="Loupist"
            onReadAttachment={vi.fn(async () => "")}
          />
        </ChatSurfaceProvider>
      </TooltipProvider>,
    );
    expect(screen.getByText("학습 프로그램 요청")).toBeVisible();
    expect(screen.getByText("Track HBM4 margins weekly.")).toBeVisible();
    expect(screen.getByText(/SK hynix.*HBM4/u)).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: i18n.t("chat:chatMessageCard.copyAnswer") }));
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0]![0]).toContain("Track HBM4 margins weekly.");
    expect(write.mock.calls[0]![0]).not.toContain("Subjects for the program:");
    expect(write.mock.calls[0]![0]).not.toContain('[{"');
  });

  it("routes pending handoff receipts to bot-post, settled tasks to schedule, and suppresses Keep learning across all handoff states (Item #52 #3, Carbon Note #3, Astra #2)", async () => {
    const receipt = {
      task_id: "bot-learning-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      title: "Learning program request",
      question: "Shall I draft a learning program for this? Say how often it should run if you have a preference; nothing runs until you turn it on.",
      question_kind: "learning" as const,
    };
    const outcomes: HandoffResolution["outcome"][] = [
      "pending", "proposed", "active", "paused", "completed", "declined", "deleted", "expired", "unknown",
    ];
    for (const outcome of outcomes) {
      const resolution: HandoffResolution = {
        handoff_id: receipt.task_id,
        post_id: receipt.task_id,
        outcome,
        ...(outcome === "proposed" || outcome === "active" || outcome === "paused" || outcome === "completed" || outcome === "declined"
          ? { task_id: "task-99" }
          : {}),
      };
      const message = baseMessage({
        id: `answer-${outcome}`,
        deep: { limitMs: 30 * 60_000, outcome: "finished" },
        schedule_receipts: [receipt],
      });
      const bridge = new MockLoupistBridge({ delay_ms: 0 });
      bridge.attentionItems = [{ kind:"handoffQuestion", loupistId:"loupist-quality", loupistName:"Desk", title:receipt.question,
        recordId:receipt.task_id, chatId:"home-loupist-quality", atMs:1 }];
      bridge.setHandoffResolution("loupist-quality", resolution);
      const { open, unmount } = renderWithOpen(
        <TooltipProvider>
          <ChatExecutionProvider value={{ bridge, loupistId: "loupist-quality", threadId: "research", active: true, theme: "light", surface: "session" }}>
          <ChatConversation
            loupistId="loupist-quality"
            loupistName="Loupist"
            bridge={bridge}
            messages={[message]}
            messageKeys={[message.id]}
            onSuggestion={vi.fn()}
            onReadAttachment={vi.fn(async () => "")}
          /></ChatExecutionProvider>
        </TooltipProvider>,
      );
      await waitFor(() => expect(document.querySelector(`[data-handoff-outcome="${outcome}"]`)).not.toBeNull());
      // Generic Keep learning MUST be suppressed whenever this answer originated a learning handoff in ANY state.
      expect(screen.queryByRole("button", { name: /Keep learning/iu })).toBeNull();
      const card = document.querySelector(`[data-handoff-outcome="${outcome}"]`)!;
      const btn = card.querySelector("button");
      if (outcome === "deleted" || outcome === "expired") {
        expect(btn).toBeNull();
      } else {
        await userEvent.click(btn!);
        const last = destinations(open).at(-1);
        if (outcome === "pending" || outcome === "unknown") {
          expect(last).toEqual({ kind: "bot-post", postId: receipt.task_id, ...(outcome === "pending" && { questionDraft: { id: receipt.task_id, text: receipt.question } }) });
        } else if (outcome === "declined") {
          // Declined with task not in botTasks routes to post_id, never a dead Schedule task_id.
          expect(last).toEqual({ kind: "bot-post", postId: receipt.task_id });
        } else {
          expect(last).toEqual({ kind: "schedule", taskId: "task-99" });
        }
      }
      unmount();
    }
  });

  it("derives live first-turn session title from opening request before fallback (Item #52 #4)", () => {
    const title = chatTitle({
      title: "",
      home: false,
      messages: [
        { id: "s1", role: "user", content: "Steer note", steer: true, created_at: "2026-11-01T00:00:00Z" },
        { id: "u1", role: "user", content: "$deep-research\n\nCompare TSMC and Intel foundry margins", created_at: "2026-11-01T00:00:01Z" },
      ],
    });
    expect(title).toContain("Compare TSMC and Intel");
    expect(title).not.toBe("Untitled");
  });

  it("localizes historical $deep-research skill chips even with an empty catalog (Item #52 #5, Proactive #4)", async () => {
    await act(() => i18n.changeLanguage("ko"));
    const message: ChatMessage = {
      id: "user-1",
      role: "user",
      status: "complete",
      content: "$deep-research\n\nHBM4 공급망 분석",
      created_at: "2026-11-01T00:00:00Z",
      historical_selections: [{ kind: "bundled_skill", id: "deep-research", name: "deep-research" }],
    };
    renderWithOpen(
      <TooltipProvider>
        <ChatMessageCard
          message={message}
          loupistId="loupist-a"
          loupistName="Loupist"
          mentionSkills={[]}
          onReadAttachment={vi.fn(async () => "")}
        />
      </TooltipProvider>,
    );
    const chip = document.querySelector(".message-tool-label");
    expect(chip).toHaveTextContent("심층 리서치");
    expect(chip).toHaveAttribute("title", "심층 리서치");
    expect(screen.getByText("HBM4 공급망 분석")).toBeVisible();
  });

  it("defers newly authored Bot proposal cards while streaming and mounts them on settle (Item #52 #6)", () => {
    const proposal = {
      task_id: "learn-new",
      title: "Weekly HBM check",
      schedule: { kind: "weekly" as const, days: [1], hour: 9, minute: 0, timezone: "UTC" },
      status: "paused" as const,
      awaiting_confirmation: true,
      revision: 1,
      program: { depth: "light" as const, scope: { web: true, connections: [] }, keeps: ["world"] as const },
    };
    const streaming = baseMessage({ status: "streaming", content: "I drafted a plan...", schedule_receipts: [proposal as never] });
    const renderBot = (msg: ChatMessage) => (
      <TooltipProvider>
        <ChatSurfaceProvider value={{ kind: "bot", loupist: { id: "loupist-a", name: "Loupist" } }}>
          <BotScheduleTasks.Provider value={{ tasks: new Map(), refresh: vi.fn() }}>
            <ChatMessageCard message={msg} loupistId="loupist-a" loupistName="Loupist" onReadAttachment={vi.fn(async () => "")} />
          </BotScheduleTasks.Provider>
        </ChatSurfaceProvider>
      </TooltipProvider>
    );
    const { rerender } = renderWithOpen(renderBot(streaming));
    expect(screen.queryByRole("article", { name: /Weekly HBM check/ })).toBeNull();
    // Terminal settle (even zero-prose or aborted) immediately reveals the durable proposal card.
    rerender(renderBot(baseMessage({ status: "aborted", content: "", schedule_receipts: [proposal as never] })));
    expect(screen.getByRole("article", { name: /Weekly HBM check/ })).toBeVisible();
  });

  it("resolves active deep research plan safely across retirement edits and ambiguous dual-creates (Screenshot #5, Astra #5)", () => {
    expect(resolveDeepPlanPath({
      activePlanPath: "outputs/authoritative/plan.md",
      items: [
        { kind: "tool", operation: "write", status: "succeeded", filePath: "outputs/other/plan.md" },
      ],
    })).toBe("outputs/authoritative/plan.md");

    // Write A -> Write B -> retirement edit of A must still select B!
    expect(resolveDeepPlanPath({
      items: [
        { kind: "tool", operation: "write", status: "succeeded", filePath: "outputs/buyback-column/plan.md" },
        { kind: "tool", operation: "write", status: "succeeded", filePath: "outputs/column-themes/plan.md" },
        { kind: "tool", operation: "edit", status: "succeeded", filePath: "outputs/buyback-column/plan.md" },
      ],
    })).toBe("outputs/column-themes/plan.md");

    // Dual-create Python batch in either array order omits the current-plan claim!
    for (const createdPaths of [
      ["outputs/a/plan.md", "outputs/b/plan.md"],
      ["outputs/b/plan.md", "outputs/a/plan.md"],
    ]) {
      expect(resolveDeepPlanPath({
        items: [
          { kind: "tool", toolName: "run_python", operation: "execute", status: "succeeded", createdPaths },
        ],
      })).toBeUndefined();
    }
  });

  it("attaches per-read glyphs on nested Python dataset child rows (Screenshot #4)", () => {
    const msg = baseMessage({
      progress: {
        startedAtMs: 1,
        finishedAtMs: 5,
        items: [
          {
            kind: "tool",
            id: "py-1",
            toolName: "run_python",
            category: "compute",
            operation: "execute",
            action: "Ran Python",
            target: null,
            href: null,
            status: "succeeded",
            startedAtMs: 1,
            finishedAtMs: 5,
          },
          {
            kind: "tool",
            id: "child-1",
            toolName: "dart_financials",
            category: "finance",
            operation: "read",
            origin: "python",
            parentStep: "py-1",
            action: "Read financials",
            target: "Samsung Electronics",
            href: null,
            status: "succeeded",
            startedAtMs: 2,
            finishedAtMs: 4,
          },
        ],
      },
    });
    const trail = buildTrail(msg);
    const calcGroup = trail.runs[0]?.groups.find((g) => g.kind === "calculation");
    expect(calcGroup?.steps[0]?.children[0]?.glyph).toBe("finance");
  });

  it("preserves public delegated opening without exposing private brief (Screenshot #4)", () => {
    const opening = baseMessage({
      role: "bot_handoff",
      content: "Private host brief instructions",
      handoff_note: {
        title: "Margin check",
        question: "Compare Q3 margins across peers.",
        brief: "Private host brief instructions",
        userMessageInBot: "Please check peer margins.",
      },
    });
    const text = publicBotHandoffOpeningText(opening);
    expect(text).toContain("Compare Q3 margins across peers.");
    expect(text).not.toContain("Private host brief instructions");
  });

  it("transforms only real Markdown evidence links in exportChat, leaving code spans and fences untouched (P2-16)", () => {
    const ev = evidenceFixture({ id: "ev_11111111111111111111111111111111", title: "Annual filing", url: "https://filing.example/2026" });
    const msg = baseMessage({
      content: [
        `Margin rose [1](#evidence-${ev.id}).`,
        `Inline code \`[1](#evidence-${ev.id})\` stays literal.`,
        "```md",
        `Fenced [1](#evidence-${ev.id}) stays literal.`,
        "```",
        `Escaped \\[1\\](#evidence-${ev.id}) stays literal.`,
      ].join("\n\n"),
      evidence_refs: [ev],
    });
    const md = answerMarkdown(msg);
    expect(md).toContain("Margin rose [^1].");
    expect(md).toContain(`\`[1](#evidence-${ev.id})\``);
    expect(md).toContain(`Fenced [1](#evidence-${ev.id}) stays literal.`);
    expect(md).toContain(`\\[1\\](#evidence-${ev.id})`);
  });

  it("collects both native file writes and Python writtenPaths for DeliveredFiles (P2-11)", () => {
    const msg = baseMessage({
      progress: {
        startedAtMs: 1,
        finishedAtMs: 5,
        items: [
          { kind: "tool", id: "w1", category: "files", operation: "write", action: "Wrote", target: null, href: null, status: "succeeded", startedAtMs: 1, finishedAtMs: 2, filePath: "outputs/summary.md" },
          { kind: "tool", id: "py1", toolName: "run_python", category: "files", operation: "execute", action: "Ran Python", target: null, href: null, status: "failed", startedAtMs: 2, finishedAtMs: 3, writtenPaths: ["outputs/table.csv", "outputs/chart.png"] },
        ],
      },
    });
    expect(writtenPathsForMessage(msg)).toEqual(["outputs/summary.md", "outputs/table.csv", "outputs/chart.png"]);
  });

  it("refreshes open WorkspaceFiles when writeIdentity advances while preserving Source view mode (P2-10)", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    let body = "# First version\n\nAlpha";
    const readSpy = vi.spyOn(bridge, "workspaceRead").mockImplementation(async ({ path }) => ({
      path,
      media_type: "text/markdown",
      size_bytes: body.length,
      binary: false,
      truncated: false,
      content: body,
      content_sha256: `sha-${body.length}`,
    }));
    const props = {
      bridge,
      loupistId: "loupist-a",
      path: "outputs",
      filePath: "outputs/note.md",
      mode: "work-file" as const,
      onNavigate: vi.fn(),
      onAsk: vi.fn(),
      onBackToWork: vi.fn(),
    };
    const view = render(<WorkspaceFiles {...props} writeIdentity="1:msg-1:step-1" />);
    expect(await screen.findByRole("heading", { name: "First version" })).toBeVisible();
    expect(document.querySelector(".workspace-file-title")).toHaveTextContent("First version");
    await userEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(screen.getByText(/# First version/)).toBeVisible();

    body = "# Second version\n\nBeta";
    view.rerender(<WorkspaceFiles {...props} writeIdentity="2:msg-2:step-2" />);
    await waitFor(() => expect(readSpy).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/# Second version/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");
  });

  it("carries producerThreadId + pinned revision through Work reader and persistence (Astra #4)", async () => {
    const pinnedRef: ChatArtifactRef = {
      artifact_id: "rep-1",
      revision: 1,
      kind: "markdown",
      title: "Historical Q1 Report",
      digest: "digest-v1",
    };
    // Persistence round-trip preserves exact producer_thread_id, revision, digest, and pinned flag.
    const tab = workWorkspaceTab(pinnedRef, "chat-a", true);
    const snapshot = workspaceUiSnapshot(defaultWorkspaceLayout(), {
      "loupist-a:chat-b": { tabs: [tab], active_tab_id: WORK_TAB_ID },
    });
    const restored = restoreWorkspaceUiState(snapshot);
    const restoredTab = restored.sessions["loupist-a:chat-b"]?.tabs[0];
    expect(restoredTab?.kind).toBe("work");
    if (restoredTab?.kind === "work") {
      expect(restoredTab.selection).toEqual({
        kind: "artifact",
        artifact: pinnedRef,
        producerThreadId: "chat-a",
        pinned: true,
      });
    }

    // ChatWorkspacePanel opened in chat-b with chat-a's pinned revision 1 calls chatArtifactRead("loupist-a", "chat-a", "rep-1", 1).
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const artifactView: ChatArtifactView = {
      artifact: { id: "rep-1", chat_session_id: "chat-a", kind: "markdown", title: "Historical Q1 Report", current_revision: 2, created_at_ms: 1, updated_at_ms: 2 },
      revision: { artifact_id: "rep-1", revision: 1, digest: "digest-v1", source_message_id: "m1", created_at_ms: 1, payload: { kind: "markdown", schema: "loupist-markdown/1", markdown: "# Revision 1 body" } },
      chart_dataset: null,
    };
    const readSpy = vi.spyOn(bridge, "chatArtifactRead").mockResolvedValue(artifactView);
    const session: ChatWorkspaceSession = { tabs: [tab], active_tab_id: WORK_TAB_ID };
    renderWithOpen(
      <ChatWorkspacePanel
        bridge={bridge}
        loupistId="loupist-a"
        threadId="chat-b"
        open
        session={session}
        theme="light"
        width={460}
        height={420}
        placement="side"
        onWidthChange={vi.fn()}
        onHeightChange={vi.fn()}
        onPlacementToggle={vi.fn()}
        onSelectTab={vi.fn()}
        onUpdateTab={vi.fn()}
        onCloseTab={vi.fn()}
        onOpenArtifact={vi.fn()}
        onAskArtifact={vi.fn()}
        onNewBrowser={vi.fn()}
        onOpenKnowledge={vi.fn()}
        onOpenKnowledgePage={vi.fn()}
        onAskKnowledge={vi.fn()}
        onOpenLink={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(readSpy).toHaveBeenCalledWith("loupist-a", "chat-a", "rep-1", 1));
    expect(await screen.findByText("Revision 1 body")).toBeVisible();
  });

  it("does not clobber an open Work file reader when a new document is published (useWorkspacePanel collision fix)", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const { result } = renderHook(() => useWorkspacePanel(bridge));
    await waitFor(() => expect(result.current.hydrated).toBe(true));
    result.current.visibleRef.current = { loupistId: "loupist-a", threadId: "chat-1", tab: "chat" };
    act(() => {
      result.current.openWorkFile("loupist-a", "chat-1", "research/plan.md");
    });
    const newDoc: ChatArtifactRef = {
      artifact_id: "doc-2",
      revision: 1,
      kind: "markdown",
      title: "New report",
      digest: "dig-2",
    };
    act(() => {
      result.current.publishArtifact("loupist-a", "chat-1", newDoc);
    });
    const session = result.current.sessions["loupist-a:chat-1"];
    expect(session?.tabs[0]).toEqual(workFileTab("research/plan.md"));
    expect(session?.badges).toContain(WORK_TAB_ID);
  });

  it("keeps answer-local FigureWarnings interactive outside active Chat (Astra #3)", async () => {
    const ev = evidenceFixture({ id: "ev_22222222222222222222222222222222", title: "Q3 Release" });
    const message = baseMessage({
      content: `Revenue was $42B [1](#evidence-${ev.id}).`,
      evidence_refs: [ev],
      number_checks: [{
        text: "$42B",
        evidence_id: ev.id,
        link_index: 0,
        status: "differs",
        kind: "passage",
        nearest: "$40B",
        comparedValue: "$40B",
        comparisonReason: "digits_differ",
      }],
    });
    renderWithOpen(
      <TooltipProvider>
        <ChatMessageCard
          message={message}
          loupistId="loupist-a"
          loupistName="Loupist"
          onReadAttachment={vi.fn(async () => "")}
        />
      </TooltipProvider>,
    );
    const warningBtn = screen.getByRole("button", { name: /1 number to check/iu });
    expect(warningBtn).toBeVisible();
    await userEvent.click(warningBtn);
    const dialog = await screen.findByRole("dialog", { name: /1 number to check/iu });
    expect(within(dialog).getByText("Q3 Release")).toBeVisible();
    expect(within(dialog).getByText("$40B")).toBeVisible();
  });

  it("surfaces draftTooLarge error instead of silently confirming oversized drafts (P1-05)", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const writeSpy = vi.spyOn(bridge, "chatDraftWrite");
    const draft: ChatDraft = {
      prompt: "x".repeat(1024 * 1024 + 10),
      files: [],
      pins: [],
      chips: [],
      inlineReferences: [],
    };
    const selectArtifact = vi.fn();
    const refresh = vi.fn();
    const writes = { current: Promise.resolve() };
    const { result } = renderHook(() => usePersistedChatDraft(
      bridge,
      draft,
      "loupist-a:chat-1",
      "loupist-a",
      "chat-1",
      undefined,
      selectArtifact,
      refresh,
      writes,
    ));
    await waitFor(() => expect(result.current?.kind).toBe("too_large"));
    expect(writeSpy).not.toHaveBeenCalled();
  });
});
