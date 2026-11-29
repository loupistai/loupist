import { render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import type { ChatThread } from "../../types";
import userEvent from "@testing-library/user-event";
import { SidebarProvider } from "@/components/ui/sidebar";
import type { AttentionItem } from "../../contracts/attention";
import { NeedsAttention } from "./NeedsAttention";

const item = (extra: Partial<AttentionItem>): AttentionItem => ({ kind: "unreadResults", loupistId: "g1", loupistName: "Quality Compounder", title: "", atMs: 1, ...extra });

it("lists what waits across Loupists, names each row, and opens the item", async () => {
  const onOpen = vi.fn();
  const items = [
    item({ kind: "approval", chatId: "chat-1", title: "Filings · read_filing" }),
    item({ kind: "briefingConflict", loupistId: "g2", loupistName: "Semiconductors", count: 2 }),
    item({ kind: "unreadResults", loupistId: "g3", loupistName: "Dividend income", count: 2 }),
    item({ kind: "checkDue", recordId: "j1", title: "Inventory days below 50", dueDate: "2000-01-03" }),
    item({ kind: "checkDue", recordId: "j2", title: "Margin above 30%", dueDate: "2000-01-04" }),
    item({ kind: "checkDue", recordId: "j3", title: "Capex flat", dueDate: "2000-01-05" }),
  ];
  render(<SidebarProvider><NeedsAttention items={items} onOpen={onOpen} /></SidebarProvider>);
  expect(screen.getByText("Needs you")).toBeVisible();
  const rows = screen.getAllByRole("button");
  expect(rows).toHaveLength(5);
  // Each row names its subject: the Loupist and the connection or scheduled result, or the check's claim.
  expect(rows[0]).toHaveTextContent("Quality Compounder wants your OK to use Filings");
  expect(rows[0]).not.toHaveTextContent("read_filing");
  expect(rows[1]).toHaveTextContent("Sources disagree in a scheduled result from Semiconductors");
  expect(rows[2]).toHaveTextContent("2 unread scheduled results from Dividend income");
  expect(rows[3]).toHaveTextContent(/^Quality Compounder · Overdue since .*: Inventory days below 50$/);
  expect(screen.getByText("1 more")).toBeVisible();
  await userEvent.click(rows[0]!);
  expect(onOpen).toHaveBeenCalledWith(items[0]);
});

it("lists an answer that asked a question as waiting on the user, named by its chat, and opens that chat", async () => {
  const onOpen = vi.fn();
  const items = [
    item({ kind: "question", chatId: "chat-7", title: "Hanul Precision margin" }),
    item({ kind: "question", loupistId: "g2", loupistName: "Semiconductors", chatId: "chat-8", title: "" }),
  ];
  render(<SidebarProvider><NeedsAttention items={items} onOpen={onOpen} /></SidebarProvider>);
  const rows = screen.getAllByRole("button");
  expect(rows[0]).toHaveTextContent("Quality Compounder has a question for you in “Hanul Precision margin”");
  // The same amber "waiting on you" dot as an approval.
  expect(rows[0]).toHaveAttribute("data-kind", "question");
  expect(rows[1]).toHaveTextContent("Semiconductors has a question for you");
  await userEvent.click(rows[0]!);
  expect(onOpen).toHaveBeenCalledWith(items[0]);
});

it("renders nothing when nothing waits", () => {
  const { container } = render(<SidebarProvider><NeedsAttention items={[]} onOpen={vi.fn()} /></SidebarProvider>);
  expect(container.querySelector(".needs-attention")).toBeNull();
});

it("localizes a briefing question by its Loupist and scheduled chat and preserves a custom title", async () => {
  const question = item({ kind: "question", chatId: "run", title: "Briefings" });
  const thread = (owner: string, kind: string): ChatThread => ({
    id: "run", loupist_id: owner, title: "Briefings", updated_at: "", use_memory: false, update_memory: false,
    messages: [{ id: "request", role: "user", content: "", created_at: "", scheduled: { task_id: "task", run_id: "run", task_title: "Briefings", task_kind: kind } }],
  });
  await i18n.changeLanguage("ko");
  const view = render(<SidebarProvider><NeedsAttention items={[question, { ...question, loupistId: "g2" }]}
    threads={{ g1: [thread("g1", "briefing")], g2: [thread("g2", "custom")] }} onOpen={vi.fn()} /></SidebarProvider>);
  try {
    const rows = screen.getAllByRole("button");
    expect(rows[0]).toHaveTextContent("브리핑");
    expect(rows[1]).toHaveTextContent("Briefings");
  } finally {
    view.unmount();
    await i18n.changeLanguage("en");
  }
});

it.each([
  ["en", "Allow Loupist to use your saved keys (5)"],
  ["ko", "저장된 키(5개)를 Loupist가 사용하도록 허용"],
])("shows one global saved-key action and removes it when cleared in %s", async (language, text) => {
  await i18n.changeLanguage(language);
  try {
    const row = item({ kind: "savedKeyPermission", loupistId: "", loupistName: "", count: 5 });
    const onOpen = vi.fn();
    const content = (items: AttentionItem[]) => <SidebarProvider><NeedsAttention items={items} onOpen={onOpen} /></SidebarProvider>;
    const view = render(content([row]));
    const action = screen.getByRole("button", { name: text });
    await userEvent.setup().click(action);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(row);
    view.rerender(content([]));
    expect(screen.queryByRole("button", { name: text })).toBeNull();
  } finally {
    await i18n.changeLanguage("en");
  }
});

it("omits 'from {{loupist}}' on unread results when there is only one Loupist", async () => {
  const unread = item({ kind: "unreadResults", loupistId: "g1", loupistName: "workspace", count: 2 });
  const { rerender } = render(<SidebarProvider><NeedsAttention items={[unread]} loupistCount={1} onOpen={vi.fn()} /></SidebarProvider>);
  expect(screen.getByRole("button")).toHaveTextContent("2 unread scheduled results");
  expect(screen.getByRole("button")).not.toHaveTextContent("workspace");
  rerender(<SidebarProvider><NeedsAttention items={[unread]} loupistCount={2} onOpen={vi.fn()} /></SidebarProvider>);
  expect(screen.getByRole("button")).toHaveTextContent("2 unread scheduled results from workspace");
});
