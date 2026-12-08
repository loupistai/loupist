import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import type { ChatMessage, NumberCheck } from "../../types";
import { evidenceFixture } from "../../test/evidenceFixtures";
import { renderWithOpen } from "../../test/open";
import { TooltipProvider } from "../ui/tooltip";
import { ChatMessageCard } from "./ChatMessageCard";

it.each([
  ["en", "The evidence for this figure is no longer stored."],
  ["ko", "이 숫자의 근거는 더 이상 저장되어 있지 않습니다."],
])("opens only the contradiction with unavailable evidence in %s", async (language, missingReason) => {
  await act(() => i18n.changeLanguage(language));
  try {
    const evidence = evidenceFixture({ id: "ev_retained", title: "Issuer filing", tool_name: "web_fetch", excerpt: "Table of Contents" });
    const missing = evidenceFixture({ id: "ev_missing", title: "Old guidance", excerpt: "" });
    const title = "Issuer filing (Item 8 excerpt)";
    const retained: NumberCheck = { evidence_id: evidence.id, link_index: 0, kind: "passage", status: "not_found", text: "$42",
      comparisonReason: "no_candidate", comparisonReplay: { reason: "no_candidate", searched: { kind: "retained_passage", title } } };
    const unavailable: NumberCheck = { evidence_id: missing.id, link_index: 1, kind: "calculated", status: "differs", text: "$37",
      comparisonReplay: { reason: "evidence_unavailable" } };
    const message: ChatMessage = { id: "answer", role: "assistant", status: "complete", created_at: "2026-11-21T09:00:00Z",
      content: "[$42](#evidence-ev_retained) and [$37](#evidence-ev_missing).", evidence_refs: [evidence], number_checks: [retained, unavailable] };
    const props = { message, loupistId: "loupist-a", chatId: "chat-a", loupistName: "Quality", onReadAttachment: vi.fn() };
    const user = userEvent.setup();
    renderWithOpen(<TooltipProvider><ChatMessageCard {...props} /></TooltipProvider>);
    await waitFor(() => expect(document.querySelector(".message-content")).toHaveTextContent("$42 and $37."));
    expect(screen.queryByTestId("number-chip")).toBeNull();
    await user.click(screen.getByRole("button", { name: i18n.t("chat:chatReceipt.numbersToCheck", { count: 1, formattedCount: "1" }) }));
    const detail = within(await screen.findByRole("dialog"));
    expect(detail.getByRole("listitem")).toHaveTextContent(missingReason);
    expect(detail.queryByText("$42")).toBeNull();
    expect(detail.queryByRole("button")).toBeNull();
  } finally {
    await act(() => i18n.changeLanguage("en"));
  }
});
