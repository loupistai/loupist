import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "../../i18n";
import type { KnowledgeRecordSummary } from "../../types";
import { ContinueStoppedSources, SourceRetry } from "./SourceRetry";

const stoppedRecord: KnowledgeRecordSummary = {
  recordId: "src-1",
  kind: "source",
  title: "Q3 Earnings Filing",
  revisionId: "rev-1",
  revisionDigest: "digest-1",
  readOnly: false,
  indexingState: "snapshot_only",
  objects: [
    {
      id: "obj-1",
      title: "Q3 Earnings Filing",
      processing: {
        jobId: "job-1",
        status: "paused_budget",
        error: null,
        retryable: true,
      },
    },
  ],
};

afterEach(async () => {
  await act(() => i18n.changeLanguage("en"));
});

describe("SourceRetry typed error localization (P2-13)", () => {
  it.each([
    {
      language: "en" as const,
      code: "world_worker_unavailable",
      expected: "World reading is temporarily unavailable. Try again shortly.",
    },
    {
      language: "ko" as const,
      code: "world_worker_unavailable",
      expected: "지금은 월드 읽기를 실행할 수 없습니다. 잠시 후 다시 시도하십시오.",
    },
    {
      language: "en" as const,
      code: "allowance_changed",
      expected: "Your daily allowance changed. Review the updated count and try again.",
    },
    {
      language: "ko" as const,
      code: "allowance_changed",
      expected: "하루 허용량이 변경되었습니다. 바뀐 수량을 확인한 뒤 다시 시도하십시오.",
    },
  ])("localizes single SourceRetry $code in $language instead of raw English", async ({ language, code, expected }) => {
    await act(() => i18n.changeLanguage(language));
    const user = userEvent.setup();
    render(
      <SourceRetry
        retry={async () => {
          throw { code, message: "raw English host diagnostic" };
        }}
        onRetried={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(expected);
    expect(alert).not.toHaveTextContent("raw English host diagnostic");
  });

  it.each([
    {
      language: "en" as const,
      code: "world_worker_unavailable",
      expected: "World reading is temporarily unavailable. Try again shortly.",
    },
    {
      language: "ko" as const,
      code: "world_worker_unavailable",
      expected: "지금은 월드 읽기를 실행할 수 없습니다. 잠시 후 다시 시도하십시오.",
    },
    {
      language: "en" as const,
      code: "allowance_changed",
      expected: "Your daily allowance changed. Review the updated count and try again.",
    },
    {
      language: "ko" as const,
      code: "allowance_changed",
      expected: "하루 허용량이 변경되었습니다. 바뀐 수량을 확인한 뒤 다시 시도하십시오.",
    },
  ])("localizes bulk ContinueStoppedSources $code in $language instead of raw English", async ({ language, code, expected }) => {
    await act(() => i18n.changeLanguage(language));
    const user = userEvent.setup();
    const bridge = {
      knowledgeGraphSettingsGet: vi.fn(async () => ({
        settings: {
          enrichmentEnabled: true,
          paused: false,
          helperModelProfileId: null,
          worldModelChoice: "recommended" as const,
          thinkingLevel: "low",
          runOptions: {},
          maxLlmCalls: 4,
          timeoutMs: 60_000,
        },
        readiness: { status: "ready" as const },
        recommended: null,
      })),
      knowledgeCatalog: vi.fn(async () => ({
        loupistId: "loupist-1",
        worlds: [],
        lenses: [],
        sources: [stoppedRecord],
      })),
      knowledgeGraphRetrySources: vi.fn(async () => {
        throw { code, message: "raw English bulk diagnostic" };
      }),
    };
    render(<ContinueStoppedSources bridge={bridge} loupistId="loupist-1" records={[stoppedRecord]} />);
    await user.click(screen.getByRole("button"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(expected);
    expect(alert).not.toHaveTextContent("raw English bulk diagnostic");
  });
});
