import { act, render, screen } from "@testing-library/react";
import type { ChatMessage } from "../../types";
import { disposeRateLimitAttempts, noteRateLimitAttempt, rateLimitAttempt } from "../../chat/rateLimitAttempts";
import { deriveTurnView } from "../../chat/turnView";
import { ChatErrorState } from "./ChatErrorState";

const failed = (id: string): ChatMessage => ({
  id,
  role: "assistant",
  content: "",
  created_at: "2026-11-01T00:00:00.000Z",
  status: "error",
  failure_kind: "rate_limited",
}) as ChatMessage;

const streaming = (id: string): ChatMessage => ({
  id,
  role: "assistant",
  content: "",
  created_at: "2026-11-01T00:00:00.000Z",
  status: "streaming",
});

const older: ChatMessage = {
  id: "older",
  role: "assistant",
  content: "Earlier answer",
  created_at: "2026-10-01T00:00:00.000Z",
  status: "complete",
};

const countdownFor = (owner: object, messages: readonly ChatMessage[]) => {
  const message = messages.at(-1)!;
  const view = deriveTurnView({
    message,
    now: 0,
    lastActivityAt: 0,
    stopping: false,
    retry: { attempt: rateLimitAttempt(owner, messages), offered: true },
  });
  noteRateLimitAttempt(owner, messages);
  return view.footer.kind === "settled" && view.footer.runState?.kind === "failed"
    ? view.footer.runState.retryInSeconds
    : undefined;
};

const errorProps = { provider: "OpenAI", fallback: "The response could not be completed.", kind: "rate_limited" as const };

describe("rate-limit retry attempts", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("backs off across three replacements after an older answer, then resets on a new completion and on disposal", async () => {
    vi.useFakeTimers();
    const onRetry = vi.fn();
    const owner = {};
    expect(rateLimitAttempt(owner, [older, failed("a")])).toBe(1);
    expect(countdownFor(owner, [older, failed("a")])).toBe(20);
    noteRateLimitAttempt(owner, [older, streaming("live-a")]);
    const first = render(<ChatErrorState {...errorProps} retryInSeconds={20} onRetry={onRetry} />);
    expect(screen.getByText("Your AI account is busy. Retrying in 20 s…")).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(onRetry).toHaveBeenCalledTimes(1);
    first.unmount();

    expect(rateLimitAttempt(owner, [older, failed("b")])).toBe(2);
    expect(countdownFor(owner, [older, failed("b")])).toBe(40);
    noteRateLimitAttempt(owner, [older, streaming("live-b")]);
    const second = render(<ChatErrorState {...errorProps} retryInSeconds={40} onRetry={onRetry} />);
    expect(screen.getByText("Your AI account is busy. Retrying in 40 s…")).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
    expect(onRetry).toHaveBeenCalledTimes(2);
    second.unmount();

    expect(rateLimitAttempt(owner, [older, failed("c")])).toBe(3);
    expect(countdownFor(owner, [older, failed("c")])).toBeUndefined();
    render(<ChatErrorState {...errorProps} onRetry={onRetry} />);
    expect(screen.getByText("Try again later (OpenAI)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry now" })).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(onRetry).toHaveBeenCalledTimes(2);

    disposeRateLimitAttempts(owner);
    expect(rateLimitAttempt(owner, [older, failed("c")])).toBe(1);

    const session = {};
    noteRateLimitAttempt(session, [older, failed("a")]);
    noteRateLimitAttempt(session, [older, streaming("live-a")]);
    noteRateLimitAttempt(session, [older, failed("b")]);
    expect(rateLimitAttempt(session, [older, failed("b")])).toBe(2);
    noteRateLimitAttempt(session, [older, streaming("done")]);
    expect(rateLimitAttempt(session, [older, failed("b")])).toBe(2);
    const completed = { ...failed("done"), status: "complete" as const, failure_kind: undefined };
    noteRateLimitAttempt(session, [older, completed]);
    expect(rateLimitAttempt(session, [older, completed, failed("e")])).toBe(1);
    expect(countdownFor(session, [older, completed, failed("e")])).toBe(20);
  });
});
