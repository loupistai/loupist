import { act, fireEvent, render, screen } from "@testing-library/react";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import i18n from "../../i18n";
import { ChatConversation } from "./ChatConversation";
import { WorldProcessingStatus } from "./WorldProcessingStatus";
import { evidencePresentation } from "../../chat/evidence";
import type { ChatEvidenceRef } from "../../types";

afterEach(async () => {
  await act(async () => { await i18n.changeLanguage("en"); });
});

it("switches the Bot greeting language without changing the Loupist name", async () => {
  const suggest = vi.fn();
  const loupistId = "loupist-quality";
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  vi.spyOn(bridge, "assetsList").mockResolvedValue([]);
  await bridge.briefingSettingsSet({ loupistId, enabled: true });
  // The empty home Thread greets; the morning message is for a Thread the user has written in.
  render(<ChatConversation home bridge={bridge} messages={[]} messageKeys={[]} loupistId={loupistId} loupistName="My research"
    onSuggestion={suggest} onReadAttachment={vi.fn()} />);
  expect(await screen.findByRole("button", { name: /What matters in markets this week/ })).toBeVisible();
  await act(async () => { await i18n.changeLanguage("en-XA"); });
  const greeting = document.querySelector(".bot-greeting")!;
  // The name stays as the user wrote it; the visible line under the greeting is the date only.
  expect(greeting.getAttribute("aria-label")).toContain("My research");
  expect(greeting.querySelector(".bot-greeting-top strong")?.textContent).toMatch(/^⟦.*⟧$/);
  expect(greeting.querySelector(".bot-greeting-top small")?.textContent).not.toContain("My research");
  const asks = [...greeting.querySelectorAll<HTMLButtonElement>(".bot-ask")];
  expect(asks).toHaveLength(1);
  for (const text of greeting.querySelectorAll(".bot-ask strong, .bot-ask small")) expect(text.textContent).toMatch(/^⟦.*⟧$/);
  fireEvent.click(asks.at(-1)!);
  expect(suggest).toHaveBeenCalledWith(expect.stringMatching(/^⟦.*⟧$/));
});

it("resolves status and evidence labels from the current language", async () => {
  render(<WorldProcessingStatus initialStatus="queued" />);
  expect(screen.getByRole("status")).toHaveTextContent("Queued for World");
  const evidence = { kind: "original", tool_name: "web_fetch" } as ChatEvidenceRef;
  expect(evidencePresentation(evidence).label).toBe("Retrieved source");
  await act(async () => { await i18n.changeLanguage("en-XA"); });
  expect(screen.getByRole("status").textContent).toMatch(/^⟦.*⟧$/);
  expect(evidencePresentation(evidence).label).toMatch(/^⟦.*⟧$/);
});

it("distinguishes a Source allowance stop from a user pause in Korean", async () => {
  await act(async () => { await i18n.changeLanguage("ko"); });
  const view = render(<WorldProcessingStatus initialStatus="paused_budget" />);
  expect(screen.getByRole("status")).toHaveTextContent("이 자료의 요청 한도에 도달해 멈췄습니다");
  view.rerender(<WorldProcessingStatus initialStatus="paused" />);
  expect(screen.getByRole("status")).toHaveTextContent("월드 읽기가 일시정지되어 있습니다");
});
