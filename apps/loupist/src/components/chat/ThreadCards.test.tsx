import { formatDateTime, formatDay } from "@/i18n/format";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { vi } from "vitest";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { ChatMessage } from "../../types";
import { ThreadCards } from "./ThreadCards";

function offer(): ChatMessage {
  return {
    id: "card-1",
    role: "assistant",
    status: "complete",
    host_composed: true,
    created_at: "2026-11-24T09:00:00.000Z",
    content: "Nothing checks this line.",
    offers: [{
      id: "offer-1",
      preset: "thesis-lines",
      assetId: "ast_0123456789abcdef",
      assetName: "NVIDIA",
      reason: "Nothing checks this line.",
      createdAtMs: 1,
      expiresAtMs: Date.now() + 86_400_000,
    }],
  } as unknown as ChatMessage;
}

function project(message: ChatMessage) {
  const bridge = new MockLoupistBridge({delay_ms:0});
  const owner = { loupistId:"loupist-a", loupistName:"Desk", atMs:1 };
  bridge.attentionItems = [
    ...(message.offers ?? []).map(offer => ({...owner, kind:"offer" as const, recordId:offer.id, title:offer.reason, offer})),
    ...(message.ask ? [{...owner, kind:"ask" as const, recordId:message.ask.id, title:message.ask.question, ask:message.ask}] : []),
  ];
  return bridge;
}

it("turns an offer card on through the host", async () => {
  const user = userEvent.setup();
  const botOfferAccept = vi.fn().mockResolvedValue({ id: "task-1" });
  const bridge = Object.assign(project(offer()), { botOfferAccept });
  render(<ThreadCards host message={offer()} bridge={bridge} loupistId="loupist-a" loupistName="Desk" />);
  expect(screen.getByRole("heading", { name: /NVIDIA/ })).toBeVisible();
  await user.click(await screen.findByRole("button", { name: "Turn on" }));
  expect(botOfferAccept).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ loupistId: "loupist-a", offerId: "offer-1" }));
});

it("posts an ask choice once", async () => {
  const user = userEvent.setup();
  const botAskAnswer = vi.fn().mockResolvedValue(undefined);
  const message = {
    id: "ask-1",
    role: "assistant",
    status: "complete",
    host_composed: true,
    created_at: "2026-11-24T09:00:00.000Z",
    content: "Which listing?",
    ask: {
      id: "ask-9",
      question: "Which listing?",
      options: [{ label: "The common stock" }, { label: "The ADR" }],
      recommended: 0,
      createdAtMs: 1,
      expiresAtMs: Date.now() + 86_400_000,
    },
  } as unknown as ChatMessage;
  const bridge = Object.assign(project(message), {botAskAnswer});
  render(<ThreadCards host message={message} bridge={bridge} loupistId="loupist-a" loupistName="Desk" />);
  await user.click(await screen.findByRole("button", { name: "The ADR" }));
  expect(botAskAnswer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ loupistId: "loupist-a", askId: "ask-9", choice: 1 }));
});


it("shows the results date and the host's run time before turning on a follow-up", async () => {
  const message = offer();
  const runAtMs = Date.parse("2099-02-01T09:00:00+09:00");
  const resultsDate = "2099-01-31";
  Object.assign(message.offers![0]!, { preset: "results-follow-up", resultsDate, runAtMs });
  render(<ThreadCards host message={message} bridge={project(message)} loupistId="loupist-a" loupistName="Desk" />);
  expect(screen.getByText(formatDay(resultsDate))).toBeVisible();
  expect(screen.getByText(`Next run ${formatDateTime(runAtMs)}`)).toBeVisible();
  expect(await screen.findByRole("button", { name: "Turn on" })).toBeVisible();
});

it("lets a half-written dismissal retry without accepting the offer", async () => {
  const message = offer();
  message.offers![0]!.dismissalPending = true;
  const bridge = project(message);
  const dismiss = vi.spyOn(bridge, "attentionItemDismiss");
  const accept = vi.spyOn(bridge, "botOfferAccept");
  render(<ThreadCards message={message} bridge={bridge} loupistId="loupist-a" loupistName="Desk" />);
  expect(await screen.findByRole("button", { name: "Turn on" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", {name: "Try again"}));
  expect(accept).not.toHaveBeenCalled();
  expect(dismiss).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({kind: "offer", record_id: "offer-1", occurrence_at_ms: 1}));
});
