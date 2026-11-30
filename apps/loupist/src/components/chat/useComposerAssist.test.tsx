import { useRef } from "react";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import i18n from "@/i18n";
import type { ComposerChip, ContextOption } from "../../chat/composerChips";
import type { ComposerSkill } from "./ComposerAssist";
import { DEEP_RESEARCH_SKILL_ID } from "./deepResearch";
import { buildAssistOptions, useComposerAssist, type ComposerAssistArgs } from "./useComposerAssist";

const skills: ComposerSkill[] = [
  { id: "world", name: "World", description: "Atlas", source: "bundled" },
  { id: "lens", name: "Lens", description: "Notes", source: "bundled" },
  { id: "journal", name: "Journal", description: "Diary", source: "bundled" },
  { id: "valuation", name: "Valuation", description: "Value a company", source: "personal" },
];

const slash = (query: string) => ({ symbol: "/" as const, query, start: 0, end: query.length + 1 });

afterEach(async () => {
  vi.useRealTimers();
  await i18n.changeLanguage("en");
});

describe("buildAssistOptions", () => {
  it("keeps memory skills in order, then other skills, and leaves /asof at the end of an empty query", () => {
    const options = buildAssistOptions({
      trigger: slash(""),
      contextOptions: [],
      skills,
      canSetAsOf: true,
      deepSkillEnabled: true,
      deepAvailability: { available: true },
      language: "en",
    });
    expect(options.map((option) => option.id)).toEqual([
      "skill:world",
      "skill:lens",
      "skill:journal",
      `skill:${DEEP_RESEARCH_SKILL_ID}`,
      "skill:valuation",
      "command:asof",
    ]);
    expect(options.at(-1)).toMatchObject({ kind: "command", label: "/asof" });
  });

  it("puts a matching /asof query ahead of skills and disables deep research without an account", () => {
    const options = buildAssistOptions({
      trigger: slash("a"),
      contextOptions: [],
      skills,
      canSetAsOf: true,
      deepSkillEnabled: true,
      deepAvailability: { available: false, reason: "Connect an account" },
      language: "en",
    });
    expect(options[0]).toMatchObject({ id: "command:asof" });
    expect(options.find((option) => option.id === `skill:${DEEP_RESEARCH_SKILL_ID}`)).toMatchObject({
      disabled: true,
      detail: "Connect an account",
    });
  });

  it("formats @ results as context rows and ignores the skill list", () => {
    const context: ContextOption = { id: "file:alpha", group: "Files", label: "Alpha", detail: "notes/alpha.md", path: "notes/alpha.md" };
    const options = buildAssistOptions({
      trigger: { symbol: "@", query: "al", start: 0, end: 3 },
      contextOptions: [context],
      skills,
      canSetAsOf: true,
      deepSkillEnabled: true,
      deepAvailability: { available: true },
      language: "en",
    });
    expect(options).toEqual([
      expect.objectContaining({ id: "file:alpha", kind: "context", label: "Alpha", group: "Files", context }),
    ]);
  });
});

const chipItem = (chip: ComposerChip) => ({
  key: chip.key, kind: chip.kind, text: chip.label, label: chip.label, onRemove: () => {}, onRestore: () => {},
});

function assistArgs(overrides: Partial<ComposerAssistArgs> = {}): ComposerAssistArgs {
  return {
    prompt: "draft",
    skills,
    deepSkillEnabled: false,
    deepAvailability: { available: true },
    inline: { references: [], edit: vi.fn(), insert: vi.fn() },
    textareaRef: { current: null },
    onAddChip: vi.fn(),
    onSelectDeepResearch: vi.fn(),
    chipItem,
    pinItem: () => { throw new Error("pin unused"); },
    artifactItem: () => { throw new Error("artifact unused"); },
    ...overrides,
  };
}

describe("useComposerAssist", () => {
  it("drops an @ search that resolves after a newer query replaced it", async () => {
    vi.useFakeTimers();
    const pending: { query: string; resolve: (options: ContextOption[]) => void }[] = [];
    const onSearchContext = vi.fn((query: string) => new Promise<ContextOption[]>((resolve) => {
      pending.push({ query, resolve });
    }));
    const { result } = renderHook(() => useComposerAssist(assistArgs({ prompt: "@alp", onSearchContext })));
    const open = (value: string) => {
      const field = document.createElement("textarea");
      field.value = value;
      field.selectionStart = value.length;
      act(() => result.current.syncTrigger(field));
    };
    open("@alp");
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(onSearchContext).toHaveBeenCalledWith("alp");
    open("@bet");
    await act(async () => { pending[0]?.resolve([{ id: "old", group: "Files", label: "Old", detail: "stale" }]); });
    expect(result.current.assistOptions).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(onSearchContext).toHaveBeenCalledWith("bet");
    await act(async () => { pending[1]?.resolve([{ id: "new", group: "Files", label: "Beta", detail: "fresh", path: "beta.md" }]); });
    expect(result.current.assistOptions.map((option) => option.id)).toEqual(["new"]);
  });

  it("turns a typed /asof date into the chip and opens the panel when the date is out of range", () => {
    const onAsOfChange = vi.fn();
    const edit = vi.fn();
    const { result } = renderHook(() => useComposerAssist(assistArgs({
      onAsOfChange,
      inline: { references: [], edit, insert: vi.fn() },
    })));
    const valid = "Look /asof 2020-01-02 ";
    let applied = false;
    act(() => { applied = result.current.applyTypedAsOf(valid, valid.length); });
    expect(applied).toBe(true);
    expect(onAsOfChange).toHaveBeenCalledWith("2020-01-02");
    expect(edit).toHaveBeenCalledWith("Look ");
    expect(result.current.datePanel).toBeNull();

    const early = "/asof 1800-01-01 ";
    act(() => { applied = result.current.applyTypedAsOf(early, early.length); });
    expect(applied).toBe(true);
    expect(onAsOfChange).toHaveBeenCalledTimes(1);
    expect(result.current.datePanel).toEqual({ trigger: null, initial: "1800-01-01" });
  });

  it("ignores /asof typed inside an inline reference and when the composer cannot set a date", () => {
    const blocked = renderHook(() => useComposerAssist(assistArgs({
      inline: { references: [{ start: 0, end: 20 }], edit: vi.fn(), insert: vi.fn() },
      onAsOfChange: vi.fn(),
    })));
    const text = "/asof 2020-01-02 ";
    let applied = true;
    act(() => { applied = blocked.result.current.applyTypedAsOf(text, 8); });
    expect(applied).toBe(false);

    const closed = renderHook(() => useComposerAssist(assistArgs()));
    act(() => { applied = closed.result.current.applyTypedAsOf(text, text.length); });
    expect(applied).toBe(false);
  });

  it("moves the slash highlight with the arrow keys, selects that row on Enter, and Escape closes the menu", () => {
    const onAddChip = vi.fn();
    function Harness() {
      const textareaRef = useRef<HTMLTextAreaElement>(null);
      const assist = useComposerAssist(assistArgs({ prompt: "/", textareaRef, onAddChip, onAsOfChange: vi.fn() }));
      return <>
        <button type="button" onClick={() => {
          const field = textareaRef.current;
          if (!field) return;
          field.value = "/";
          field.selectionStart = 1;
          assist.syncTrigger(field);
        }}>Open</button>
        <textarea ref={textareaRef} aria-label="assist" onKeyDown={(event) => { assist.handleAssistKeyDown(event); }} />
        <span data-testid="active">{assist.activeOption}</span>
        <span data-testid="count">{assist.assistOptions.length}</span>
      </>;
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    const field = screen.getByRole("textbox", { name: "assist" });
    expect(Number(screen.getByTestId("count").textContent)).toBeGreaterThan(1);
    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(screen.getByTestId("active")).toHaveTextContent("1");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onAddChip).toHaveBeenCalledWith(expect.objectContaining({ id: "lens", kind: "skill" }));
    expect(screen.getByTestId("count")).toHaveTextContent("0");
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.getByTestId("active")).toHaveTextContent("0");
    expect(screen.getByTestId("count")).toHaveTextContent("0");
  });
});
