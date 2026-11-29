import { chooseSelectOption } from "@/test/selectOption";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { ResearchJournalForm } from "./ResearchJournalForm";

it("moves focus into a check when it is added and back to Add a check when it is removed", async () => {
  const user = userEvent.setup();
  render(<ResearchJournalForm bridge={new MockLoupistBridge({ delay_ms: 0 })} loupistId="loupist-quality" onSaved={vi.fn()} onCancel={vi.fn()} />);
  screen.getByRole("button", { name: "+ Add a check" }).focus();
  await user.keyboard("{Enter}");
  expect(screen.getByRole("textbox", { name: "What to watch" })).toHaveFocus();
  screen.getByRole("button", { name: "Remove check" }).focus();
  await user.keyboard("{Enter}");
  expect(screen.queryByRole("group", { name: "Check" })).toBeNull();
  expect(screen.getByRole("button", { name: "+ Add a check" })).toHaveFocus();
});

it("creates a user's judgment without a check or confidence", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const create = vi.spyOn(bridge, "journalCreate");
  const onSaved = vi.fn();
  render(<ResearchJournalForm bridge={bridge} loupistId="loupist-quality" onSaved={onSaved} onCancel={vi.fn()} />);
  fireEvent.change(screen.getByRole("textbox", { name: "What do you think?" }), { target: { value: "Margins could recover" } });
  fireEvent.click(screen.getByRole("button", { name: "Save entry" }));
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(create).toHaveBeenCalledWith({ loupistId: "loupist-quality", judgment: "Margins could recover", reasoning: "", check: null, entities: [] });
});

it("asks the user to check the fields for validation errors and offers a normal retry", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  vi.spyOn(bridge, "journalCreate").mockRejectedValueOnce({ code: "journal_check_date" });
  const onSaved = vi.fn();
  render(<ResearchJournalForm bridge={bridge} loupistId="loupist-quality" onSaved={onSaved} onCancel={vi.fn()} />);
  const judgment = screen.getByRole("textbox", { name: "What do you think?" });
  fireEvent.change(judgment, { target: { value: "Margins could recover" } });
  const save = screen.getByRole("button", { name: "Save entry" });
  fireEvent.click(save);
  expect(await screen.findByRole("alert")).toHaveTextContent("Check the fields and try again.");
  expect(judgment).toHaveValue("Margins could recover");
  expect(screen.queryByRole("button", { name: "Load latest entry" })).toBeNull();
  fireEvent.click(save);
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
});

it("saves an optional check without inferring confidence and edits the same entry", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const entry = await bridge.journalCreate({ loupistId: "loupist-quality", judgment: "Margins could recover", check: { claim: "Gross margin exceeds 55%", metric: "Gross margin", direction: "above", threshold: 55, unit: "%", byDate: "2027-03-31" } });
  const update = vi.spyOn(bridge, "journalUpdate");
  const onSaved = vi.fn();
  render(<ResearchJournalForm bridge={bridge} loupistId="loupist-quality" entry={entry} onSaved={onSaved} onCancel={vi.fn()} />);
  expect(screen.getByRole("combobox", { name: "Confidence (optional)" })).toHaveTextContent("Not sure");
  fireEvent.change(screen.getByRole("textbox", { name: "Why? (optional)" }), { target: { value: "Costs are easing" } });
  fireEvent.click(screen.getByRole("button", { name: "Save entry" }));
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ journalId: entry.journalId, expectedUpdatedAtMs: entry.updatedAtMs, reasoning: "Costs are easing", check: entry.check }));
  expect((await bridge.knowledgeJournalRead({ loupistId: "loupist-quality", journalId: entry.journalId })).check?.confidence).toBeUndefined();
});

it("submits the configured direction and confidence with the check", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const entry = await bridge.journalCreate({ loupistId: "loupist-quality", judgment: "Costs could fall", check: { claim: "Costs below 40", metric: "Costs", direction: "above", threshold: 40, byDate: "2027-03-31" } });
  const update = vi.spyOn(bridge, "journalUpdate");
  const user = userEvent.setup();
  render(<ResearchJournalForm bridge={bridge} loupistId="loupist-quality" entry={entry} onSaved={vi.fn()} onCancel={vi.fn()} />);
  await chooseSelectOption(user, screen.getByRole("combobox", { name: "Direction" }), "Below");
  await chooseSelectOption(user, screen.getByRole("combobox", { name: "Confidence (optional)" }), "60%");
  await user.click(screen.getByRole("button", { name: "Save entry" }));
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ check: expect.objectContaining({ direction: "below", confidence: 60 }) }));
});

it("applies draft text without rewriting a check reviewed since the edit began", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const entry = await bridge.knowledgeJournalRead({ loupistId: "loupist-quality", journalId: "journal-http" });
  const latest: typeof entry = { ...entry, updatedAtMs: entry.updatedAtMs + 1, outcome: { result: "came_true", observed: 42, observedAt: "2026-12-31" } };
  vi.spyOn(bridge, "knowledgeJournalRead").mockResolvedValueOnce(latest);
  const update = vi.spyOn(bridge, "journalUpdate").mockRejectedValueOnce({ code: "conflict" }).mockResolvedValueOnce(latest);
  const onSaved = vi.fn();
  render(<ResearchJournalForm bridge={bridge} loupistId={entry.loupistId} entry={entry} onSaved={onSaved} onCancel={vi.fn()} />);
  fireEvent.change(screen.getByRole("textbox", { name: "What do you think?" }), { target: { value: "Updated judgment" } });
  fireEvent.change(screen.getByRole("spinbutton", { name: "Threshold" }), { target: { value: "45" } });
  fireEvent.click(screen.getByRole("button", { name: "Save entry" }));
  fireEvent.click(await screen.findByRole("button", { name: "Load latest entry" }));
  const apply = await screen.findByRole("button", { name: "Apply draft" });
  expect(screen.getByRole("status")).toHaveTextContent("This check has been reviewed.");
  expect(screen.getByRole("region", { name: "Check" })).toHaveTextContent(entry.check!.claim);
  fireEvent.click(apply);
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ judgment: "Updated judgment", check: latest.check, expectedUpdatedAtMs: latest.updatedAtMs }));
});
