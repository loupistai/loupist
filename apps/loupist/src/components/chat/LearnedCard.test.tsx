import { act, fireEvent, render, screen, within } from "@testing-library/react";
import i18n from "../../i18n";
import type { LoupistBridge, PageView } from "../../types";
import { LearnedCard } from "./LearnedCard";

it("keeps the separator before “new page” with the words after it, so a line never ends on it", () => {
  render(<LearnedCard id="learned" loupistId="loupist-a" digest={{ messageId: "answer-1", pages: [
    { recordId: "rec_a", title: "HBM", kind: "subject", created: true, outcomes: [{ opId: "op-1", outcome: "added", key: "supply" }] },
  ] }} />);
  const kind = screen.getByRole("group", { name: "Filed in this answer" }).querySelector(".learned-page-kind")!;
  expect(kind.textContent).toBe(`${i18n.t("knowledge:pageReader.kind.subject")} · new page`);
});

it("names a principle's statement in the interface language when the page has no section to read", async () => {
  await i18n.changeLanguage("ko");
  try {
    render(<LearnedCard id="learned" loupistId="loupist-a" digest={{ messageId: "answer-1", pages: [
      { recordId: "rec_p", title: "P/E를 비교하기 전에 기준일을 확인한다", kind: "principle", created: true, outcomes: [{ opId: "op-1", outcome: "added", key: "statement" }] },
      { recordId: "rec_m", title: "Capacity costs", kind: "method", created: false, outcomes: [{ opId: "op-2", outcome: "replaced", key: "use-when" }, { opId: "op-3", outcome: "added", key: "value-chain-2" }] },
    ] }} />);
    expect([...document.querySelectorAll(".learned-section strong")].map(item => item.textContent)).toEqual(["원칙", "적용할 때", "value-chain-2"]);
  } finally { await i18n.changeLanguage("en"); }
});

it("resolves a retired section heading by exact opId without leaking a later live section under the same key, and falls back to localized unnamedSection", async () => {
  const page: PageView = {
    recordId: "rec_hbm",
    revisionId: "rev-2",
    kind: "subject",
    title: "HBM supply",
    status: "active",
    readOnly: false,
    body: {
      kind: "subject",
      sections: [
        { key: "supply-cap", heading: "Refiled live supply view", markdown: "Live refiled content that must not appear on retired row.", userEdited: false },
      ],
    },
    history: [
      { opId: "op-retire", op: "retire", key: "supply-cap", sectionHeading: "Retired 2025 supply note", atMs: 1_000, actor: "agent" },
      { opId: "op-refile", op: "add", key: "supply-cap", sectionHeading: "Refiled live supply view", atMs: 2_000, actor: "agent" },
    ],
  } as unknown as PageView;
  const bridge = {
    knowledgeLensRead: vi.fn(async () => page),
  } as unknown as LoupistBridge;
  render(<LearnedCard id="learned" bridge={bridge} loupistId="loupist-a" digest={{ messageId: "answer-2", pages: [
    {
      recordId: "rec_hbm",
      title: "HBM supply",
      kind: "subject",
      created: false,
      outcomes: [
        { opId: "op-retire", outcome: "retired", key: "supply-cap" },
        { opId: "op-missing", outcome: "retired", key: "custom-old-key" },
      ],
    },
  ] }} />);
  const retiredRow = (await screen.findByText("Retired 2025 supply note")).closest("li")!;
  expect(retiredRow).toHaveAttribute("data-outcome", "retired");
  expect(retiredRow).not.toHaveTextContent("Refiled live supply view");
  expect(retiredRow).not.toHaveTextContent("Live refiled content");
  expect(within(retiredRow).queryByRole("button", { name: /Fix/ })).toBeNull();
  expect(within(retiredRow).queryByRole("button", { name: /Forget/ })).toBeNull();

  // Custom retired key with no history entry falls back to localized unnamedSection ("Section" / "항목"), not raw slug.
  const missingRow = document.querySelectorAll('li[data-outcome="retired"]')[1]!;
  expect(missingRow.querySelector("strong")).toHaveTextContent("Section");
  expect(missingRow).not.toHaveTextContent("custom-old-key");
  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    expect(missingRow.querySelector("strong")).toHaveTextContent("항목");
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("puts Undo only on the receipt row whose Forget was used when one key was retired and refiled", async () => {
  const page = {
    recordId: "sample", title: "Sample", kind: "subject",
    body: { kind: "subject", sections: [{ key: "custom", heading: "Version B", markdown: "body" }] },
    history: [
      { op: "put", opId: "two", key: "custom", sectionHeading: "Version B", outcome: "added", origin: "turn", createdAtMs: 2 },
      { op: "retire", opId: "one", key: "custom", sectionHeading: "Version A", outcome: "retired", origin: "turn", createdAtMs: 1 },
    ],
  } as unknown as PageView;
  const forgotten = {
    ...page,
    body: { ...page.body, sections: [] },
    history: [{ op: "retire", opId: "forget-b", key: "custom", sectionHeading: "Version B", outcome: "retired", origin: "user", createdAtMs: 3 }, ...page.history],
  } as PageView;
  const bridge = {
    knowledgeLensRead: vi.fn(async () => page),
    memorySectionForget: vi.fn(async () => forgotten),
  } as unknown as LoupistBridge;
  render(<LearnedCard id="review" bridge={bridge} loupistId="owner" digest={{ messageId: "m", pages: [{ recordId: "sample", kind: "subject", title: "Sample", created: false, outcomes: [{ opId: "one", outcome: "retired", key: "custom" }, { opId: "two", outcome: "added", key: "custom" }] }] }} />);
  const button = await screen.findByRole("button", { name: "Forget Version B" });
  await act(async () => { fireEvent.click(button); });
  const retired = screen.getByText("Version A").closest("li")!;
  const refiled = screen.getByText("Version B").closest("li")!;
  expect(within(retired).queryByRole("button", { name: "Undo" })).toBeNull();
  expect(within(retired).queryByText("Forgotten.")).toBeNull();
  expect(within(refiled).getByText("Forgotten.")).toBeVisible();
  expect(within(refiled).getByRole("button", { name: "Undo" })).toBeVisible();
});
