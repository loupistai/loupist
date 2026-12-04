import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { attentionKey } from "../../app/useAttention";
import type { AttentionItem } from "../../contracts/attention";
import { attentionTransport, requestRow } from "../../test/attention";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { ChatApproval } from "../../contracts/chat";
import { ExtensionAvailabilityProvider } from "../../app/extensionAvailability";
import type { ReactNode } from "react";
import { ApprovalCards } from "./ApprovalCard";

const Enabled = ({ children }: { children: ReactNode }) =>
  <ExtensionAvailabilityProvider value={{ userSkills: false, customConnections: true }}>{children}</ExtensionAvailabilityProvider>;

const requestedAtMs = Date.now() - 12_000;
const waiting = (connectionId: string, extra: Partial<ChatApproval> = {}): ChatApproval => ({
  requestId: "req-1", connectionId, connectionName: "Company research", toolName: "read_filings",
  target: "Hanul Precision · 2026 Q3", state: "waiting", requestedAtMs, ...extra,
});

it("asks for one read-only tool and sends the user's choice to the host", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const host = attentionTransport([requestRow("loupist-one", "chat", "answer", waiting("c1"))]);
  Object.assign(bridge, host.transport);
  const decide = vi.spyOn(bridge, "chatApprovalDecide").mockResolvedValue();
  const { rerender } = render(<ApprovalCards approvals={[waiting("c1")]} refusals={[]} bridge={bridge} loupistId="loupist-one" />, { wrapper: Enabled });
  const card = await screen.findByRole("region", { name: "Approval for Read filings" });
  expect(within(card).getByText("Company research wants to use “Read filings” for Hanul Precision · 2026 Q3.")).toBeVisible();
  expect(within(card).getByText(/^waiting 0:1\d$/)).toBeVisible();
  expect(within(card).getByText("This connection receives the request. The tool can only read data.")).toBeVisible();
  await user.click(within(card).getByRole("button", { name: "Allow once" }));
  expect(decide).toHaveBeenCalledWith(expect.objectContaining({ loupist_id: "loupist-one", request_id: "req-1", decision: "once" }));

  const terminal = requestRow("loupist-one", "chat", "answer", waiting("c1", { state: "allowed_once" }));
  act(() => host.publish({items: [], resolved: [{ item: terminal, atMs: 100, disposition: "answered" }]}));
  rerender(<ApprovalCards approvals={[waiting("c1", { state: "allowed_once" })]} refusals={[]} bridge={bridge} loupistId="loupist-one" />);
  expect(screen.queryByRole("region", { name: "Approval for Read filings" })).not.toBeInTheDocument();
  expect(screen.getByText(/^Allowed once · Read filings/)).toBeVisible();
  // The buttons went with the card; the line that replaced it holds focus instead of the page.
  expect(screen.getByText(/^Allowed once · Read filings/)).toHaveFocus();
  act(() => host.publish({items: [], resolved: []}));
  rerender(<ApprovalCards approvals={[waiting("c1", { state: "declined" })]} refusals={[]} bridge={bridge} loupistId="loupist-one" />);
  expect(screen.getByText("Skipped · Read filings · the Loupist continued without it")).toBeVisible();
});

it("says when a card is no longer waiting", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  bridge.attentionItems = [requestRow("loupist-one", "chat", "answer", waiting("c1"))];
  vi.spyOn(bridge, "chatApprovalDecide").mockRejectedValue(new Error("This approval is no longer waiting"));
  render(<ApprovalCards approvals={[waiting("c1")]} refusals={[]} bridge={bridge} loupistId="loupist-one" />, { wrapper: Enabled });
  await user.click(await screen.findByRole("button", { name: "Always allow" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("This approval is no longer waiting.");
});

it("opens the connection's settings to change an Always or review a refused tool", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  await bridge.customConnectionAddUrl({ url: "https://other.example", name: "Other connection" });
  const target = await bridge.customConnectionAddUrl({ url: "https://research.example", name: "Company research" });
  const list = vi.spyOn(bridge, "customConnectionList");
  render(<ApprovalCards approvals={[waiting(target.id, { state: "always_allowed" })]}
    refusals={[{ connection_id: target.id, connection_name: target.name, tool_name: "read_filings", reason: "blocked_unattended" }]} bridge={bridge} loupistId="loupist-one" />, { wrapper: Enabled });
  expect(screen.getByText(/Always allowed · Read filings \(Company research\)/)).toBeVisible();
  expect(screen.getByText("Company research did not run “Read filings”.")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Change in Settings" }));
  const sheet = await screen.findByRole("dialog", { name: "Company research" });
  expect(within(sheet).getByRole("heading", { name: "Company research" })).toBeVisible();
  expect(list).toHaveBeenCalledWith({ loupist_id: "loupist-one" });
});

it("preserves recorded decisions and their origin without reopening a dormant connection", () => {
  const bridge = new MockLoupistBridge();
  const list = vi.spyOn(bridge, "customConnectionList");
  render(<ApprovalCards approvals={[
    waiting("c1"),
    waiting("c1", { requestId: "req-2", state: "always_allowed" }),
    waiting("c1", { requestId: "req-3", state: "allowed_once" }),
  ]} refusals={[{ connection_id: "c1", connection_name: "Company research", tool_name: "read_filings", reason: "blocked_unattended" }]} bridge={bridge} loupistId="loupist-one" />);
  expect(screen.getByText("Always allowed · Read filings (Company research)")).toBeVisible();
  expect(screen.getByText("Allowed once · Read filings · Company research")).toBeVisible();
  expect(screen.queryByRole("region", { name: "Approval for Read filings" })).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
  expect(list).not.toHaveBeenCalled();
});

it("settles the retained permission review independently of an identically named live read", async () => {
  const owner = "loupist-one";
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const approval = waiting("same-service");
  const live = requestRow(owner, "current-chat", "current-answer", approval);
  const refusal = { connection_id: approval.connectionId, connection_name: approval.connectionName,
    tool_name: approval.toolName, reason: "needs_approval" as const };
  const review: AttentionItem = { kind: "approval", scope: { loupist: owner }, loupistId: owner, loupistName: "Desk",
    recordId: "old-record", chatId: "past-chat", messageId: "past-answer", connectionId: approval.connectionId,
    toolName: approval.toolName, title: approval.toolName, atMs: 1 };
  const host = attentionTransport([live, review]);
  Object.assign(bridge, host.transport);
  render(<><ApprovalCards approvals={[]} refusals={[refusal]} bridge={bridge} messageId="past-answer" loupistId={owner} />
    <ApprovalCards approvals={[approval]} refusals={[]} bridge={bridge} messageId="current-answer" loupistId={owner} /></>);
  const settings = await screen.findByRole("button", {name: "Review"});
  expect(settings.closest("[data-attention-key]")).toHaveAttribute("data-attention-key", attentionKey(review));
  expect(screen.getByRole("button", {name: "Allow once"}).closest("[data-attention-key]")).toHaveAttribute("data-attention-key", attentionKey(live));
  act(() => host.publish({items: [live], resolved: [{item: review, disposition: "settled", atMs: 32}]}));
  expect(screen.queryByRole("button", {name: "Review"})).toBeNull();
  expect(document.querySelector('.approval-line[data-state="recorded"] time')).toHaveAttribute("datetime", new Date(32).toISOString());
  expect(screen.getByRole("button", {name: "Allow once"})).toBeEnabled();
});
