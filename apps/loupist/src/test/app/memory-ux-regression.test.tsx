import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "../../i18n";
import enApp from "../../i18n/locales/en/app.json";
import koApp from "../../i18n/locales/ko/app.json";
import enKnowledge from "../../i18n/locales/en/knowledge.json";
import koKnowledge from "../../i18n/locales/ko/knowledge.json";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { MemoryPage } from "../../components/memory/MemoryPage";
import { SourceWorkspace } from "../../components/knowledge/SourceWorkspace";
import { WorldProcessingSettings } from "../../components/knowledge/WorldProcessingSettings";
import { LoupistSettings } from "../../components/agents/LoupistSettings";
import { TooltipProvider } from "../../components/ui/tooltip";

afterEach(async () => {
  await act(async () => { await i18n.changeLanguage("en"); });
});

it("preserves Rust compile-time locale JSON pointers across EN and KO catalogs", () => {
  expect(enApp.shell.tabs.lens).toBe("Lens");
  expect(koApp.shell.tabs.lens).toBe("렌즈");
  expect(enApp.shell.tabs.following).toBe("Following");
  expect(koApp.shell.tabs.following).toBe("관심 자산");
  expect(enApp.shell.sessions).toBe("Research sessions");
  expect(koApp.shell.sessions).toBe("리서치 세션");
  expect(enKnowledge.map.libraryJournal).toBe("Journal");
  expect(koKnowledge.map.libraryJournal).toBe("저널");
  expect(enKnowledge.map.sources).toBe("Sources");
  expect(koKnowledge.map.sources).toBe("자료");
  expect(enKnowledge.memoryPage.groups.perspective).toBe("Perspective");
  expect(koKnowledge.memoryPage.groups.perspective).toBe("관점");
  expect(enKnowledge.memoryPage.groups.principle).toBe("Your principles");
  expect(koKnowledge.memoryPage.groups.principle).toBe("내 원칙");
  expect(enKnowledge.memoryPage.groups.method).toBe("Methods");
  expect(koKnowledge.memoryPage.groups.method).toBe("분석 방법");
  expect(enKnowledge.memoryPage.groups.subject).toBe("Topics");
  expect(koKnowledge.memoryPage.groups.subject).toBe("주제");
  expect(enKnowledge.memoryPage.groups.idea).toBe("Ideas");
  expect(koKnowledge.memoryPage.groups.idea).toBe("아이디어");
});

it("keeps maintenance disclosures flat (zero nested <details>) across Sources and World settings", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const [loupist] = await bridge.loupistList();
  const baseCatalog = await bridge.knowledgeCatalog({ loupistId: loupist!.id });
  const stoppedCatalog = {
    ...baseCatalog,
    sources: baseCatalog.sources.map((record, index) => index === 0 ? {
      ...record,
      objects: record.objects.map(item => ({
        ...item,
        processing: { jobId: "job-stopped", status: "paused_budget", error: null, retryable: true },
      })),
    } : record),
  };

  const sourcesView = render(
    <SourceWorkspace
      bridge={bridge}
      catalog={stoppedCatalog}
      location={{ loupistId: loupist!.id, surface: "source" }}
      onOpen={vi.fn()}
      onPatch={vi.fn()}
      onAsk={vi.fn()}
      onChanged={vi.fn()}
      onManageProcessing={vi.fn()}
    />,
  );
  const sourceMaintenance = await waitFor(() => {
    const el = sourcesView.container.querySelector<HTMLDetailsElement>("[data-source-maintenance]");
    expect(el).not.toBeNull();
    return el!;
  });
  expect(sourceMaintenance.open).toBe(false);
  await user.click(sourceMaintenance.querySelector("summary")!);
  expect(sourceMaintenance.open).toBe(true);
  expect(sourceMaintenance.querySelectorAll("details")).toHaveLength(0);
  sourcesView.unmount();

  const settingsView = render(
    <WorldProcessingSettings
      bridge={bridge}
      loupistId={loupist!.id}
      active
      onChanged={vi.fn()}
      onManageProviders={vi.fn()}
    />,
  );
  const worldMaintenance = await waitFor(() => {
    const el = settingsView.container.querySelector<HTMLDetailsElement>("[data-world-maintenance]");
    expect(el).not.toBeNull();
    return el!;
  });
  expect(worldMaintenance.open).toBe(false);
  await user.click(worldMaintenance.querySelector("summary")!);
  expect(worldMaintenance.open).toBe(true);
  expect(worldMaintenance.querySelectorAll("details")).toHaveLength(0);
  settingsView.unmount();
});

it("renders bilingual Lens groups and Learning saved preferences without jargon or usageSummary calls", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const usageSpy = vi.spyOn(bridge, "usageSummary");
  const [loupist] = await bridge.loupistList();

  const lensView = render(
    <TooltipProvider>
      <MemoryPage
        bridge={bridge}
        loupist={loupist!}
        threads={[]}
        onChanged={vi.fn()}
        onOpenChat={vi.fn()}
        onOpenMap={vi.fn()}
        onOpenLink={vi.fn()}
        onOpenKnowledge={vi.fn()}
        onAsk={vi.fn()}
      />
    </TooltipProvider>,
  );
  const lens = within(lensView.container);
  expect(await lens.findByRole("region", { name: "Standing preferences" })).toBeVisible();
  expect(lensView.container.querySelectorAll("[data-lens-group]")).toHaveLength(6);
  await act(async () => { await i18n.changeLanguage("ko"); });
  expect(lensView.container.querySelector('[data-lens-group="principle"]')).toHaveTextContent("내 원칙");
  expect(lensView.container.querySelector('[data-lens-group="method"]')).toHaveTextContent("분석 방법");
  expect(lens.getByRole("region", { name: "작업 선호" })).toBeVisible();
  lensView.unmount();

  const settingsView = render(
    <LoupistSettings
      catalog={null}
      onChanged={vi.fn()}
      onBack={vi.fn()}
      onManageProviders={vi.fn()}
      bridge={bridge}
      selectedAgent={loupist!}
      mutationBusy={false}
      mutationError={null}
      onOpenMarketplace={vi.fn()}
      onDelete={vi.fn()}
      onAgentUpdated={vi.fn()}
    />,
  );
  await user.click(settingsView.container.querySelector('[data-loupist-section="learning"] > summary')!);
  await user.click(within(settingsView.container).getByRole("button", { name: "기억해 둔 요청" }));
  expect(await screen.findByRole("dialog", { name: "기억해 둔 요청" })).toBeVisible();
  expect(usageSpy).not.toHaveBeenCalled();
  settingsView.unmount();
});
