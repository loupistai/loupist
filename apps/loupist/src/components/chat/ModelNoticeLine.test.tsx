import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import type { ConfigSnapshot } from "../../types";
import { ModelNoticeLine } from "./ModelNoticeLine";
import "../../styles/tokens.css";
import "../../styles/chat.css";
import "../../styles/composer.css";

const longName = "Deep Research Max Preview (Apr-21-2026)";

function notice(current: string | null = longName, previous: string | null = "Grok 4.7"): NonNullable<ConfigSnapshot["defaultModelChange"]> {
  return {
    id: "notice-1",
    previous: previous === null ? null : { id: "old", name: previous, provider: "xai", model: "grok-4.7" },
    current: current === null ? null : { id: "new", name: current, provider: "openai", model: "deep-research-max" },
  };
}

/** The last declared value wins, matching the cascade the browser paints. */
function declared(selector: string, property: string) {
  let value = "";
  for (const sheet of document.styleSheets) {
    let rules: CSSRuleList;
    try { rules = sheet.cssRules; } catch { continue; }
    for (const rule of rules) {
      if (!(rule instanceof CSSStyleRule)) continue;
      if (!rule.selectorText.split(",").some((part) => part.trim() === selector)) continue;
      const next = rule.style.getPropertyValue(property);
      if (next) value = next;
    }
  }
  return value;
}

function column() {
  return declared(".composer-shell", "width");
}

afterEach(async () => {
  await i18n.changeLanguage("en");
});

it("aligns the model notice with the composer column and wraps a long name", async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  const onDismiss = vi.fn();
  const { container } = render(<div className="chat-workspace">
    <div className="chat-reading-pane">
      <p className="chat-draft-error" role="alert">Could not save this draft.</p>
      <ModelNoticeLine notice={notice()} onChange={onChange} onDismiss={onDismiss} />
      <div className="composer-shell" />
    </div>
  </div>);

  const banner = container.querySelector(".model-notice-line");
  const shell = container.querySelector(".composer-shell");
  const draft = container.querySelector(".chat-draft-error");
  expect(banner).not.toBeNull();
  expect(shell).not.toBeNull();
  expect(column()).toContain("min(");
  expect(declared(".model-notice-line", "width")).toBe(column());
  expect(declared(".chat-draft-error", "width")).toBe(column());
  expect(declared(".model-notice-line", "margin")).toContain("auto");
  expect(declared(".chat-draft-error", "margin-inline")).toBe("auto");
  expect(getComputedStyle(banner!).width).toBe(getComputedStyle(shell!).width);
  expect(getComputedStyle(banner!).marginLeft).toBe(getComputedStyle(shell!).marginLeft);
  expect(getComputedStyle(banner!).marginRight).toBe(getComputedStyle(shell!).marginRight);
  expect(getComputedStyle(draft!).width).toBe(getComputedStyle(shell!).width);

  const copy = banner!.querySelector(".model-notice-copy");
  const change = screen.getByRole("button", { name: "Change" });
  const dismiss = screen.getByRole("button", { name: "Dismiss" });
  expect(copy).toHaveTextContent(`Now answering with ${longName} (was Grok 4.7)`);
  expect(banner).toHaveTextContent(`Now answering with ${longName} (was Grok 4.7) Change`);
  expect(copy?.parentElement).toContainElement(change);
  expect(banner).toContainElement(dismiss);
  expect(copy?.parentElement).not.toContainElement(dismiss);
  const paragraph = copy!.parentElement!;
  expect(getComputedStyle(paragraph).overflowWrap).toBe("anywhere");
  expect(getComputedStyle(paragraph).alignItems).toBe("center");
  expect(declared(".model-notice-line p", "min-height")).toBe("var(--gg-size-control-sm)");
  expect(declared(".model-notice-line p", "align-items")).toBe("center");
  expect(getComputedStyle(banner!).alignItems).toBe("flex-start");
  expect(getComputedStyle(change).whiteSpace).toBe("nowrap");
  expect(getComputedStyle(dismiss).flexGrow).toBe("0");
  expect(getComputedStyle(dismiss).flexShrink).toBe("0");

  await user.click(change);
  await user.click(dismiss);
  expect(onChange).toHaveBeenCalledOnce();
  expect(onDismiss).toHaveBeenCalledOnce();
});

it("names a newly available model and an unavailable one", () => {
  const { rerender } = render(<ModelNoticeLine notice={notice("GPT-5.6 Luna", null)} onDismiss={() => {}} />);
  expect(screen.getByRole("status")).toHaveTextContent("Now answering with GPT-5.6 Luna");
  expect(screen.getByRole("status")).not.toHaveTextContent("(was");
  rerender(<ModelNoticeLine notice={notice(null, null)} onDismiss={() => {}} />);
  expect(screen.getByRole("status")).toHaveTextContent("Unavailable model");
});

it("spaces the previous model in Korean", async () => {
  await i18n.changeLanguage("ko");
  render(<ModelNoticeLine notice={notice()} onChange={() => {}} onDismiss={() => {}} />);
  expect(screen.getByRole("status")).toHaveTextContent(`이제 ${longName} 모델로 답변합니다 (이전: Grok 4.7) 바꾸기`);
  expect(screen.getByRole("button", { name: "바꾸기" })).toHaveClass("model-notice-change");
  expect(screen.getByRole("button", { name: "닫기" })).toBeInTheDocument();
});
