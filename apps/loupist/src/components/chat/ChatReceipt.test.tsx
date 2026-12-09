import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import type { ChatMessage, MemoryUpdateChange } from "../../types";
import { chatReceipt, type ChatReceiptData } from "../../chat/receipt";
import { AnswerTrace, ChatReceipt } from "./ChatReceipt";

const saved = (kind: "Source" | "principle", recordId: string) => ({ kind, recordId, operation: "create", title: recordId, lesson: "", basis: "", futureUse: "", knowledge: { kind: kind === "principle" ? "lens" : "source", recordId, revisionId: "r", objectId: recordId } }) as MemoryUpdateChange;
const empty: ChatReceiptData = { names: 0, relationships: 0, thesisMoves: [], unsavedTheses: [], skippedKinds: [], setup: [], mapHighlightIds: new Set(), usedPrinciples: [], usedMethods: [], usedPages: [], learned: null, saved: [], numbersToCheck: 0, empty: true };
const panels = { learnedListId: "learned", learnedExpanded: false, onToggleLearned: vi.fn() };

function renderReceipt(receipt: Partial<ChatReceiptData>, showNothingNew = false, usedScope: "principles" | "pages" | null = null) {
  const handlers = { onShowOnMap: vi.fn(), onToggleUsed: vi.fn(), usedListId: "used", usedScope, onSaved: vi.fn(), ...panels, onToggleLearned: vi.fn() };
  render(<ChatReceipt receipt={{ ...empty, ...receipt, empty: false }} showNothingNew={showNothingNew} listId="list" listExpanded={false} {...handlers} />);
  return handlers;
}

it("counts verified figures in the Bot trace without a warning for unresolved figures", () => {
  const message: ChatMessage = {
    id: "answer", role: "assistant", created_at: "", status: "complete", content: "",
    number_checks: [
      { link_index: 0, evidence_id: "source", text: "100%", kind: "data", status: "matched" },
      { link_index: 1, evidence_id: "source", text: "200%", kind: "data", status: "not_found" },
      { link_index: 2, evidence_id: "missing", text: "300%", kind: "data", status: "unlinked" },
    ],
  };
  render(<AnswerTrace figures={1} sources={1} toCheck={2} onOpen={vi.fn()} message={message} />);
  const controls = screen.getAllByRole("button");
  expect(controls).toHaveLength(1);
  expect(controls[0]).toHaveAccessibleName("1 figure checked · 1 source");
});

it("lists what the answer learned, put in World and used in a fixed order, each segment a link", async () => {
  const highlight = new Set(["a", "b"]);
  const learned = { sections: 3, ideas: 1, pages: [] };
  const handlers = renderReceipt({
    names: 3, relationships: 1, mapHighlightIds: highlight, learned,
    usedPages: [{ recordId: "p", title: "Cash before profit", kind: "principle" }, { recordId: "o", title: "Evidence before conviction", kind: "perspective" }],
    saved: [{ kind: "Source", items: [saved("Source", "s")] }],
  });
  const receipt = screen.getByRole("navigation", { name: "What this answer used and saved" });
  expect(receipt).toHaveTextContent("Learned 3 things·3 names added to World·1 relationship updated·1 idea·Used 2 pages·Saved 1 source");
  const user = userEvent.setup();
  await user.click(within(receipt).getByRole("button", { name: /Show 3 new in World/ }));
  await user.click(within(receipt).getByRole("button", { name: "1 relationship updated in World" }));
  expect(handlers.onShowOnMap).toHaveBeenNthCalledWith(2, highlight);
  const used = within(receipt).getByRole("button", { name: "Used 2 pages" });
  expect(used).toHaveAttribute("aria-expanded", "false");
  await user.click(used);
  expect(handlers.onToggleUsed).toHaveBeenCalledWith("pages");
  await user.click(within(receipt).getByRole("button", { name: "Learned 3 things" }));
  await user.click(within(receipt).getByRole("button", { name: "1 idea" }));
  expect(handlers.onToggleLearned).toHaveBeenCalledTimes(2);
});

it("leads with the principles the answer used and opens them with the principles scope", async () => {
  const principle = { recordId: "p", title: "Cash before profit" };
  const handlers = renderReceipt({ usedPrinciples: [principle], usedPages: [{ ...principle, kind: "principle" }], saved: [{ kind: "Source", items: [saved("Source", "s")] }] });
  const receipt = screen.getByRole("navigation", { name: "What this answer used and saved" });
  expect(receipt).toHaveTextContent(/^·Read your principle·Saved 1 source$/);
  await userEvent.setup().click(within(receipt).getByRole("button", { name: "Read your principle" }));
  expect(handlers.onToggleUsed).toHaveBeenCalledWith("principles");
});

it("counts the pages beside the principles once and scopes aria-expanded to the active toggle", () => {
  const principle = { recordId: "p", title: "Cash before profit" };
  renderReceipt({ usedPrinciples: [principle], usedPages: [{ ...principle, kind: "principle" }, { recordId: "o", title: "Evidence before conviction", kind: "perspective" }] }, false, "principles");
  const receipt = screen.getByRole("navigation", { name: "What this answer used and saved" });
  expect(receipt).toHaveTextContent(/^·Read your principle·Used 1 page$/);
  expect(within(receipt).getByRole("button", { name: "Read your principle" })).toHaveAttribute("aria-expanded", "true");
  expect(within(receipt).getByRole("button", { name: "Used 1 page" })).toHaveAttribute("aria-expanded", "false");
});

it("says nothing new was saved only when the turn could save", () => {
  const { rerender } = render(<ChatReceipt receipt={empty} showNothingNew listId="list" listExpanded={false} usedListId="used" usedScope={null} onToggleUsed={vi.fn()} onSaved={vi.fn()} {...panels} />);
  expect(screen.getByRole("navigation", { name: "What this answer used and saved" })).toHaveTextContent("Nothing new saved");
  rerender(<ChatReceipt receipt={empty} showNothingNew={false} listId="list" listExpanded={false} usedListId="used" usedScope={null} onToggleUsed={vi.fn()} onSaved={vi.fn()} {...panels} />);
  expect(screen.queryByRole("navigation")).toBeNull();
});

it("keeps map growth as plain text where no map is available", () => {
  render(<ChatReceipt receipt={{ ...empty, names: 2, empty: false }} showNothingNew={false} listId="list" listExpanded={false} usedListId="used" usedScope={null} onToggleUsed={vi.fn()} onSaved={vi.fn()} {...panels} />);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("navigation")).toHaveTextContent("·2 names added to World");
});

it("explains why the assessment the answer claimed to change wasn't saved, in both languages", async () => {
  // The message as Rust returns it: the commit recorded the update as not saved.
  const message = { id: "answer", role: "assistant", content: "Moved Hanul Precision to Weakening.", created_at: "2026-10-28T00:00:00Z", status: "complete",
    unsaved_theses: [{ assetId: "ast_0123456789abcdef", name: "Hanul Precision", reason: "thesis_after_undo" }] } as unknown as import("../../types").ChatMessage;
  const receipt = chatReceipt(message);
  expect(receipt.empty).toBe(false);
  render(<ChatReceipt receipt={receipt} showNothingNew={false} listId="list" listExpanded={false} usedListId="used" usedScope={null} onToggleUsed={vi.fn()} onSaved={vi.fn()} {...panels} />);
  const line = screen.getByRole("navigation", { name: "What this answer used and saved" });
  expect(line).toHaveTextContent("Hanul Precision: The new assessment wasn't saved because the asset page changed during this reply.");
  expect(within(line).queryByRole("button")).not.toBeInTheDocument();
  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    expect(line).toHaveTextContent("Hanul Precision: 답변 중에 자산 페이지가 변경되어 새 판단을 저장하지 못했습니다.");
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("says a kind the answer asked for was not added when World gained that name first", () => {
  const message = { id: "answer", role: "assistant", content: "Your World now also tracks Process step.", created_at: "2026-10-28T00:00:00Z", status: "complete",
    memory_update: { status: "no_change", commitId: null, changes: [], skippedKinds: [{ name: "ProcessStep", label: "Process step", labelKo: "공정 단계" }] } } as unknown as import("../../types").ChatMessage;
  const receipt = chatReceipt(message);
  expect(receipt.empty).toBe(false);
  render(<ChatReceipt receipt={receipt} showNothingNew listId="list" listExpanded={false} usedListId="used" usedScope={null} onToggleUsed={vi.fn()} onSaved={vi.fn()} {...panels} />);
  expect(screen.getByRole("navigation", { name: "What this answer used and saved" })).toHaveTextContent("Process step: not added to World");
});

it("reports a skipped Journal save beside the completed setup", () => {
  const message = { id: "answer", role: "assistant", content: "Done.", created_at: "2026-11-07T00:00:00Z", status: "complete",
    memory_update: { status: "applied", commitId: "answer", changes: [],
      skippedKinds: [{ name: "journal_save", label: "Journal" }],
      setup: [{ change: "followed", symbol: "STAY" }] } } as unknown as import("../../types").ChatMessage;
  const receipt = chatReceipt(message);
  render(<ChatReceipt receipt={receipt} showNothingNew listId="list" listExpanded={false} usedListId="used" usedScope={null} onToggleUsed={vi.fn()} onSaved={vi.fn()} {...panels} />);
  const line = screen.getByRole("navigation", { name: "What this answer used and saved" });
  expect(line).toHaveTextContent("Following STAY");
  expect(line).toHaveTextContent("Journal entry not saved");
});

it("names saved price reads and lists any the host could not keep", () => {
  const message = { id: "answer", role: "assistant", content: "I saved both prices.", created_at: "2026-11-22T00:00:00Z", status: "complete",
    memory_update: { status: "applied", commitId: "answer",
      changes: [{ kind: "PriceRead", operation: "create", recordId: "ast_0123456789abcdef", title: "Noeul Paper", lesson: "", basis: "", futureUse: "" }],
      discardedMemoryItems: [{ kind: "price_read", title: "Orchard Steel" }],
      setup: [{ change: "followed", symbol: "990184", name: "Noeul Paper" }],
    },
  } satisfies import("../../types").ChatMessage;
  render(<ChatReceipt receipt={chatReceipt(message)} showNothingNew listId="list" listExpanded={false} usedListId="used" usedScope={null} onToggleUsed={vi.fn()} onSaved={vi.fn()} {...panels} message={message} />);
  const receipt = screen.getByRole("navigation", { name: "What this answer used and saved" });
  expect(receipt).toHaveTextContent("Following Noeul Paper");
  expect(receipt).toHaveTextContent("Saved the price read · Noeul Paper");
  expect(within(receipt).getByRole("list", { name: "Not kept" })).toHaveTextContent("Price read · Orchard Steel");
});

it("says what a setup reply now follows, its new focus and what World now also tracks, in the reader's language", async () => {
  // The memory update as Rust commits it for a Bot reply that called loupist_setup.
  const message = { id: "answer", role: "assistant", content: "Done.", created_at: "2026-11-07T00:00:00Z", status: "complete",
    memory_update: { status: "applied", commitId: "answer", changes: [], setup: [
      { change: "followed", symbol: "NVDA", market: "NASDAQ", name: "Nvidia" },
      { change: "followed", symbol: "000660" },
      { change: "unfollowed", symbol: "AAPL", market: "NASDAQ" },
      { change: "focus", focus: "Semiconductor supply chain" },
      { change: "tracks", kinds: [{ name: "ProcessNode", label: "Process node", labelKo: "공정 노드" }, { name: "Fab", label: "Fab" }] },
    ] } } as unknown as import("../../types").ChatMessage;
  const receipt = chatReceipt(message);
  expect(receipt.empty).toBe(false);
  expect(chatReceipt(message, undefined, { saveOff: true }).setup).toEqual([]);
  render(<ChatReceipt receipt={receipt} showNothingNew listId="list" listExpanded={false} usedListId="used" usedScope={null} onToggleUsed={vi.fn()} onSaved={vi.fn()} {...panels} />);
  const line = screen.getByRole("navigation", { name: "What this answer used and saved" });
  expect(line).toHaveTextContent("·Following Nvidia·Following 000660·Stopped following AAPL·Focus updated·The World now also tracks Process node, Fab");
  expect(line).not.toHaveTextContent("Nothing new saved");
  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    expect(line).toHaveTextContent("·Nvidia 관심 자산에 추가·000660 관심 자산에 추가·AAPL 관심 자산에서 제외·리서치 주제 변경·이제 월드가 공정 노드, Fab도 추적합니다");
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("names a moved read after the relationships and opens the asset page at its history", async () => {
  const onOpenThesis = vi.fn();
  const move = { assetId: "ast_0123456789abcdef", name: "Hanul Precision", verdict: "weakening" as const };
  render(<ChatReceipt receipt={{ ...empty, relationships: 1, thesisMoves: [move], empty: false }} showNothingNew={false} listId="list" listExpanded={false}
    usedListId="used" usedScope={null} onToggleUsed={vi.fn()} onSaved={vi.fn()} {...panels} onOpenThesis={onOpenThesis} />);
  const receipt = screen.getByRole("navigation", { name: "What this answer used and saved" });
  expect(receipt).toHaveTextContent("1 relationship updated·Hanul Precision: Weakening");
  await userEvent.setup().click(within(receipt).getByRole("button", { name: "Hanul Precision: Weakening" }));
  expect(onOpenThesis).toHaveBeenCalledWith(move);
});

it("keeps each host outcome in order, including equal titles with different outcomes, in English and Korean", async () => {
  const message: import("../../types").ChatMessage = { id: "answer", role: "assistant", created_at: "", content: "Answer.",
    itemOutcomes: (["applied", "already_known", "moved", "dependent", "refused", "overwritten_since"] as const)
      .map((outcome, ordinal) => ({ itemRef: `ref-${ordinal}`, ordinal, title: "Quarterly review",
        kind: ordinal === 3 ? "lens_application" : "source", outcome, target: "private-target", revision: "internal-revision" })),
  };
  render(<ChatReceipt receipt={chatReceipt(message)} showNothingNew listId="saved" listExpanded={false} usedListId="used"
    onToggleUsed={vi.fn()} onSaved={vi.fn()} message={message} {...panels} />);
  try {
    const rows = screen.getAllByRole("listitem");
    expect(rows.map(row => row.textContent)).toEqual([
      "Source · Quarterly review · Saved", "Source · Quarterly review · Already saved",
      "Source · Quarterly review · Not kept · Changed since this reply",
      "Lens application · Quarterly review · Not kept · A required item was not saved",
      "Source · Quarterly review · Not kept · Save declined", "Source · Quarterly review · Changed after saving",
    ]);
    expect(screen.queryByText("Nothing new saved")).toBeNull();
    await act(async () => { await i18n.changeLanguage("ko"); });
    expect(rows[1]).toHaveTextContent("이미 저장됨");
    expect(rows[2]).toHaveTextContent("답변 이후 변경됨");
    expect(rows[3]).toHaveTextContent("렌즈 적용");
    expect(rows[5]).toHaveTextContent("저장한 뒤 변경됨");
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});
