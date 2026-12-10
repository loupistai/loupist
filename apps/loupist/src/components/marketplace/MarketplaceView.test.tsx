import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import i18n from "@/i18n";
import { ExtensionAvailabilityProvider } from "../../app/extensionAvailability";
import { MarketplaceView } from "./MarketplaceView";

it("filters connection readiness using the host’s verified state and combines it with search", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const snapshot = await bridge.marketplaceSnapshot();
  const entries = snapshot.catalog.entries;
  const ready = entries.find((entry) => snapshot.connectors.some((connector) => connector.entry_id === entry.id))!;
  const unavailable = entries.find((entry) => entry.id !== ready.id)!;
  snapshot.connectors = snapshot.connectors.map((connector) => ({ ...connector, readiness: connector.entry_id === ready.id ? "ready" : "needs_configuration" }));
  vi.spyOn(bridge, "marketplaceSnapshot").mockResolvedValue(snapshot);
  render(<MarketplaceView bridge={bridge} />);
  const user = userEvent.setup();
  expect(await screen.findByRole("heading", { name: ready.name, level: 4 })).toBeVisible();
  await user.click(screen.getByRole("radio", { name: "Ready to use" }));
  expect(screen.getByRole("heading", { name: ready.name, level: 4 })).toBeVisible();
  expect(screen.queryByRole("heading", { name: unavailable.name, level: 4 })).toBeNull();
  await user.type(screen.getByRole("searchbox", { name: "Search connections" }), "no-matching-connection");
  expect(screen.getByRole("heading", { name: "No matching connections" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getByRole("heading", { name: unavailable.name, level: 4 })).toBeVisible();
});

it("clears the connection search with the app's own button, which shows only while there is text", async () => {
  const { user } = await renderView();
  const search = screen.getByRole("searchbox", { name: "Search connections" });
  expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
  await user.type(search, "FRED");
  await user.click(screen.getByRole("button", { name: "Clear search" }));
  expect(search).toHaveValue("");
  expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
});

async function renderView(patch?: (snapshot: Awaited<ReturnType<MockLoupistBridge["marketplaceSnapshot"]>>) => void, customConnections = false) {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const snapshot = await bridge.marketplaceSnapshot();
  patch?.(snapshot);
  vi.spyOn(bridge, "marketplaceSnapshot").mockResolvedValue(snapshot);
  render(<ExtensionAvailabilityProvider value={{ userSkills: false, customConnections }}><MarketplaceView bridge={bridge} loupists={await bridge.loupistList()} currentLoupistId="loupist-quality" /></ExtensionAvailabilityProvider>);
  await screen.findByRole("heading", { name: "FRED", level: 4 });
  return { bridge, user: userEvent.setup() };
}
const cardOf = (name: string) => within(screen.getByRole("heading", { name, level: 4 }).closest("article")!);

describe("connection states", () => {
  it("leaves an unconfigured optional source unmarked and counts only real problems under Needs attention", async () => {
    const { user } = await renderView((snapshot) => {
      const alpha = snapshot.connectors.find((connector) => connector.entry_id === "alpha-vantage.market-data")!;
      alpha.credentials = alpha.credentials.map((credential) => ({ ...credential, stored: true, pending: true, verification: "rejected", last_error: "The provider rejected these credentials." }));
    });
    expect(cardOf("FRED").queryByText("Not connected")).toBeNull();
    expect(cardOf("FRED").queryByText("Needs setup")).toBeNull();
    expect(cardOf("Alpha Vantage").getByText("Needs attention")).toBeVisible();
    await user.click(screen.getByRole("radio", { name: "Needs attention 1" }));
    expect(screen.getByRole("heading", { name: "Alpha Vantage", level: 4 })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "FRED", level: 4 })).toBeNull();
    expect(screen.getByText("1 of 24 connections")).toBeVisible();
  });

  it.each([
    { language: "en", setUp: "Set up Alpha Vantage", hint: "This connection has a saved key. macOS may ask for permission.", check: "Check the saved key for FRED", ready: "Ready", failure: "Could not check whether this connection has a saved key.", retry: "Try again for Financial Modeling Prep" },
    { language: "ko", setUp: "Alpha Vantage 설정", hint: "이 연결에 저장된 키가 있습니다. macOS가 접근 허용을 요청할 수 있습니다.", check: "FRED의 저장된 키 확인", ready: "준비됨", failure: "이 연결에 저장된 키가 있는지 확인하지 못했습니다.", retry: "Financial Modeling Prep 다시 시도" },
  ])("renders saved-key presence and recovery in $language", async ({ language, setUp, hint, check, ready, failure, retry }) => {
    await i18n.changeLanguage(language);
    try {
      const { bridge, user } = await renderView((snapshot) => {
        for (const [id, last_error] of [
          ["fred.macro", "credential_saved_unread"],
          ["fmp.market-data", "credential_presence_unavailable"],
        ]) {
          const connector = snapshot.connectors.find((item) => item.entry_id === id)!;
          connector.credentials = connector.credentials.map((credential) => ({ ...credential, last_error }));
        }
      });
      const unlock = vi.spyOn(bridge, "marketplaceCredentialUnlock").mockResolvedValue([]);
      const next = await new MockLoupistBridge({ delay_ms: 0 }).marketplaceSnapshot();
      const fred = next.connectors.find((connector) => connector.entry_id === "fred.macro")!;
      fred.credentials = fred.credentials.map((credential) => ({ ...credential, last_error: "credential_saved_unread" }));
      vi.mocked(bridge.marketplaceSnapshot).mockResolvedValue(next);
      expect(cardOf("Alpha Vantage").getByRole("button", { name: setUp })).toBeVisible();
      expect(cardOf("FRED").getByText(hint)).toBeVisible();
      expect(screen.getAllByText(hint)).toHaveLength(1);
      expect(cardOf("Financial Modeling Prep").getByText(failure)).toBeVisible();
      expect(unlock).not.toHaveBeenCalled();
      await user.click(cardOf("Financial Modeling Prep").getByRole("button", { name: retry }));
      expect(unlock).toHaveBeenCalledExactlyOnceWith({ entry_id: "fmp.market-data" }, true);
      await waitFor(() => expect(cardOf("Financial Modeling Prep").queryByText(failure)).toBeNull());
      expect(cardOf("FRED").getByText(hint)).toBeVisible();

      const checked = await new MockLoupistBridge({ delay_ms: 0 }).marketplaceSnapshot();
      const checkedFred = checked.connectors.find((connector) => connector.entry_id === "fred.macro")!;
      checkedFred.readiness = "ready";
      checkedFred.credentials = checkedFred.credentials.map((credential) => ({ ...credential, stored: true, active: true }));
      vi.mocked(bridge.marketplaceSnapshot).mockResolvedValue(checked);
      await user.click(cardOf("FRED").getByRole("button", { name: check }));
      expect(unlock).toHaveBeenLastCalledWith({ entry_id: "fred.macro" });
      expect(await cardOf("FRED").findByText(ready)).toBeVisible();
      expect(cardOf("FRED").queryByRole("button", { name: check })).toBeNull();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it.each(["ready", "needs_configuration"] as const)("shows a blocked key and an explicit recheck even when readiness is %s", async (readiness) => {
    const lock = (snapshot: Awaited<ReturnType<MockLoupistBridge["marketplaceSnapshot"]>>) => {
      const fred = snapshot.connectors.find((connector) => connector.entry_id === "fred.macro")!;
      fred.credentials = fred.credentials.map((credential) => ({ ...credential, stored: true, active: false, locked: true }));
      fred.readiness = readiness;
    };
    const { bridge, user } = await renderView(lock, false);
    expect(document.querySelector("[data-custom-connections]")).toBeNull();
    expect(cardOf("FRED").getByText("Locked until you allow access in macOS")).toBeVisible();
    expect(cardOf("FRED").getByText("macOS has not allowed Loupist to use this saved key yet. Choose Always Allow when macOS asks, then check again.")).toBeVisible();
    // Every other connection still lists and none of them is locked.
    expect(cardOf("SEC EDGAR").queryByText("Locked until you allow access in macOS")).toBeNull();
    expect(screen.getAllByText("Locked until you allow access in macOS")).toHaveLength(1);

    // Denied again: still locked, and it says so.
    const unlock = vi.spyOn(bridge, "marketplaceCredentialUnlock").mockImplementationOnce(async () => {
      const snapshot = await bridge.marketplaceSnapshot();
      return snapshot.connectors.find((connector) => connector.entry_id === "fred.macro")!.credentials;
    });
    await user.click(cardOf("FRED").getByRole("button", { name: "Try again for FRED" }));
    expect(unlock).toHaveBeenCalledWith({ entry_id: "fred.macro" });
    expect(await cardOf("FRED").findByText("macOS has not allowed Loupist to use this saved key yet. Choose Always Allow when macOS asks, then check again.")).toBeVisible();

    // Allowed: the card is no longer locked.
    unlock.mockResolvedValueOnce([]);
    vi.mocked(bridge.marketplaceSnapshot).mockImplementation(async () => {
      const snapshot = await new MockLoupistBridge({ delay_ms: 0 }).marketplaceSnapshot();
      return snapshot;
    });
    await user.click(cardOf("FRED").getByRole("button", { name: "Try again for FRED" }));
    await vi.waitFor(() => expect(screen.queryByText("Locked until you allow access in macOS")).toBeNull());
  });

  it.each([
    {
      language: "en", status: "Saved key unavailable", retry: "Try again for FRED",
      locked: "Loupist could not read the saved key from Windows Credential Manager. Try again in a moment.",
      busy: "A saved-key operation is still in progress. Try again in a moment.",
      timeout: "Windows Credential Manager did not respond in time. Try again in a moment.",
    },
    {
      language: "ko", status: "저장된 키 사용 불가", retry: "FRED 다시 시도",
      locked: "윈도우 자격 증명 관리자에서 저장된 키를 읽지 못했습니다. 잠시 후 다시 시도하십시오.",
      busy: "저장된 키 작업이 진행 중입니다. 잠시 후 다시 시도하십시오.",
      timeout: "윈도우 자격 증명 관리자가 제한 시간 안에 응답하지 않았습니다. 잠시 후 다시 시도하십시오.",
    },
  ])("explains Windows saved-key retry failures in $language", async ({ language, status, retry, locked, busy, timeout }) => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    await i18n.changeLanguage(language);
    try {
      const { bridge, user } = await renderView((snapshot) => {
        const fred = snapshot.connectors.find((connector) => connector.entry_id === "fred.macro")!;
        fred.credentials = fred.credentials.map((field) => ({ ...field, stored: true, active: false, locked: true }));
      });
      const unlock = vi.spyOn(bridge, "marketplaceCredentialUnlock")
        .mockRejectedValueOnce({ code: "credential_unavailable", detail: { kind: "keychain_busy" } })
        .mockRejectedValueOnce({ code: "credential_unavailable", detail: { kind: "keychain_unavailable" } });
      expect(cardOf("FRED").getByText(status)).toBeVisible();
      expect(cardOf("FRED").getByText(locked)).toBeVisible();
      await user.click(cardOf("FRED").getByRole("button", { name: retry }));
      expect(await cardOf("FRED").findByText(busy)).toBeVisible();
      await user.click(cardOf("FRED").getByRole("button", { name: retry }));
      expect(await cardOf("FRED").findByText(timeout)).toBeVisible();
      expect(cardOf("FRED").queryByText(/macOS|Always Allow|항상 허용/)).toBeNull();
      expect(unlock).toHaveBeenCalledTimes(2);
    } finally {
      platform.mockRestore();
      await i18n.changeLanguage("en");
    }
  });

  it("filters connections by market and keeps the Needs attention label", async () => {
  const { user } = await renderView((snapshot) => {
    for (const entry of snapshot.catalog.entries) {
      entry.markets = entry.id === "krx.market-data" ? ["South Korea"]
        : entry.id === "fred.macro" ? ["United States"]
          : entry.id === "defillama.tvl" ? ["Crypto"]
            : ["Global"];
    }
  });
  expect(screen.getByRole("radio", { name: "Needs attention" })).toBeVisible();
  const market = screen.getByRole("radiogroup", { name: "Market" });
  await user.click(within(market).getByRole("radio", { name: "Korea" }));
  expect(screen.getByRole("heading", { name: "KRX Open API", level: 4 })).toBeVisible();
  expect(screen.queryByRole("heading", { name: "FRED", level: 4 })).toBeNull();
  await user.click(within(market).getByRole("radio", { name: "US" }));
  expect(screen.getByRole("heading", { name: "FRED", level: 4 })).toBeVisible();
  expect(screen.queryByRole("heading", { name: "KRX Open API", level: 4 })).toBeNull();
  await user.click(within(market).getByRole("radio", { name: "Crypto" }));
  expect(screen.getByRole("heading", { name: "DefiLlama", level: 4 })).toBeVisible();
  expect(screen.queryByRole("heading", { name: "FRED", level: 4 })).toBeNull();
});

it("shows no Needs attention count when nothing is wrong", async () => {
    await renderView();
    expect(screen.getByRole("radio", { name: "Needs attention" })).toBeVisible();
  });

  it("shows account and payment requirements before opening setup", async () => {
    await renderView();
    expect(cardOf("Korea Investment Open Trading API").getByText("Brokerage account required")).toBeVisible();
    expect(cardOf("Tradier").getByText("Brokerage account required")).toBeVisible();
    expect(cardOf("Biztoc").getByText("Free tier requires a card")).toBeVisible();
    expect(cardOf("EconDB").getByText("Paid")).toBeVisible();
    expect(cardOf("Financial Modeling Prep").getByText("Free account required")).toBeVisible();
  });

  it("labels SEC EDGAR by what it asks for instead of No API key required", async () => {
    await renderView();
    expect(cardOf("SEC EDGAR").getByText("Contact email only")).toBeVisible();
    expect(cardOf("SEC EDGAR").queryByText("No API key required")).toBeNull();
    expect(cardOf("SEC EDGAR").queryByText("Not connected")).toBeNull();
  });
});

describe("connection list", () => {
  it("groups keyless providers, then filings and market data, then the rest, without a market heading", async () => {
    await renderView();
    const headings = screen.getAllByRole("heading", { level: 3 }).map(heading => heading.textContent);
    expect(headings).toEqual(["Works without a key7", "Filings and market data10", "More providers7"]);
    const keyless = screen.getByRole("heading", { name: "Works without a key", level: 3 }).closest("section")!;
    expect(within(keyless).getAllByRole("heading", { level: 4 }).map(heading => heading.textContent)).toEqual([
      "SEC EDGAR", "Market data platform", "World Bank Indicators", "Asset lookup", "Web Research", "CFTC", "DefiLlama",
    ]);
    const filings = screen.getByRole("heading", { name: "Filings and market data", level: 3 }).closest("section")!;
    const filingNames = within(filings).getAllByRole("heading", { level: 4 }).map(heading => heading.textContent);
    expect(filingNames.indexOf("OpenDART")).toBeLessThan(filingNames.indexOf("Alpha Vantage"));
    expect(filingNames).toEqual(expect.arrayContaining(["KRX Open API", "Korea Investment Open Trading API"]));
    expect(screen.queryByRole("heading", { name: /^Korea/, level: 3 })).toBeNull();
  });

  it("searches only the text a card shows", async () => {
    const { user } = await renderView();
    const search = screen.getByRole("searchbox", { name: "Search connections" });
    await user.type(search, "openbb");
    expect(screen.getByRole("heading", { name: "No matching connections" })).toBeVisible();
    await user.clear(search);
    await user.type(search, "contact email");
    expect(screen.getByRole("heading", { name: "SEC EDGAR", level: 4 })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "FRED", level: 4 })).toBeNull();
  });

  it("keeps your own connections in a closed advanced disclosure below Available connections, without a Loupist picker until one exists", async () => {
    await renderView(undefined, true);
    const available = screen.getByRole("heading", { name: "Available connections", level: 2 });
    const custom = document.querySelector<HTMLDetailsElement>("[data-custom-connections]")!;
    expect(custom.querySelector("summary")).toHaveTextContent("Add your own connection (advanced)");
    expect(custom.open).toBe(false);
    expect(available.compareDocumentPosition(custom) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    custom.querySelector("summary")!.click();
    expect(await screen.findByRole("button", { name: "Add a connection" })).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "Loupist" })).toBeNull();
  });

  it("gives Asset lookup no English group heading in Korean, as in English", async () => {
    await i18n.changeLanguage("ko");
    try {
      const bridge = new MockLoupistBridge({ delay_ms: 0 });
      render(<MarketplaceView bridge={bridge} />);
      expect(await screen.findByRole("heading", { name: "키 없이 사용", level: 3 })).toBeVisible();
      expect(screen.getByRole("heading", { name: "자산 검색", level: 4 })).toBeVisible();
      expect(screen.queryByRole("heading", { name: /^Asset lookup/u })).toBeNull();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("marks the loading state as a status", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "marketplaceSnapshot").mockReturnValue(new Promise(() => {}));
    render(<MarketplaceView bridge={bridge} />);
    expect(screen.getByRole("status", { name: "Loading connections" })).toBeVisible();
  });
});

it("leaves the bundled catalog visible and makes no custom connection request when the switch is off", async () => {
  const bridge = new MockLoupistBridge();
  const list = vi.spyOn(bridge, "customConnectionList");
  render(<MarketplaceView bridge={bridge} loupists={await bridge.loupistList()} currentLoupistId="loupist-quality" />);
  expect(await screen.findByRole("heading", { name: "FRED", level: 4 })).toBeVisible();
  expect(document.querySelector("[data-custom-connections]")).toBeNull();
  expect(screen.queryByRole("button", { name: "Add a connection" })).toBeNull();
  expect(list).not.toHaveBeenCalled();
});

it.each([
  {
    language: "en", allow: "Allow access", progress: "2 of 5", ready: "Ready",
    notice: "Loupist was updated and needs macOS permission to use your 5 saved keys. macOS asks once for each: choose Always Allow.",
    denied: "macOS did not allow this key.", retry: "Try again for Financial Modeling Prep",
    cancel: "Cancel", closing: "Close the open macOS prompt to finish cancelling.",
  },
  {
    language: "ko", allow: "접근 허용", progress: "5개 중 2개", ready: "준비됨",
    notice: "Loupist가 업데이트되어 저장된 키 5개를 사용하려면 macOS 권한이 필요합니다. macOS가 키마다 한 번씩 묻습니다. '항상 허용'을 선택하십시오.",
    denied: "macOS가 이 키에 대한 접근을 허용하지 않았습니다.", retry: "Financial Modeling Prep 다시 시도",
    cancel: "취소", closing: "취소를 완료하려면 열려 있는 macOS 권한 창을 닫으십시오.",
  },
])("shows permission progress, settled rows and cancellation in $language", async ({ language, allow, progress, ready, notice, denied, retry, cancel, closing }) => {
  await i18n.changeLanguage(language);
  try {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const snapshot = await bridge.marketplaceSnapshot();
    const setStatus = (id: string, last_error: string | null) => {
      const connector = snapshot.connectors.find((item) => item.entry_id === id)!;
      connector.readiness = last_error ? "needs_configuration" : "ready";
      connector.credentials = connector.credentials.map((field) => ({
        ...field, stored: !last_error, active: !last_error, last_error,
      }));
    };
    for (const id of ["fred.macro", "fmp.market-data", "alpha-vantage.market-data", "krx.market-data", "opendart.disclosures"]) {
      setStatus(id, "credential_saved_unread");
    }
    vi.spyOn(bridge, "marketplaceSnapshot").mockImplementation(async () => structuredClone(snapshot));
    let next!: Parameters<MockLoupistBridge["marketplaceCredentialsAllowAccess"]>[1];
    let finish!: () => void;
    const grant = vi.spyOn(bridge, "marketplaceCredentialsAllowAccess").mockImplementation(async (_, observer) => {
      next = observer;
      await new Promise<void>((resolve) => { finish = resolve; });
    });
    const cancelGrant = vi.spyOn(bridge, "marketplaceCredentialsCancelAccess");
    render(<MarketplaceView bridge={bridge} permissionNoticeRequest={1} />);
    const noticeText = await screen.findByText(notice);
    expect(noticeText).toBeVisible();
    expect(document.activeElement).toContainElement(noticeText);
    expect(grant).not.toHaveBeenCalled();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: allow }));
    setStatus("fred.macro", null);
    setStatus("fmp.market-data", "credential_saved_denied");
    act(() => next({ settled: 2, total: 5 }));
    expect(await screen.findByText(progress)).toBeVisible();
    expect(await cardOf("FRED").findByText(ready)).toBeVisible();
    expect(cardOf("Financial Modeling Prep").getByText(denied)).toBeVisible();
    expect(cardOf("Financial Modeling Prep").getByRole("button", { name: retry })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: cancel }));
    expect(cancelGrant).toHaveBeenCalledExactlyOnceWith(grant.mock.calls[0]![0]);
    expect(screen.getByText(closing)).toBeVisible();
    act(finish);
    expect(await screen.findByRole("button", { name: allow })).toBeEnabled();
    expect(cardOf("Financial Modeling Prep").getByRole("button", { name: retry })).toBeEnabled();
  } finally {
    await i18n.changeLanguage("en");
  }
});
