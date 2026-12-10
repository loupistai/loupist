import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AttentionItem } from "../../contracts/attention";
import type { LoupistBridge } from "../../types";
import { attentionKey, useAttentionState } from "../../app/useAttention";
import { attentionTransport, requestRow } from "../../test/attention";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { openApp } from "../../test/renderApp";
import { AttentionWorklist, NeedsAttention } from "./NeedsAttention";

function Shell({ bridge, navigate }: { bridge: LoupistBridge; navigate: (item: AttentionItem) => void }) {
  const { snapshot, items, error } = useAttentionState(bridge);
  const [open, setOpen] = useState(false);
  return <>
    <NeedsAttention count={snapshot ? items.length : null} incomplete={Boolean(error || snapshot?.unavailableScopes.length)} onOpen={() => setOpen(true)} />
    <AttentionWorklist bridge={bridge} open={open} onOpenChange={setOpen} onNavigate={navigate} />
  </>;
}

function request(owner: string, id: string) {
  return requestRow(owner, "chat-" + owner, "reply-" + owner, {
    requestId: id, state: "waiting", requestedAtMs: 10, question: "Which currency?",
    options: [{ label: "Yen" }, { label: "Won" }],
  });
}
const obs = (id: string, owner = "Asia"): AttentionItem => ({
  kind: "checkDue", loupistId: owner, loupistName: owner, scope: { loupist: owner }, title: "Review margins",
  recordId: id, atMs: 10, dueDate: "2026-10-07",
});

it("opens one worklist row per identity, with the owner's original options available before the stream mounts", async () => {
  const first = request("North", "q1");
  const second = request("South", "q2");
  const { transport, publish } = attentionTransport([first, second]);
  const bridge = { ...transport, chatQuestionAnswer: vi.fn(async () => publish({
    items: [first], resolved: [{ item: { ...second, question: { ...second.question!, state: "answered", answer: { choice: 1 } } }, disposition: "answered", atMs: 12 }],
  })) } as unknown as LoupistBridge;
  render(<Shell bridge={bridge} navigate={vi.fn()} />);
  const entry = await screen.findByRole("button", { name: "Needs you · 2" });
  expect(screen.queryByText("Which currency?")).toBeNull();
  await userEvent.click(entry);
  const dialog = screen.getByRole("dialog", { name: "Needs you" });
  const rows = within(dialog).getAllByRole("listitem");
  expect(rows.map(row => row.dataset.worklistKey)).toEqual([attentionKey(first), attentionKey(second)]);
  expect(within(rows[0]!).getByRole("button", { name: /North.*Which currency/ })).toHaveFocus();
  await userEvent.click(within(rows[1]!).getByRole("button", { name: /South.*Which currency/ }));
  await userEvent.click(await screen.findByRole("button", { name: "Won" }));
  expect(bridge.chatQuestionAnswer).toHaveBeenCalledWith(expect.objectContaining({ request_id: "q2", loupist_id: "South", choice: 1 }));
  await waitFor(() => expect(entry).toHaveAccessibleName("Needs you · 1"));
  await userEvent.click(within(dialog).getByRole("button", { name: "Needs you" }));
  expect(within(dialog).getByRole("button", { name: /North.*Which currency/ })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  expect(entry).toHaveFocus();
});

it("keeps last-known rows unavailable through a failed profile read and enables their precise destinations on recovery", async () => {
  const row = obs("journal-1");
  const { transport, publish } = attentionTransport([row]);
  const navigate = vi.fn();
  render(<Shell bridge={transport as LoupistBridge} navigate={navigate} />);
  const entry = await screen.findByRole("button", { name: "Needs you · 1" });
  await userEvent.click(entry);
  act(() => publish({ unavailableScopes: [{ loupist: "Asia" }] }));
  expect(screen.getByText(/Some requests could not be updated/)).toBeVisible();
  expect(screen.getByRole("button", { name: /Review margins/ })).toBeDisabled();
  expect(entry).toHaveAccessibleName("Needs you · 1 (last known)");
  expect(within(entry).getByText("1+")).toBeVisible();
  expect(entry).not.toHaveTextContent("?");
  act(() => publish({ unavailableScopes: [] }));
  await userEvent.click(screen.getByRole("button", { name: /Review margins/ }));
  expect(navigate).toHaveBeenCalledWith(row);
});

it("keeps a rejected dismissal visible and refreshes the displayed occurrence", async () => {
  const row = obs("journal-2");
  const { transport } = attentionTransport([row]);
  const bridge = { ...transport, attentionList: vi.fn(transport.attentionList), attentionItemDismiss: vi.fn().mockRejectedValue(new Error("changed")) } as unknown as LoupistBridge;
  render(<Shell bridge={bridge} navigate={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Needs you · 1" }));
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("This request has changed");
  expect(bridge.attentionItemDismiss).toHaveBeenCalledWith(expect.objectContaining({
    loupist_id: "Asia", record_id: "journal-2", due_date: row.dueDate, snapshot_epoch: "test-host", snapshot_revision: 1,
  }));
  expect(bridge.attentionList).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: /Review margins/ })).toBeEnabled();
});

it("updates an open Journal row when the host crosses midnight without adding another occurrence", async () => {
  const row = { ...obs("journal-midnight"), daysUntilDue: 0 };
  const { transport, publish } = attentionTransport([row]);
  render(<Shell bridge={transport as LoupistBridge} navigate={vi.fn()} />);
  const entry = await screen.findByRole("button", { name: "Needs you · 1" });
  await userEvent.click(entry);
  const button = screen.getByRole("button", { name: /To check by/ });
  act(() => publish({ items: [{ ...row, daysUntilDue: -1 }] }));
  expect(button).toHaveTextContent(/Overdue since/);
  expect(button).toHaveFocus();
  expect(entry).toHaveAccessibleName("Needs you · 1");
});

it("offers one recovery action for a stalled account and no dismiss", async () => {
  const navigate = vi.fn();
  const reconnect = {
    kind: "accountAttention" as const, scope: "global" as const, loupistId: "", loupistName: "", recordId: "openai:needs_reconnect",
    title: "ChatGPT", atMs: 10, providerId: "openai", accountIssue: "needs_reconnect" as const,
  };
  const limited = { ...reconnect, recordId: "xai:plan_limit", title: "xAI", providerId: "xai", accountIssue: "plan_limit" as const };
  const { transport } = attentionTransport([reconnect, limited]);
  render(<Shell bridge={transport as LoupistBridge} navigate={navigate} />);
  await userEvent.click(await screen.findByRole("button", { name: "Needs you · 2" }));
  const dialog = screen.getByRole("dialog", { name: "Needs you" });
  expect(within(dialog).queryByRole("button", { name: "Dismiss" })).toBeNull();
  const named = (label: string) => (accessibleName: string) => accessibleName === label;
  expect(within(dialog).getByRole("button", { name: named("Reconnect xAI") })).toBeVisible();
  await userEvent.click(within(dialog).getByRole("button", { name: named("Reconnect ChatGPT") }));
  expect(navigate).toHaveBeenCalledWith(reconnect);
});

it.each(["needs_reconnect", "plan_limit", "out_of_credit"] as const)("opens the affected account directly for a single %s row", async accountIssue => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const { transport } = attentionTransport([{ kind: "accountAttention", scope: "global", loupistId: "", loupistName: "",
    providerId: "xai", recordId: "xai", title: "xAI", atMs: 1, accountIssue }]);
  Object.assign(bridge, transport);
  bridge.setProviderStatus("xai", { credential_kind: "api_key", state: "needs_reconnect" });
  await openApp(bridge);
  await userEvent.click(await screen.findByRole("button", { name: "Needs you · 1" }));
  const worklist = await screen.findByRole("dialog", { name: "Needs you" });
  await userEvent.click(within(worklist).getByRole("button", { name: "Reconnect xAI" }));
  expect(await screen.findByRole("dialog", { name: /xAI/ })).toBeVisible();
});

it("gives quiet and loud watches their actual actions", async () => {
  const { transport } = attentionTransport([
    { ...obs("quiet"), kind: "watchQuiet" }, { ...obs("loud"), kind: "watchLoud" },
  ]);
  render(<Shell bridge={transport as LoupistBridge} navigate={vi.fn()} />);
  await userEvent.click(await screen.findByRole("button", { name: "Needs you · 2" }));
  expect(screen.getByRole("button", { name: "Pause" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Deliver quietly" })).toBeVisible();
});

it("shows the last-known count with a plus and keeps the question mark out of the badge", () => {
  render(<NeedsAttention count={3} incomplete onOpen={vi.fn()} />);
  const entry = screen.getByRole("button", { name: "Needs you · 3 (last known)" });
  expect(within(entry).getByText("3+")).toBeVisible();
  expect(entry).not.toHaveTextContent("?");
});

it("keeps the count accessible in compact mode and offers an empty worklist", async () => {
  const spy = vi.fn();
  render(<NeedsAttention compact count={0} onOpen={spy} />);
  await userEvent.click(screen.getByRole("button", { name: "Needs you · 0" }));
  expect(spy).toHaveBeenCalledOnce();
});
