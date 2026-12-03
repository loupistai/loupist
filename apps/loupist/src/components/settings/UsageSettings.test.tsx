import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "../../i18n";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { mockUsageSummary } from "../../bridge/mock/usage";
import type { LoupistBridge } from "../../types";
import { formatTime } from "../../i18n/format";
import { dailyAllowanceRefusal, UsageSettings } from "./UsageSettings";

type Request = Parameters<LoupistBridge["usageSummary"]>[0];

it("shows plan context, key estimates, billed costs and program links", async () => {
  const catalog = await new MockLoupistBridge().modelCatalogGet();
  const providerOpenUsage = vi.fn(async () => {});
  const onOpenProgram = vi.fn();
  const usageSummary = vi.fn(async (request: Request) => {
    const summary = mockUsageSummary(request);
    summary.totals.unknownRuns = 2;
    const key = summary.accounts[1].totals;
    summary.accounts.push(
      { provider: "anthropic", credentialKind: "api_key", totals: { ...key, costEstimate: { microusd: 3_100_000, fromProvider: false } } },
      { provider: "xai", credentialKind: "plan", totals: { ...key, costEstimate: null } },
    );
    summary.programs.push({ loupistId: "other", taskId: "task", title: "Markets report", runs: 1, totals: key });
    return summary;
  });
  const bridge = Object.assign(new MockLoupistBridge(), { providerOpenUsage, usageSummary });
  render(<UsageSettings bridge={bridge} catalog={catalog} onOpenProgram={onOpenProgram} />);
  const user = userEvent.setup();
  const accounts = await screen.findByRole("region", { name: "AI accounts" });
  expect(within(accounts).getByText(/Remaining ChatGPT quota unavailable/)).toBeVisible();
  expect(within(accounts).getByText(/Remaining SuperGrok quota unavailable/)).toBeVisible();
  expect(within(accounts).getByText(/Set weekly limits in ChatGPT/)).toBeVisible();
  expect(within(accounts).getByText("8,000 tokens (60% cached) · 700 output")).toBeVisible();
  expect(within(accounts).getByText("about $3.10 (estimate)")).toBeVisible();
  expect(within(accounts).getByText("billed $0.02")).toBeVisible();
  expect(screen.getByText("Usage totals are partial. 2 runs are missing figures.")).toBeVisible();
  expect(within(screen.getByRole("table")).getByRole("cell", { name: "5" })).toBeVisible();
  await user.click(within(accounts).getByRole("button", { name: "Manage usage" }));
  expect(providerOpenUsage).toHaveBeenCalledExactlyOnceWith({ provider: "openai" });
  await user.click(screen.getByRole("button", { name: "Markets report" }));
  expect(onOpenProgram).toHaveBeenCalledExactlyOnceWith("other", "task");
});

it("shows an empty period and reads Today from local midnight", async () => {
  const usageSummary = vi.fn(async (request: Request) => ({
    ...mockUsageSummary(request),
    totals: { runs: 0, unknownRuns: 0, requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costEstimate: null },
  }));
  render(<UsageSettings bridge={Object.assign(new MockLoupistBridge(), { usageSummary })} catalog={null} />);
  expect(await screen.findByText("No model usage in this period.")).toBeVisible();
  await userEvent.click(screen.getByRole("radio", { name: "Today" }));
  expect(await screen.findByText("No model usage in this period.")).toBeVisible();
  const { fromMs, toMs, timeZone } = usageSummary.mock.calls.at(-1)![0];
  const midnight = new Date(toMs - 1);
  midnight.setHours(0, 0, 0, 0);
  expect(fromMs).toBe(midnight.getTime());
  expect(timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
});


it("shows check activity for a program with no model runs", async () => {
  const at = new Date(2026, 10, 25, 14, 30).getTime();
  const usageSummary = vi.fn(async (request: Request) => {
    const summary = mockUsageSummary(request);
    const totals = { runs: 0, unknownRuns: 0, requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costEstimate: null };
    return { ...summary, totals, programs: [{
      taskId: "check", loupistId: "loupist", title: "Price band", runs: 0, totals,
      checks: { evaluations: 40, reads: 80, met: 0, lastCheckAtMs: at },
    }] };
  });
  render(<UsageSettings bridge={Object.assign(new MockLoupistBridge(), { usageSummary })} catalog={null} />);
  await userEvent.click(screen.getByRole("radio", { name: "Today" }));
  const programs = await screen.findByRole("region", { name: "Programs" });
  expect(within(programs).getByText("Price band")).toBeVisible();
  expect(programs).toHaveTextContent(`Last check ${formatTime(at)} · 40 checks today · 80 data reads · 0 met · Model requests 0`);
});

it("shows the allowance, holds that do not promise a reset, and the OpenRouter balance", async () => {
  const usageSummary = vi.fn(async (request: Request) => {
    const summary = mockUsageSummary(request);
    summary.allowance = {
      background: { limit: 2_000, used: 1_600, reserved: 0, state: "warning" },
      worldChat: { limit: 0, used: 0, reserved: 0, state: "off" },
      worldShare: { limit: 1_000, used: 10 },
      learningRunning: false,
      providerHolds: {
        openai: { reason: "plan_limit", local_day: "2026-11-25", provider: "openai" },
        openrouter: { reason: "out_of_credit", local_day: "2026-11-25", provider: "openrouter" },
      },
    };
    return summary;
  });
  const providerQuotaRead = vi.fn(async () => ({ limitUsd: 50, remainingUsd: 12.5, usageDailyUsd: 1.25, usageMonthlyUsd: 37.5, reset: "monthly" as const }));
  const bridge = Object.assign(new MockLoupistBridge(), { usageSummary, providerQuotaRead });
  render(<UsageSettings bridge={bridge} catalog={null} />);
  const allowance = await screen.findByRole("region", { name: "Allowance" });
  expect(await within(allowance).findByText("Background work has used 1,600 of 2,000 requests today.")).toBeVisible();
  expect(within(allowance).getByText("Off")).toBeVisible();
  expect(allowance.querySelector("[data-allowance='sources']")).toHaveTextContent("Sources from Chat");
  expect(allowance).toHaveTextContent("World uses 10 of 1,000 of the background allowance.");
  expect(allowance).toHaveTextContent("ChatGPT reached its plan limit.");
  expect(allowance).toHaveTextContent("OpenRouter is out of credit.");
  expect(allowance).not.toHaveTextContent(/resumes|try again tomorrow/i);
  expect(await within(allowance).findByText("$12.50 of $50.00 left · resets monthly")).toBeVisible();
  expect(providerQuotaRead).toHaveBeenCalledWith("openrouter");
});

it("localizes below_source_call_limit refusals in English and Korean and wraps limit fields in agent-config-fields", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const user = userEvent.setup();
  const view = render(<UsageSettings bridge={bridge} catalog={null} />);
  const allowance = await screen.findByRole("region", { name: "Allowance" });
  await user.click(within(allowance).getByText("Edit daily limits"));

  const fields = view.container.querySelector(".usage-allowance .ui-disclosure-body > .agent-config-fields");
  expect(fields).not.toBeNull();
  expect(fields!.querySelectorAll(".agent-config-field")).toHaveLength(2);

  const background = await within(allowance).findByRole("spinbutton", { name: "Background work daily limit" });
  await user.clear(background);
  await user.type(background, "10");
  await user.click(within(allowance).getByRole("button", { name: "Save Background work daily limit" }));
  expect(await within(allowance).findByRole("alert")).toHaveTextContent(
    "Enter 0 to turn this allowance off, or at least 32 requests.",
  );

  // Switching to Korean renders localized text instead of raw English host text.
  try {
    await act(async () => { await i18n.changeLanguage("ko"); });
    await waitFor(() => expect(within(allowance).getByRole("alert")).toHaveTextContent(
      "이 허용량을 끄려면 0을, 아니면 32 이상을 입력하십시오.",
    ));
    expect(within(allowance).getByRole("alert")).not.toHaveTextContent(/daily allowance must be zero/i);
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }

  // Raising a Loupist's per-source call limit raises the floor reported by detail.minimum.
  const current = await bridge.knowledgeGraphSettingsGet({ loupistId: "loupist-quality" });
  await bridge.knowledgeGraphSettingsSet({ loupistId: "loupist-quality", settings: { ...current.settings, maxLlmCalls: 48 } });
  const sources = within(allowance).getByRole("spinbutton", { name: "Sources from Chat daily limit" });
  await user.clear(sources);
  await user.type(sources, "40");
  await user.click(within(allowance).getByRole("button", { name: "Save Sources from Chat daily limit" }));
  await waitFor(() => expect(within(allowance).getByRole("alert")).toHaveTextContent(
    "Enter 0 to turn this allowance off, or at least 48 requests.",
  ));

  // Saving at the floor clears the refusal.
  await user.clear(sources);
  await user.type(sources, "48");
  await user.click(within(allowance).getByRole("button", { name: "Save Sources from Chat daily limit" }));
  await waitFor(() => expect(within(allowance).queryByRole("alert")).toBeNull());
});

it("mirrors the host per-source floor in mockBridge.configUpdate and dailyAllowanceRefusal", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const global = await bridge.configRead({ scope: { kind: "global" } });

  for (const field of ["background_daily_requests", "world_chat_daily_requests"] as const) {
    await expect(bridge.configUpdate({
      scope: global.scope, expectedRevision: global.revision, set: { [field]: 31 }, unset: [],
    })).rejects.toMatchObject({
      code: "invalid_configuration",
      detail: { reason: "below_source_call_limit", minimum: 32 },
    });
  }

  const savedZero = await bridge.configUpdate({
    scope: global.scope, expectedRevision: global.revision, set: { background_daily_requests: 0 }, unset: [],
  });
  expect(savedZero.effective.background_daily_requests).toBe(0);

  const savedFloor = await bridge.configUpdate({
    scope: savedZero.scope, expectedRevision: savedZero.revision, set: { world_chat_daily_requests: 32 }, unset: [],
  });
  expect(savedFloor.effective.world_chat_daily_requests).toBe(32);

  const t = (key: string, options?: Record<string, unknown>) => `${key}:${options?.minimum ?? ""}`;
  expect(dailyAllowanceRefusal({ code: "invalid_configuration", detail: { reason: "below_source_call_limit", minimum: 1200 } }, t))
    .toBe("usage.allowance.limitRefused:1,200");
  expect(dailyAllowanceRefusal({ code: "invalid_configuration", detail: { reason: "other", minimum: 32 } }, t)).toBeNull();
  expect(dailyAllowanceRefusal({ code: "config_apply_pending", detail: { reason: "below_source_call_limit", minimum: 32 } }, t)).toBeNull();
  expect(dailyAllowanceRefusal(new Error("generic"), t)).toBeNull();
});
