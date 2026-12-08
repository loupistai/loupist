import { act, fireEvent, render, screen } from "@testing-library/react";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import i18n from "../../i18n";
import type { UpdateState } from "../../types";
import { UpdateSettingsCard } from "./UpdateSettingsCard";
import { useAppUpdate } from "./useAppUpdate";

const idle: UpdateState = {
  supported: true, current_version: "0.1.0", phase: "idle", offer: null,
  downloaded_bytes: 0, total_bytes: null, last_checked_at_ms: null,
  next_auto_check_at_ms: null, error: null, blockers: [],
};

function Updates({ bridge }: { bridge: MockLoupistBridge }) {
  const update = useAppUpdate(bridge);
  return <UpdateSettingsCard {...update} onCheck={update.checkForUpdates} onInstall={update.installUpdate} />;
}

afterEach(async () => { await act(() => i18n.changeLanguage("en")); });

const noNewerRelease = "No newer release is available.";
const checked = { ...idle, last_checked_at_ms: 1_800_000_000_000 };

it("shows Microsoft Store as the update source without installer controls or an alert", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  vi.spyOn(bridge, "updateStatus").mockResolvedValue({
    ...idle, supported: false, error: "microsoft_store_managed",
  });
  render(<Updates bridge={bridge} />);
  expect(await screen.findByRole("heading", { name: "Updates come from Microsoft Store" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Check for updates" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Install and restart" })).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("shows checking until a relaunched check confirms a fresh offer", () => {
  const actions = { onCheck: vi.fn(), onInstall: vi.fn() };
  const { rerender } = render(
    <UpdateSettingsCard {...actions} status={{ ...checked, phase: "checking" }} phase="checking" error={null} />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("Checking for updates…");
  expect(screen.queryByText(noNewerRelease)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Install and restart" })).not.toBeInTheDocument();

  const offer = { offer_id: "fresh-offer", version: "0.1.1", notes: null, published_at: null };
  rerender(<UpdateSettingsCard {...actions} status={{ ...checked, offer }} phase="idle" error={null} />);
  expect(screen.getByText("Loupist 0.1.1 is available")).toBeVisible();
  expect(screen.getByRole("button", { name: "Install and restart" })).toBeEnabled();
  expect(screen.queryByText(noNewerRelease)).not.toBeInTheDocument();
});

it("shows no newer release after a completed check found none", () => {
  const actions = { onCheck: vi.fn(), onInstall: vi.fn() };
  const { rerender } = render(<UpdateSettingsCard {...actions} status={idle} phase="idle" error={null} />);
  expect(screen.queryByText(noNewerRelease)).not.toBeInTheDocument();
  rerender(<UpdateSettingsCard {...actions} status={checked} phase="idle" error={null} />);
  expect(screen.getByText(noNewerRelease)).toBeVisible();
});

const copy = {
  en: {
    background: "Couldn't check for updates. Loupist will try again later.",
    manual: "Couldn't check for updates. Check your internet connection and try again.",
    download: "Couldn't download or verify the update. Try again.",
    install: "Couldn't install the update. Try again.",
    changed: "The available update changed. Check again before installing.",
    verify: "Couldn't verify the update. Check for updates and try again.",
    schedule: "Couldn't save the update schedule. Try again.",
    unavailable: "Automatic updates are unavailable in this build.",
    status: "Could not read update status.",
    busy: "Another update is in progress. Try again when it finishes.",
  },
  ko: {
    background: "업데이트를 확인하지 못했습니다. 잠시 후 다시 시도합니다.",
    manual: "업데이트를 확인하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도하십시오.",
    download: "업데이트를 내려받거나 서명을 확인하지 못했습니다. 다시 시도하십시오.",
    install: "업데이트를 설치하지 못했습니다. 다시 시도하십시오.",
    changed: "설치할 업데이트가 변경되었습니다. 업데이트를 다시 확인하십시오.",
    verify: "업데이트를 검증하지 못했습니다. 업데이트를 다시 확인한 뒤 시도하십시오.",
    schedule: "업데이트 일정을 저장하지 못했습니다. 다시 시도하십시오.",
    unavailable: "이 빌드에서는 자동 업데이트를 사용할 수 없습니다.",
    status: "업데이트 상태를 읽지 못했습니다. 다시 시도하십시오.",
    busy: "다른 업데이트 작업이 진행 중입니다. 끝난 뒤 다시 시도하십시오.",
  },
};

for (const language of ["en", "ko"] as const) {
  describe(`${language} update errors`, () => {
    const words = copy[language];
    beforeEach(async () => { await i18n.changeLanguage(language); });

    it.each([
      ["Could not check for updates. Loupist will retry.", words.background],
      ["Could not save update scheduling state.", words.schedule],
      ["Could not verify the update. Try again.", words.verify],
      ["Could not download the update. Try again.", words.download],
      ["The update download timed out. Try again.", words.download],
      ["Could not install the update. Try again.", words.install],
      ["The available update changed. Check again before installing.", words.changed],
      ["Automatic updates are unavailable in this build.", words.unavailable],
      ["unrecognized host diagnostics", words.status],
    ])("localizes background state: %s", async (hostError, expected) => {
      const bridge = new MockLoupistBridge({ delay_ms: 0 });
      vi.spyOn(bridge, "updateStatus").mockResolvedValue({ ...checked, error: hostError });
      render(<Updates bridge={bridge} />);
      expect(await screen.findByRole("alert")).toHaveTextContent(expected);
      expect(screen.queryByText(noNewerRelease)).not.toBeInTheDocument();
    });

    it("localizes manual failures even when the host has no failed status", async () => {
      const bridge = new MockLoupistBridge({ delay_ms: 0 });
      vi.spyOn(bridge, "updateStatus").mockResolvedValue(idle);
      vi.spyOn(bridge, "updateCheck").mockRejectedValue({ code: "update_check_failed", message: "update check failed" });
      render(<Updates bridge={bridge} />);
      await act(async () => {});
      fireEvent.click(screen.getByRole("button", { name: language === "ko" ? "업데이트 확인" : "Check for updates" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(words.manual);
    });

    it.each([
      ["update_download_failed", "signature refused", words.download],
      ["update_install_failed", "update installation failed", words.install],
      ["conflict", "the available update changed; check again before installing", words.changed],
      ["update_check_failed", "update check timed out", words.verify],
      ["update_busy", "another update operation is already active", words.busy],
      ["updater_unavailable", "updater is not available in this Loupist build", words.unavailable],
      ["not_found", "update was not found", words.changed],
      ["internal", "private host diagnostics", words.install],
    ])("localizes install rejection: %s", async (code, message, expected) => {
      const bridge = new MockLoupistBridge({ delay_ms: 0 });
      vi.spyOn(bridge, "updateStatus").mockResolvedValue({ ...idle, offer: { offer_id: "offer", version: "0.1.1", notes: null, published_at: null } });
      vi.spyOn(bridge, "updateInstall").mockRejectedValue({ code, message });
      render(<Updates bridge={bridge} />);
      fireEvent.click(await screen.findByRole("button", { name: language === "ko" ? "설치 후 다시 시작" : "Install and restart" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(expected);
    });

    it("never shows raw status-read errors", async () => {
      const bridge = new MockLoupistBridge({ delay_ms: 0 });
      vi.spyOn(bridge, "updateStatus").mockRejectedValue(new Error("host diagnostics"));
      render(<Updates bridge={bridge} />);
      expect(await screen.findByRole("alert")).toHaveTextContent(words.status);
    });

    it("localizes update blockers by kind, including unknown activities", () => {
      const kinds = ["chat", "chat_mutation", "memory_write", "memory_mutation", "loupist_mutation", "loupist_deletion", "marketplace_configuration", "marketplace_credential", "keychain_mutation", "provider_inference", "provider_support", "graph", "update", "future_kind"];
      const expected = language === "ko" ? [
        "응답 작성 중", "리서치 세션 변경 중", "기억 저장 중", "기억 변경 중", "Loupist 변경 중", "Loupist 삭제 중", "연결 설정 변경 중", "연결 키 변경 중", "저장된 키 변경이 아직 macOS의 응답을 기다리고 있습니다. 잠시 후 업데이트를 다시 시도하십시오.", "백그라운드 모델 작업 중", "모델 연결 확인 중", "월드 처리 중", "업데이트 설치 중", "작업 진행 중",
      ] : [
        "A reply in progress", "Changing a research session", "Saving Memory", "Changing Memory", "Changing a Loupist", "Deleting a Loupist", "Changing connection settings", "Changing a connection's key", "A saved-key change is still waiting for macOS. Try the update again in a moment.", "Background model work", "Checking a model connection", "Processing World", "Installing an update", "Work in progress",
      ];
      render(<UpdateSettingsCard status={{ ...idle, blockers: kinds.map((kind) => ({ kind, id: kind, label: `raw host label: ${kind}` })) }} phase="idle" error={null} onCheck={vi.fn()} onInstall={vi.fn()} />);
      expect(screen.getAllByRole("listitem").map(item => item.textContent)).toEqual(expected);
    });
  });
}

it("names the work an update is waiting for and clears that notice when the work ends", () => {
  const actions = { onCheck: vi.fn(), onInstall: vi.fn() };
  const blocked = { ...idle, blockers: [{ id: "a", kind: "chat", label: "raw host label" }, { id: "b", kind: "graph", label: "raw host label" }] };
  const view = render(<UpdateSettingsCard {...actions} status={blocked} phase="idle" error="Couldn't install the update. Try again." />);
  expect(screen.getByText("Waiting for 2 things to finish")).toBeVisible();
  expect(screen.getByText("A reply in progress")).toBeVisible();
  expect(screen.getByText("Processing World")).toBeVisible();
  view.rerender(<UpdateSettingsCard {...actions} status={{ ...blocked, blockers: [] }} phase="idle" error={null} />);
  expect(screen.queryByText(/Waiting for/)).not.toBeInTheDocument();
  expect(screen.queryByText("A reply in progress")).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("rewords an existing error when the interface language changes", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  vi.spyOn(bridge, "updateStatus").mockResolvedValue({ ...idle, error: "Could not check for updates. Loupist will retry." });
  render(<Updates bridge={bridge} />);
  expect(await screen.findByRole("alert")).toHaveTextContent(copy.en.background);
  await act(() => i18n.changeLanguage("ko"));
  expect(screen.getByRole("alert")).toHaveTextContent(copy.ko.background);
});

it("renders inline version progression, structured notes, and opens the GitHub release notes link", () => {
  const openExternal = vi.fn();
  const offer = {
    offer_id: "offer-019",
    version: "0.1.9",
    notes: "Loupist 0.1.9\n- Faster document search\n- Cleaner update experience",
    published_at: "2026-11-14T00:00:00Z",
  };
  render(
    <UpdateSettingsCard
      status={{ ...checked, current_version: "0.1.8", offer }}
      phase="idle"
      error={null}
      onCheck={vi.fn()}
      onInstall={vi.fn()}
      onOpenExternalUrl={openExternal}
    />,
  );
  expect(screen.getByTestId("update-version-comparison")).toHaveTextContent("Current version 0.1.8, available version 0.1.9");
  expect(screen.getByRole("heading", { name: "What’s new" })).toBeVisible();
  expect(screen.getByText("Faster document search")).toBeVisible();
  expect(screen.getByText("Cleaner update experience")).toBeVisible();
  expect(screen.queryByText(/^Loupist 0\.1\.9$/)).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "View release notes" }));
  expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://github.com/loupistai/loupist/releases/tag/v0.1.9");
});

it("omits the redundant What's new section when notes only repeat the version, while keeping the release notes link", () => {
  const openExternal = vi.fn();
  const offer = {
    offer_id: "offer-stub",
    version: "0.1.9",
    notes: "Loupist 0.1.9",
    published_at: null,
  };
  render(
    <UpdateSettingsCard
      status={{ ...checked, current_version: "0.1.8", offer }}
      phase="idle"
      error={null}
      onCheck={vi.fn()}
      onInstall={vi.fn()}
      onOpenExternalUrl={openExternal}
    />,
  );
  expect(screen.queryByRole("heading", { name: "What’s new" })).not.toBeInTheDocument();
  expect(screen.queryByText(/^Loupist 0\.1\.9$/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "View release notes" }));
  expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://github.com/loupistai/loupist/releases/tag/v0.1.9");
});

it("groups duplicate active-work blockers cleanly in English and Korean and keeps install retryable", async () => {
  const onInstall = vi.fn(async () => undefined);
  const blocked: UpdateState = {
    ...checked,
    current_version: "0.1.8",
    offer: { offer_id: "offer-019", version: "0.1.9", notes: null, published_at: null },
    blockers: [
      { id: "run-1", kind: "chat", label: "raw 1" },
      { id: "run-2", kind: "chat", label: "raw 2" },
      { id: "run-3", kind: "graph", label: "raw 3" },
    ],
  };
  const view = render(
    <UpdateSettingsCard status={blocked} phase="idle" error={null} onCheck={vi.fn()} onInstall={onInstall} />,
  );
  expect(screen.getByText("Waiting for 3 things to finish")).toBeVisible();
  expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "A reply in progress (2)",
    "Processing World",
  ]);
  const installButton = screen.getByRole("button", { name: "Install and restart" });
  expect(installButton).toBeEnabled();
  fireEvent.click(installButton);
  expect(onInstall).toHaveBeenCalledExactlyOnceWith("offer-019");

  await act(() => i18n.changeLanguage("ko"));
  view.rerender(
    <UpdateSettingsCard status={blocked} phase="idle" error={null} onCheck={vi.fn()} onInstall={onInstall} />,
  );
  expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "응답 작성 중 (2)",
    "월드 처리 중",
  ]);
});

it("renders determinate and indeterminate accessible progress bars during download, install, and restart", () => {
  const offer = { offer_id: "offer-019", version: "0.1.9", notes: null, published_at: null };
  const actions = { onCheck: vi.fn(), onInstall: vi.fn() };
  const { rerender } = render(
    <UpdateSettingsCard
      {...actions}
      status={{ ...checked, offer, phase: "downloading", downloaded_bytes: 50, total_bytes: 100 }}
      phase="downloading"
      error={null}
    />,
  );
  const bar = screen.getByRole("progressbar");
  expect(bar).toHaveAttribute("aria-valuemin", "0");
  expect(bar).toHaveAttribute("aria-valuemax", "100");
  expect(bar).toHaveAttribute("aria-valuenow", "50");
  expect(bar.querySelector(".update-progress-fill")).toHaveStyle({ width: "50%" });
  expect(screen.getByText("Downloading and verifying the update… 50%")).toBeVisible();

  rerender(
    <UpdateSettingsCard
      {...actions}
      status={{ ...checked, offer, phase: "downloading", downloaded_bytes: 178_000_000, total_bytes: 394_000_000 }}
      phase="downloading"
      error={null}
    />,
  );
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "45");
  expect(screen.getByText("178 / 394 MB")).toBeVisible();

  rerender(
    <UpdateSettingsCard
      {...actions}
      status={{ ...checked, offer, phase: "downloading", downloaded_bytes: 12_000, total_bytes: null }}
      phase="downloading"
      error={null}
    />,
  );
  const unknownBar = screen.getByRole("progressbar");
  expect(unknownBar).not.toHaveAttribute("aria-valuenow");
  expect(unknownBar).toHaveClass("update-progress-indeterminate");

  rerender(
    <UpdateSettingsCard
      {...actions}
      status={{ ...checked, offer, phase: "installing", downloaded_bytes: 100, total_bytes: 100 }}
      phase="installing"
      error={null}
    />,
  );
  const installingBar = screen.getByRole("progressbar");
  expect(installingBar).not.toHaveAttribute("aria-valuenow");
  expect(installingBar).toHaveClass("update-progress-indeterminate");
  expect(screen.getByText("Installing the verified update…")).toBeVisible();

  rerender(
    <UpdateSettingsCard
      {...actions}
      status={{ ...checked, offer, phase: "restarting", downloaded_bytes: 100, total_bytes: 100 }}
      phase="restarting"
      error={null}
    />,
  );
  expect(screen.getByRole("progressbar")).toHaveClass("update-progress-indeterminate");
  expect(screen.getByText("Update installed. Restarting Loupist…")).toBeVisible();
});

it("does not render NaN progress when download byte counts are non-finite", () => {
  const offer = { offer_id: "offer-019", version: "0.1.9", notes: null, published_at: null };
  render(
    <UpdateSettingsCard
      onCheck={vi.fn()}
      onInstall={vi.fn()}
      status={{
        ...checked,
        offer,
        phase: "downloading",
        downloaded_bytes: Number.NaN,
        total_bytes: Number.POSITIVE_INFINITY,
      }}
      phase="downloading"
      error={null}
    />,
  );
  const bar = screen.getByRole("progressbar");
  expect(bar).not.toHaveAttribute("aria-valuenow");
  expect(bar.getAttribute("aria-valuenow")).not.toBe("NaN");
  expect(bar).toHaveClass("update-progress-indeterminate");
  expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
  expect(bar.querySelector(".update-progress-fill")?.getAttribute("style") ?? "").not.toContain("NaN");
});
