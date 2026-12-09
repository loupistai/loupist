import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import type { MockLoupistBridge } from "../../bridge/mockBridge";
import { createOwnedMockChatBridge } from "../../test/mockChatFixture";
import type { AssetPage } from "../../contracts/assets";
import type { LoupistSummary, ScheduledTaskListItem } from "../../types";
import { AssetPageOpenerProvider, type OpenAssetPage } from "../assets/assetOpener";
import { App } from "../../App";
import { providerName } from "../../lib/marketProviderName";
import { OpenProvider } from "../navigation/Open";
import { FollowingPage, type FollowingPageProps } from "./FollowingPage";

type Setup = (bridge: MockLoupistBridge, loupist: LoupistSummary) => Promise<unknown> | void;

async function fixture(setup?: Setup, props: Partial<FollowingPageProps> = {}) {
  const bridge = createOwnedMockChatBridge();
  const [loupist] = await bridge.loupistList() as LoupistSummary[];
  await setup?.(bridge, loupist!);
  const lookup = vi.spyOn(bridge, "assetLookup");
  const followName = vi.spyOn(bridge, "assetFollowName");
  const openAsset = vi.fn<OpenAssetPage>();
  const view = render(
    <OpenProvider open={vi.fn(async () => undefined)}>
      <AssetPageOpenerProvider value={openAsset}>
        <FollowingPage bridge={bridge} loupist={loupist!} {...props} />
      </AssetPageOpenerProvider>
    </OpenProvider>,
  );
  await screen.findByTestId("following-page");
  await waitFor(() => expect(document.querySelector("[data-following-loading]")).toBeNull());
  return { bridge, loupist: loupist!, openAsset, view, lookup, followName, user: userEvent.setup() };
}
const NVIDIA = { name: "NVIDIA CORP", ticker: "NVDA", exchange: "US", figi: "BBG000BBJQV0", securityType: "Common Stock" };
const field = () => screen.getByRole("combobox", { name: "Find or add by name or ticker" });
const results = () => screen.getByRole("listbox", { name: "Search results" });
const options = () => within(results()).getAllByRole("option");
const row = (name: string) => screen.getByText(name, { selector: ".following-name" }).closest("li") as HTMLElement;
async function stopFollowing(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole("button", { name: "More for " + name }));
  await user.click(await screen.findByRole("menuitem", { name: "Stop following" }));
}
const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 300)));
/** The line under the results for one lookup state, once it shows. */
const lookupLine = (state: string) => waitFor(() => { const line = document.querySelector<HTMLElement>(`[data-lookup="${state}"]`); expect(line).not.toBeNull(); return line!; });

afterEach(async () => {
  cleanup();
  Reflect.deleteProperty(window.navigator, "onLine");
  if (i18n.language !== "en") {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("lists each followed asset by its name and reference fields, or Name only, sorted by name", async () => {
  await fixture(bridge => {
    bridge.assets.installAsset({ name: "Zeta Instruments", ticker: "ZETA", exchange: "UW" });
    bridge.assets.installAsset(NVIDIA);
    bridge.assets.installAsset({ name: "Alpine office stake" });
  });
  const list = screen.getByRole("list", { name: "Followed assets" });
  expect(within(list).getAllByRole("listitem").map(item => item.querySelector(".following-name")?.textContent)).toEqual(["Alpine office stake", "NVIDIA CORP", "Zeta Instruments"]);
  expect(row("NVIDIA CORP").querySelector(".following-identity")).toHaveTextContent("NVDA · US");
  expect(row("Alpine office stake").querySelector(".following-identity")).toHaveTextContent("Name only");
  expect(within(row("Zeta Instruments")).getByRole("button", { name: "More for Zeta Instruments" })).toBeVisible();
  expect(screen.getByTestId("following-page")).not.toHaveTextContent(/\$|%|Alerts|Watching|Kind/iu);
});

it("shows a stored kosdaq listing as KOSDAQ SE and a won price", async () => {
  await fixture((bridge, owner) => {
    const asset = bridge.assets.installAsset({ name: "Soulbrain", ticker: "005290", exchange: "kosdaq" });
    bridge.assets.installPrice(owner.id, asset.assetId, { price: {
      value: 35700, currency: "KRW", currencySource: "listing", date: "2026-12-09", provider: "kis",
      sourceUrl: null, dataset: { dataset_id: "price", revision: 1, digest: "q" },
    } });
  });
  const item = row("Soulbrain");
  expect(item.querySelector(".following-identity")).toHaveTextContent("005290 · KOSDAQ SE");
  expect(item.querySelector(".following-identity")).not.toHaveTextContent(/kosdaq/u);
  expect(await within(item).findByText(/₩35,700/u)).toBeVisible();
  expect(item).not.toHaveTextContent("Currency unknown");
  expect(item).not.toHaveTextContent("통화 미상");
});

it.each([
  ["en", "Currency unknown", "Currency not stated"],
  ["ko", "통화 미상", "통화가 표시되지 않았습니다"],
] as const)("shows a unitless index level without an unknown currency and still marks an equity in %s", async (locale, unknown, unstated) => {
  await i18n.changeLanguage(locale);
  const bare = {
    currency: null, currencySource: "none" as const, date: "2026-12-09", provider: "kis",
    sourceUrl: null, dataset: { dataset_id: "price", revision: 1, digest: "q" },
  };
  await fixture((bridge, owner) => {
    const index = bridge.assets.installAsset({
      name: "KOSDAQ Index", ticker: "KOSDAQ", exchange: "KQ", securityType: "Index",
    });
    const equity = bridge.assets.installAsset({
      name: "Hanul Precision", ticker: "HNP", exchange: "KS", securityType: "Common Stock",
    });
    bridge.assets.installPrice(owner.id, index.assetId, { price: { ...bare, value: 921.34 } });
    bridge.assets.installPrice(owner.id, equity.assetId, { price: { ...bare, value: 39920 } });
  });
  const indexQuote = row("KOSDAQ Index").querySelector(".following-quote-value");
  expect(indexQuote).toHaveTextContent("921.34");
  expect(indexQuote).not.toHaveTextContent(unknown);
  expect(indexQuote).not.toHaveAttribute("title");
  expect(row("KOSDAQ Index")).not.toHaveTextContent(unknown);
  const equityQuote = row("Hanul Precision").querySelector(".following-quote-value");
  expect(equityQuote).toHaveTextContent(unknown);
  expect(equityQuote).toHaveTextContent("39,920");
  expect(equityQuote).toHaveAttribute("title", unstated);
});

it("opens the Agent Brief drawer with price click, keeps Ask Bot focused in the drawer and row overflow menu in EN/KO, and opens keyboard menu actions", async () => {
  const ask = vi.fn();
  const { openAsset, loupist, user } = await fixture((bridge, owner) => {
    const asset = bridge.assets.installAsset(NVIDIA);
    bridge.assets.installPrice(owner.id, asset.assetId, { price: {
      value: 100, currency: "USD", currencySource: "result", date: "20261204", provider: "kis",
      sourceUrl: null, dataset: { dataset_id: "price", revision: 1, digest: "q" },
    } });
  }, { onAskInChat: ask });
  const item = row("NVIDIA CORP");
  expect(item.querySelector(".following-ask-btn")).toBeNull();
  expect(within(item).queryByRole("button", { name: `Ask ${loupist.name}` })).toBeNull();

  const price = await within(item).findByText("$100.00");
  await user.click(price);
  expect(openAsset).not.toHaveBeenCalled();
  const drawer = await screen.findByTestId("asset-brief-drawer");
  expect(item).toHaveAttribute("data-selected", "true");
  expect(drawer.querySelector("table")).toBeNull();
  expect(await within(drawer).findByRole("heading", { level: 2, name: "NVIDIA CORP" })).toBeVisible();
  await user.click(within(drawer).getByRole("button", { name: `Ask ${loupist.name}` }));
  expect(ask).toHaveBeenLastCalledWith(
    "Give me a quick update on NVIDIA CORP (NVDA): latest news, key developments, and what to watch next.",
  );

  await user.click(within(drawer).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByTestId("asset-brief-drawer")).toBeNull());
  await waitFor(() => expect(within(item).getByRole("button", { name: /^NVIDIA CORP/u })).toHaveFocus());

  const trigger = within(item).getByRole("button", { name: "More for NVIDIA CORP" });
  trigger.focus();
  expect(trigger).toHaveFocus();
  await user.keyboard("{Enter}{Escape}");
  await waitFor(() => expect(trigger).toHaveFocus());
  await user.keyboard("{Enter}");
  const askItem = await screen.findByRole("menuitem", { name: `Ask ${loupist.name}` });
  expect(askItem).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(ask).toHaveBeenLastCalledWith(
    "Give me a quick update on NVIDIA CORP (NVDA): latest news, key developments, and what to watch next.",
  );

  await user.click(trigger);
  const delegateItem = await screen.findByRole("menuitem", { name: "Set up change alert" });
  await user.click(delegateItem);
  expect(ask).toHaveBeenLastCalledWith(
    "Set up a schedule to alert me on notable price moves, disclosures, or major news for NVIDIA CORP (NVDA). Propose the cadence and thresholds first so I can review.",
  );

  await act(async () => { await i18n.changeLanguage("ko"); });
  await user.click(within(item).getByRole("button", { name: "NVIDIA CORP 더 보기" }));
  await user.click(await screen.findByRole("menuitem", { name: `${loupist.name}에게 묻기` }));
  expect(ask).toHaveBeenLastCalledWith(
    "NVIDIA CORP (NVDA) 최근 동향과 핵심 이슈, 앞으로 지켜볼 포인트를 간단히 정리해 줘.",
  );
});

it("shows each available stored price beside its followed asset", async () => {
  await fixture((bridge, loupist) => {
    const asset = bridge.assets.installAsset(NVIDIA);
    bridge.assets.installAsset({ name: "No stored quote" });
    bridge.assets.installPrice(loupist.id, asset.assetId, { price: {
      value: 1093.8299560546875, currency: "USD", currencySource: "result", date: "2026-11-19", provider: "yfinance",
      sourceUrl: null, dataset: { dataset_id: "quote", revision: 1, digest: "test" },
    } });
  });
  expect(await within(row("NVIDIA CORP")).findByText("$1,093.83")).toBeVisible();
  expect(row("No stored quote")).not.toHaveTextContent("$");
});

it("shows the price with its currency, the change from the previous close, and a watch", async () => {
  await fixture(async (bridge, loupist) => {
    const asset = bridge.assets.installAsset(NVIDIA);
    bridge.assets.installPrice(loupist.id, asset.assetId, { price: {
      value: 120, currency: "USD", currencySource: "result", date: "2026-11-24", kind: "close", provider: "yfinance",
      sourceUrl: null, dataset: { dataset_id: "quote", revision: 1, digest: "test" },
    }, points: [{ value: 100, close: 100, date: "2026-11-20" }, { value: 120, date: "2026-11-24" }] });
    vi.spyOn(bridge, "scheduledTasksList").mockResolvedValue([{
      kind: "custom", id: "watch", loupist_id: loupist.id, revision: 1, title: "Watch", prompt: "", schedule: { kind: "daily", hour: 8, minute: 0, timezone: "UTC" },
      target: { kind: "new_chat" }, session_thread_id: null, model_profile_id: "", thinking_level: "", run_options: {}, use_memory: true, update_memory: false,
      status: "active", next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null, awaiting_confirmation: false, latest_run: null,
      preset: "price-move", subjects: [{ asset: asset.assetId }],
    }]);
  });
  const item = row("NVIDIA CORP");
  expect(await within(item).findByText("$120.00")).toBeVisible();
  expect(within(item).getByText(/Nov 24/)).toBeVisible();
  const pill = (await within(item).findByText("20.00%")).parentElement!;
  expect(pill).toHaveAttribute("data-direction", "up");
  expect(pill).toHaveTextContent("Up 20.00%");
  expect(pill.textContent).not.toMatch(/[+\-−]/u);
  expect(within(item).queryByRole("img", { name: /Trend/ })).toBeNull();
  expect(within(item).getByText("Watches 1")).toBeVisible();
});

it("shows Micron’s prior-session change when a same-day point matches its intraday quote", async () => {
  await fixture((bridge, loupist) => {
    const asset = bridge.assets.installAsset({ name: "Micron Technology", ticker: "MU", exchange: "NASDAQ" });
    bridge.assets.installPrice(loupist.id, asset.assetId, { price: {
      value: 719.51, currency: "USD", currencySource: "result", date: "2026-12-01T00:10:00Z", kind: "last",
      provider: "test", sourceUrl: null, dataset: { dataset_id: "quote", revision: 1, digest: "test" },
    }, points: [{ date: "2026-11-27", value: 699, close: 700 }, { date: "2026-11-30", value: 719.51 }] });
  });
  const change = (await within(row("Micron Technology")).findByText("2.79%")).parentElement;
  expect(change).toHaveTextContent("Up 2.79%");
});

it("formats KRW and JPY price change deltas without unnecessary fractional digits", async () => {
  await fixture((bridge, loupist) => {
    const kr = bridge.assets.installAsset({ name: "Hanul Precision", ticker: "005930", exchange: "KS" });
    bridge.assets.installPrice(loupist.id, kr.assetId, { price: {
      value: 39920, currency: "KRW", currencySource: "result", date: "2026-11-24", kind: "close", provider: "krx",
      sourceUrl: null, dataset: { dataset_id: "quote-kr", revision: 1, digest: "test" },
    }, points: [{ value: 38720, close: 38720, date: "2026-11-20" }, { value: 39920, date: "2026-11-24" }] });
    const jp = bridge.assets.installAsset({ name: "Nippon Robotics", ticker: "7203", exchange: "JT" });
    bridge.assets.installPrice(loupist.id, jp.assetId, { price: {
      value: 1500, currency: "JPY", currencySource: "result", date: "2026-11-24", kind: "close", provider: "tse",
      sourceUrl: null, dataset: { dataset_id: "quote-jp", revision: 1, digest: "test" },
    }, points: [{ value: 1450, close: 1450, date: "2026-11-20" }, { value: 1500, date: "2026-11-24" }] });
  });
  expect((await within(row("Hanul Precision")).findByText("3.10%")).parentElement).toHaveTextContent("Up 3.10%");
  expect((await within(row("Nippon Robotics")).findByText("3.45%")).parentElement).toHaveTextContent("Up 3.45%");
  const fieldGroup = field().closest(".following-field")!;
  expect(fieldGroup.querySelector('[data-slot="input-group-addon"][data-align="inline-start"] svg')).not.toBeNull();
});

it.each([true, false])("refreshes a row when background setup settles (price available = %s)", async hasPrice => {
  const { bridge, loupist } = await fixture(async (bridge, loupist) => {
    const asset = bridge.assets.installAsset({ ...NVIDIA, followed: false });
    await bridge.assetFollow({ loupistId: loupist.id, assetId: asset.assetId });
    await bridge.assetFollowName({ loupistId: loupist.id, name: "Zeta Instruments" });
  });
  const [asset] = await bridge.assetsList({ loupistId: loupist.id });
  const item = row(NVIDIA.name);
  const finding = i18n.t("briefings:following.priceFinding");
  expect(await within(item).findByText(finding)).toBeVisible();
  if (hasPrice) {
    bridge.assets.installPrice(loupist.id, asset!.assetId, { price: {
      value: 120, currency: "USD", currencySource: "result", date: "2026-11-24", kind: "close", provider: "yfinance",
      sourceUrl: null, dataset: { dataset_id: "quote", revision: 1, digest: "test" },
    }, points: [{ value: 100, close: 100, date: "2026-11-20" }, { value: 120, date: "2026-11-24" }] });
  }
  act(() => bridge.assets.finishSetup(loupist.id, asset!.assetId));
  if (hasPrice) {
    expect(await within(item).findByText("$120.00")).toBeVisible();
    expect((await within(item).findByText("20.00%")).parentElement).toHaveTextContent("Up 20.00%");
  } else {
    await waitFor(() => expect(within(item).queryByText(finding)).toBeNull());
  }
  expect(within(item).queryByText(finding)).toBeNull();
  expect(row("Zeta Instruments")).toHaveTextContent(i18n.t("briefings:following.nameLookup", { loupist: loupist.name }));
});

it("opens the Agent Brief drawer from a row, shows its 1-line highlight, switches rows cleanly, and dismisses on outside click", async () => {
  const { loupist, user, bridge } = await fixture((bridge, owner) => {
    const nvda = bridge.assets.installAsset(NVIDIA);
    const samsung = bridge.assets.installAsset({ name: "삼성전자", ticker: "005930", exchange: "KP" });
    bridge.assets.install(owner.id, samsung.assetId, {
      reasons: [{ journalId: "j-sam", text: "HBM3E qualification stays on schedule.", createdAtMs: 1, updatedAtMs: 1 }],
      lines: [],
      history: [],
      entityId: null,
      map: null,
      priceSetupRunning: false,
      revision: 1,
    });
    expect(nvda.assetId).toBeTruthy();
  });
  const [nvdaAsset] = (await bridge.assetsList({ loupistId: loupist.id })).filter(a => a.name === "NVIDIA CORP");
  expect(await within(row("삼성전자")).findByText("HBM3E qualification stays on schedule.")).toBeVisible();

  await user.click(screen.getByRole("button", { name: /^NVIDIA CORP/u }));
  expect(row("NVIDIA CORP")).toHaveAttribute("data-selected", "true");
  expect(nvdaAsset?.assetId).toBeTruthy();
  const drawer = await screen.findByTestId("asset-brief-drawer");
  expect(await within(drawer).findByRole("heading", { level: 2, name: "NVIDIA CORP" })).toBeVisible();
  expect(drawer.querySelector("table")).toBeNull();

  // Clicking another row updates the drawer while keeping the list intact.
  await user.click(screen.getByRole("button", { name: /^삼성전자/u }));
  expect(row("삼성전자")).toHaveAttribute("data-selected", "true");
  expect(row("NVIDIA CORP")).not.toHaveAttribute("data-selected", "true");
  expect(await within(screen.getByTestId("asset-brief-drawer")).findByRole("heading", { level: 2, name: "삼성전자" })).toBeVisible();

  // Outside click on empty list space dismisses the drawer.
  fireEvent.pointerDown(field());
  await waitFor(() => expect(screen.queryByTestId("asset-brief-drawer")).toBeNull());
});

it("says when nothing is followed and focuses the field", async () => {
  await fixture();
  expect(screen.getByRole("heading", { name: "No followed assets" })).toBeVisible();
  await waitFor(() => expect(field()).toHaveFocus());
});

it("filters what is followed while typing and sends nothing until Enter", async () => {
  const { lookup, user } = await fixture(bridge => { bridge.assets.installAsset(NVIDIA); });
  await user.type(field(), "nvid");
  await settle();
  expect(options().map(item => item.dataset.kind)).toEqual(["followed", "search", "typed"]);
  expect(within(results()).getByRole("option", { name: "Open NVIDIA CORP, already followed" })).toBeVisible();
  expect(within(results()).getByRole("option", { name: "Search listings for nvid" })).toBeVisible();
  expect(lookup).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
  expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ query: "nvid" }));
});

it("searches listings once per submitted text, marks the followed one and keeps Follow as typed last", async () => {
  const { lookup, user } = await fixture(bridge => { bridge.assets.installAsset(NVIDIA); });
  await user.type(field(), "nvidia{Enter}");
  await screen.findByText("Listings from OpenFIGI.");
  // The followed listing shows once, as the followed match typing found.
  expect(options().map(item => [item.dataset.kind, item.dataset.figi ?? ""])).toEqual([["followed", ""], ["candidate", "BBG000BBJR79"], ["typed", ""]]);
  expect(within(results()).getByRole("option", { name: "Follow NVIDIA CORP, NVDA · UW · Common Stock" })).toBeVisible();
  // Enter again on the same answered text sends nothing more.
  await user.keyboard("{Enter}");
  await settle();
  expect(lookup).toHaveBeenCalledTimes(1);
});

it("follows a picked listing with its fields as the reference, clears the field and announces it", async () => {
  const { followName, loupist, user, bridge } = await fixture();
  await user.type(field(), "apple{Enter}");
  await user.click(await screen.findByRole("option", { name: "Follow APPLE INC, AAPL · US · Common Stock" }));
  expect(followName).toHaveBeenCalledWith({ loupistId: loupist.id, name: "APPLE INC", reference: { figi: "BBG000B9XRY4", ticker: "AAPL", exchange: "US", securityType: "Common Stock" } });
  await waitFor(() => expect(row("Apple")).toBeVisible());
  expect(field()).toHaveValue("");
  expect(field()).toHaveFocus();
  expect(screen.getByText(`Following APPLE INC. ${loupist.name} looks for its price.`)).toBeInTheDocument();
  // The host starts one price setup for the burst of follows.
  expect(bridge.assets.setups.at(-1)?.reason).toBe("follow");
});

it("keeps the host's ranking and carries the selected exchange name into the followed row", async () => {
  const { followName, loupist, lookup, user } = await fixture();
  const first = { ...NVIDIA, name: "Zeta Corp", exchange: "UB", exchangeName: "Example Exchange", marketSector: "Equity" };
  const second = { ...NVIDIA, name: "Alpine Fund", figi: "BBG000BBJR79", marketSector: "Equity" };
  lookup.mockResolvedValue({ candidates: [first, second], savedKeyUnread: false });
  await user.type(field(), "NVDA{Enter}");
  const top = await screen.findByRole("option", { name: "Follow Zeta Corp, NVDA · Example Exchange · Common Stock" });
  expect(options().filter(item => item.dataset.kind === "candidate").map(item => item.dataset.figi)).toEqual([first.figi, second.figi]);
  await user.click(top);
  expect(followName).toHaveBeenCalledWith({ loupistId: loupist.id, name: first.name,
    reference: { figi: first.figi, ticker: first.ticker, exchange: "UB", exchangeName: "Example Exchange", securityType: first.securityType } });
  expect(row(first.name).querySelector(".following-identity")).toHaveTextContent("NVDA · Example Exchange");
});

it("localizes generic listing labels and accessible names while saving the provider fields", async () => {
  await i18n.changeLanguage("ko");
  try {
    const { followName, loupist, lookup, user } = await fixture();
    const domestic = {
      name: "SAMSUNG ELECTRONICS CO LTD", ticker: "005930", figi: "BBG000BDTF76",
      exchange: "KS", exchangeName: "South Korea", securityType: "Common Stock",
    };
    const otc = {
      ...domestic, ticker: "00593EUR", figi: "BBG019T9FJM3",
      exchange: "XL", exchangeName: "TradEcho-LSE OTC", securityType: "Provider Type",
    };
    lookup.mockResolvedValue({ candidates: [{ ...domestic, marketSector: "Equity" }, { ...otc, marketSector: "Equity" }], savedKeyUnread: false });
    await user.type(screen.getByRole("combobox"), "samsung{Enter}");
    const country = await screen.findByRole("option", { name: /005930 · 대한민국 · 보통주/u });
    expect(country).toHaveTextContent("005930 · 대한민국 · 보통주");
    expect(screen.getByRole("option", { name: /00593EUR · TradEcho-LSE OTC · Provider Type/u })).toBeVisible();
    await user.click(country);
    const { name, ...reference } = domestic;
    expect(followName).toHaveBeenCalledWith({ loupistId: loupist.id, name, reference });
    expect(row("삼성전자").querySelector(".following-identity")).toHaveTextContent("005930 · 대한민국");
    await act(async () => { await i18n.changeLanguage("en"); });
    expect(row("Samsung Electronics").querySelector(".following-identity")).toHaveTextContent("005930 · South Korea");
  } finally {
    cleanup();
    await i18n.changeLanguage("en");
  }
});

it("follows the text as typed by name alone, from the last option or with the arrows and Enter", async () => {
  const { followName, loupist, lookup, user } = await fixture();
  await user.type(field(), "Seongsu office stake");
  await user.keyboard("{ArrowDown}{ArrowDown}");
  expect(field().getAttribute("aria-activedescendant")).toBe(within(results()).getByRole("option", { name: "Follow Seongsu office stake as typed" }).id);
  await user.keyboard("{Enter}");
  expect(followName).toHaveBeenCalledWith({ loupistId: loupist.id, name: "Seongsu office stake" });
  await waitFor(() => expect(row("Seongsu office stake").querySelector(".following-identity")).toHaveTextContent("Name only"));
  expect(lookup).not.toHaveBeenCalled();
});

it.each([NVIDIA, { name: "NVIDIA CORP" }])("opens the followed asset in the drawer from the exact-name typed option ($figi)", async asset => {
  const { bridge, followName, lookup, loupist, openAsset, user } = await fixture(bridge => {
    bridge.assets.installAsset(asset);
  });
  await bridge.assetsList({ loupistId: loupist.id });
  await user.type(field(), "  nvidia corp  ");
  const typed = options().at(-1);
  expect(typed).toHaveAttribute("data-kind", "typed");
  expect(typed).toHaveAccessibleName("Open NVIDIA CORP, already followed");
  expect(typed).toHaveTextContent("Already followed");
  await user.keyboard("{ArrowUp}");
  expect(field()).toHaveAttribute("aria-activedescendant", typed!.id);
  await user.keyboard("{Enter}");
  const drawer = await screen.findByTestId("asset-brief-drawer");
  expect(await within(drawer).findByRole("heading", { level: 2, name: "NVIDIA CORP" })).toBeVisible();
  expect(openAsset).not.toHaveBeenCalled();
  expect(followName).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
});

it.each(["삼전", "005930"])("reopens the same verified listing in the drawer when its previous name or ticker is entered: %s", async query => {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
  const { bridge, loupist, openAsset, user } = await fixture(async (bridge, owner) => {
    const listing = { ticker: "005930", exchange: "KP" };
    await bridge.assetFollowName({ loupistId: owner.id, name: "삼전", reference: listing });
    await bridge.assetFollowName({ loupistId: owner.id, name: "삼성전자", reference: { ...listing, figi: "BBG000FV67Q4" } });
  });
  await user.type(field(), query);
  const typed = options().at(-1)!;
  expect(typed).toHaveAccessibleName("Open 삼성전자, already followed");
  await user.click(typed);
  const drawer = await screen.findByTestId("asset-brief-drawer");
  expect(await within(drawer).findByRole("heading", { level: 2, name: "삼성전자" })).toBeVisible();
  expect(openAsset).not.toHaveBeenCalled();
  expect(await bridge.assetsList({ loupistId: loupist.id })).toHaveLength(1);
});

it("shows Adding on the picked row, and on failure keeps the query and results with Retry", async () => {
  const { bridge, user } = await fixture();
  await user.type(field(), "apple{Enter}");
  const pick = await screen.findByRole("option", { name: /^Follow APPLE INC/u });
  let fail: (error: Error) => void = () => {};
  bridge.assetFollowName = () => new Promise((_, reject) => { fail = reject; });
  await user.click(pick);
  expect(pick).toHaveAttribute("data-pick", "adding");
  act(() => fail(new Error("locked")));
  await waitFor(() => expect(pick).toHaveAttribute("data-pick", "failed"));
  expect(pick).toHaveTextContent("Couldn't add · Try again");
  expect(field()).toHaveValue("apple");
});

it("says no listing matched, keeps Follow as typed, and Ask Bot drafts the request", async () => {
  const onAskInChat = vi.fn();
  const { user } = await fixture(undefined, { onAskInChat });
  await user.type(field(), "Hanbit Heavy");
  // Typing only filters; the box says plainly that Enter searches listings.
  expect(screen.getByText("Press Enter to search listings on OpenFIGI.")).toBeVisible();
  await user.keyboard("{Enter}");
  expect(await screen.findByText("No listing matched. OpenFIGI matches English names and tickers, such as Apple or AAPL. You can still follow it as typed.")).toBeVisible();
  expect(options().map(item => item.dataset.kind)).toEqual(["typed"]);
  await user.click(screen.getByRole("button", { name: "Ask Bot to follow it" }));
  expect(onAskInChat).toHaveBeenCalledWith("Find and follow “Hanbit Heavy”, and check its latest price and recent updates.");
});

it("words each lookup failure with the one thing to do about it", async () => {
  const onOpenConnections = vi.fn();
  const { bridge, user, lookup } = await fixture(undefined, { onOpenConnections });
  bridge.assets.lookupNeedsConnection = true;
  await user.type(field(), "nvidia{Enter}");
  expect(await lookupLine("connection")).toHaveTextContent("Asset lookup is off for this Loupist. Turn it on in Connections to search listings.");
  await user.click(screen.getByRole("button", { name: "Open Connections" }));
  expect(onOpenConnections).toHaveBeenCalledWith("openfigi.lookup");

  bridge.assets.lookupNeedsConnection = false;
  bridge.assets.lookupRateLimited = true;
  await user.clear(field());
  await user.type(field(), "nvidia{Enter}");
  expect(await lookupLine("busy")).toHaveTextContent("OpenFIGI asked to wait. Try again in a minute.");
  bridge.assets.lookupRateLimited = false;
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(options().filter(item => item.dataset.kind === "candidate")).toHaveLength(2));
  expect(lookup).toHaveBeenCalledTimes(3);
});

it("sends a rejected saved key to Connections, not to Try again", async () => {
  const onOpenConnections = vi.fn();
  const { lookup, user } = await fixture(undefined, { onOpenConnections });
  lookup.mockRejectedValueOnce({ code: "credential_rejected", message: "OpenFIGI rejected the key." });
  await user.type(field(), "nvidia{Enter}");
  const line = await lookupLine("keyRejected");
  expect(line).toHaveTextContent("OpenFIGI rejected the saved API key. Replace or remove it in Connections.");
  // Searching again would fail the same way until the key is fixed.
  expect(within(line).queryByRole("button", { name: "Try again" })).toBeNull();
  await user.click(within(line).getByRole("button", { name: "Open Connections" }));
  expect(onOpenConnections).toHaveBeenCalledWith("openfigi.lookup");
});

it("lists the public route's listings and notes a saved key it could not read", async () => {
  const onOpenConnections = vi.fn();
  const { bridge, user } = await fixture(undefined, { onOpenConnections });
  bridge.assets.lookupSavedKeyUnread = true;
  await user.type(field(), "nvidia{Enter}");
  await waitFor(() => expect(options().filter(item => item.dataset.kind === "candidate")).toHaveLength(2));
  expect(await lookupLine("done")).toHaveTextContent("Listings from OpenFIGI.");
  const note = document.querySelector<HTMLElement>("[data-lookup-key=unread]")!;
  expect(note).toHaveTextContent("Loupist can't use the saved OpenFIGI API key. Allow access to it, or save it again, in Connections.");
  expect(within(note).queryByRole("button", { name: "Try again" })).toBeNull();
  await user.click(within(note).getByRole("button", { name: "Open Connections" }));
  expect(onOpenConnections).toHaveBeenCalledWith("openfigi.lookup");

  // Without a saved key there is nothing to report. (The same text is never sent twice.)
  bridge.assets.lookupSavedKeyUnread = false;
  await user.clear(field());
  await user.type(field(), "nvda{Enter}");
  await waitFor(() => expect(options().filter(item => item.dataset.kind === "candidate").length).toBeGreaterThan(0));
  expect(document.querySelector("[data-lookup-key=unread]")).toBeNull();
});

it("describes the field with what typing and Enter do, and shows a long name whole on hover", async () => {
  const long = "Northern Lights Hydroelectric Infrastructure and Transmission Holdings Corporation";
  await fixture(bridge => { bridge.assets.installAsset({ name: long, ticker: "NLHT", exchange: "US" }); });
  expect(field()).toHaveAccessibleDescription("Typing filters what you follow. Press Enter to search listings on OpenFIGI.");
  expect(field()).not.toHaveAttribute("aria-controls");
  expect(row(long).querySelector(".following-name")).toHaveAttribute("title", long);
});

it("follows the typed name offline without starting listing lookup or price setup", async () => {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
  const { bridge, lookup, user } = await fixture();
  await user.type(field(), "nvidia{Enter}");
  expect(await lookupLine("offline")).toHaveTextContent("Listing search is unavailable offline. You can still follow it as typed.");
  expect(lookup).not.toHaveBeenCalled();
  await user.click(within(results()).getByRole("option", { name: "Follow nvidia as typed" }));
  expect(row("nvidia").querySelector(".following-quote")).toBeEmptyDOMElement();
  expect(bridge.assets.setups).toEqual([]);
});

it("leaves Enter to the input method while it composes", async () => {
  const { lookup } = await fixture();
  const input = field();
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "엔비디아" } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  await settle();
  expect(lookup).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
});

it("drops an answer for text that was cleared before it arrived", async () => {
  const { bridge, user } = await fixture();
  bridge.assets.lookupHold = true;
  await user.type(field(), "nvidia{Enter}");
  expect(await screen.findByText("Searching listings on OpenFIGI…")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Clear search" }));
  bridge.assets.lookupHold = false;
  await settle();
  await user.type(field(), "nvidia");
  expect(options().map(item => item.dataset.kind)).toEqual(["search", "typed"]);
});

it("asks to pause Track daily via coordinated unfollow, leaving weekly and multi-asset programs running (P1-02, P2-03)", async () => {
  let assetId = "";
  const { bridge, loupist, user } = await fixture((bridge, loupist) => {
    const asset = bridge.assets.installAsset(NVIDIA);
    const other = bridge.assets.installAsset({ name: "AMD", ticker: "AMD", exchange: "US" });
    assetId = asset.assetId;
    vi.spyOn(bridge, "scheduledTasksList").mockResolvedValue([
      {
        kind: "learning", id: "daily", preset: "asset-daily", loupist_id: loupist.id, revision: 4, title: "Track daily", prompt: "",
        schedule: { kind: "daily", hour: 7, minute: 0, timezone: "UTC" }, target: { kind: "new_chat" }, session_thread_id: null,
        model_profile_id: "", thinking_level: "", run_options: {}, use_memory: true, update_memory: false,
        status: "active", next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null,
        awaiting_confirmation: false, latest_run: null, subjects: [{ asset: asset.assetId }],
      },
      {
        kind: "learning", id: "weekly-amd", loupist_id: loupist.id, revision: 1, title: "Weekly filings", prompt: "",
        schedule: { kind: "weekly", days: [1], hour: 8, minute: 0, timezone: "UTC" }, target: { kind: "new_chat" }, session_thread_id: null,
        model_profile_id: "", thinking_level: "", run_options: {}, use_memory: true, update_memory: false,
        status: "active", next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null,
        awaiting_confirmation: false, latest_run: null, subjects: [{ asset: other.assetId }],
      },
      {
        kind: "learning", id: "multi", preset: "asset-daily", loupist_id: loupist.id, revision: 2, title: "Semis basket", prompt: "",
        schedule: { kind: "daily", hour: 7, minute: 0, timezone: "UTC" }, target: { kind: "new_chat" }, session_thread_id: null,
        model_profile_id: "", thinking_level: "", run_options: {}, use_memory: true, update_memory: false,
        status: "active", next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null,
        awaiting_confirmation: false, latest_run: null, subjects: [{ asset: asset.assetId }, { asset: other.assetId }],
      },
    ]);
  });
  // Only the asset with the host-stamped single-asset Track daily preset gets the Daily badge.
  expect(await within(row("NVIDIA CORP")).findByText("Daily")).toBeVisible();
  expect(within(row("AMD")).queryByText("Daily")).toBeNull();

  const coordinated = vi.spyOn(bridge, "assetUnfollowWithTrackDaily").mockResolvedValue({ unfollowed: true, taskPaused: true });
  await stopFollowing(user, "NVIDIA CORP");
  const dialog = await screen.findByRole("dialog", { name: "Stop following NVIDIA CORP?" });
  const option = within(dialog).getByRole("checkbox", { name: "Also pause Track daily for NVIDIA CORP?" });
  expect(option).toBeChecked();
  await user.click(within(dialog).getByRole("button", { name: "Stop following" }));
  await waitFor(() => expect(coordinated).toHaveBeenCalledExactlyOnceWith({
    loupistId: loupist.id,
    assetId,
    pause: { taskId: "daily", expectedRevision: 4 },
  }));
});

it("retains row price and never says No price yet when the bulk quote read fails, offering retry (P2-01)", async () => {
  let failBatch = true;
  const { user } = await fixture((bridge, loupist) => {
    const priced = bridge.assets.installAsset(NVIDIA);
    bridge.assets.installAsset({ name: "Unpriced Corp" });
    bridge.assets.installPrice(loupist.id, priced.assetId, { price: {
      value: 150, currency: "USD", currencySource: "result", date: "2026-11-24", kind: "close", provider: "yfinance",
      sourceUrl: null, dataset: { dataset_id: "q", revision: 1, digest: "d" },
    } });
    const realQuotes = bridge.watchlistQuotes.bind(bridge);
    vi.spyOn(bridge, "watchlistQuotes").mockImplementation(req => failBatch ? Promise.reject(new Error("batch fail")) : realQuotes(req));
  });
  expect(await screen.findByText("Couldn't refresh latest prices.")).toBeVisible();
  expect(await within(row("NVIDIA CORP")).findByText("$150.00")).toBeVisible();
  expect(within(row("Unpriced Corp")).queryByText("No price yet")).toBeNull();
  failBatch = false;
  await user.click(within(document.querySelector<HTMLElement>("[data-following-quotes-failed]")!).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(document.querySelector("[data-following-quotes-failed]")).toBeNull());
  await waitFor(() => expect(within(row("Unpriced Corp")).queryByRole("alert")).toBeNull());
});

it("refuses unfollow while tasks are unknown or failed and offers retry before mutating (P2-02)", async () => {
  let failTasks = true;
  const { bridge, user } = await fixture((bridge) => {
    bridge.assets.installAsset(NVIDIA);
    vi.spyOn(bridge, "scheduledTasksList").mockImplementation(() => failTasks ? Promise.reject(new Error("tasks down")) : Promise.resolve([]));
  });
  const unfollow = vi.spyOn(bridge, "assetUnfollowWithTrackDaily");
  await stopFollowing(user, "NVIDIA CORP");
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't check daily learning for NVIDIA CORP. Retry before unfollowing.");
  expect(unfollow).not.toHaveBeenCalled();
  failTasks = false;
  await user.click(within(row("NVIDIA CORP")).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  await stopFollowing(user, "NVIDIA CORP");
  await waitFor(() => expect(unfollow).toHaveBeenCalledOnce());
});

it("retries only unfollow after a partial pause commit (P1-02 partial outcome)", async () => {
  let assetId = "";
  const { bridge, loupist, user } = await fixture((bridge, loupist) => {
    const asset = bridge.assets.installAsset(NVIDIA);
    assetId = asset.assetId;
    vi.spyOn(bridge, "scheduledTasksList").mockResolvedValue([{
      kind: "learning", id: "daily", preset: "asset-daily", loupist_id: loupist.id, revision: 4, title: "Track daily", prompt: "",
      schedule: { kind: "daily", hour: 7, minute: 0, timezone: "UTC" }, target: { kind: "new_chat" }, session_thread_id: null,
      model_profile_id: "", thinking_level: "", run_options: {}, use_memory: true, update_memory: false,
      status: "active", next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null,
      awaiting_confirmation: false, latest_run: null, subjects: [{ asset: asset.assetId }],
    }]);
  });
  const coordinated = vi.spyOn(bridge, "assetUnfollowWithTrackDaily")
    .mockResolvedValueOnce({ unfollowed: false, taskPaused: true, issue: "unfollow_failed" })
    .mockResolvedValueOnce({ unfollowed: true, taskPaused: false });
  await stopFollowing(user, "NVIDIA CORP");
  const dialog = await screen.findByRole("dialog", { name: "Stop following NVIDIA CORP?" });
  await user.click(within(dialog).getByRole("button", { name: "Stop following" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Paused Track daily for NVIDIA CORP, but couldn't stop following yet.");
  await user.click(within(row("NVIDIA CORP")).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(coordinated).toHaveBeenCalledTimes(2));
  expect(coordinated).toHaveBeenNthCalledWith(2, { loupistId: loupist.id, assetId, pause: undefined });
});

it("invalidates task availability on schedule changes and preserves unfollow-only recovery across two consecutive unfollow failures (Finding 1)", async () => {
  let assetId = "";
  let emitInbox: ((event: { loupistId: string }) => void) | undefined;
  let resolveSecondTasks: ((rows: ScheduledTaskListItem[]) => void) | undefined;
  let taskCall = 0;
  const dailyTask = (loupistId: string, id: string): ScheduledTaskListItem => ({
    kind: "learning", id: "daily", preset: "asset-daily", loupist_id: loupistId, revision: 4, title: "Track daily", prompt: "",
    schedule: { kind: "daily", hour: 7, minute: 0, timezone: "UTC" }, target: { kind: "new_chat" }, session_thread_id: null,
    model_profile_id: "", thinking_level: "", run_options: {}, use_memory: true, update_memory: false,
    status: "active", next_run_at_ms: null, last_run_at_ms: null, created_at_ms: 0, updated_at_ms: 0, last_error: null,
    awaiting_confirmation: false, latest_run: null, subjects: [{ asset: id }],
  });
  const { bridge, loupist, user } = await fixture((bridge, loupist) => {
    const asset = bridge.assets.installAsset(NVIDIA);
    assetId = asset.assetId;
    vi.spyOn(bridge, "onInboxChanged").mockImplementation((handler) => {
      emitInbox = handler;
      return () => undefined;
    });
    vi.spyOn(bridge, "scheduledTasksList").mockImplementation(() => {
      taskCall += 1;
      if (taskCall === 1) return Promise.resolve([]);
      if (taskCall === 2) return new Promise((resolve) => { resolveSecondTasks = resolve; });
      return Promise.resolve([dailyTask(loupist.id, assetId)]);
    });
  });
  const coordinated = vi.spyOn(bridge, "assetUnfollowWithTrackDaily")
    .mockResolvedValueOnce({ unfollowed: false, taskPaused: true, issue: "unfollow_failed" })
    .mockResolvedValueOnce({ unfollowed: false, taskPaused: false, issue: "unfollow_failed" })
    .mockResolvedValueOnce({ unfollowed: true, taskPaused: false });

  // A schedule change arrives: Stop following must become disabled until the refreshed task list settles (never acting on old empty list).
  act(() => { emitInbox?.({ loupistId: loupist.id }); });
  await user.click(screen.getByRole("button", { name: "More for NVIDIA CORP" }));
  expect(screen.getByRole("menuitem", { name: "Stop following" })).toHaveAttribute("aria-disabled", "true");
  await act(async () => { resolveSecondTasks?.([dailyTask(loupist.id, assetId)]); });
  await waitFor(() => expect(screen.getByRole("menuitem", { name: "Stop following" })).not.toHaveAttribute("aria-disabled", "true"));
  await user.keyboard("{Escape}");

  // Confirm pause + unfollow -> first unfollow fails after pause -> second unfollow ALSO fails -> must STAY partialPaused & retry unfollow-only!
  await stopFollowing(user, "NVIDIA CORP");
  const dialog = await screen.findByRole("dialog", { name: "Stop following NVIDIA CORP?" });
  await user.click(within(dialog).getByRole("button", { name: "Stop following" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Paused Track daily for NVIDIA CORP, but couldn't stop following yet.");

  await user.click(within(row("NVIDIA CORP")).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(coordinated).toHaveBeenCalledTimes(2));
  expect(coordinated).toHaveBeenNthCalledWith(2, { loupistId: loupist.id, assetId, pause: undefined });
  expect(await screen.findByRole("alert")).toHaveTextContent("Paused Track daily for NVIDIA CORP, but couldn't stop following yet.");

  await user.click(within(row("NVIDIA CORP")).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(coordinated).toHaveBeenCalledTimes(3));
  expect(coordinated).toHaveBeenNthCalledWith(3, { loupistId: loupist.id, assetId, pause: undefined });
  await waitFor(() => expect(screen.queryByText("NVIDIA CORP", { selector: ".following-name" })).toBeNull());
});

it("prefers a newer verified row quote over an obsolete retained batch quote on refresh failure and calls assetPageGet once per row with bounded concurrency (Finding 5)", async () => {
  let failBatch = false;
  let activeReads = 0;
  let peakReads = 0;
  let pageCalls = 0;
  let seriesCalls = 0;
  let assetId = "";
  const { bridge, loupist } = await fixture((bridge, loupist) => {
    const priced = bridge.assets.installAsset(NVIDIA);
    assetId = priced.assetId;
    bridge.assets.installPrice(loupist.id, assetId, { price: {
      value: 95, currency: "USD", currencySource: "result", date: "20261120", kind: "close", provider: "yfinance",
      sourceUrl: null, dataset: { dataset_id: "q1", revision: 1, digest: "d1" },
    } });
    const realQuotes = bridge.watchlistQuotes.bind(bridge);
    vi.spyOn(bridge, "watchlistQuotes").mockImplementation(req => failBatch ? Promise.reject(new Error("batch outage")) : realQuotes(req));
    const realPage = bridge.assetPageGet.bind(bridge);
    vi.spyOn(bridge, "assetPageGet").mockImplementation(async req => {
      pageCalls += 1;
      activeReads += 1;
      peakReads = Math.max(peakReads, activeReads);
      try { return await realPage(req); } finally { activeReads -= 1; }
    });
    const realSeries = bridge.assetPriceSeries.bind(bridge);
    vi.spyOn(bridge, "assetPriceSeries").mockImplementation(async req => {
      seriesCalls += 1;
      activeReads += 1;
      peakReads = Math.max(peakReads, activeReads);
      try { return await realSeries(req); } finally { activeReads -= 1; }
    });
  });
  expect(await within(row("NVIDIA CORP")).findByText("$95.00")).toBeVisible();
  expect(pageCalls).toBe(1);
  expect(seriesCalls).toBe(1);
  expect(peakReads).toBeLessThanOrEqual(4);

  // Batch refresh fails, while row page now holds newer verified quote (125 on Nov 25).
  failBatch = true;
  bridge.assets.installPrice(loupist.id, assetId, { price: {
    value: 125, currency: "USD", currencySource: "result", date: "2026-11-25", kind: "close", provider: "yfinance",
    sourceUrl: null, dataset: { dataset_id: "q2", revision: 2, digest: "d2" },
  } });
  act(() => bridge.assets.changed());
  expect(await within(row("NVIDIA CORP")).findByText("$125.00")).toBeVisible();
  expect(within(row("NVIDIA CORP")).queryByText("$95.00")).toBeNull();
  // Exactly one additional assetPageGet for the listRevision bump — never a duplicate call from hasPrice flip.
  expect(pageCalls).toBe(2);
});

it("does not repeat assetPageGet when first-batch failure discovers a row price via assetPageGet (Finding 5)", async () => {
  let pageCalls = 0;
  let seriesCalls = 0;
  await fixture((bridge, loupist) => {
    const priced = bridge.assets.installAsset(NVIDIA);
    bridge.assets.installPrice(loupist.id, priced.assetId, { price: {
      value: 140, currency: "USD", currencySource: "result", date: "2026-11-25", kind: "close", provider: "yfinance",
      sourceUrl: null, dataset: { dataset_id: "q1", revision: 1, digest: "d1" },
    } });
    vi.spyOn(bridge, "watchlistQuotes").mockRejectedValue(new Error("initial batch outage"));
    const realPage = bridge.assetPageGet.bind(bridge);
    vi.spyOn(bridge, "assetPageGet").mockImplementation(async req => { pageCalls += 1; return realPage(req); });
    const realSeries = bridge.assetPriceSeries.bind(bridge);
    vi.spyOn(bridge, "assetPriceSeries").mockImplementation(async req => { seriesCalls += 1; return realSeries(req); });
  });
  expect(await within(row("NVIDIA CORP")).findByText("$140.00")).toBeVisible();
  await waitFor(() => expect(seriesCalls).toBe(1));
  expect(pageCalls).toBe(1);
});

it("stops following at once, moving focus to the next row, then the field; a failure says so and retries", async () => {
  const { bridge, user, loupist } = await fixture(bridge => {
    bridge.assets.installAsset({ name: "Alpha", ticker: "ALPH" });
    bridge.assets.installAsset({ name: "Beta", ticker: "BETA" });
  });
  const unfollow = vi.spyOn(bridge, "assetUnfollowWithTrackDaily");
  await stopFollowing(user, "Alpha");
  await waitFor(() => expect(screen.queryByText("Alpha", { selector: ".following-name" })).toBeNull());
  expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent("Removed Alpha from Following.");
  expect(unfollow).toHaveBeenCalledWith({ loupistId: loupist.id, assetId: expect.stringMatching(/^ast_[0-9a-f]{16}$/u), pause: undefined });
  await waitFor(() => expect(within(row("Beta")).getByRole("button", { name: /^Beta/u })).toHaveFocus());
  bridge.assets.unfollowFails = true;
  await stopFollowing(user, "Beta");
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't stop following Beta.");
  bridge.assets.unfollowFails = false;
  await user.click(within(row("Beta")).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(field()).toHaveFocus());
  expect(await bridge.assetsList({ loupistId: loupist.id })).toEqual([]);
});

it("reads the list again when the host says assets changed", async () => {
  const { bridge } = await fixture();
  bridge.assets.installAsset(NVIDIA);
  act(() => bridge.assets.changed());
  expect(await screen.findByText("NVIDIA CORP", { selector: ".following-name" })).toBeVisible();
});

it("withholds verdict chips until latestMove exists and resolves Korean market provider ids", async () => {
  const { view } = await fixture((bridge, loupist) => {
    const asset = bridge.assets.installAsset(NVIDIA);
    bridge.assets.install(loupist.id, asset.assetId, {
      read: { verdict: "weakening", basis: "prose", current: null, latestMove: null } as never,
      lines: [],
      history: [],
      reasons: [],
      entityId: null,
      map: null,
      priceSetupRunning: false,
      revision: 1,
    });
  });
  await screen.findByText("NVIDIA CORP", { selector: ".following-name" });
  expect(within(row("NVIDIA CORP")).queryByText("Weakening")).toBeNull();
  view.unmount();
  expect(providerName("krx.market-data")).toBe("KRX");
  expect(providerName("koreainvestment.market-data")).toBe("Korea Investment & Securities");
});

it("unifies canonical Korean display names and avatar monograms across left list and right drawer for ALL-CAPS KR stocks", async () => {
  await act(async () => { await i18n.changeLanguage("ko"); });
  const { user } = await fixture(async bridge => {
    bridge.assets.installAsset({ name: "HANMI SEMICONDUCTOR CO LTD", ticker: "042700", exchange: "KP" });
    bridge.assets.installAsset({ name: "SK HYNIX INC", ticker: "000660", exchange: "KP" });
    const map = await bridge.knowledgeMap({ loupistId: (await bridge.loupistList())[0]!.id, maxNodes: 1000 });
    vi.spyOn(bridge, "knowledgeMap").mockResolvedValue({
      ...map,
      nodes: [
        { id: "e-hanmi", kind: "entity", label: "Hanmi Semiconductor", localNames: ["한미반도체(주)", "한미반도체"], entityKind: "Organization", degree: 1, watched: true },
        { id: "e-skh", kind: "entity", label: "SK Hynix", localNames: ["SK하이닉스"], entityKind: "Organization", degree: 1, watched: true },
      ],
    });
  });

  const hanmiRow = row("한미반도체");
  const skRow = row("SK하이닉스");
  expect(hanmiRow.querySelector(".market-tile")?.textContent).toBe("한");
  expect(skRow.querySelector(".market-tile")?.textContent).toBe("SK");
  expect(screen.queryByText(/HANMI SEMICONDUCTOR/u)).toBeNull();
  expect(screen.queryByText(/SK HYNIX INC/u)).toBeNull();

  await user.click(hanmiRow.querySelector<HTMLButtonElement>("button.following-open")!);
  const drawer = await screen.findByTestId("asset-brief-drawer");
  expect(await within(drawer).findByRole("heading", { level: 2, name: "한미반도체" })).toBeVisible();
  expect(drawer.querySelector(".market-tile")?.textContent).toBe("한");
});

it("renders 3rd-line highlights and canonical names on initial paint without late pop-in, and renders synchronously from cache across tab remounts", async () => {
  await act(async () => { await i18n.changeLanguage("ko"); });
  const bridge = createOwnedMockChatBridge();
  const [loupist] = await bridge.loupistList() as LoupistSummary[];
  const hanmi = bridge.assets.installAsset({ name: "HANMI SEMICONDUCTOR CO LTD", ticker: "042700", exchange: "KP" });
  const map = await bridge.knowledgeMap({ loupistId: loupist!.id, maxNodes: 1000 });
  vi.spyOn(bridge, "knowledgeMap").mockResolvedValue({
    ...map,
    nodes: [{ id: "e-hanmi", kind: "entity", label: "Hanmi Semiconductor", localNames: ["한미반도체"], entityKind: "Organization", degree: 1, watched: true }],
  });
  const basePage = await bridge.assetPageGet({ loupistId: loupist!.id, assetId: hanmi.assetId });
  const hydratedPage = {
    ...basePage,
    entityId: "e-hanmi",
    sinceRead: {
      counts: { added: 1 },
      changes: [{ kind: "added", claimId: "c1", proposition: "SK Hynix Inc. (000660, 00164770) HBM4 supply expanded." }],
      lens: [],
      pending: 0,
      failed: 0,
      capped: false,
      next: "",
    },
  };

  let resolvePage!: (value: typeof hydratedPage) => void;
  const pageDeferred = new Promise<typeof hydratedPage>(resolve => { resolvePage = resolve; });
  vi.spyOn(bridge, "assetPageGet").mockReturnValueOnce(pageDeferred);

  const view = render(
    <OpenProvider open={vi.fn(async () => undefined)}>
      <FollowingPage bridge={bridge} loupist={loupist!} />
    </OpenProvider>,
  );

  // While assetPageGet is still pending, bare rows must not flash without their 3rd-line highlight.
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(document.querySelectorAll(".following-row")).toHaveLength(0);

  // Resolving hydration paints the row with its canonical name AND cleaned 3rd-line preview in the same commit.
  resolvePage(hydratedPage);
  await waitFor(() => expect(document.querySelectorAll(".following-row")).toHaveLength(1));
  const renderedRow = row("한미반도체");
  expect(within(renderedRow).getByText("추가 · SK Hynix Inc. HBM4 supply expanded.")).toBeVisible();
  view.unmount();

  // Remounting after tab switch renders row, Korean name, and 3rd-line preview synchronously on frame 0 even while refresh is pending.
  vi.spyOn(bridge, "assetsList").mockImplementation(() => new Promise(() => {}));
  vi.spyOn(bridge, "assetPageGet").mockImplementation(() => new Promise(() => {}));
  render(
    <OpenProvider open={vi.fn(async () => undefined)}>
      <FollowingPage bridge={bridge} loupist={loupist!} />
    </OpenProvider>,
  );
  expect(document.querySelector("[data-following-loading]")).toBeNull();
  expect(row("한미반도체")).toBeVisible();
  expect(within(row("한미반도체")).getByText("추가 · SK Hynix Inc. HBM4 supply expanded.")).toBeVisible();
});

it("shows fresh stored row details after a successful retry", async () => {
  const { bridge, user } = await fixture(async (bridge, loupist) => {
    const asset = bridge.assets.installAsset(NVIDIA);
    const page = await bridge.assetPageGet({ loupistId: loupist.id, assetId: asset.assetId });
    vi.spyOn(bridge, "assetPageGet")
      .mockRejectedValueOnce(new Error("read unavailable"))
      .mockResolvedValueOnce(withWorldHighlight(page, "Prototype deliveries started."))
      .mockResolvedValue(withWorldHighlight(page, "Volume shipments started."));
  });
  const item = within(row(NVIDIA.name));
  await user.click(item.getByRole("button", { name: "Try again" }));
  expect(await item.findByText(/Prototype deliveries started/)).toBeVisible();
  act(() => bridge.assets.changed());
  expect(await item.findByText(/Volume shipments started/)).toBeVisible();
  expect(item.queryByText(/Prototype deliveries started/)).toBeNull();
});

it("refreshes the row's World highlight when processing finishes", async () => {
  const { bridge, loupist, view } = await fixture(async (bridge, loupist) => {
    const asset = bridge.assets.installAsset(NVIDIA);
    const page = await bridge.assetPageGet({ loupistId: loupist.id, assetId: asset.assetId });
    vi.spyOn(bridge, "assetPageGet")
      .mockResolvedValueOnce(withWorldHighlight(page, "New plant approved."))
      .mockResolvedValue(withWorldHighlight(page, "New plant cancelled."));
  }, { mapProcessing: { kind: "building", sourceCount: 1 } });
  const item = within(row(NVIDIA.name));
  expect(item.getByText(/New plant approved/)).toBeVisible();
  view.rerender(
    <OpenProvider open={vi.fn(async () => undefined)}>
      <AssetPageOpenerProvider value={vi.fn()}>
        <FollowingPage bridge={bridge} loupist={loupist} mapProcessing={{ kind: "idle" }} />
      </AssetPageOpenerProvider>
    </OpenProvider>,
  );
  expect(await item.findByText(/New plant cancelled/)).toBeVisible();
  expect(item.queryByText(/New plant approved/)).toBeNull();
});

it("replaces the cached World alias on completion even when the asset keeps its entity link", async () => {
  await act(async () => { await i18n.changeLanguage("ko"); });
  const { bridge, loupist, view } = await fixture(async (bridge, owner) => {
    const asset = bridge.assets.installAsset({ name: "005930", ticker: "005930", exchange: "KP" });
    const page = await bridge.assetPageGet({ loupistId: owner.id, assetId: asset.assetId });
    vi.spyOn(bridge, "assetPageGet").mockResolvedValue({ ...page, entityId: "samsung" });
    const map = await bridge.knowledgeMap({ loupistId: owner.id, maxNodes: 1000 });
    const node = { id: "samsung", kind: "entity" as const, label: "Samsung Electronics", degree: 0, watched: true };
    vi.spyOn(bridge, "knowledgeMap")
      .mockResolvedValueOnce({ ...map, nodes: [{ ...node, localNames: ["옛 이름"] }] })
      .mockResolvedValue({ ...map, nodes: [{ ...node, localNames: ["삼성전자"] }] });
  }, { mapProcessing: { kind: "building", sourceCount: 1 } });
  expect(row("옛 이름")).toBeVisible();
  view.rerender(<OpenProvider open={vi.fn(async () => undefined)}>
    <AssetPageOpenerProvider value={vi.fn()}>
      <FollowingPage bridge={bridge} loupist={loupist} mapProcessing={{ kind: "idle" }} />
    </AssetPageOpenerProvider>
  </OpenProvider>);
  expect(await screen.findByText("삼성전자", { selector: ".following-name" })).toBeVisible();
  expect(screen.queryByText("옛 이름")).toBeNull();
});

it("waits for the promoted first row's highlight after ticker links change the sort order", async () => {
  const bridge = createOwnedMockChatBridge();
  const [owner] = await bridge.loupistList();
  const loupistId = owner!.id;
  const links = new Map<string, string>();
  for (let i = 0; i < 12; i += 1) {
    const ticker = String(100000 + i);
    const { assetId } = bridge.assets.installAsset({ name: ticker, ticker, exchange: "KP" });
    links.set(assetId, `entity-${i}`);
  }
  const first = bridge.assets.installAsset({ name: "Alpine" });
  const map = await bridge.knowledgeMap({ loupistId, maxNodes: 1000 });
  vi.spyOn(bridge, "knowledgeMap").mockResolvedValue({ ...map, nodes: [...links.values()].map(id => ({
    id, kind: "entity", label: `Zenith ${id}`, degree: 0, watched: true,
  })) });
  const read = bridge.assetPageGet.bind(bridge);
  const alpine = await read({ loupistId, assetId: first.assetId });
  let release!: (page: AssetPage) => void;
  const gate = new Promise<AssetPage>(resolve => { release = resolve; });
  const reads = vi.spyOn(bridge, "assetPageGet").mockImplementation(async request => {
    if (request.assetId === first.assetId) return gate;
    return { ...await read(request), entityId: links.get(request.assetId!) ?? null };
  });
  render(<OpenProvider open={vi.fn(async () => undefined)}>
    <FollowingPage bridge={bridge} loupist={owner!} />
  </OpenProvider>);
  await waitFor(() => expect(reads).toHaveBeenCalledWith({ loupistId, assetId: first.assetId, storedOnly: true }));
  expect(document.querySelector(".following-row")).toBeNull();
  await act(async () => release(withWorldHighlight(alpine, "Dividend declared.")));
  const firstRow = document.querySelector<HTMLElement>(".following-row")!;
  expect(firstRow).toBe(row("Alpine"));
  expect(within(firstRow).getByText(/Dividend declared/)).toBeVisible();
});

it("hydrates the first twelve positions in the active locale's display order", async () => {
  await act(async () => { await i18n.changeLanguage("ko"); });
  const loadedIds: string[] = [];
  const { bridge } = await fixture(async (bridge, loupist) => {
    for (let i = 0; i < 12; i += 1) {
      bridge.assets.installAsset({ name: `AZURE ${i} INC`, ticker: `0000${i.toString().padStart(2, "0")}`, exchange: "KP" });
    }
    bridge.assets.installAsset({ name: "ZENITH CO LTD", ticker: "042700", exchange: "KP" });
    const map = await bridge.knowledgeMap({ loupistId: loupist.id, maxNodes: 1000 });
    vi.spyOn(bridge, "knowledgeMap").mockResolvedValue({
      ...map,
      nodes: [
        ...Array.from({ length: 12 }, (_, i) => ({
          id: `azure-${i}`, kind: "entity" as const, label: `AZURE ${i} INC`, localNames: [`하늘산업 ${i}`], degree: 0, watched: true,
        })),
        { id: "zenith", kind: "entity", label: "Zenith", localNames: ["가나산업"], degree: 0, watched: true },
      ],
    });
    const read = bridge.assetPageGet.bind(bridge);
    vi.spyOn(bridge, "assetPageGet").mockImplementation(request => {
      loadedIds.push(request.assetId!);
      return read(request);
    });
  });

  const rendered = screen.getAllByRole("listitem").filter(item => item.hasAttribute("data-row-key"));
  expect(rendered).toHaveLength(13);
  expect(rendered[0]).toBe(row("가나산업"));
  expect(loadedIds.slice(0, 12)).toEqual(rendered.slice(0, 12).map(item => item.dataset.rowKey));
  await waitFor(() => expect(vi.mocked(bridge.assetPageGet)).toHaveBeenCalledTimes(13));
});

function withWorldHighlight(page: AssetPage, proposition: string): AssetPage {
  return {
    ...page,
    sinceRead: {
      counts: { added: 1 },
      changes: [{ kind: "added", claimId: "world-claim", proposition }],
      lens: [],
      pending: 0,
      failed: 0,
      capped: false,
      next: "",
    },
  };
}

describe("in the app", () => {
  it("opens from Bot's Add assets to follow card with the field focused, and Ask Bot drafts into the composer", async () => {
    const bridge = createOwnedMockChatBridge();
    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    const card = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>('.bot-greeting [data-ask="follow"]');
      expect(button).not.toBeNull();
      return button!;
    }, { timeout: 4000 });
    await user.click(card);
    await waitFor(() => expect(field()).toHaveFocus());
    await user.type(field(), "Hanbit Heavy{Enter}");
    await user.click(await screen.findByRole("button", { name: "Ask Bot to follow it" }, { timeout: 2000 }));
    await waitFor(() => expect(document.querySelector<HTMLTextAreaElement>("textarea[data-chat-composer]")?.value).toContain("Find and follow “Hanbit Heavy”, and check its latest price and recent updates."));
    const [loupist] = await bridge.loupistList();
    expect(await bridge.assetsList({ loupistId: loupist!.id })).toEqual([]);
  });

  it("restores focus to the invoking Following row when dismissing the Agent Brief drawer (including unavailable assets) (Finding 9)", async () => {
    const bridge = createOwnedMockChatBridge();
    const asset = bridge.assets.installAsset(NVIDIA);
    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    await screen.findByRole("textbox", { name: "Message Loupist" });
    await user.click(screen.getByRole("button", { name: "Following" }));
    const openBtn = await within(row("NVIDIA CORP")).findByRole("button", { name: /^NVIDIA CORP/u });
    openBtn.focus();
    await user.click(openBtn);
    const drawer = await screen.findByTestId("asset-brief-drawer");
    await within(drawer).findByRole("heading", { level: 2, name: "NVIDIA CORP" });
    expect(drawer.querySelector("table")).toBeNull();
    await user.click(within(drawer).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByTestId("asset-brief-drawer")).toBeNull());
    await waitFor(() => expect(within(row("NVIDIA CORP")).getByRole("button", { name: /^NVIDIA CORP/u })).toHaveFocus());

    // Also verify Escape dismissal on an unavailable asset restores focus cleanly.
    vi.spyOn(bridge, "assetPageGet").mockRejectedValueOnce({ code: "unknown_asset", message: "missing" });
    const rowBtn = within(row("NVIDIA CORP")).getByRole("button", { name: /^NVIDIA CORP/u });
    rowBtn.focus();
    await user.click(rowBtn);
    await waitFor(() => expect(document.querySelector(".asset-unresolved")).not.toBeNull());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("asset-brief-drawer")).toBeNull());
    await waitFor(() => expect(within(row("NVIDIA CORP")).getByRole("button", { name: /^NVIDIA CORP/u })).toHaveFocus());
    expect(asset.assetId).toBeTruthy();
  });

  it("switches to Following with the Agent Brief drawer via Command Palette without showing the collapsed Chat running dot (Line-32 note)", async () => {
    const bridge = createOwnedMockChatBridge();
    const [owner] = await bridge.loupistList();
    const releaseStream = bridge.pauseChatStreams();
    const asset = bridge.assets.installAsset(NVIDIA);
    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    const composer = await screen.findByRole("textbox", { name: "Message Loupist" });
    // Collapse the sidebar so the header displays the collapsed-mode running status dot.
    fireEvent.keyDown(window, { key: "b", metaKey: true });
    await user.type(composer, "Check margins{Enter}");
    const banner = screen.getByRole("banner");
    await waitFor(() => expect(banner.querySelector(".app-header-status-dot")).toHaveAttribute("data-state", "active"));

    // Open the asset in Following + drawer via CommandPalette while Chat is still running.
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const search = await screen.findByRole("combobox", { name: "Search" });
    await user.type(search, "NVIDIA");
    await user.click(await screen.findByRole("option", { name: /NVIDIA CORP/u }));
    const drawer = await screen.findByTestId("asset-brief-drawer");
    await within(drawer).findByRole("heading", { level: 2, name: "NVIDIA CORP" });

    // Following is active while Chat finishes in the background: collapsed dot must NOT appear beside the page title.
    await waitFor(() => expect(banner.querySelector(".app-header-status-dot")).toBeNull());
    expect(asset.assetId).toBeTruthy();

    releaseStream();
    // The Bot keeps running behind Following. Let it finish before jsdom is torn down.
    await waitFor(async () => {
      const items = await bridge.botInboxSnapshot({ loupist_id: owner!.id });
      expect(items[0]?.state).toBe("completed");
    });
  });
});
