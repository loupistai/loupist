import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import { commandError } from "../../bridge/mock/commandError";
import { printChat } from "../../components/print/printDocuments";
import { headerAction, openApp } from "../renderApp";

vi.mock("../../components/print/printDocuments", () => ({
  printChat: vi.fn(async () => undefined),
}));

const THREAD = "How should we read the margin decline?";
const LEAVE = "Discard profile changes?";

async function exportChat(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: `Options for ${THREAD}` }));
  await user.click(screen.getByRole("menuitem", { name: "Export chat…" }));
}

it("shows a chat export or print rejection and stays quiet when the dialog is cancelled", async () => {
  const user = userEvent.setup();
  const bridge = await openApp();
  const save = vi.spyOn(bridge, "exportSave");
  const print = vi.mocked(printChat);

  save.mockResolvedValueOnce(null);
  await exportChat(user);
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(screen.queryByText("The save dialog was cancelled.")).toBeNull();
  expect(screen.queryByText(i18n.t("app:app.couldNotExport"))).toBeNull();
  expect(screen.queryByRole("dialog", { name: LEAVE })).toBeNull();

  save.mockRejectedValueOnce(commandError("cancelled", "The save dialog was cancelled."));
  await exportChat(user);
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(screen.queryByText("The save dialog was cancelled.")).toBeNull();
  expect(screen.queryByText(i18n.t("app:app.couldNotExport"))).toBeNull();

  save.mockRejectedValueOnce(commandError("internal", "No space left on device"));
  await exportChat(user);
  expect(await screen.findByText("No space left on device")).toBeVisible();
  expect(screen.queryByRole("dialog", { name: "Rename research session" })).toBeNull();
  expect(screen.queryByRole("dialog", { name: LEAVE })).toBeNull();

  print.mockRejectedValueOnce(commandError("cancelled", "Printing was cancelled."));
  act(() => bridge.emitMenuAction("print-chat"));
  await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
  expect(screen.queryByText("Printing was cancelled.")).toBeNull();
  expect(screen.queryByText(i18n.t("app:app.couldNotPrint"))).toBeNull();
  expect(screen.getByText("No space left on device")).toBeVisible();

  print.mockRejectedValueOnce(commandError("internal", "The printer is unavailable."));
  act(() => bridge.emitMenuAction("print-chat"));
  expect(await screen.findByText("The printer is unavailable.")).toBeVisible();
  expect(screen.queryByText("No space left on device")).toBeNull();
});

it("keeps a dirty profile's leave confirmation and still reports a failed export", async () => {
  const user = userEvent.setup();
  const bridge = await openApp();
  const save = vi.spyOn(bridge, "exportSave").mockRejectedValue(commandError("internal", "The folder is protected."));
  await user.click(headerAction("Loupist settings"));
  const page = within(await screen.findByRole("region", { name: "Loupist settings" }));
  const name = page.getByRole("textbox", { name: "Name" });
  await user.clear(name);
  await user.type(name, "Inventory research");
  await exportChat(user);
  expect(await screen.findByText("The folder is protected.")).toBeVisible();
  expect(screen.queryByRole("dialog", { name: LEAVE })).toBeNull();
  expect(name).toHaveValue("Inventory research");
  await user.click(page.getByRole("button", { name: "Back" }));
  expect(await screen.findByRole("dialog", { name: LEAVE })).toBeVisible();
  expect(save).toHaveBeenCalledTimes(1);
});
