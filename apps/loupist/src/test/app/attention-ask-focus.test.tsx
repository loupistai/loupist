import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { App } from "../../App";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { ensureHomeThread } from "../../bridge/mock/loupistChat";
import type { MockBridgeState } from "../../bridge/mock/state";
import { workspaceOverlayMedia } from "../../components/workspace/useWorkspacePanelResize";
import type { ChatMessage } from "../../types";

it.each([false, true])("focuses the exact worklist ask outside a workspace cover (overlay=%s)", async (overlay) => {
  const original = window.matchMedia;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query === workspaceOverlayMedia && overlay,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  });
  try {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const loupistId = "loupist-quality";
    const title = "Which currency?";
    const home = ensureHomeThread((bridge as unknown as { state: MockBridgeState }).state, loupistId);
    const asked: ChatMessage = {
      id: "m", role: "assistant", status: "complete", host_composed: true,
      created_at: new Date().toISOString(), content: title,
      ask: { id: "zz", question: title, options: [{ label: "Yen" }], recommended: 0, createdAtMs: 1, expiresAtMs: Date.now() + 86_400_000 },
    };
    home.messages.push(
      { id: "u", role: "user", content: "Prepare the report", created_at: new Date().toISOString() },
      asked,
    );
    render(<App bridge={bridge} />);
    await waitFor(() => expect(document.querySelector('[data-ask="zz"] button')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-workspace-split="side"]')!);
    await waitFor(() => expect(document.querySelector("#workspace-panel")).toBeTruthy());
    if (overlay) expect(document.querySelector<HTMLElement>(".app-stage-main")!.inert).toBe(true);
    expect(document.querySelector(".bot-needs-you")).toBeNull();
    fireEvent.click(document.querySelector("[data-attention-entry]")!);
    const row = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>('.needs-attention-row[data-kind="ask"]');
      expect(button).toBeTruthy();
      return button!;
    });
    fireEvent.click(row);
    await waitFor(() => expect(document.querySelector('[data-ask="zz"]')).toHaveAttribute("data-target-turn", "true"));
    expect(document.querySelector<HTMLElement>(".app-stage-main")!.inert).toBeFalsy();
    expect(document.querySelector('[data-ask="zz"] button')).toHaveFocus();
  } finally {
    Object.defineProperty(window, "matchMedia", { configurable: true, value: original });
  }
});

it("opens the same waiting identity from the keyboard palette without adding a list above the composer", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  bridge.attentionItems = [{ kind: "checkDue", loupistId: "loupist-quality", loupistName: "Quality Compounder",
    recordId: "check-palette", title: "Recheck cash flow", atMs: 1, dueDate: "2026-10-07" }];
  render(<App bridge={bridge} />);
  await screen.findByRole("button", { name: "Needs you · 1" });
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  fireEvent.click(await screen.findByRole("option", { name: "Needs you · 1" }));
  expect(await screen.findByRole("dialog", { name: "Needs you" })).toBeVisible();
  expect(screen.getByRole("button", { name: /Recheck cash flow/ })).toBeVisible();
  expect(document.querySelector(".chat-layout [data-attention-entry], .chat-layout .attention-worklist, .bot-needs-you")).toBeNull();
});
