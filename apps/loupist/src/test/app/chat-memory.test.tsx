import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { ChatMessage, LoupistWorkspace } from "../../types";
import { evidenceFixture } from "../evidenceFixtures";
import { openApp, privateChatOn, togglePrivateChat } from "../renderApp";

const withFirstMessage = async (edit: (message: ChatMessage, workspace: LoupistWorkspace) => void) => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const workspace = await bridge.loupistSelect("loupist-quality");
  edit(workspace.threads[0].messages[0], workspace);
  vi.spyOn(bridge, "loupistSelect").mockResolvedValue(workspace);
  return bridge;
};
const savedRecordLink = (message: ChatMessage, toolName: string, readRef: string) => {
  message.content += "\n\n[Saved record](#evidence-ev_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)";
  message.evidence_refs = [evidenceFixture({ id: "ev_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", kind: "saved_context", tool_name: toolName, read_ref: readRef })];
};

describe("Loupist · Chat memory", () => {
  it("shows outstanding source work as a quiet line in the activity sheet until the last job settles, including a job with no additions", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const width = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(900);
    try {
      const bridge = await withFirstMessage(message => {
        message.memory_update = { status: "applied", commitId: "save", changes: ["first", "second"].map(id => ({
          recordId: id, kind: "Source", operation: "create", title: id, lesson: "", basis: "", futureUse: "",
          knowledge: { kind: "source", recordId: id, revisionId: "rev", objectId: id }, worldJobId: id, worldStatus: "queued",
        })) };
      });
      let statuses: Record<string, string> = { first: "running", second: "queued" };
      const jobs = vi.spyOn(bridge, "knowledgeGraphJob").mockImplementation(async ({ loupistId, jobId }) => ({
        jobId, loupistId, status: statuses[jobId], worldRecordId: "world", worldRevisionId: "rev", payloadDigest: "", createdAtMs: 0, hostMayRedrive: false,
      }));
      vi.spyOn(bridge, "knowledgeGrowthEvents").mockResolvedValue({ events: [], nextCursor: null });
      await openApp(bridge);
      // Nothing floats over the conversation: the review shows once the sheet is opened.
      expect(screen.queryByRole("complementary", { name: "Chat details" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Chat details" }));
      const sheet = await screen.findByRole("complementary", { name: "Chat details" });
      fireEvent.click(within(sheet).getByRole("tab", { name: "Learned" }));
      const processing = () => screen.queryByText("Reviewing sources…");
      await waitFor(() => expect(processing()).toBeVisible());
      expect(processing()).toHaveAttribute("role", "status");
      expect(within(sheet).queryByRole("button", { name: /Show in World/ })).toBeNull();
      statuses = { first: "completed", second: "running" };
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(processing()).toBeVisible();
      statuses.second = "paused_budget";
      jobs.mockClear();
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(processing()).toBeNull();
      expect(jobs.mock.calls.map(([request]) => request.jobId)).toEqual(["second"]);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(jobs).toHaveBeenCalledTimes(1);
    } finally {
      width.mockRestore();
      vi.useRealTimers();
    }
  });

  it("sends a private request with Memory off and keeps that choice per Chat", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const chatSend = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await togglePrivateChat();
    await user.type(screen.getByRole("textbox", { name: "Message Loupist" }), "Answer without a new framework");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(chatSend).toHaveBeenCalled());
    expect(chatSend.mock.calls[0][0]).toMatchObject({ use_memory: false, update_memory: false });
    expect(await screen.findByText(/using only this conversation/)).toBeVisible();
    expect(screen.queryByLabelText("Loupist memory activity")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Capital allocation checklist$/ }));
    await waitFor(() => expect(privateChatOn()).toBe(false));
    await user.click(screen.getByRole("button", { name: /^How should we read the margin decline\?$/ }));
    await waitFor(() => expect(privateChatOn()).toBe(true));
  });

  it("keeps Memory provenance out of the answer until the work trace is opened", async () => {
    const bridge = await withFirstMessage((message) => {
      message.memory_refs = [{
        read_ref: "lens-compare-accounts", kind: "lens", title: "INTERNAL_MEMORY_TITLE", excerpt: "INTERNAL_MEMORY_EXCERPT",
        as_of: "2026-08-06T00:00:00Z", access: "exact_read",
        knowledge: { kind: "lens", recordId: "lens-compare-accounts", revisionId: "rev-lens-1", objectId: "lens-compare-accounts" },
        section: null,
      }];
    });
    await openApp(bridge);
    expect(screen.queryByText("INTERNAL_MEMORY_EXCERPT")).not.toBeInTheDocument();
    const toggle = within(screen.getByLabelText("Work progress")).getByRole("button");
    await userEvent.click(toggle);
    await userEvent.click(screen.getAllByText("Consulted 1 saved note").find((element) => !toggle.contains(element))!);
    expect(within(screen.getByLabelText("Used in this answer")).getByText("INTERNAL_MEMORY_TITLE")).toBeVisible();
  });

  it("shows what an answer saved and opens its method in the Evidence reader, then in Lens on request", async () => {
    const user = userEvent.setup();
    await openApp();
    fireEvent.change(screen.getByRole("textbox", { name: "Message Loupist" }), { target: { value: "Learn from this mistake" } });
    await user.click(screen.getByRole("button", { name: "Send" }));
    const receipt = await screen.findByRole("button", { name: "Memory · 1 learned", expanded: false }, { timeout: 40_000 });
    await user.type(screen.getByRole("textbox", { name: "Message Loupist" }), "Check the next quarter too");
    await user.click(receipt);
    await user.click(screen.getByRole("button", { name: "Learned 1 thing" }));
    const card = await screen.findByRole("group", { name: "Filed in this answer" });
    expect(await within(card).findByText("Review lesson")).toBeVisible();
    await user.click(within(card).getByRole("button", { name: "Compare independent accounts" }));

    expect(screen.queryByRole("button", { name: "Revert" })).toBeNull();
    // A Lens page opens one way from chat: beside it, in the Evidence reader, with the composer untouched.
    const panel = await screen.findByLabelText("Side panel");
    expect(await within(panel).findByRole("button", { name: "Open in Lens" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveValue("Check the next quarter too");
    // Open in Lens goes to the Lens page; Back to chat returns to the draft and the panel as they were.
    await user.click(within(panel).getByRole("button", { name: "Open in Lens" }));
    const page = await screen.findByRole("region", { name: /’s Lens$/ });
    expect(document.getElementById("main-panel-lens")).toContainElement(page);
    expect(await within(page).findByRole("complementary", { name: "Compare independent accounts" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Back to How should we read the margin decline?" }));
    expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveValue("Check the next quarter too");
    expect(screen.getByLabelText("Side panel")).toBeVisible();
    // A streamed reply with a Memory update; a loaded suite needs room.
  }, 60_000);

  it("opens the Bot composer with the page pinned and Correct this when Fix is chosen, without sending", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const loupistId = "loupist-quality";
    const workspace = await bridge.loupistSelect(loupistId);
    const message = workspace.threads[0].messages[0];
    message.memory_update = { status: "applied", commitId: "saved-method", changes: [] };
    vi.spyOn(bridge, "loupistSelect").mockResolvedValue(workspace);
    const messageId = message.id;
    const catalog = await bridge.knowledgeCatalog({ loupistId });
    const method = catalog.lenses.find(lens => lens.lensKind === "method")!;
    const page = await bridge.knowledgeLensRead({ loupistId, recordId: method.recordId });
    if (page.body.kind !== "method") throw new Error("Expected a saved method");
    const section = page.body.sections[0];
    vi.spyOn(bridge, "memoryLearned").mockImplementation(async ({ messageIds }) => messageIds.includes(messageId) ? [{
      messageId, pages: [{ recordId: method.recordId, kind: "method", title: page.title, created: false,
        outcomes: [{ opId: "saved-method-change", key: section.key, outcome: "added" }] }],
    }] : []);
    const send = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await user.click(await screen.findByRole("button", { name: "Memory · 1 learned", expanded: false }));
    await user.click(await screen.findByRole("button", { name: "Learned 1 thing" }));
    const card = await screen.findByRole("group", { name: "Filed in this answer" });
    await user.click(await within(card).findByRole("button", { name: `Fix ${section.heading}` }));
    await waitFor(() => expect((screen.getByRole("textbox", { name: "Message Loupist" }) as HTMLTextAreaElement).value).toContain("Correct this:"));
    expect(document.querySelector('.composer-prompt-highlight [data-inline-reference="lens"]')).toHaveTextContent("Compare independent accounts");
    expect(send).not.toHaveBeenCalled();
  }, 60_000);

  it("opens a saved World claim at the current revision", async () => {
    const user = userEvent.setup();
    const bridge = await withFirstMessage((message) => {
      message.memory_refs = [{ read_ref: "world-read-1", kind: "world", title: "Protocol world", excerpt: "", access: "exact_read",
        knowledge: { kind: "world_claim", recordId: "world-protocols", revisionId: "saved-revision", objectId: "claim-1" }, as_of: null, section: null }];
      savedRecordLink(message, "world_read", "world-read-1");
    });
    const { recordId, revisionId } = (await bridge.knowledgeCatalog({ loupistId: "loupist-quality" })).worlds[0]!;
    const endpoints = [{ nodeId: "node-1", role: "subject" }];
    const query = vi.spyOn(bridge, "knowledgeWorldQuery").mockResolvedValue({
      recordId, revisionId, revisionDigest: "digest",
      nodes: [{ id: "node-1", name: "Protocol", aliases: [], description: "", kind: "Concept", sourceRole: "owned", properties: {} }],
      edges: [{ id: "edge-1", relation: "DESCRIBES", endpoints, status: "active", claim: {
        id: "claim-1", proposition: "The protocol preserves the sender's original statement.", attribution: "Retained protocol notes",
        relation: "DESCRIBES", endpoints, qualifiers: [], evidence: [], status: "active",
        recordedAtMs: null,
        publicationTime: null,
        effectiveTime: null,
        validAt: null,
        invalidAt: null,
        expiredAt: null,
      } }], coverage: "sealed_snapshot", indexingState: "snapshot_only", truncated: false,
      nextCursor: null,
      appliedCursor: null,
      originLabel: "",
      sourceTargets: {},
      scan: { strategy: "scan", nodesScanned: 0, claimsScanned: 0 },
    });
    await openApp(bridge);
    await user.click(await screen.findByRole("button", { name: "Saved record · Memory: Protocol world" }));
    const world = await screen.findByRole("region", { name: "World" });
    expect(await within(world).findByText("The protocol preserves the sender's original statement.")).toBeVisible();
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ recordId, revisionId, centerClaimId: "claim-1" }));
  });

  it("reads private Journal content only after an explicit reference click", async () => {
    const bridge = await withFirstMessage((message) => {
      message.memory_refs = [{ read_ref: "journal-private", kind: "journal", title: "Private capacity review", excerpt: "", access: "exact_read",
        knowledge: { kind: "journal", recordId: "", revisionId: "", objectId: "journal-private", receiptId: "readref-unrelated" }, as_of: null, section: null }];
      savedRecordLink(message, "conversation_memory", "journal-private");
    });
    const read = vi.spyOn(bridge, "knowledgeJournalRead").mockResolvedValue({
      loupistId: "loupist-quality", researchId: "research", entities: [], createdAtMs: 1, updatedAtMs: 1, archived: false, inputDigest: "mock",
      journalId: "journal-private", judgment: "Original private thesis", reasoning: "Original basis",
      check: { claim: "Capacity will exceed the baseline.", metric: "Capacity", direction: "above", threshold: 1, byDate: "2027-01-01", confidence: 70 },
      inputs: { sources: [], worlds: [], lenses: [], earlier: [] },
      originChatId: null,
    });
    await openApp(bridge);
    const reference = await screen.findByRole("button", { name: "Saved record · Memory: Private capacity review" });
    expect(read).not.toHaveBeenCalled();
    await userEvent.setup().click(reference);
    expect(await within(await screen.findByLabelText("Journal entry")).findByText("Original private thesis")).toBeVisible();
    expect(read).toHaveBeenCalledWith({ loupistId: "loupist-quality", journalId: "journal-private" });
  });

  it("shows saved Journal and Source content in the open drawer and lets it close and reopen", async () => {
    const user = userEvent.setup();
    const bridge = await withFirstMessage((message) => {
      message.memory_update = { status: "applied", commitId: "receipt", changes: [
        { recordId: "source-check", kind: "Source", operation: "create", title: "Source check", lesson: "", basis: "", futureUse: "",
          knowledge: { kind: "source", recordId: "source-collection", revisionId: "source-revision", objectId: "source-check", spanId: "retained-span" } },
        { recordId: "journal:quality-call", kind: "Journal", operation: "create", title: "Hold the quality call", lesson: "", basis: "", futureUse: "",
          knowledge: { kind: "journal", recordId: "", revisionId: "", objectId: "journal-quality" } },
      ] };
    });
    const read = vi.spyOn(bridge, "knowledgeSourceRead").mockResolvedValue({
      sourceId: "source-check", recordId: "source-collection", revisionId: "source-revision", title: "Source check",
      sourceClass: "user_statement", originLabel: "Original source", coverage: "included_full", material: "original",
      verification: "verified_bytes", selectedSpanId: "retained-span", relatedClaims: [],
      spans: [{ spanId: "retained-span", selector: "utf8_line_range:1-1", contextNote: "Exact original", mediaType: "text/plain", text: "Exact retained statement" }],
      processing: null,
      derivation: null,
      publicationTime: null,
      acquiredAt: null,
    });
    await openApp(bridge);
    const savedLabel = "Saved in this answer";
    const journalReceipt = "Saved to your journal: “Hold the quality call”";
    const drawer = await screen.findByRole("button", { name: "What this answer used and saved", expanded: true });
    expect(within(screen.getByRole("list", { name: savedLabel })).getByText(journalReceipt)).toBeVisible();
    await user.click(drawer);
    expect(screen.queryByRole("list", { name: savedLabel })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Memory · 2 learned", expanded: false }));
    expect(screen.getByRole("button", { name: "What this answer used and saved", expanded: true })).toBeVisible();
    const saved = within(screen.getByRole("list", { name: savedLabel }));
    expect(saved.getByText(journalReceipt)).toBeVisible();
    await user.click(saved.getByRole("button", { name: "Source check" }));
    expect(await within(await screen.findByLabelText("Source reader")).findByText("Exact retained statement")).toBeVisible();
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ recordId: "source-collection", revisionId: "source-revision", sourceId: "source-check", spanId: "retained-span", purpose: "renderer_inspection" }));
  });
});
