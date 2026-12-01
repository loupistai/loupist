import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { chooseSelectOption } from "@/test/selectOption";
import i18n from "@/i18n";
import { formatDay } from "@/i18n/format";
import { priceAsOf } from "../market/priceAsOf";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { mockSavedRead } from "../../bridge/mock/assets";
import { commandError } from "../../bridge/mock/commandError";
import { TooltipProvider } from "../ui/tooltip";
import type { ChatThread, LoupistSummary, ScheduledTaskListItem } from "../../types";
import type { AssetPageTarget } from "../../contracts/assets";
import { failedFixture, hanulFixture, nameOnlyFixture, needsConnectionFixture, noCurrencyFixture, noThesisFixture, nvidiaFixture, type AssetFixture } from "../../preview/assets";
import { AssetPage } from "./AssetPage";

const printReader = vi.hoisted(() => vi.fn(async (_source: HTMLElement, _title: string) => undefined));
vi.mock("../print/printDocuments", () => ({ printReader }));
import { InspectorThesis } from "./InspectorThesis";

/** Installs the fixture for the first Loupist and opens its page by id (or by `target`). */
async function fixture(asset: AssetFixture, { target, configure }: { target?: Partial<AssetPageTarget>; configure?: (bridge: MockLoupistBridge, loupist: LoupistSummary) => void } = {}) {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const [loupist] = await bridge.loupistList() as LoupistSummary[];
  bridge.assets.installAsset(asset.asset);
  if (asset.page) bridge.assets.install(loupist!.id, asset.asset.assetId, asset.page);
  if (asset.price) bridge.assets.installPrice(loupist!.id, asset.asset.assetId, asset.price);
  const threads: ChatThread[] = [{ id: "preview-chat", loupist_id: loupist!.id, title: "Hanul margin review", updated_at: "2026-10-28T00:00:00Z", use_memory: true, update_memory: true, messages: [] }];
  configure?.(bridge, loupist!);
  const spies = {
    get: vi.spyOn(bridge, "assetPageGet"), check: vi.spyOn(bridge, "assetPriceCheck"), series: vi.spyOn(bridge, "assetPriceSeries"), seen: vi.spyOn(bridge, "assetPageSeen"),
  };
  const handlers = { onBack: vi.fn(), onAsk: vi.fn(), onOpenChat: vi.fn(), onOpenMap: vi.fn(), onOpenLink: vi.fn(), onOpenSource: vi.fn(), onOpenConnections: vi.fn() };
  const pageAt = (target: Partial<AssetPageTarget> = { assetId: asset.asset.assetId }) =>
    <TooltipProvider><AssetPage bridge={bridge} loupist={loupist!} target={{ loupistId: loupist!.id, ...target }} threads={threads} {...handlers} /></TooltipProvider>;
  const view = render(pageAt(target));
  return { bridge, loupist: loupist!, handlers, spies, user: userEvent.setup(), openTarget: (next: Partial<AssetPageTarget>) => view.rerender(pageAt(next)) };
}

const opened = (name: string) => screen.findByRole("region", { name: i18n.t("assets:page.label", { name }) });
const quote = (page: HTMLElement) => page.querySelector<HTMLElement>(".asset-quote")!;

afterEach(() => { Reflect.deleteProperty(window.navigator, "onLine"); });

it("restores an archived reason to the asset and keeps Undo available after a failed restore", async () => {
  const asset = noThesisFixture();
  const { bridge, loupist, user } = await fixture(asset);
  const page = await opened("Corvane Systems");
  const judgment = "Recurring revenue can cover the refinancing";
  await user.click(within(page).getByRole("button", { name: "Add a reason" }));
  await user.type(within(page).getByRole("textbox", { name: "Your reason" }), judgment);
  await user.click(within(page).getByRole("button", { name: "Save entry" }));
  expect(await within(page).findByText(judgment)).toBeVisible();
  const [entry] = await bridge.journalList({ loupistId: loupist.id });
  const request = { loupistId: loupist.id, journalId: entry!.journalId };
  const archive = vi.spyOn(bridge, "journalArchive");
  await user.click(within(page).getByRole("button", { name: "More for this item" }));
  await user.click(await screen.findByRole("menuitem", { name: "Archive" }));
  await waitFor(() => expect(within(page).queryByText(judgment)).toBeNull());
  expect(archive).toHaveBeenLastCalledWith({ ...request, archived: true });
  const undo = within(page).getByRole("button", { name: "Undo archive" });
  archive.mockRejectedValueOnce(new Error("Workspace is busy"));
  await user.click(undo);
  expect(await within(page).findByText("Couldn't restore this entry. Try again.")).toHaveAttribute("role", "alert");
  await user.click(undo);
  expect(await within(page).findByText(judgment)).toBeVisible();
  expect(archive).toHaveBeenLastCalledWith({ ...request, archived: false });
  expect(undo).not.toBeInTheDocument();
});

it("shows the stored price as the replayed result states it: value, currency, stated date, provider and its source", async () => {
  const asset = hanulFixture();
  const { spies, loupist, user } = await fixture(asset);
  const page = await opened("Hanul Precision");
  const price = quote(page);
  expect(price).toHaveAttribute("data-price-read", "ready");
  expect(price).toHaveTextContent("₩39,920");
  expect(price).toHaveTextContent(`As of ${formatDay(asset.price!.price!.date)} · KRX`);
  expect(within(price).getByRole("button", { name: /^Source 1/u })).toBeVisible();
  // This saved observation has no stated kind.
  expect(price).not.toHaveTextContent(/close|intraday/iu);
  // The listing's reference fields, as stored.
  expect(page.querySelector(".asset-page-meta")).toHaveTextContent("HNP·KS·Following");
  // An existing receipt uses the opening replay and reads its chart.
  expect(spies.get).toHaveBeenCalledWith({ loupistId: loupist.id, assetId: asset.asset.assetId });
  await waitFor(() => expect(spies.seen).toHaveBeenCalledWith({ loupistId: loupist.id, assetId: asset.asset.assetId }));
  await waitFor(() => expect(page.querySelector(".price-chart-line")).not.toBeNull());
  expect(spies.check).not.toHaveBeenCalled();
  await user.click(within(price).getByRole("button", { name: /^Source 1/u }));
  const dialog = await screen.findByRole("dialog", { name: "KRX" });
  expect(within(dialog).getByText(/Hanul Precision \(HNP\) · KRX · daily prices/)).toBeVisible();
  const details = within(dialog).getByText("Details").closest("details")!;
  expect(details.open).toBe(false);
  await user.click(within(dialog).getByText("Details"));
  expect(within(details).getByText(asset.price!.price!.dataset.dataset_id)).toBeVisible();
  expect(within(dialog).queryByText("Stored value")).toBeNull();
});

it.each([
  ["open", "Open", "시가"], ["high", "High", "고가"], ["low", "Low", "저가"],
  ["close", "Close", "종가"], ["adjusted_close", "Adjusted close", "수정 종가"],
  ["last", "Last", "최근 체결가"], ["bid", "Bid", "매수 호가"], ["ask", "Ask", "매도 호가"],
] as const)("shows the stated %s beside the quote date in both languages", async (kind, en, ko) => {
  const asset = nvidiaFixture();
  asset.price!.price!.kind = kind;
  asset.price!.price!.date = "2026-11-19";
  asset.asset.exchangeName = "Nasdaq Global Select Market";
  const { user } = await fixture(asset);
  const page = await opened("NVIDIA CORP");
  const line = quote(page);
  expect(line).toHaveTextContent(`${en} · Nov 19 · Yahoo Finance`);
  expect(page.querySelector(".asset-page-meta")).toHaveTextContent("NVDA·Nasdaq Global Select Market");
  await user.click(within(line).getByRole("button"));
  const dialog = await screen.findByRole("dialog", { name: "Yahoo Finance" });
  expect(dialog).toHaveAccessibleDescription(`${en} · Nov 19`);
  try {
    await act(() => i18n.changeLanguage("ko"));
    const date = formatDay("2026-11-19");
    expect(line).toHaveTextContent(`${ko} · ${date} · Yahoo Finance`);
    expect(dialog).toHaveAccessibleDescription(`${ko} · ${date}`);
  } finally { await act(() => i18n.changeLanguage("en")); }
});

it("opens the stored provider URL from the price source", async () => {
  const asset = hanulFixture();
  const sourceUrl = "https://data.krx.co.kr/price";
  asset.price!.price!.sourceUrl = sourceUrl;
  const { handlers, user } = await fixture(asset);
  await user.click(within(quote(await opened("Hanul Precision"))).getByRole("button", { name: /^Source 1/u }));
  expect(handlers.onOpenLink).toHaveBeenCalledWith(sourceUrl);
});

it("uses the localized listing country in the asset header, source and World inspector", async () => {
  const asset = hanulFixture();
  asset.asset.exchangeName = "South Korea";
  const { bridge, loupist, user } = await fixture(asset);
  const page = await opened("Hanul Precision");
  const meta = page.querySelector(".asset-page-meta");
  expect(meta).toHaveTextContent("South Korea");
  await user.click(within(quote(page)).getByRole("button", { name: /^Source 1/u }));
  const dialog = await screen.findByRole("dialog", { name: "KRX" });
  render(<InspectorThesis bridge={bridge} loupistId={loupist.id} entityId={asset.page!.entityId!} />);
  try {
    await act(() => i18n.changeLanguage("ko"));
    expect(meta).toHaveTextContent("대한민국");
    expect(dialog).toHaveTextContent("대한민국");
    await waitFor(() => expect(document.querySelector(".asset-thesis-summary")).toHaveTextContent("대한민국"));
  } finally { await act(() => i18n.changeLanguage("en")); }
});

it("words a provider's stated time and draws a year of history points", async () => {
  const asset = nvidiaFixture();
  await fixture(asset);
  const page = await opened("NVIDIA CORP");
  const stated = asset.price!.price!.date;
  expect(quote(page).querySelector("[data-price-date]")).toHaveTextContent(`${priceAsOf(stated)} · Yahoo Finance`);
  const ranges = await within(page).findByRole("group", { name: "Range" });
  expect(within(ranges).getAllByRole("button").map(button => button.textContent)).toEqual(["1W", "1M", "3M", "6M", "1Y"]);
  // A year of points opens at the widest available range.
  const oneYear = within(ranges).getByRole("button", { name: "1 year" });
  expect(oneYear).toHaveAttribute("aria-pressed", "true");
  expect(oneYear).toHaveAttribute("data-active", "true");
});

it.each([[83_155_048, "83,155,048"], [1093.8299560546875, "1,093.83"], [0.000012345678912, "0.0000123457"]])("bounds the precision of a currencyless price %s and adds no display-currency line", async (value, expected) => {
  const asset = noCurrencyFixture();
  asset.price!.price!.value = value;
  await fixture(asset);
  const page = await opened("Harbor Fund");
  expect(quote(page).querySelector(".market-price")?.textContent).toBe(expected);
  expect(page.querySelector("[data-converted-amount]")).toBeNull();
  // Neither the result nor the listing states a currency: the line says so after the number.
  expect(quote(page).querySelector("[data-price-currency=unknown]")).toHaveTextContent("Currency unknown");
});

it("says the currency is unknown in Korean on the line and in the receipt", async () => {
  await i18n.changeLanguage("ko");
  try {
    const { user } = await fixture(noCurrencyFixture());
    const line = quote(await opened("Harbor Fund"));
    expect(line.querySelector("[data-price-currency=unknown]")).toHaveTextContent("통화 알 수 없음");
    await user.click(within(line).getByRole("button"));
    expect((await screen.findByRole("dialog")).querySelector("[data-price-currency=unknown]")).toHaveTextContent("통화 알 수 없음");
  } finally { await i18n.changeLanguage("en"); }
});

it("names the listing as the currency's source in the receipt when the result states none", async () => {
  const asset = nvidiaFixture();
  asset.price!.price = { ...asset.price!.price!, currency: "USD", currencySource: "listing" };
  const { user } = await fixture(asset);
  const line = quote(await opened("NVIDIA CORP"));
  expect(line.querySelector("[data-price-currency]")).toBeNull();
  await user.click(within(line).getByRole("button"));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("Currency")).toBeVisible();
  expect(dialog.querySelector("[data-price-currency=listing]")).toHaveTextContent(/^USD, from the listing on .+; the price result states none\.$/u);
});

it("shows the same localized quote in the receipt with its exact stored value below", async () => {
  const asset = nvidiaFixture();
  asset.price!.price!.value = 1093.8299560546875;
  await i18n.changeLanguage("ko");
  try {
    const { user } = await fixture(asset);
    const line = quote(await opened("NVIDIA CORP"));
    expect(line.querySelector(".market-price")).toHaveTextContent("US$1,093.83");
    await user.click(within(line).getByRole("button"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("US$1,093.83")).toBeVisible();
    expect(within(dialog).getByText("저장된 값")).toBeVisible();
    expect(within(dialog).getByText("1093.8299560546875")).toBeVisible();
  } finally { await i18n.changeLanguage("en"); }
});

it("replays on Check now without reuse and shows what the replay stated", async () => {
  const asset = nvidiaFixture();
  const { spies, loupist, user } = await fixture(asset);
  const page = await opened("NVIDIA CORP");
  await user.click(within(page).getByRole("button", { name: "Check now" }));
  await waitFor(() => expect(quote(page)).toHaveTextContent("$160.42"));
  expect(spies.check).toHaveBeenCalledTimes(1);
  expect(spies.check).toHaveBeenCalledWith({ loupistId: loupist.id, assetId: asset.asset.assetId });
  // The `assets-changed` the replay emitted reread the page and never started another check.
  await waitFor(() => expect(spies.get).toHaveBeenCalledWith({ loupistId: loupist.id, assetId: asset.asset.assetId, storedOnly: true }));
  await waitFor(() => expect(spies.series).toHaveBeenCalledWith({ loupistId: loupist.id, assetId: asset.asset.assetId, storedOnly: true }));
  expect(spies.check).toHaveBeenCalledTimes(1);
});

it("automatically loads a followed listing's first price and chart", async () => {
  const asset = noThesisFixture();
  const { bridge, loupist, spies } = await fixture(asset, { configure: bridge => {
    const getPage = bridge.assetPageGet.bind(bridge);
    bridge.assetPriceCheck = async request => {
      expect((await getPage(request)).savedRead).toBeNull();
      bridge.assets.installPrice(request.loupistId, request.assetId, {
        price: {
          value: 18.4, kind: "close", date: "2026-11-18", currency: "USD", currencySource: "result",
          provider: "yfinance", sourceUrl: "https://finance.yahoo.com/quote/CRVN/history/",
          dataset: { dataset_id: "test-price", revision: 1, digest: "test" },
        },
        savedRead: mockSavedRead("ready", "equity_price_historical", true),
        points: [{ date: "2026-11-17", value: 18 }, { date: "2026-11-18", value: 18.4 }],
      });
      return getPage(request);
    };
  } });
  const page = await opened("Corvane Systems");
  await waitFor(() => expect(quote(page)).toHaveTextContent("$18.40"));
  await waitFor(() => expect(page.querySelector(".price-chart-line")).not.toBeNull());
  expect(spies.check).toHaveBeenCalledExactlyOnceWith({ loupistId: loupist.id, assetId: asset.asset.assetId });
  act(() => bridge.assets.finishSetup(loupist.id, asset.asset.assetId));
  expect(spies.check).toHaveBeenCalledTimes(1);
});

it("shows the delegated setup status until a followed listing's price arrives", async () => {
  const asset = noThesisFixture();
  const { bridge, loupist } = await fixture(asset);
  const page = await opened("Corvane Systems");
  expect(page.querySelector(".price-chart")).toBeNull();
  const note = await waitFor(() => { const element = quote(page).querySelector<HTMLElement>('[data-price-note="setup"]'); expect(element).not.toBeNull(); return element!; });
  expect(note).toHaveTextContent(`${loupist.name} is looking for a way to read the price of Corvane Systems.`);
  expect(within(page).getByRole("button", { name: "Check now" })).toHaveAttribute("aria-disabled", "true");
  // The line offers no second, disabled way to do what is already running.
  expect(within(note).queryByRole("button")).toBeNull();
  expect(bridge.assets.setups.at(-1)).toEqual({ loupistId: loupist.id, assetIds: [asset.asset.assetId], reason: "check" });
  // The delegated run saved a read; the host's event brings the price and the note goes.
  bridge.assets.installPrice(loupist.id, asset.asset.assetId, { price: { value: 18.4, date: "2026-11-18", currency: "USD", currencySource: "result", provider: "fmp", sourceUrl: null, dataset: { dataset_id: "test-price", revision: 1, digest: "test" } }, savedRead: mockSavedRead("ready") });
  act(() => bridge.assets.finishSetup(loupist.id, asset.asset.assetId));
  await waitFor(() => expect(quote(page)).toHaveTextContent("$18.40"));
  expect(quote(page).querySelector("[data-price-note]")).toBeNull();
  expect(within(page).getByRole("button", { name: "Check now" })).not.toHaveAttribute("aria-disabled");
});

it("keeps the newly opened asset when the previous asset's automatic check finishes", async () => {
  let finish = () => {};
  const held = new Promise<void>(resolve => { finish = resolve; });
  const first = noThesisFixture();
  const { bridge, loupist, openTarget, spies } = await fixture(first, { configure: bridge => {
    bridge.assetPriceCheck = async request => {
      await held;
      return bridge.assetPageGet(request);
    };
  } });
  const oldPage = await opened("Corvane Systems");
  await waitFor(() => expect(within(oldPage).getByRole("button", { name: "Check now" })).toHaveAttribute("aria-busy", "true"));
  expect(spies.check).toHaveBeenCalledExactlyOnceWith({ loupistId: loupist.id, assetId: first.asset.assetId });

  const second = nvidiaFixture();
  bridge.assets.installAsset(second.asset);
  bridge.assets.installPrice(loupist.id, second.asset.assetId, second.price!);
  openTarget({ assetId: second.asset.assetId });
  const newPage = await opened("NVIDIA CORP");
  await act(async () => { finish(); });
  expect(within(newPage).getByRole("button", { name: "Check now" })).not.toHaveAttribute("aria-busy");
  expect(quote(newPage)).toHaveTextContent("$160.00");
  expect(oldPage).not.toBeInTheDocument();
});

it("draws the stored chart even while a separate history refresh is pending", async () => {
  let finish = () => {};
  const live = new Promise<[]>((resolve) => { finish = () => resolve([]); });
  const { spies } = await fixture(nvidiaFixture(), { configure: bridge => {
    const stored = bridge.assetPriceSeries.bind(bridge);
    bridge.assetPriceSeries = request => request.storedOnly ? stored(request) : live;
  } });
  const page = await opened("NVIDIA CORP");
  await waitFor(() => expect(page.querySelector(".price-chart-line")).toBeVisible());
  expect(spies.series.mock.calls.some(([request]) => !request.storedOnly)).toBe(true);
  await act(async () => { finish(); });
});

it("offline: keeps a followed listing's Korean empty state without starting a price check", async () => {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
  await i18n.changeLanguage("ko");
  try {
    const { spies, loupist } = await fixture(noThesisFixture());
    const note = quote(await opened("Corvane Systems")).querySelector('[data-price-note="none"]');
    expect(note).toHaveTextContent("지금 확인 또는 가격 찾기를 누르면");
    expect(note).toHaveTextContent("방법을 찾지 못하면 봇에서 이유를 알려 드립니다.");
    expect(note).not.toHaveTextContent("관심 자산에 추가");
    expect(spies.check).not.toHaveBeenCalled();
    expect(spies.get).toHaveBeenCalledWith({ loupistId: loupist.id, assetId: noThesisFixture().asset.assetId, storedOnly: true });
    expect(spies.series).toHaveBeenCalledWith({ loupistId: loupist.id, assetId: noThesisFixture().asset.assetId, storedOnly: true });
  } finally {
    await i18n.changeLanguage("en");
  }
});

it("tells the app header the name it shows: a Korean listing's Korean name in Korean", async () => {
  await i18n.changeLanguage("ko");
  try {
    const asset = hanulFixture();
    const onName = vi.fn();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const [loupist] = await bridge.loupistList() as LoupistSummary[];
    bridge.assets.installAsset(asset.asset);
    bridge.assets.install(loupist!.id, asset.asset.assetId, asset.page!);
    const map = await bridge.knowledgeMap({ loupistId: loupist!.id, maxNodes: 1000 });
    vi.spyOn(bridge, "knowledgeMap").mockResolvedValue({ ...map, nodes: [{ id: asset.page!.entityId!, kind: "entity", label: asset.asset.name, localNames: ["한울정밀"], entityKind: "Organization", degree: 1, watched: false }] });
    render(<TooltipProvider><AssetPage bridge={bridge} loupist={loupist!} target={{ loupistId: loupist!.id, assetId: asset.asset.assetId, name: asset.asset.name }} threads={[]}
      onBack={vi.fn()} onAsk={vi.fn()} onOpenChat={vi.fn()} onOpenMap={vi.fn()} onOpenLink={vi.fn()} onOpenSource={vi.fn()} onOpenConnections={vi.fn()} onName={onName} /></TooltipProvider>);
    expect(await screen.findByRole("heading", { level: 1, name: "한울정밀" })).toBeInTheDocument();
    await waitFor(() => expect(onName).toHaveBeenLastCalledWith("한울정밀"));
  } finally {
    await i18n.changeLanguage("en");
  }
});

it("keeps the last good price and tries setup only after the saved read fails again", async () => {
  const asset = failedFixture();
  const { bridge, loupist, user } = await fixture(asset);
  const page = await opened("Hanul Precision");
  expect(quote(page)).toHaveAttribute("data-price-read", "failed");
  expect(quote(page)).toHaveTextContent("₩39,920");
  expect(quote(page).querySelector('[data-price-note="failed"]')).toHaveTextContent("The latest read from");
  await user.click(within(quote(page)).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(bridge.assets.setups.at(-1)?.reason).toBe("check"));
  expect(within(page).getByRole("button", { name: "Check now" })).toHaveAttribute("aria-disabled", "true");
  act(() => bridge.assets.finishSetup(loupist.id, asset.asset.assetId));
  await waitFor(() => expect(within(page).getByRole("button", { name: "Check now" })).not.toHaveAttribute("aria-disabled"));
});

it("keeps focus in the price line when the action pressed there gives way to the setup note", async () => {
  const asset = failedFixture();
  const { user } = await fixture(asset);
  const page = await opened("Hanul Precision");
  const retry = within(quote(page)).getByRole("button", { name: "Try again" });
  await user.click(retry);
  const note = await waitFor(() => { const element = quote(page).querySelector<HTMLElement>('[data-price-note="setup"]'); expect(element).not.toBeNull(); return element!; });
  await waitFor(() => expect(note).toHaveFocus());
});

it("keeps focus on Check now while it checks", async () => {
  const { bridge, user, spies } = await fixture(nvidiaFixture(), { configure: bridge => { bridge.assets.checkHold = true; } });
  const page = await opened("NVIDIA CORP");
  const check = within(page).getByRole("button", { name: "Check now" });
  await user.click(check);
  await waitFor(() => expect(check).toHaveAttribute("aria-busy", "true"));
  expect(check).toHaveFocus();
  // A second press while busy sends nothing more.
  await user.click(check);
  expect(spies.check).toHaveBeenCalledTimes(1);
  bridge.assets.checkHold = false;
  await waitFor(() => expect(check).not.toHaveAttribute("aria-busy"));
});

it("names the Loupist when a failed saved read never stated a price", async () => {
  const asset = failedFixture();
  asset.price!.price = null;
  const { loupist } = await fixture(asset);
  const page = await opened("Hanul Precision");
  const note = quote(page).querySelector<HTMLElement>('[data-price-note="failed"]')!;
  expect(note).toHaveTextContent(`${loupist.name} couldn't read the price last time.`);
  expect(note).not.toHaveTextContent("{{");
  expect(within(note).getByRole("button", { name: "Try again" })).toBeVisible();
});

it("recovers a failed saved read with one replay and skips price setup", async () => {
  const asset = failedFixture();
  asset.price!.replay = "ready";
  const { bridge, user } = await fixture(asset);
  const page = await opened("Hanul Precision");
  await user.click(within(page).getByRole("button", { name: "Check now" }));
  await waitFor(() => expect(quote(page)).toHaveAttribute("data-price-read", "ready"));
  expect(bridge.assets.setups).toHaveLength(0);
});

it("tells the user to follow an unfollowed asset before delegating tracking to Bot", async () => {
  const asset = hanulFixture();
  asset.asset.followed = false;
  await fixture(asset);
  const page = await opened("Hanul Precision");
  expect(await within(page).findByText("Follow Hanul Precision to have Bot watch or learn about it on a schedule.")).toBeVisible();
  expect(within(page).queryByRole("switch")).toBeNull();
});

it("asks the user to follow an unfollowed asset when checking its price", async () => {
  const asset = noThesisFixture();
  asset.asset.followed = false;
  const { bridge, spies, user } = await fixture(asset);
  const page = await opened("Corvane Systems");
  expect(spies.check).not.toHaveBeenCalled();
  await user.click(within(page).getByRole("button", { name: "Check now" }));
  expect(await within(quote(page)).findByRole("status")).toHaveTextContent("Follow this asset to check its price.");
  expect(bridge.assets.setups).toHaveLength(0);
});

it("keeps the last price when the read's connection is off, and leads to Connections", async () => {
  const { handlers, user } = await fixture(needsConnectionFixture());
  const page = await opened("NVIDIA CORP");
  const note = quote(page).querySelector<HTMLElement>('[data-price-note="needs-connection"]')!;
  expect(note).toHaveTextContent("Market data is off for this Loupist, so this is the last price it read.");
  await user.click(within(note).getByRole("button", { name: "Open Connections" }));
  expect(handlers.onOpenConnections).toHaveBeenCalledTimes(1);
});

it("shows the no-account status after an automatic check and does not retry", async () => {
  const { bridge, spies, loupist } = await fixture(noThesisFixture(), { configure: bridge => {
    bridge.assetPriceCheck = () => Promise.reject(commandError("provider_unavailable", "No model is connected."));
  } });
  const page = await opened("Corvane Systems");
  // The settings page as the sidebar names it.
  expect(await within(page).findByRole("alert")).toHaveTextContent(`${loupist.name} needs an AI account to find a price. Connect one in Settings › AI accounts.`);
  act(() => bridge.assets.finishSetup(loupist.id, noThesisFixture().asset.assetId));
  await waitFor(() => expect(spies.get).toHaveBeenCalledTimes(2));
  expect(spies.check).toHaveBeenCalledTimes(1);
});

it("offline: shows the stored price and leaves Check now unavailable", async () => {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
  const { spies } = await fixture(hanulFixture());
  const page = await opened("Hanul Precision");
  expect(page.querySelector(".asset-page-offline")).toBeVisible();
  // "Needs a connection" would read as a data connection; the network is what is missing.
  expect(page.querySelector(".asset-page-offline")).toHaveTextContent("Check now works again when you're back online.");
  expect(within(page.querySelector(".asset-page-header")!).getByRole("button", { name: "Check now" })).toBeDisabled();
  expect(spies.check).not.toHaveBeenCalled();
});

it("opens a saved link by its ticker, or says why it cannot", async () => {
  const asset = hanulFixture();
  const { spies, loupist } = await fixture(asset, { target: { ticker: "HNP" } });
  await opened("Hanul Precision");
  expect(spies.get).toHaveBeenCalledWith({ loupistId: loupist.id, ticker: "HNP" });

  document.body.innerHTML = "";
  await fixture(asset, { target: { ticker: "GONE", name: "Gone Corp" } });
  expect(await screen.findByRole("status")).toHaveTextContent("Loupist doesn't track an asset with the ticker GONE.");

  document.body.innerHTML = "";
  await fixture(asset, { target: { ticker: "HNP" }, configure: bridge => bridge.assets.installAsset({ name: "Hanul Works", ticker: "HNP", exchange: "KQ" }) });
  expect(await screen.findByRole("status")).toHaveTextContent("More than one asset you follow has the ticker HNP.");
});

it("follows an unfollowed asset by its id", async () => {
  const asset = { ...noThesisFixture(), asset: { ...noThesisFixture().asset, followed: false } };
  const { bridge, loupist, user } = await fixture(asset);
  const follow = vi.spyOn(bridge, "assetFollow");
  const page = await opened("Corvane Systems");
  await user.click(within(page).getByRole("button", { name: "Follow" }));
  expect(follow).toHaveBeenCalledWith({ loupistId: loupist.id, assetId: asset.asset.assetId });
  await waitFor(() => expect(page.querySelector(".asset-page-meta")).toHaveTextContent("Following"));
});

it("undoes the Loupist's latest move by its id, and unlinks the page from its World entity", async () => {
  const asset = hanulFixture();
  const { bridge, loupist, user, handlers } = await fixture(asset);
  const undo = vi.spyOn(bridge, "assetVerdictUndo");
  const unlink = vi.spyOn(bridge, "assetEntitySet");
  const page = await opened("Hanul Precision");
  expect(within(page).getByRole("heading", { name: "Thesis history" }).parentElement).toHaveTextContent("Holding up → Weakening · the quarterly report shows operating margin 14.8%");
  await user.click(within(page).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(undo).toHaveBeenCalledWith({ loupistId: loupist.id, assetId: asset.asset.assetId, moveId: "preview-move-1" }));
  await waitFor(() => expect(within(page).queryByRole("button", { name: "Undo" })).toBeNull());

  expect(page.querySelector(".asset-lines-card")).toHaveTextContent("World · 2 suppliers, 3 customers");
  await user.click(within(page).getByRole("button", { name: "Open" }));
  expect(handlers.onOpenMap).toHaveBeenCalledWith("map-entity-00");
  await user.click(within(page).getByRole("button", { name: "Not this company" }));
  expect(unlink).toHaveBeenCalledWith({ loupistId: loupist.id, assetId: asset.asset.assetId, entityId: null });
  await waitFor(() => expect(page.querySelector(".asset-lines-card")).toBeNull());
});

it("puts a question into Bot's composer naming the listing, or the name alone without one", async () => {
  const { handlers, user } = await fixture(nvidiaFixture());
  const page = await opened("NVIDIA CORP");
  expect(within(page).getByRole("textbox", { name: "Ask about NVIDIA CORP" })).toHaveAttribute("placeholder", "Ask about NVIDIA CORP");
  await user.type(within(page).getByRole("textbox", { name: "Ask about NVIDIA CORP" }), "What moved it?{Enter}");
  expect(handlers.onAsk).toHaveBeenLastCalledWith("NVIDIA CORP (NVDA, US) What moved it?");

  document.body.innerHTML = "";
  const local = await fixture(nameOnlyFixture());
  const named = await opened(nameOnlyFixture().asset.name);
  await local.user.click(within(named).getByRole("button", { name: "What changed recently" }));
  expect(local.handlers.onAsk).toHaveBeenLastCalledWith(`${nameOnlyFixture().asset.name} What changed recently`);
  expect(named.querySelector(".asset-page-meta")).toHaveTextContent(/^Following$/u);
  // A long name: the heading shows it whole under the pointer, and the field's placeholder keeps its purpose in view.
  const longName = nameOnlyFixture().asset.name;
  expect(within(named).getByRole("heading", { level: 1 })).toHaveAttribute("title", longName);
  expect(within(named).getByRole("textbox", { name: `Ask about ${longName}` })).toHaveAttribute("placeholder", "Ask a question about it");
});

it("pauses Track daily via coordinated unfollow when stopping following, with the option checked (P1-02)", async () => {
  const asset = nvidiaFixture();
  const { bridge, loupist, user } = await fixture(asset, { configure: bridge => {
    vi.spyOn(bridge, "scheduledTasksList").mockResolvedValue([{
      kind: "learning", id: "daily", preset: "asset-daily", loupist_id: "loupist-quality", revision: 4, title: "Track daily", prompt: "",
      schedule: { kind: "daily", hour: 7, minute: 0, timezone: "UTC" }, target: { kind: "new_chat" }, session_thread_id: null,
      model_profile_id: "", thinking_level: "", run_options: {}, use_memory: true, update_memory: false,
      status: "active", next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null,
      awaiting_confirmation: false, latest_run: null, subjects: [{ asset: asset.asset.assetId }],
    }]);
  } });
  const coordinated = vi.spyOn(bridge, "assetUnfollowWithTrackDaily").mockResolvedValue({ unfollowed: true, taskPaused: true });
  const page = await opened("NVIDIA CORP");
  const stopBtn = await within(page).findByRole("button", { name: "Stop following NVIDIA CORP" });
  await waitFor(() => expect(stopBtn).toBeEnabled());
  await user.click(stopBtn);
  const dialog = await screen.findByRole("dialog", { name: "Stop following NVIDIA CORP?" });
  expect(within(dialog).getByRole("checkbox", { name: "Also pause Track daily for NVIDIA CORP?" })).toBeChecked();
  await user.click(within(dialog).getByRole("button", { name: "Stop following" }));
  await waitFor(() => expect(coordinated).toHaveBeenCalledExactlyOnceWith({
    loupistId: loupist.id,
    assetId: asset.asset.assetId,
    pause: { taskId: "daily", expectedRevision: 4 },
  }));
});

it("refuses unfollow on AssetPage when task list read fails and offers retry (P2-02)", async () => {
  const asset = nvidiaFixture();
  let failTasks = true;
  const { bridge, user } = await fixture(asset, { configure: bridge => {
    vi.spyOn(bridge, "scheduledTasksList").mockImplementation(() => failTasks ? Promise.reject(new Error("boom")) : Promise.resolve([]));
  } });
  const coordinated = vi.spyOn(bridge, "assetUnfollowWithTrackDaily");
  const page = await opened("NVIDIA CORP");
  await user.click(await within(page).findByRole("button", { name: "Stop following NVIDIA CORP" }));
  expect(await within(page).findByRole("alert")).toHaveTextContent("Couldn't check daily learning for NVIDIA CORP. Retry before unfollowing.");
  expect(coordinated).not.toHaveBeenCalled();
  failTasks = false;
  await user.click(within(within(page).getByRole("alert")).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(within(page).queryByRole("alert")).toBeNull());
});

it("submits the captured Track daily task revision even if an asset refresh resets or replaces tasks during confirmation (Finding 1)", async () => {
  const asset = nvidiaFixture();
  let resolvePendingRefresh: ((rows: ScheduledTaskListItem[]) => void) | undefined;
  let holdRefresh = false;
  let heldCalls = 0;
  const taskRev = (loupistId: string, revision: number): ScheduledTaskListItem => ({
    kind: "learning", id: "daily", preset: "asset-daily", loupist_id: loupistId, revision, title: "Track daily", prompt: "",
    schedule: { kind: "daily", hour: 7, minute: 0, timezone: "UTC" }, target: { kind: "new_chat" }, session_thread_id: null,
    model_profile_id: "", thinking_level: "", run_options: {}, use_memory: true, update_memory: false,
    status: "active", next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null,
    awaiting_confirmation: false, latest_run: null, subjects: [{ asset: asset.asset.assetId }],
  });
  const { bridge, loupist, user } = await fixture(asset, { configure: (bridge, loupist) => {
    vi.spyOn(bridge, "scheduledTasksList").mockImplementation(() => {
      if (!holdRefresh) return Promise.resolve([taskRev(loupist.id, 4)]);
      heldCalls += 1;
      return new Promise((resolve) => { resolvePendingRefresh = resolve; });
    });
  } });
  const coordinated = vi.spyOn(bridge, "assetUnfollowWithTrackDaily")
    .mockResolvedValueOnce({ unfollowed: false, taskPaused: false, issue: "task_changed" });
  const page = await opened("NVIDIA CORP");
  const stopBtn = await within(page).findByRole("button", { name: "Stop following NVIDIA CORP" });
  await waitFor(() => expect(stopBtn).toBeEnabled());
  await user.click(stopBtn);
  const dialog = await screen.findByRole("dialog", { name: "Stop following NVIDIA CORP?" });

  // Trigger an asset refresh while the confirm dialog is open (which starts a deferred tasks reload).
  holdRefresh = true;
  act(() => bridge.assets.changed());
  await waitFor(() => expect(heldCalls).toBeGreaterThanOrEqual(1));

  // Even while tasks refresh is pending (tasks === null), confirming submits the captured revision 4!
  await user.click(within(dialog).getByRole("button", { name: "Stop following" }));
  await waitFor(() => expect(coordinated).toHaveBeenCalledExactlyOnceWith({
    loupistId: loupist.id,
    assetId: asset.asset.assetId,
    pause: { taskId: "daily", expectedRevision: 4 },
  }));
  // Resolve the deferred refresh with newer revision 5; host already received captured revision 4.
  await act(async () => { resolvePendingRefresh?.([taskRev(loupist.id, 5)]); });
  expect(await within(page).findByRole("alert")).toHaveTextContent("Daily learning for NVIDIA CORP changed. Check again before unfollowing.");
});

it("opens owner-scoped saved source for a dataset-backed calculation upstream and explicit unavailable state for legacy calculations via keyboard (Finding 7)", async () => {
  const asset = nvidiaFixture();
  asset.page = {
    ...(asset.page ?? {}),
    history: [{
      moveId: "m-legacy-and-dataset",
      assetId: asset.asset.assetId,
      from: "holding",
      to: "weakening",
      factDate: "2026-11-20",
      reason: "Margin and historical check",
      actor: "loupist",
      atMs: 1_700_000_000_000,
      undone: false,
      evidence: [
        {
          tool: "calculate",
          title: "Legacy margin note",
          date: "2026-10-01",
        },
        {
          tool: "calculate",
          title: "Dataset margin calc",
          date: "2026-11-20",
          calculation: {
            evidenceId: "ev_calc_2",
            contentSha256: "calc-sha",
            operation: "ratio",
            formulas: ["gp / rev = 0.70"],
            inputs: { gp: 70, rev: 100 },
            upstream: [{
              evidenceId: "ev_ds_1",
              contentSha256: "digest-ds-1",
              title: "Saved Q3 Dataset",
              url: null,
              provider: "sec",
              dataset: { dataset_id: "src-dataset-q3", revision: 2, digest: "digest-ds-1" },
            }],
          },
        },
      ],
    }],
  };
  const { handlers, user } = await fixture(asset, { configure: (bridge, loupist) => {
    const realCatalog = bridge.knowledgeCatalog.bind(bridge);
    vi.spyOn(bridge, "knowledgeCatalog").mockImplementation(async req => {
      const cat = await realCatalog(req);
      return {
        ...cat,
        loupistId: loupist.id,
        sources: [
          ...cat.sources,
          {
            recordId: "src-dataset-q3",
            kind: "source",
            title: "Saved Q3 Dataset",
            revisionId: "rev-2",
            revisionDigest: "digest-ds-1",
            readOnly: false,
            indexingState: "snapshot_only",
            objects: [{ id: "ev_ds_1", title: "Saved Q3 Dataset" }],
          },
        ],
      };
    });
  } });
  const page = await opened("NVIDIA CORP");

  // 1) Legacy calculation citation activated by keyboard shows explicit unavailable notice.
  const legacyChip = await within(page).findByRole("button", { name: /Legacy margin note/u });
  legacyChip.focus();
  await user.keyboard("{Enter}");
  const legacyDialog = await screen.findByTestId("asset-calculation-dialog");
  expect(legacyDialog).toHaveTextContent("Legacy margin note");
  expect(legacyDialog.querySelector("[data-calculation-unavailable]")).toHaveTextContent("Details for this historical source are no longer saved.");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByTestId("asset-calculation-dialog")).toBeNull());

  // 2) Dataset-backed calculation citation activated by keyboard wires to owner-scoped source reader.
  const calcChip = await within(page).findByRole("button", { name: /Dataset margin calc/u });
  calcChip.focus();
  await user.keyboard("{Enter}");
  const calcDialog = await screen.findByTestId("asset-calculation-dialog");
  const openSaved = await within(calcDialog).findByRole("button", { name: "Open saved source" });
  openSaved.focus();
  await user.keyboard("{Enter}");
  expect(handlers.onOpenSource).toHaveBeenCalledExactlyOnceWith("src-dataset-q3");
});

it("opens a retained calculation snapshot dialog when activating a calculation citation with no public URL (P1-07)", async () => {
  const asset = nvidiaFixture();
  asset.page = {
    ...(asset.page ?? {}),
    history: [{
      moveId: "m-calc",
      assetId: asset.asset.assetId,
      from: "holding",
      to: "weakening",
      factDate: "2026-11-20",
      reason: "Gross margin compressed below threshold",
      actor: "loupist",
      atMs: 1_700_000_000_000,
      undone: false,
      evidence: [{
        tool: "calculate",
        title: "Gross margin calculation",
        date: "2026-11-20",
        calculation: {
          evidenceId: "ev_calc_1",
          contentSha256: "abc123",
          operation: "ratio",
          formulas: ["gross_profit / revenue = 0.684"],
          inputs: { gross_profit: 68.4, revenue: 100 },
          upstream: [{
            evidenceId: "ev_src_1",
            contentSha256: "def456",
            title: "Q3 10-Q Income Statement",
            url: null,
            provider: "sec",
            dataset: { dataset_id: "sec_10q_q3", revision: 2, digest: "sha256:999" },
          }],
        },
      }],
    }],
  };
  const { user } = await fixture(asset);
  const page = await opened("NVIDIA CORP");
  const chip = await within(page).findByRole("button", { name: /Gross margin calculation/u });
  await user.click(chip);
  const dialog = await screen.findByTestId("asset-calculation-dialog");
  expect(dialog).toHaveTextContent("Gross margin calculation");
  expect(dialog).toHaveTextContent("gross_profit / revenue = 0.684");
  expect(dialog).toHaveTextContent("68.4");
  expect(dialog).toHaveTextContent("Q3 10-Q Income Statement");
  expect(dialog).toHaveTextContent("sec_10q_q3");
});

it("shows a loading state for price history while that read is still open", async () => {
  let release: (points: []) => void = () => {};
  const gate = new Promise<[]>(resolve => { release = resolve; });
  await fixture(nvidiaFixture(), { configure: bridge => { vi.spyOn(bridge, "assetPriceSeries").mockReturnValue(gate); } });
  const page = await opened("NVIDIA CORP");
  expect(page.querySelector(".price-chart")).toBeNull();
  expect(await within(page).findByText("Getting price history…")).toBeVisible();
  expect(page.querySelector(".asset-chart-skeleton")).toBeVisible();
  act(() => release([]));
  await waitFor(() => expect(page.querySelector(".asset-chart-skeleton")).toBeNull());
  expect(page).toHaveTextContent("No price history saved yet. Check now reads it.");
});

it("prints the drawn page and shows the briefing's error line when printing fails", async () => {
  const { user } = await fixture(nvidiaFixture());
  const page = await opened("NVIDIA CORP");
  await user.click(within(page).getByRole("button", { name: "Print or save as PDF…" }));
  expect(printReader).toHaveBeenCalledWith(page, expect.stringMatching(/^NVIDIA CORP · /));
  printReader.mockRejectedValueOnce(new Error("blocked"));
  await user.click(within(page).getByRole("button", { name: "Print or save as PDF…" }));
  expect(await within(page).findByRole("alert")).toHaveTextContent("Couldn’t open printing. Try again.");
});

it("withholds the verdict until a thesis has a recorded review", async () => {
  const asset = nameOnlyFixture();
  await fixture(asset);
  const page = await opened(asset.asset.name);
  expect(within(page).getByText("Not reviewed yet")).toBeVisible();
  expect(within(page).queryByText("Holding up")).toBeNull();
});

it("saves the direction picked for a thesis line", async () => {
  const asset = hanulFixture();
  const { bridge, user } = await fixture(asset);
  const create = vi.spyOn(bridge, "journalCreate");
  const page = await opened(asset.asset.name);
  await user.click(within(page).getByRole("button", { name: "Add a line" }));
  const form = within(page).getByRole("form", { name: "Add a line" });
  await user.type(within(form).getByRole("textbox", { name: "What to watch" }), "Margin falls");
  await user.type(within(form).getByRole("textbox", { name: "Metric" }), "Margin");
  await user.type(within(form).getByRole("spinbutton", { name: "Threshold" }), "50");
  await chooseSelectOption(user, within(form).getByRole("combobox", { name: "Direction" }), "Below");
  await user.click(within(form).getByRole("button", { name: "Save entry" }));
  await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ check: expect.objectContaining({ direction: "below", threshold: 50 }) })));
});

it("hides the Figures card on the asset page when no structured figures exist", async () => {
  const asset = nvidiaFixture();
  const { bridge } = await fixture(asset, { configure: bridge => {
    vi.spyOn(bridge, "knowledgeEntityFigures").mockResolvedValue({ asOf: null, rows: [] });
  } });
  const page = await opened("NVIDIA CORP");
  await waitFor(() => expect(bridge.knowledgeEntityFigures).toHaveBeenCalled());
  expect(within(page).queryByRole("region", { name: "Figures" })).toBeNull();
  expect(within(page).queryByText("No structured figures yet")).toBeNull();
});
