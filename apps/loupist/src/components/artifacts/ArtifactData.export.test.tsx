import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ArtifactData } from "./ArtifactData";
import type { ChartDataset } from "../../types";

const dataset = {
  columns: [{ id: "name", label: "Name", kind: "string" }, { id: "margin", label: "Margin", kind: "number" }],
  rows: [["Hanul", 14.8], ["Morrow, Inc.", 9.1]],
  lineage: { kind: "agent_authored", upstream_receipts: [] },
} as unknown as ChartDataset;

it("ignores a copy result from a dataset the reader has left", async () => {
  let resolve!: () => void;
  vi.spyOn(navigator.clipboard, "writeText").mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
  const { rerender } = render(<ArtifactData dataset={dataset} />);
  fireEvent.click(screen.getByRole("button", { name: "Copy all rows" }));
  rerender(<ArtifactData dataset={{ ...dataset, rows: [["Next", 2]] }} />);
  await act(async () => { resolve(); });
  expect(screen.getByRole("button", { name: "Copy all rows" })).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("copies a single page of chart data as TSV with its column labels", async () => {
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  render(<ArtifactData dataset={dataset} />);
  expect(screen.getByRole("button", { name: "Next data rows" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Copy all rows" }));
  expect(await screen.findByRole("button", { name: "Copied" })).toBeVisible();
  expect(writeText).toHaveBeenCalledExactlyOnceWith("Name\tMargin\nHanul\t14.8\nMorrow, Inc.\t9.1");
});

it("saves every row as CSV through the native save dialog", async () => {
  const user = userEvent.setup();
  const onExport = vi.fn(async () => "/Users/me/margins.csv");
  const extraRows = Array.from({ length: 25 }, (_, index) => [`Company ${index + 1}`, 10]);
  render(<ArtifactData dataset={{ ...dataset, rows: [...dataset.rows, ...extraRows] }} title="Margins: Q3" onExport={onExport} />);
  await user.click(screen.getByRole("button", { name: "Next data rows" }));
  expect(screen.getByText("26–27 of 27")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Save as CSV…" }));
  expect(onExport).toHaveBeenCalledWith({ suggestedName: "Margins Q3.csv", kind: "csv", bytes: expect.any(Array) });
  const [{ bytes }] = onExport.mock.calls[0] as unknown as [{ bytes: number[] }];
  expect(new TextDecoder().decode(new Uint8Array(bytes)).split("\r\n")).toEqual([
    "Name,Margin", "Hanul,14.8", '"Morrow, Inc.",9.1', ...extraRows.map(row => row.join(",")),
  ]);
});

it("offers no save without a way to write files", () => {
  render(<ArtifactData dataset={dataset} />);
  expect(screen.queryByRole("button", { name: "Save as CSV…" })).not.toBeInTheDocument();
});
