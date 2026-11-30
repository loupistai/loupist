import { act, render, screen, waitFor } from "@testing-library/react";
import i18n from "@/i18n";
import type { ChatThread, LoupistBridge } from "../../types";
import userEvent from "@testing-library/user-event";
import { SidebarProvider } from "@/components/ui/sidebar";
import type { AttentionItem } from "../../contracts/attention";
import { dismissAttentionItem, NeedsAttention, settleAttention } from "./NeedsAttention";

afterEach(() => { window.localStorage.clear(); });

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

it("renders distinct question text for multiple ask items on one Loupist without key collisions", () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const items = [
      item({ kind: "ask", loupistId: "crypto", loupistName: "Crypto Loupist", chatId: "home-crypto", recordId: "ask-1", title: "Which exchange price should I follow?" }),
      item({ kind: "ask", loupistId: "crypto", loupistName: "Crypto Loupist", chatId: "home-crypto", recordId: "ask-2", title: "Alert on 5% weekend moves?" }),
    ];
    const { rerender } = render(<SidebarProvider><NeedsAttention items={items} loupistCount={2} onOpen={vi.fn()} /></SidebarProvider>);
    const rows = screen.getAllByRole("button");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Which exchange price should I follow?");
    expect(rows[0]).toHaveTextContent("Crypto Loupist · Question");
    expect(rows[1]).toHaveTextContent("Alert on 5% weekend moves?");
    expect(rows[1]).toHaveTextContent("Crypto Loupist · Question");
    expect(errorSpy).not.toHaveBeenCalled();

    rerender(<SidebarProvider><NeedsAttention items={items} loupistCount={1} onOpen={vi.fn()} /></SidebarProvider>);
    expect(screen.getAllByRole("button")[0]).not.toHaveTextContent("Crypto Loupist");
  } finally {
    errorSpy.mockRestore();
  }
});

it("localizes bundled offer preset slugs in English and Korean", async () => {
  const offer = item({ kind: "offer", recordId: "offer-1", chatId: "home-g1", title: "NVIDIA · filings-and-results" });
  const { unmount } = render(<SidebarProvider><NeedsAttention items={[offer]} onOpen={vi.fn()} /></SidebarProvider>);
  try {
    expect(screen.getByRole("button")).toHaveTextContent("Turn on NVIDIA · Watch for filings and results?");
    await act(async () => { await i18n.changeLanguage("ko"); });
    expect(screen.getByRole("button")).toHaveTextContent("NVIDIA · 공시와 실적 지켜보기 켜기");
  } finally {
    unmount();
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("shows dismiss only for non-blocking items, persists dismissal across remount, reopens on newer atMs, and moves focus", async () => {
  const user = userEvent.setup();
  const blocking = item({ kind: "approval", chatId: "chat-1", title: "Filings · read_filing", atMs: 100 });
  const ask1 = item({ kind: "ask", chatId: "home-g1", recordId: "ask-1", title: "First question?", atMs: 100 });
  const ask2 = item({ kind: "ask", chatId: "home-g1", recordId: "ask-2", title: "Second question?", atMs: 100 });
  const unread = item({ kind: "unreadResults", loupistId: "g2", loupistName: "Semiconductors", count: 1, atMs: 100 });

  const view = render(
    <SidebarProvider>
      <NeedsAttention items={[blocking, ask1, ask2, unread]} onOpen={vi.fn()} onDismiss={settleAttention} />
    </SidebarProvider>,
  );

  // Blocking approval has no dismiss button; the three dismissible items do.
  expect(screen.queryByRole("button", { name: /Dismiss Quality Compounder wants your OK/ })).toBeNull();
  const dismissAsk1 = screen.getByRole("button", { name: /Dismiss .*First question\?/ });
  dismissAsk1.focus();
  await user.click(dismissAsk1);

  expect(screen.queryByText("First question?")).toBeNull();
  const secondRow = screen.getByRole("button", { name: /^Second question\?/ });
  await waitFor(() => expect(secondRow).toHaveFocus());

  // Remounting simulates a restart: ask1 stays hidden via localStorage watermark.
  view.unmount();
  const remounted = render(
    <SidebarProvider>
      <NeedsAttention items={[ask1, unread]} onOpen={vi.fn()} onDismiss={settleAttention} />
    </SidebarProvider>,
  );
  expect(screen.queryByText("First question?")).toBeNull();
  expect(screen.getByText(/unread scheduled result/)).toBeVisible();

  // Dismissing unread hides it for atMs=100, then a newer incident (higher atMs) brings it back.
  await user.click(screen.getByRole("button", { name: /Dismiss .*unread scheduled result/ }));
  expect(screen.queryByText(/unread scheduled result/)).toBeNull();

  remounted.rerender(
    <SidebarProvider>
      <NeedsAttention items={[{ ...unread, atMs: Date.now() + 60_000 }]} onOpen={vi.fn()} onDismiss={settleAttention} />
    </SidebarProvider>,
  );
  expect(screen.getByText(/unread scheduled result/)).toBeVisible();
});

it("syncs durable host RPCs when dismissing offers and proposals", () => {
  const bridge = {
    botOfferDismiss: vi.fn(async () => undefined),
    scheduledProposalSetDeclined: vi.fn(async () => undefined),
  } as unknown as Pick<LoupistBridge, "botOfferDismiss" | "scheduledProposalSetDeclined">;

  dismissAttentionItem(bridge, item({ kind: "offer", loupistId: "g1", recordId: "offer-9", title: "NVIDIA · price-move", atMs: 10 }));
  expect(bridge.botOfferDismiss).toHaveBeenCalledWith({ loupistId: "g1", offerId: "offer-9" });

  dismissAttentionItem(bridge, item({ kind: "proposal", loupistId: "g1", recordId: "task-4", title: "Weekly check", atMs: 10 }));
  expect(bridge.scheduledProposalSetDeclined).toHaveBeenCalledWith(expect.objectContaining({
    loupist_id: "g1",
    task_id: "task-4",
    declined: true,
  }));
});

it("keeps a dismissed journal check hidden when the host restamps its time", async () => {
  const row = item({ kind: "checkDue", recordId: "journal", title: "Review margins", dueDate: "2026-12-01", atMs: Date.now() + 86_400_000 });
  const list = (next: AttentionItem) => <SidebarProvider><NeedsAttention items={[next]} onOpen={vi.fn()} onDismiss={settleAttention} /></SidebarProvider>;
  const view = render(list(row));
  await userEvent.click(screen.getByRole("button", { name: /Dismiss/ }));
  expect(screen.queryByText(/Review margins/)).toBeNull();
  view.rerender(list({ ...row, atMs: row.atMs + 60_000 }));
  expect(screen.queryByText(/Review margins/)).toBeNull();
});

it("keeps an incident that arrived after the dismissed snapshot", async () => {
  const row = item({ kind: "unreadResults", atMs: Date.now() - 50_000, count: 1 });
  const list = (next: AttentionItem) => <SidebarProvider><NeedsAttention items={[next]} onOpen={vi.fn()} onDismiss={settleAttention} /></SidebarProvider>;
  const view = render(list(row));
  await userEvent.click(screen.getByRole("button", { name: /Dismiss/ }));
  view.rerender(list({ ...row, count: 2, atMs: row.atMs + 10_000 }));
  expect(screen.getByText(/2 unread scheduled results/)).toBeVisible();
});
