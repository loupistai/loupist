import { fireEvent, render, waitFor } from "@testing-library/react";
import { App } from "../../App";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { ensureHomeThread } from "../../bridge/mock/loupistChat";
import type { MockBridgeState } from "../../bridge/mock/state";
import { workspaceOverlayMedia } from "../../components/workspace/useWorkspacePanelResize";
import type { ChatMessage } from "../../types";

it.each([false, true])("focuses a sidebar ask outside an inert workspace cover (overlay=%s)", async (overlay) => {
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
    bridge.attentionItems = [{ kind: "ask", recordId: "zz", loupistId, loupistName: "Quality Compounder", chatId: home.id, title, atMs: 100 }];
    render(<App bridge={bridge} />);
    const row = await waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>('.needs-attention-row[data-kind="ask"]');
      expect(found).toBeTruthy();
      return found!;
    });
    await waitFor(() => expect(document.querySelector('[data-ask="zz"] button')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-workspace-split="side"]')!);
    await waitFor(() => expect(document.querySelector("#workspace-panel")).toBeTruthy());
    if (overlay) expect(document.querySelector<HTMLElement>(".app-stage-main")!.inert).toBe(true);
    fireEvent.click(row);
    await waitFor(() => expect(document.querySelector('[data-ask="zz"]')).toHaveAttribute("data-target-turn", "true"));
    expect(document.querySelector<HTMLElement>(".app-stage-main")!.inert).toBeFalsy();
    expect(document.querySelector('[data-ask="zz"] button')).toHaveFocus();
  } finally {
    Object.defineProperty(window, "matchMedia", { configurable: true, value: original });
  }
});
