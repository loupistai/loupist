import { useState } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ChatMessage } from "../../types";
import { ChatSetAsideProvider } from "../../chat/chatSetAside";
import { renderWithOpen } from "../../test/open";
import { MessageMemoryRow } from "./MessageMemoryRow";

const answer = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "answer-1", role: "assistant", status: "complete", created_at: "2026-10-28T00:00:00Z",
  content: "Margins fell while cash conversion held, so I checked [Check cash flow before profit](lens:principle-cash) first.",
  lens_receipts: [{ recordId: "principle-cash", revisionId: "rev", kind: "principle", title: "Check cash flow before profit", delivery: "context", revisionDigest: "digest" }],
  memory_update: { status: "no_change", commitId: null, changes: [] }, ...overrides,
});

function Harness({ messages, toggle }: { messages: ChatMessage[]; toggle: (recordId: string, value: boolean) => Promise<void> }) {
  const [ids, setIds] = useState<ReadonlySet<string>>(new Set());
  const firstDeclinedMessageId = messages.find(message => message.tool_refusals?.some(refusal => refusal.reason === "sensitive_memory"))?.id;
  const value = { ids, firstDeclinedMessageId, toggle: async (recordId: string, setAside: boolean) => {
    await toggle(recordId, setAside);
    setIds(current => { const next = new Set(current); if (setAside) next.add(recordId); else next.delete(recordId); return next; });
  } };
  return <ChatSetAsideProvider value={value}>
    {messages.map(message => <MessageMemoryRow key={message.id} loupistId="loupist-quality" chatId="chat-a" message={message} />)}
  </ChatSetAsideProvider>;
}

it("lists a used principle in one row, keeps its title when set aside, and restores it on Undo", async () => {
  const user = userEvent.setup();
  const toggle = vi.fn(async () => {});
  render(<Harness messages={[answer()]} toggle={toggle} />);
  expect(screen.getByTestId("memory-row")).toHaveAttribute("data-expanded", "false");
  await user.click(screen.getByRole("button", { name: "Read your principle" }));
  expect(screen.getByTestId("memory-row")).toHaveAttribute("data-expanded", "true");
  const panel = screen.getByText("Check cash flow before profit").closest("li")!;
  expect(within(panel).getByText("Principle")).toBeVisible();
  await user.click(within(panel).getByRole("button", { name: "Options for Check cash flow before profit" }));
  await user.click(await screen.findByRole("menuitem", { name: "Not this time" }));
  expect(toggle).toHaveBeenCalledWith("principle-cash", true);
  expect(within(panel).getByText("Check cash flow before profit")).toBeVisible();
  expect(within(panel).getByRole("status")).toHaveTextContent("Set aside for this chat");
  await user.click(within(panel).getByRole("button", { name: "Undo" }));
  expect(toggle).toHaveBeenLastCalledWith("principle-cash", false);
  expect(within(panel).getByRole("button", { name: "Options for Check cash flow before profit" })).toBeVisible();
});

it("opens a used item beside chat on row click and opens full Lens editor from Edit", async () => {
  const user = userEvent.setup();
  const { open } = renderWithOpen(
    <MessageMemoryRow
      loupistId="loupist-quality"
      message={answer({
        lens_receipts: [
          { recordId: "principle-cash", revisionId: "rev", kind: "principle", title: "Check cash flow before profit", delivery: "context", revisionDigest: "digest" },
          { recordId: "subject-nvda", revisionId: "rev", kind: "subject", title: "NVIDIA Corporation", delivery: "exact_read", revisionDigest: "digest" },
        ],
      })}
    />,
  );
  const principleToggle = screen.getByRole("button", { name: "Read your principle" });
  const pagesToggle = screen.getByRole("button", { name: "Used 1 page" });

  await user.click(principleToggle);
  expect(principleToggle).toHaveAttribute("aria-expanded", "true");
  expect(pagesToggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("NVIDIA Corporation")).toBeNull();
  await user.click(screen.getByRole("button", { name: /^Check cash flow before profit/ }));
  expect(open).toHaveBeenLastCalledWith({ kind: "lens", recordId: "principle-cash" });

  await user.click(pagesToggle);
  expect(principleToggle).toHaveAttribute("aria-expanded", "false");
  expect(pagesToggle).toHaveAttribute("aria-expanded", "true");
  expect(screen.queryByText("Check cash flow before profit")).toBeNull();
  await user.click(screen.getByRole("button", { name: /^NVIDIA Corporation/ }));
  expect(open).toHaveBeenLastCalledWith({ kind: "lens", recordId: "subject-nvda" });

  await user.click(screen.getByRole("button", { name: "Options for NVIDIA Corporation" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  expect(open).toHaveBeenLastCalledWith({ kind: "page", location: { loupistId: "loupist-quality", surface: "lens", recordId: "subject-nvda" } });
});

it("says once per chat that a secret was not saved to memory", () => {
  const refusal = { connection_id: "memory", connection_name: "Memory", tool_name: "note_save", reason: "sensitive_memory" as const };
  render(<Harness toggle={vi.fn()} messages={[
    answer({ id: "first", content: "Noted.", tool_refusals: [refusal] }),
    answer({ id: "second", content: "Still noted.", tool_refusals: [refusal] }),
  ]} />);
  expect(screen.getAllByRole("note")).toHaveLength(1);
  expect(screen.getByRole("note")).toHaveTextContent(/Skipped saving one item/);
});

it("labels a deleted receipt target without offering options", async () => {
  const { MockLoupistBridge } = await import("../../bridge/mockBridge");
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  vi.spyOn(bridge, "knowledgeCatalog").mockResolvedValue({ loupistId: "loupist-quality", lenses: [], sources: [], worlds: [] });
  render(<MessageMemoryRow bridge={bridge} loupistId="loupist-quality" message={answer({ lens_receipts: [{ recordId: "deleted-method", revisionId: "rev", kind: "method", title: "Deleted method", delivery: "exact_read", revisionDigest: "digest" }] })} />);
  await userEvent.click(screen.getByRole("button", { name: "Used 1 page" }));
  expect(await screen.findByText(/Removed/)).toBeVisible();
  expect(screen.getByText("Deleted method").tagName).toBe("S");
  expect(screen.queryByRole("button", { name: /Options for/ })).toBeNull();
});

it("keeps the title and offers Undo when archiving a method from the used list", async () => {
  const { MockLoupistBridge } = await import("../../bridge/mockBridge");
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  vi.spyOn(bridge, "knowledgeCatalog").mockResolvedValue({ loupistId: "loupist-quality", lenses: [{ recordId: "method-1", archived: false } as never], sources: [], worlds: [] });
  const archive = vi.spyOn(bridge, "knowledgeLensArchive").mockResolvedValue(undefined as never);
  const user = userEvent.setup();
  render(<MessageMemoryRow bridge={bridge} loupistId="loupist-quality" message={answer({ lens_receipts: [{ recordId: "method-1", revisionId: "rev", kind: "method", title: "Test capacity costs", delivery: "exact_read", revisionDigest: "digest" }] })} />);
  await user.click(screen.getByRole("button", { name: "Used 1 page" }));
  await user.click(await screen.findByRole("button", { name: "Options for Test capacity costs" }));
  await user.click(await screen.findByRole("menuitem", { name: "Archive" }));
  expect(archive).toHaveBeenCalledWith({ loupistId: "loupist-quality", recordId: "method-1", archived: true });
  expect(screen.getByText("Test capacity costs")).toBeVisible();
  expect(await screen.findByRole("status")).toHaveTextContent("Archived");
  await user.click(screen.getByRole("button", { name: "Undo" }));
  expect(archive).toHaveBeenLastCalledWith({ loupistId: "loupist-quality", recordId: "method-1", archived: false });
  expect(await screen.findByRole("button", { name: "Options for Test capacity costs" })).toBeVisible();
});

it("filters pre-archived items from the used list and shows a calm status when none remain", async () => {
  const { MockLoupistBridge } = await import("../../bridge/mockBridge");
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  vi.spyOn(bridge, "knowledgeCatalog").mockResolvedValue({
    loupistId: "loupist-quality",
    lenses: [{ recordId: "archived-method", archived: true } as never],
    sources: [],
    worlds: [],
  });
  render(<MessageMemoryRow bridge={bridge} loupistId="loupist-quality" message={answer({
    lens_receipts: [{ recordId: "archived-method", revisionId: "rev", kind: "method", title: "Old method", delivery: "exact_read", revisionDigest: "digest" }],
  })} />);
  await userEvent.click(screen.getByRole("button", { name: "Used 1 page" }));
  expect(await screen.findByRole("status")).toHaveTextContent("All referenced items have been archived.");
  expect(screen.queryByText("Old method")).toBeNull();
});
