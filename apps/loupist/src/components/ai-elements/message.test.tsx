import type { ComponentProps } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MessageResponse } from "./message-response";
import { OpenProvider } from "../navigation/Open";
import { TurnProvider } from "../chat/TurnProvider";
import { openSpy, renderWithOpen, destinations } from "../../test/open";
import { evidenceFixture } from "../../test/evidenceFixtures";
import type { Open } from "../../chat/navigation";
import type { ChatEvidenceRef, ChatMessage, NumberCheck } from "../../types";

describe("MessageResponse links", () => {
  it("opens Lens links through whichever opener is current, and leaves them plain outside one", async () => {
    const user = userEvent.setup();
    const text = "[Valuation](lens:rec_0123456789abcdef0123456789abcdef)";
    const view = render(<MessageResponse mode="static">{text}</MessageResponse>);
    expect(screen.queryByRole("link")).toBeNull();
    const first = openSpy();
    view.rerender(<OpenProvider open={first}><MessageResponse mode="static">{text}</MessageResponse></OpenProvider>);
    await user.click(screen.getByRole("link", { name: "Valuation" }));
    expect(destinations(first)).toEqual([{ kind: "lens", recordId: "rec_0123456789abcdef0123456789abcdef" }]);

    const nextLoupist = openSpy();
    view.rerender(<OpenProvider open={nextLoupist}><MessageResponse mode="static">{text}</MessageResponse></OpenProvider>);
    await user.click(screen.getByRole("link", { name: "Valuation" }));
    expect(destinations(nextLoupist)).toEqual([{ kind: "lens", recordId: "rec_0123456789abcdef0123456789abcdef" }]);
  });

  it("does not navigate malformed Lens destinations, images or literal examples", () => {
    renderWithOpen(<MessageResponse mode="static">{[
      "[Path](lens:..%2Fprivate)", "[Fragment](lens:method%23secret)",
      "[Blank](lens:)", "[Control](lens:method%00)", "[Encoded alias](lens:%72ec_0123456789abcdef0123456789abcdef)",
      "![Image](lens:method)", "`[Example](lens:method)`",
    ].join("\n\n")}</MessageResponse>);
    expect(screen.queryByRole("link")).toBeNull();
    expect(document.querySelector('img[src^="lens:"]')).toBeNull();
    expect(screen.getByText("[Example](lens:method)")).toBeVisible();
  });

  it("opens credential-free web links through the host opener and announces a failed open", async () => {
    const user = userEvent.setup();
    const openLink = vi.fn<Open>().mockRejectedValue(new Error("open failed"));
    const windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);
    const url = "https://dart.fss.or.kr/dsab001/search.ax?textCrpNm=005930";
    renderWithOpen(<MessageResponse mode="static">{`[DART company search](${url})`}</MessageResponse>, openLink);
    await user.click(screen.getByRole("link", { name: "DART company search" }));
    expect(destinations(openLink)).toEqual([{ kind: "link", url }]);
    expect(windowOpen).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Could not open this link."));
    windowOpen.mockRestore();
  });

  it.each([false, true])("blocks unsupported and credential-bearing URLs with workspace links %s", (withWorkspace) => {
    const { open } = renderWithOpen(
      <MessageResponse mode="static" workspacePath={withWorkspace ? "/research" : undefined}>
        {[
          "[Local file](file:///tmp/private)",
          "[Script](javascript:alert(1))",
          "[Credential URL](https://user:secret@example.com/report)",
          "[Relative](/report)",
          "[Escaping file](loupist-workspace:..%2Fsecret)",
          "[Absolute file](loupist-workspace:%2Fetc%2Fpasswd)",
          '<script>alert("bad")</script><img src="loupist-workspace:private.png" onerror="alert(1)">',
        ].join("\n\n")}
      </MessageResponse>,
    );

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getAllByText("Unsupported link.").length).toBeGreaterThan(0);
    expect(open).not.toHaveBeenCalled();
    expect(document.querySelector("script, [onerror]")).toBeNull();
    expect(document.querySelector('img[src^="loupist-workspace:"]')).toBeNull();
  });

  it("opens a workspace filename with spaces even when the answer omits angle brackets", async () => {
    const user = userEvent.setup();
    const { open } = renderWithOpen(<MessageResponse mode="static" workspacePath="/research" workspaceBasePath="reports">
      {"Saved [월별 잔액.csv](savings/월별 잔액.csv). Also [Report](</research/annual report.md>)."}
    </MessageResponse>);
    const saved = screen.getByRole("link", { name: "월별 잔액.csv" });
    // Prose links carry no icon; the underline is the affordance.
    expect(saved.querySelector("svg")).toBeNull();
    await user.click(saved);
    expect(destinations(open).at(-1)).toEqual({ kind: "file", path: "reports/savings/월별 잔액.csv" });
    await user.click(screen.getByRole("link", { name: "Report" }));
    expect(destinations(open).at(-1)).toEqual({ kind: "file", path: "annual report.md" });
  });

  it("does not recover unsafe paths, web URLs, images, or literal code as workspace links", () => {
    renderWithOpen(<MessageResponse mode="static" workspacePath="/research">
      {[
        "[Outside](../private report.csv)",
        "[Absolute](/tmp/private report.csv)",
        "[Web](https://example.com/private report.csv)",
        "![Image](private image.png)",
        "`[Inline](private report.csv)`",
        "```text\n[Fenced](private report.csv)\n```",
      ].join("\n\n")}
    </MessageResponse>);
    expect(document.querySelector('a[href^="loupist-workspace:"]')).toBeNull();
    expect(screen.queryByRole("link", { name: "Web" })).toBeNull();
    expect(screen.getByText("[Inline](private report.csv)")).toBeVisible();
    expect(screen.getByText("[Fenced](private report.csv)")).toBeVisible();
  });
});


it("renders completed math without TeX errors and leaves currency prose alone", async () => {
  const { container } = render(<MessageResponse mode="static">{String.raw`가격은 $25,000입니다. $$\frac{1}{2} + \begin{pmatrix}1 & 2 \\ 3 & 4\end{pmatrix}$$`}</MessageResponse>);
  await waitFor(() => expect(container.querySelector(".katex math mfrac")).not.toBeNull());
  expect(container.querySelector(".katex-error")).toBeNull();
  expect(container.textContent).toContain("가격은 $25,000입니다.");
});

const answer = (evidence: ChatEvidenceRef[]): ChatMessage => ({ id: "answer", role: "assistant", status: "streaming", content: "", created_at: "2026-10-28T00:00:00Z", evidence_refs: evidence });
const inTurn = (message: ChatMessage, text: string, extra: Partial<ComponentProps<typeof MessageResponse>> = {}) =>
  <TurnProvider message={message} loupistId="loupist-a"><MessageResponse {...extra}>{text}</MessageResponse></TurnProvider>;

it.each([
  ["The report ended.", "d.", ""],
  ["매출은 증가했습니다.", "다.", " "],
  ["Results were **better than expected**.", "ed.", " "],
])("keeps a short suffix of %s with both adjacent citations", async (sentence, suffix, space) => {
  const first = evidenceFixture(), second = evidenceFixture({ id: "ev_second" });
  const body = `${sentence}${space}[13](#evidence-${first.id}) [14](#evidence-${second.id})`;
  const { container } = renderWithOpen(inTurn(answer([first, second]), body, { mode: "static" }));
  const chips = container.querySelectorAll<HTMLButtonElement>("button.loupist-citation");
  expect(chips).toHaveLength(2);
  const group = chips[0]!.closest(".citation-keep");
  expect(group?.textContent).toBe(suffix + space + "13 14");
  expect(group).toContainElement(chips[1]);
  expect(container).toHaveTextContent(sentence.replaceAll("**", "") + space + "13 14");
  if (sentence.includes("**")) expect(group?.querySelector('[data-streamdown="strong"]')).toHaveTextContent("ed");
});

it("opens only host-attached citations and refreshes the binding when evidence arrives during streaming", async () => {
  const evidence = evidenceFixture();
  const user = userEvent.setup();
  const text = `Revenue rose [1](#evidence-${evidence.id}). Unknown [2](#evidence-ev_unissued).`;
  const { open, rerender } = renderWithOpen(inTurn(answer([]), text, { isAnimating: true }));
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
  rerender(inTurn(answer([evidence]), text, { isAnimating: true }));
  const citation = await screen.findByRole("button", { name: "Source 1: Apple FY2025 annual report" });
  await user.click(citation);
  expect(destinations(open)).toEqual([{ kind: "evidence", evidence }]);
  expect(screen.getAllByRole("button")).toHaveLength(1);
});

it("keeps a citation's visible link text in its accessible name", async () => {
  const evidence = evidenceFixture({ title: "Retained market data" });
  const { open } = renderWithOpen(inTurn(answer([evidence]), `Read the [truncated quote](#evidence-${evidence.id}).`, { mode: "static" }));
  const citation = await screen.findByRole("button", { name: "truncated quote · Source 1: Retained market data" });
  await userEvent.setup().click(citation);
  expect(destinations(open)).toContainEqual(expect.objectContaining({ kind: "evidence", evidence }));
});

it("never leaves a numbered saved-context citation dead: an asset page read opens its page, other saved research its reader", async () => {
  const asset = evidenceFixture({ id: "ev_asset", kind: "saved_context", tool_name: "asset_page_read", url: undefined, title: "Asset page: Apple", excerpt: '{\n  "assetId": "NASDAQ:AAPL"\n}' });
  const journal = evidenceFixture({ id: "ev_journal", kind: "saved_context", tool_name: "journal_read", url: undefined, title: "Journal: hold the quality call" });
  const user = userEvent.setup();
  const text = `Held [1](#evidence-${asset.id}) since [2](#evidence-${journal.id}).`;
  // A saved asset page read opens that page by its id.
  const saved = { ...answer([asset, journal]), status: "complete" as const };
  const { open, rerender } = renderWithOpen(inTurn(saved, text, { mode: "static" }));
  await user.click(await screen.findByRole("button", { name: /^Source 1:/u }));
  expect(destinations(open).at(-1)).toEqual({ kind: "asset", target: { loupistId: "loupist-a", assetId: "NASDAQ:AAPL" } });
  await user.click(screen.getByRole("button", { name: /^Source 2:/u }));
  expect(destinations(open).at(-1)).toEqual(expect.objectContaining({ kind: "evidence", evidence: journal }));
  // Still streaming, the citation opens the same page by its id: no instant travels with it.
  rerender(inTurn(answer([asset, journal]), text, { mode: "static" }));
  await user.click(await screen.findByRole("button", { name: /^Source 1:/u }));
  expect(destinations(open).at(-1)).toEqual({ kind: "asset", target: { loupistId: "loupist-a", assetId: "NASDAQ:AAPL" } });
});

describe("evidence links the renderer cannot use yet", () => {
  // As a model wrote them in a Bot answer: the tool result's field name kept in the link.
  const quote = evidenceFixture({ id: "ev_9309daadd782a3fb22ccb20b02f193d3", title: "NVIDIA quote", tool_name: "mcp__openbb__equity_price_quote", provider: "yfinance" });
  const text = `종가 [$162.85](citation_url=#evidence-${quote.id})로, 전일 대비 [−2.01%](citation_url=#evidence-ev_unissued)입니다. 출처 [1](#evidence-${quote.id}).`;
  const noPlaceholder = (root: HTMLElement = document.body) => expect(root.textContent).not.toMatch(/blocked|[[\]]|citation_url/iu);

  it("shows each figure as plain text while the answer streams, before and after its evidence arrives", () => {
    const { rerender } = renderWithOpen(inTurn(answer([]), text, { isAnimating: true }));
    expect(document.body).toHaveTextContent("종가 $162.85로, 전일 대비 −2.01%입니다.");
    noPlaceholder();
    expect(screen.queryByRole("button")).toBeNull();
    rerender(inTurn(answer([quote]), text, { isAnimating: true }));
    expect(screen.getAllByTestId("number-chip").map((chip) => chip.textContent)).toEqual(["$162.85"]);
    noPlaceholder();
  });

  it("turns a figure into its chip once the answer settles, and leaves an unmatched link plain", async () => {
    const checks: NumberCheck[] = [{ link_index: 0, text: "$162.85", evidence_id: quote.id, kind: "data", status: "matched", exact: "162.85", pointer: "/results/0/last_price",
      fields: [{ key: "last_price", value: "162.85", matched: true }] }];
    renderWithOpen(inTurn({ ...answer([quote]), status: "complete" }, text, { mode: "static", numberChecks: checks }));
    expect(await screen.findByRole("button", { name: /\$162\.85/u })).toBeVisible();
    expect(screen.getAllByTestId("number-chip").map((chip) => chip.dataset.status)).toEqual(["matched"]);
    expect(screen.getByText("−2.01%").closest("button")).toBeNull();
    expect(document.body).toHaveTextContent("전일 대비 −2.01%입니다.");
    noPlaceholder();
  });

  it("keeps an unsafe or unreadable link's text without a placeholder, and never makes it a link", () => {
    const unsafe = ["[Script](javascript:alert(1))", "[Page](data:text/html,x)", "[Field](citation_url=ev_x)", "[Scheme](foo:bar)", "[Local](file:///etc/passwd)"].join(" · ");
    for (const view of [render(<MessageResponse mode="static">{unsafe}</MessageResponse>), renderWithOpen(<MessageResponse mode="static">{unsafe}</MessageResponse>)]) {
      expect(view.container).toHaveTextContent("Script · Page · Field · Scheme · Local");
      expect(view.container.textContent).not.toMatch(/blocked/iu);
      expect(view.container.querySelector("a[href]")).toBeNull();
      expect(screen.queryByRole("link")).toBeNull();
      view.unmount();
    }
  });
});
