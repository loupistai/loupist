import { useState } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import type { BotMemoryListEntry } from "../../contracts/generated";
import type { LoupistBridge } from "../../types";
import { StandingSheet } from "./StandingSheet";

const preference: BotMemoryListEntry = {
  id: "bm-pref", kind: "preference", text: "Answer in two lines", sinceMs: Date.UTC(2026, 10, 1), updatedMs: Date.UTC(2026, 10, 1),
};
const decision: BotMemoryListEntry = {
  id: "bm-dec", kind: "decision", text: "Wait on the basket", sinceMs: Date.UTC(2026, 10, 2), updatedMs: Date.UTC(2026, 10, 3),
};

function bridge(entries = [preference, decision]) {
  const list = [...entries];
  const botMemoryList = vi.fn(async () => list.map(entry => ({ ...entry })));
  const botMemoryForget = vi.fn(async ({ id }: { id: string }) => {
    const next = list.filter(entry => entry.id !== id);
    list.splice(0, list.length, ...next);
    return { entries: next.map(entry => ({ ...entry })), principles: [] };
  });
  const botMemoryUpdate = vi.fn(async ({ id, text }: { id: string; text: string }) => {
    const entry = list.find(item => item.id === id);
    if (!entry) throw new Error("missing");
    entry.text = text.trim();
    entry.updatedMs = entry.sinceMs + 86_400_000;
    return list.map(item => ({ ...item }));
  });
  const usageSummary = vi.fn();
  return { bridge: { botMemoryList, botMemoryForget, botMemoryUpdate, usageSummary } as unknown as LoupistBridge, botMemoryList, botMemoryForget, botMemoryUpdate, usageSummary };
}

it("lists every entry, edits and forgets without a model call, and does not query task usage", async () => {
  const user = userEvent.setup();
  const api = bridge();
  const onClose = vi.fn();
  render(<StandingSheet open loupistId="loupist-a" bridge={api.bridge} onClose={onClose} />);
  const sheet = await screen.findByRole("dialog", { name: "Saved preferences" });
  expect(sheet).toHaveTextContent("Answer in two lines");
  expect(sheet).toHaveTextContent("Wait on the basket");
  expect(sheet).toHaveTextContent("Preference");
  expect(sheet).toHaveTextContent("Decision");
  expect(sheet).not.toHaveTextContent("Task usage");
  expect(api.usageSummary).not.toHaveBeenCalled();

  await user.click(within(sheet).getAllByRole("button", { name: "Edit" })[0]!);
  const field = within(sheet).getByRole("textbox", { name: "Entry text" });
  await user.clear(field);
  await user.type(field, "Answer in one line");
  await user.click(within(sheet).getByRole("button", { name: "Save" }));
  expect(api.botMemoryUpdate).toHaveBeenCalledWith({ loupistId: "loupist-a", id: "bm-pref", text: "Answer in one line" });
  expect(sheet).toHaveTextContent("Answer in one line");
  expect(sheet).toHaveTextContent("Preference");

  await user.click(within(sheet).getAllByRole("button", { name: "Forget" })[0]!);
  expect(api.botMemoryForget).toHaveBeenCalledWith({ loupistId: "loupist-a", id: "bm-pref" });
  expect(sheet).not.toHaveTextContent("Answer in one line");
  expect(sheet).toHaveTextContent("Wait on the basket");

  await user.click(within(sheet).getByRole("button", { name: "Close saved preferences" }));
  expect(onClose).toHaveBeenCalledOnce();
});

it("says when nothing is kept and localizes labels cleanly in Korean", async () => {
  const api = bridge([]);
  render(<StandingSheet open loupistId="loupist-a" bridge={api.bridge} onClose={vi.fn()} />);
  const sheet = await screen.findByRole("dialog", { name: "Saved preferences" });
  expect(await within(sheet).findByText("Nothing saved yet. Tell Bot in conversation and it remembers automatically.")).toBeVisible();
  expect(api.usageSummary).not.toHaveBeenCalled();
  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    const koSheet = screen.getByRole("dialog", { name: "기억해 둔 요청" });
    expect(within(koSheet).getByRole("button", { name: "기억해 둔 요청 닫기" })).toBeVisible();
    expect(koSheet).toHaveTextContent("아직 기억해 둔 요청이 없습니다.");
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("returns focus to the trigger button when closed with Escape", async () => {
  const user = userEvent.setup();
  const api = bridge([]);
  function Harness() {
    const [open, setOpen] = useState(false);
    return <>
      <button type="button" onClick={() => setOpen(true)}>Open preferences</button>
      <StandingSheet open={open} loupistId="loupist-a" bridge={api.bridge} onClose={() => setOpen(false)} />
    </>;
  }
  render(<Harness />);
  const trigger = screen.getByRole("button", { name: "Open preferences" });
  await user.click(trigger);
  expect(await screen.findByRole("dialog", { name: "Saved preferences" })).toBeVisible();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: "Saved preferences" })).toBeNull();
  expect(trigger).toHaveFocus();
});
