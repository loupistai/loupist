import { StrictMode, useState, type ComponentProps } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import { ExtensionAvailabilityProvider } from "@/app/extensionAvailability";
import { AGENT_SKILLS, FIXED_AGENT_SKILLS } from "@/lib/agentSkills";
import type { ChatDraft } from "../../app/useChatDrafts";
import type { ComposerChip } from "../../chat/composerChips";
import { knowledgePinKey } from "../../knowledge/location";
import type { KnowledgePin } from "../../types";
import { TooltipProvider } from "../ui/tooltip";
import { ChatComposer } from "./ChatComposer";

function RunningComposer({ surface, supportsSteering, onFollowUp = vi.fn(), onSend = vi.fn(), onAbort = vi.fn(), isRunning = true, onSearchContext, chips, onChipsChange, layerOpen, userSkills = true, modelCount = 1, pendingSteering, waitingForSteerRun, steerAnnouncement, skills = [{ id: "research", name: "Research", description: "Research a topic", source: "personal" }] }: {
  surface?: ComponentProps<typeof ChatComposer>["surface"];
  supportsSteering?: boolean;
  layerOpen?: boolean;
  userSkills?: boolean;
  modelCount?: number;
  pendingSteering?: boolean;
  waitingForSteerRun?: boolean;
  steerAnnouncement?: ComponentProps<typeof ChatComposer>["steerAnnouncement"];
  skills?: ComponentProps<typeof ChatComposer>["skills"];
  onFollowUp?: ComponentProps<typeof ChatComposer>["onFollowUp"];
  onSend?: ComponentProps<typeof ChatComposer>["onSend"];
  onAbort?: () => void;
  isRunning?: boolean;
  onSearchContext?: ComponentProps<typeof ChatComposer>["onSearchContext"];
  chips?: ComponentProps<typeof ChatComposer>["chips"];
  onChipsChange?: ComponentProps<typeof ChatComposer>["onChipsChange"];
}) {
  const [prompt, setPrompt] = useState("");
  const [privateChat, setPrivateChat] = useState(false);
  return <ExtensionAvailabilityProvider value={{ userSkills, customConnections: false }}><TooltipProvider><ChatComposer
    surface={surface} supportsSteering={supportsSteering} pendingSteering={pendingSteering} waitingForSteerRun={waitingForSteerRun} steerAnnouncement={steerAnnouncement}
    prompt={prompt} onPromptChange={setPrompt}
    privateChat={privateChat} isRunning={isRunning} error={null} streamAnnouncement=""
    models={Array.from({ length: modelCount }, (_, index) => ({ id: index ? `model-${index}` : "model", provider: "test", model: "model", name: index ? `Model ${index}` : "Model", input: ["text", "image"] as ("text" | "image")[], reasoning: true, context_window: 10000, max_tokens: 1000, thinking_levels: ["medium"], thinking_level_map: {}, run_controls: [], credential_source: "saved" as const }))} providers={[]} modelSelection={{ model_profile_id: "model", thinking_level: "medium", run_options: {} }} modelIsDefault onChooseDefault={() => {}}
    skills={skills} onAsOfChange={vi.fn()}
    plugins={[]}
    onPrivateChatChange={setPrivateChat} onModelSelectionChange={vi.fn()}
    onSend={onSend} onFollowUp={onFollowUp} onAbort={onAbort}
    onSearchContext={onSearchContext}
    chips={chips}
    onChipsChange={onChipsChange}
    layerOpen={layerOpen}
  /></TooltipProvider></ExtensionAvailabilityProvider>;
}

describe("ChatComposer input", () => {
  afterEach(async () => { await i18n.changeLanguage("en"); });

  it.each([false, true])("leaves editing shortcuts and plain text paste to the textarea while running is %s", async (isRunning) => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onFollowUp = vi.fn();
    render(<RunningComposer isRunning={isRunning} onSend={onSend} onFollowUp={onFollowUp} />);
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Loupist" });
    await user.click(field);
    await user.type(field, "Before replace after");
    field.setSelectionRange(7, 14);

    for (const [key, code, hangul] of [["c", "KeyC", "ㅊ"], ["v", "KeyV", "ㅍ"], ["x", "KeyX", "ㅌ"], ["a", "KeyA", "ㅁ"]]) {
      expect(fireEvent.keyDown(field, { key, code, metaKey: true })).toBe(true);
      expect(fireEvent.keyDown(field, { key: key.toUpperCase(), code, metaKey: true })).toBe(true);
      expect(fireEvent.keyDown(field, { key: hangul, code, metaKey: true, isComposing: true, keyCode: 229 })).toBe(true);
      expect(fireEvent.keyDown(field, { key, code, ctrlKey: true })).toBe(true);
    }
    expect(fireEvent.copy(field)).toBe(true);
    expect((await user.copy())?.getData("text/plain")).toBe("replace");
    const pasted = "매출\t12억 원\n영업이익\t3억 원";
    const observePaste = vi.fn((event: ClipboardEvent) => event.defaultPrevented);
    window.addEventListener("paste", observePaste, { once: true });
    try {
      await user.paste(pasted);
      expect(observePaste).toHaveReturnedWith(false);
    } finally {
      window.removeEventListener("paste", observePaste);
    }

    expect(field).toHaveValue(`Before ${pasted} after`);
    expect(field).toHaveFocus();
    expect(onSend).not.toHaveBeenCalled();
    expect(onFollowUp).not.toHaveBeenCalled();
  });

  it("stops the reply in progress on Esc, as its tooltip says, and not when idle or closing a menu", async () => {
    const user = userEvent.setup();
    const onAbort = vi.fn();
    const view = render(<RunningComposer onAbort={onAbort} />);
    const input = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.click(input);
    await user.keyboard("/");
    await user.keyboard("{Escape}");
    expect(onAbort).not.toHaveBeenCalled();
    await user.clear(input);
    await user.keyboard("{Escape}");
    expect(onAbort).toHaveBeenCalledOnce();
    expect(input).toHaveFocus();
    view.rerender(<RunningComposer onAbort={onAbort} isRunning={false} />);
    await user.keyboard("{Escape}");
    expect(onAbort).toHaveBeenCalledOnce();
  });

  it("leaves Esc to a layer over the conversation before it stops the reply", async () => {
    const user = userEvent.setup();
    const onAbort = vi.fn();
    const view = render(<RunningComposer onAbort={onAbort} layerOpen />);
    await user.click(screen.getByRole("textbox", { name: "Message Loupist" }));
    await user.keyboard("{Escape}");
    expect(onAbort).not.toHaveBeenCalled();
    view.rerender(<RunningComposer onAbort={onAbort} layerOpen={false} />);
    await user.keyboard("{Escape}");
    expect(onAbort).toHaveBeenCalledOnce();
  });

  it("keeps its status region out of a busy container while a reply runs, so stops and guidance are spoken", () => {
    render(<RunningComposer />);
    for (const region of screen.getAllByRole("status")) expect(region.closest('[aria-busy="true"]')).toBeNull();
  });

  it("returns focus to the message after Stop pressed from the keyboard", async () => {
    const user = userEvent.setup();
    const onAbort = vi.fn();
    render(<RunningComposer onAbort={onAbort} />);
    const stop = screen.getByRole("button", { name: "Stop response" });
    stop.focus();
    await user.keyboard("{Enter}");
    expect(onAbort).toHaveBeenCalledOnce();
    expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveFocus();
  });

  it("groups the default slash menu by Memory, every installed Skill by name, and commands", async () => {
    const user = userEvent.setup();
    const installed = Array.from({ length: 10 }, (_, i) => ({
      id: `custom-${i}`, name: `Review ${i}`, description: "My review", source: "personal" as const,
    }));
    render(<RunningComposer skills={[
      ...[...AGENT_SKILLS, ...FIXED_AGENT_SKILLS].map(skill => ({ ...skill, source: "bundled" as const })),
      ...[...installed].reverse(),
      { id: "local", name: "Local review", description: "A project Skill", source: "loupist" },
    ]} />);
    await user.type(screen.getByRole("textbox"), "/");
    const menu = within(screen.getByRole("listbox"));
    const rows = (group: HTMLElement) => within(group).getAllByRole("option").map(row => row.getAttribute("aria-label"));
    expect(menu.getAllByRole("group").map(group => group.getAttribute("aria-label"))).toEqual(["Memory", "Skills", "Commands"]);
    expect(rows(menu.getByRole("group", { name: "Memory" }))).toEqual(["World", "Lens", "Journal"]);
    expect(rows(menu.getByRole("group", { name: "Skills" }))).toEqual(["Deep research", "Local review", ...installed.map(skill => skill.name)]);
    expect(rows(menu.getByRole("group", { name: "Commands" }))).toEqual(["/asof"]);
    await user.keyboard("val");
    expect(menu.getByRole("option", { name: "Valuation" })).toBeVisible();
  });

  it("keeps an installed replacement for a bundled Skill under Skills with its own description", async () => {
    const user = userEvent.setup();
    render(<RunningComposer skills={[{ id: "world", name: "My atlas", description: "My field notes", source: "loupist" }]} />);
    await user.type(screen.getByRole("textbox"), "/");
    const menu = within(screen.getByRole("listbox"));
    expect(menu.queryByRole("group", { name: "Memory" })).toBeNull();
    expect(within(menu.getByRole("group", { name: "Skills" })).getByRole("option", { name: "My atlas" }))
      .toHaveAccessibleDescription("My field notes");
  });

  it("keeps focus in the message when an attachment is removed by its button", async () => {
    const user = userEvent.setup();
    render(<RunningComposer isRunning={false} />);
    await user.upload(screen.getByLabelText("Upload files"), new File(["notes"], "notes.txt", { type: "text/plain" }));
    await screen.findByRole("button", { name: "Remove notes.txt" });
    const remove = await screen.findByRole("button", { name: "Remove notes.txt" });
    remove.focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByText("notes.txt")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveFocus();
  });

  it("folds many Skill modes in the production composer and expands them on request", () => {
    const chips = ["a", "b", "c", "d", "e"].map(id => ({ key: `skill:${id}`, kind: "skill" as const, id, label: `Skill ${id}` }));
    render(<RunningComposer isRunning={false} chips={chips} />);
    const tray = screen.getByRole("list", { name: "Message modes" });
    expect(within(tray).getAllByRole("listitem")).toHaveLength(4);
    fireEvent.click(within(tray).getByRole("button", { name: "+2 more" }));
    expect(within(tray).getAllByRole("listitem")).toHaveLength(5);
  });

  it("focuses the textarea when the noninteractive composer addon is clicked", () => {
    const view = render(<RunningComposer isRunning={false} />);
    fireEvent.click(view.container.querySelector('[data-slot="input-group-addon"]')!);
    expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveFocus();
  });

  it("keeps focus in the model search when clicking its portaled input", async () => {
    const user = userEvent.setup();
    // The composer shows search from eight models.
    render(<RunningComposer isRunning={false} modelCount={8} />);
    await user.click(screen.getByRole("button", { name: /Model settings for this message/ }));
    const search = screen.getByRole("searchbox", { name: "Search models" });
    await user.click(search);
    expect(search).toHaveFocus();
    await user.type(search, "Mod");
    await user.click(search);
    expect(search).toHaveFocus();
    expect(search).toHaveValue("Mod");
  });

  it("finishes context search while streaming renders replace the search callback", async () => {
    vi.useFakeTimers();
    try {
      const search = vi.fn().mockResolvedValue([{ id: "file:report", group: "Files", label: "report.md", detail: "Quarterly report", path: "report.md" }]);
      const view = render(<RunningComposer onSearchContext={(query) => search(query, 0)} />);
      fireEvent.change(screen.getByRole("textbox", { name: "Message Loupist" }), { target: { value: "@report" } });
      for (let tick = 1; tick <= 3; tick++) {
        await act(async () => { await vi.advanceTimersByTimeAsync(32); });
        view.rerender(<RunningComposer onSearchContext={(query) => search(query, tick)} />);
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      expect(search).toHaveBeenCalledExactlyOnceWith("report", 3);
      expect(screen.getByRole("option", { name: /report.md/ })).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends dollar amounts and ticker-shaped text unchanged without opening shortcuts", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    render(<RunningComposer isRunning={false} onSend={onSend} />);
    const text = "Compare $AAPL:NASDAQ (Apple), $NVDA and a $5 fee.";
    await user.type(screen.getByRole("textbox", { name: "Message Loupist" }), text);
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Added to this message" })).not.toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledWith(text, [], text);
  });

  it("keeps the empty composer short and opens each typed shortcut menu", async () => {
    const user = userEvent.setup();
    render(<div style={{ width: 280 }}><RunningComposer isRunning={false} /></div>);
    const textarea = screen.getByRole("textbox", { name: "Message Loupist" });
    expect(textarea).toHaveAttribute("placeholder", "Message Loupist");

    await user.type(textarea, "@");
    const context = screen.getByRole("listbox", { name: "Prompt shortcuts" });
    expect(context).toHaveAttribute("data-symbol", "@");
    expect(context).toHaveTextContent("Context");
    expect(context).toHaveTextContent("Files, memory, and connections");
    await user.clear(textarea);

    await user.type(textarea, "$");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.clear(textarea);

    await user.type(textarea, "/");
    const commands = screen.getByRole("listbox", { name: "Prompt shortcuts" });
    expect(commands).toHaveAttribute("data-symbol", "/");
    expect(within(commands).getByText("Commands and skills")).toBeVisible();
    expect(within(commands).getAllByText("Commands")).toHaveLength(1);
    expect(screen.getByRole("option", { name: "/asof" })).toBeVisible();
    expect(textarea).toHaveAccessibleName("Message Loupist");
  });

  it("grows the message with each line it holds, without relying on field-sizing", async () => {
    // jsdom has no layout: a line is 22 px and the padding 14 px, as in composer.css.
    Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLTextAreaElement) { return 14 + 22 * this.value.split("\n").length; },
    });
    try {
      const user = userEvent.setup();
      render(<RunningComposer isRunning={false} />);
      const textarea = screen.getByRole("textbox", { name: "Message Loupist" });
      const height = () => parseFloat(textarea.style.height);
      expect(textarea.style.height).toBe("");
      await user.type(textarea, "First line");
      const oneLine = height();
      expect(oneLine).toBeGreaterThanOrEqual(36);
      await user.type(textarea, "{Shift>}{Enter}{/Shift}second line");
      expect(textarea).toHaveValue("First line\nsecond line");
      expect(height()).toBe(oneLine + 22);
      await user.type(textarea, "{Shift>}{Enter}{/Shift}third{Shift>}{Enter}{/Shift}fourth");
      expect(height()).toBe(oneLine + 66);
      // Measured with the scrollbar hidden, then handed back to the stylesheet's overflow.
      expect(textarea.style.overflowY).toBe("");
      await user.clear(textarea);
      expect(textarea.style.height).toBe("");
    } finally {
      delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight;
    }
  });

  it("localizes the short composer prompt in Korean", async () => {
    render(<RunningComposer isRunning={false} />);
    await act(async () => { await i18n.changeLanguage("ko"); });
    const textarea = screen.getByRole("textbox", { name: "Loupist에게 메시지" });
    expect(textarea).toHaveAttribute("placeholder", "Loupist에게 메시지");
  });

  it("turns private chat on from the + menu, shows its chip and keeps the AI notice visible", async () => {
    const user = userEvent.setup();
    render(<RunningComposer isRunning={false} />);
    expect(screen.queryByRole("button", { name: "Private chat" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Add to this message" }));
    await user.click(await screen.findByRole("menuitemcheckbox", { name: /Private chat/ }));
    const off = await screen.findByRole("button", { name: "Turn off private chat" });
    expect(screen.getByText("Private · memory off")).toBeVisible();
    // Focus goes back to the message, so the "+" tooltip does not reopen over the chip.
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveFocus());
    expect(screen.queryByRole("tooltip")).toBeNull();
    // What Private chat keeps and sends is visible text under its chip, not a tooltip.
    const chip = screen.getByText("Private · memory off").parentElement!;
    expect(chip).not.toHaveAttribute("title");
    const note = screen.getByText("Private chat: your Loupist doesn't use or add to what it remembers. The chat is still saved, and still goes to your AI provider.");
    expect(note).toBeVisible();
    expect(chip.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(off);
    expect(screen.queryByText("Private · memory off")).toBeNull();
    expect(screen.queryByText(/^Private chat: /)).toBeNull();
    expect(screen.getByText("AI can be wrong. Not a licensed financial adviser.")).toBeVisible();
  });

  it("rejects oversized images when attached while allowing larger documents", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    render(<RunningComposer isRunning={false} onSend={onSend} />);
    const upload = screen.getByLabelText("Upload files");
    await user.upload(upload, new File([new Uint8Array(6 * 1024 * 1024)], "large-image.png", { type: "image/png" }));
    expect(screen.getByRole("alert")).toHaveTextContent("5 MB");
    expect(screen.queryByText("large-image.png")).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
    await user.upload(upload, new File([new Uint8Array(26 * 1024 * 1024)], "too-large.pdf", { type: "application/pdf" }));
    expect(screen.getByRole("alert")).toHaveTextContent("25 MB");
    expect(screen.queryByText("too-large.pdf")).not.toBeInTheDocument();
    await user.upload(upload, new File([new Uint8Array(6 * 1024 * 1024)], "research.pdf", { type: "application/pdf" }));
    // The file is read into the tray before it shows.
    expect(await screen.findByText("research.pdf", {}, { timeout: 10_000 })).toBeVisible();
    // The tray shows the file's real size beside its name.
    expect(screen.getByText("6.0 MB")).toBeVisible();
    expect(screen.getByText("research.pdf").closest(".composer-file-chip")).toHaveAttribute("title", "research.pdf · 6.0 MB");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith("", [expect.objectContaining({ filename: "research.pdf", mediaType: "application/pdf" })], "");
  });
  it("selects a skill before Enter steers during an active response", async () => {
    const user = userEvent.setup();
    const onFollowUp = vi.fn();
    const onSend = vi.fn();
    render(<RunningComposer onFollowUp={onFollowUp} onSend={onSend} />);
    const textarea = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.type(textarea, "/res");
    const option = screen.getByRole("option", { name: /Research/ });
    expect(textarea).toHaveAttribute("aria-activedescendant", option.id);
    await user.keyboard("{Enter}");
    expect(screen.getByText("Research")).toBeVisible();
    expect(textarea).not.toHaveValue("/research ");
    expect(onFollowUp).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledOnce();
    expect(onFollowUp).not.toHaveBeenCalled();
  });

  it("lists bundled Skills by their Korean names in the / menu and adds the Skill by id", async () => {
    await act(async () => { await i18n.changeLanguage("ko"); });
    const user = userEvent.setup();
    const map = [...AGENT_SKILLS, ...FIXED_AGENT_SKILLS].find(skill => skill.id === "world")!;
    render(<RunningComposer isRunning={false} skills={[{ ...map, source: "bundled" }]} />);
    const textarea = screen.getByRole("textbox");
    await user.type(textarea, "/월드");
    const option = screen.getByRole("option", { name: /월드/ });
    expect(option).not.toHaveTextContent(/\bMap\b/);
    await user.keyboard("{Enter}");
    expect(screen.getByText("월드")).toBeVisible();
  });

  it("searches a hidden bundled Skill by localized name, description and id", async () => {
    await act(async () => { await i18n.changeLanguage("ko"); });
    const user = userEvent.setup();
    const valuation = AGENT_SKILLS.find(skill => skill.id === "valuation")!;
    render(<RunningComposer skills={[{ ...valuation, source: "bundled" }]} />);
    const textarea = screen.getByRole("textbox");
    for (const query of ["가치", "민감도", "val"]) {
      await user.clear(textarea);
      await user.type(textarea, `/${query}`);
      expect(screen.getByRole("option", { name: "가치 평가" })).toBeVisible();
    }
  });

  it("dismisses shortcuts without bubbling Escape and ignores IME Enter", async () => {
    const user = userEvent.setup();
    const onFollowUp = vi.fn();
    const escaped = vi.fn();
    window.addEventListener("keydown", escaped);
    render(<RunningComposer onFollowUp={onFollowUp} />);
    const textarea = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.type(textarea, "/res");
    escaped.mockClear();
    await user.keyboard("{Escape}");
    expect(escaped).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229, isComposing: true });
    expect(onFollowUp).not.toHaveBeenCalled();
    window.removeEventListener("keydown", escaped);
  });

  it("turns Send into Stop and back in the same tile, keeping focus in the textarea", async () => {
    const user = userEvent.setup();
    const view = render(<RunningComposer isRunning={false} />);
    const textarea = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.type(textarea, "Margins");
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toHaveClass("composer-tile");
    expect(send).toHaveAttribute("data-state", "send");
    view.rerender(<RunningComposer isRunning />);
    const stop = screen.getByRole("button", { name: "Stop response" });
    // One button whose icons cross-fade: no remount, so its box and place never change.
    expect(stop).toBe(send);
    expect(stop).toHaveAttribute("data-state", "stop");
    expect(stop).toHaveAttribute("type", "button");
    expect(stop.querySelectorAll(".composer-tile-icon")).toHaveLength(2);
    await user.click(stop);
    expect(textarea).toHaveFocus();
    view.rerender(<RunningComposer isRunning={false} />);
    expect(screen.getByRole("button", { name: "Send" })).toBe(send);
    expect(send).toHaveAttribute("type", "submit");
  });

  it("shows only stop until there is text, then steers on Enter and queues on the modifier", async () => {
    const user = userEvent.setup();
    const onFollowUp = vi.fn();
    const onSend = vi.fn();
    render(<RunningComposer onFollowUp={onFollowUp} onSend={onSend} />);
    expect(screen.getByRole("button", { name: "Stop response" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Queue next" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Guide now" })).toBeNull();
    const textarea = screen.getByRole("textbox", { name: "Message Loupist" });
    expect(textarea).toHaveAttribute("aria-keyshortcuts", "Enter Shift+Enter Control+Enter Meta+Enter");
    await user.type(textarea, "Hold this");
    expect(screen.getByRole("button", { name: "Queue next" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Guide now" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Stop response" })).toBeVisible();
    expect(textarea).toHaveAccessibleDescription(/guides now.*queues for the next turn.*starts a new line/);
    expect(screen.getAllByText("Guide now")).toHaveLength(1);
    expect(screen.getAllByText("Queue next")).toHaveLength(1);
    const queueBtn = screen.getByRole("button", { name: "Queue next" });
    const steerBtn = screen.getByRole("button", { name: "Guide now" });
    expect(steerBtn).toHaveAttribute("data-primary", "true");
    // Focus opens each tooltip on its own. Pointer grace between these adjacent
    // buttons keeps the previous tooltip in jsdom, where every box is at 0,0.
    act(() => { queueBtn.focus(); });
    expect(await screen.findByRole("tooltip", { name: /Queue for the next turn/ })).toBeVisible();
    act(() => { steerBtn.focus(); });
    await waitFor(() => {
      expect(screen.getByRole("tooltip", { name: /Guide the reply in progress/ })).toBeVisible();
      expect(screen.queryByRole("tooltip", { name: /Queue for the next turn/ })).toBeNull();
    });
    act(() => { textarea.focus(); });
    await user.keyboard("{Shift>}{Enter}{/Shift}");
    expect(onFollowUp).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea).toHaveValue("Hold this\n");
    await user.keyboard("{Control>}{Enter}{/Control}");
    expect(onFollowUp).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();
    await user.type(textarea, "Steer now");
    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledOnce();
  });

  it("shows that Guide now is waiting, retains the draft, and enables the same button when the run starts", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onFollowUp = vi.fn();
    const view = render(<RunningComposer waitingForSteerRun onSend={onSend} onFollowUp={onFollowUp} />);
    const textarea = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.type(textarea, "Use the cash flow statement");
    const guide = screen.getByRole("button", { name: "Guide now" });
    expect(screen.getByText("Waiting for the reply to start…")).toBeVisible();
    expect(guide).toBeDisabled();
    expect(guide).toHaveAttribute("aria-busy", "true");
    await user.click(guide);
    await user.click(textarea);
    await user.keyboard("{Enter}");
    expect(onSend).not.toHaveBeenCalled();
    expect(onFollowUp).not.toHaveBeenCalled();
    expect(textarea).toHaveValue("Use the cash flow statement");
    expect(screen.getByRole("button", { name: "Queue next" })).toBeEnabled();

    view.rerender(<RunningComposer onSend={onSend} onFollowUp={onFollowUp} />);
    expect(guide).toBeEnabled();
    expect(guide).not.toHaveAttribute("aria-busy");
    await user.click(guide);
    expect(onSend).toHaveBeenCalledExactlyOnceWith("Use the cash flow statement", [], "Use the cash flow statement", undefined, []);
  });

  it("keeps the Windows queue shortcut available while guidance waits", async () => {
    const user = userEvent.setup();
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const onFollowUp = vi.fn();
    const onSend = vi.fn();
    try {
      const view = render(<RunningComposer pendingSteering steerAnnouncement="queued" onSend={onSend} onFollowUp={onFollowUp} />);
      const textarea = screen.getByRole("textbox", { name: "Message Loupist" });
      expect(textarea).toHaveAttribute("placeholder", "Guide this reply…");
      expect(screen.getByRole("button", { name: "Guide now" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Guide now" })).toHaveAttribute("aria-busy", "true");
      expect(screen.getByText("Queued guidance")).toHaveAttribute("aria-live", "polite");
      await user.type(textarea, "Use the annual filing");
      expect(textarea).toHaveAccessibleDescription(/Ctrl\+Enter queues/);
      await user.keyboard("{Enter}");
      expect(onSend).not.toHaveBeenCalled();
      await user.keyboard("{Control>}{Enter}{/Control}");
      expect(onFollowUp).toHaveBeenCalledOnce();
      expect(textarea).toHaveFocus();
      view.rerender(<RunningComposer steerAnnouncement="delivered" onSend={onSend} onFollowUp={onFollowUp} />);
      expect(screen.getByText("Guidance applied")).toHaveAttribute("aria-live", "polite");
      expect(screen.queryByText("Queued guidance")).toBeNull();
    } finally {
      platform.mockRestore();
    }
  });

  it("queues dropped files on Enter and via Queue while the current response runs", async () => {
    const user = userEvent.setup();
    const onFollowUp = vi.fn();
    const onSend = vi.fn();
    render(<RunningComposer onFollowUp={onFollowUp} onSend={onSend} />);
    expect(screen.getByRole("button", { name: "Add to this message" })).toBeEnabled();
    fireEvent.drop(screen.getByRole("textbox", { name: "Message Loupist" }), {
      dataTransfer: { types: ["Files"], files: [new File(["notes"], "notes.txt", { type: "text/plain" })] },
    });
    expect(await screen.findByText("notes.txt")).toBeVisible();
    const queueBtn = await screen.findByRole("button", { name: "Queue next" });
    expect(queueBtn).toHaveAttribute("data-primary", "true");
    // When attachments block steering, Enter falls back cleanly to Queue.
    act(() => { screen.getByRole("textbox", { name: "Message Loupist" }).focus(); });
    await user.keyboard("{Enter}");
    expect(onFollowUp).toHaveBeenCalledWith("", [expect.objectContaining({ filename: "notes.txt" })], "");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("hides Steer, Queue, and shortcut help on surface='bot' and shows Stop + Send while running", async () => {
    const user = userEvent.setup();
    const onFollowUp = vi.fn();
    const onSend = vi.fn();
    const onAbort = vi.fn();
    render(<RunningComposer surface="bot" onFollowUp={onFollowUp} onSend={onSend} onAbort={onAbort} />);
    const input = screen.getByRole("textbox", { name: "Message Loupist" });
    expect(screen.getByRole("button", { name: "Stop response" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Guide now" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Queue next" })).toBeNull();
    expect(screen.getByRole("textbox")).not.toHaveAttribute("aria-describedby");

    await user.type(input, "Check SK hynix too");
    expect(screen.getByRole("button", { name: "Stop response" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Guide now" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Queue next" })).toBeNull();
    expect(screen.getByRole("textbox")).not.toHaveAttribute("aria-describedby");

    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onFollowUp).toHaveBeenCalledWith("Check SK hynix too", [], "Check SK hynix too");
    expect(onSend).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Stop response" }));
    expect(onAbort).toHaveBeenCalledOnce();
  });
});


describe("Chat attachment submission recovery", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("reads each attachment into a data: URL once in StrictMode, with no object URL", async () => {
    const user = userEvent.setup();
    const create = vi.spyOn(URL, "createObjectURL");
    const reads = vi.spyOn(FileReader.prototype, "readAsDataURL");
    render(<StrictMode><RunningComposer isRunning={false} /></StrictMode>);
    await user.upload(screen.getByLabelText("Upload files"), [
      new File(["notes"], "notes.txt", { type: "text/plain" }),
      new File([new Uint8Array([137, 80, 78, 71])], "chart.png", { type: "image/png" }),
    ]);
    // The policy allows data: images (img-src) and no blob: source, so the preview is the file's bytes.
    expect(await screen.findByRole("img", { name: "chart.png" })).toHaveAttribute("src", expect.stringMatching(/^data:image\/png;base64,/));
    expect(screen.getByText("notes.txt")).toBeVisible();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(create).not.toHaveBeenCalled();
  });

  /** Holds every file read until the test lets it finish, as a large file's read outlasts a quick Send. */
  const holdReads = (fail = false) => {
    const held: Array<() => void> = [];
    const read = FileReader.prototype.readAsDataURL;
    vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader, blob: Blob) {
      held.push(fail ? () => this.onerror?.(new ProgressEvent("error") as ProgressEvent<FileReader>) : () => read.call(this, blob));
    });
    return () => act(async () => { for (const finish of held.splice(0)) finish(); });
  };

  it("sends a message sent while its file is still being read once the file is in, with the file", async () => {
    const user = userEvent.setup();
    const finishReads = holdReads();
    const onSend = vi.fn();
    render(<RunningComposer isRunning={false} onSend={onSend} />);
    const message = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.type(message, "Summarize the attached notes");
    await user.upload(screen.getByLabelText("Upload files"), new File(["notes"], "notes.txt", { type: "text/plain" }));
    await user.type(message, "{Enter}");
    // Send waits for the read rather than leaving the file behind, and the tray says what it waits for.
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText("Reading 1 file…")).toBeVisible();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await finishReads();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend).toHaveBeenCalledWith("Summarize the attached notes",
      [expect.objectContaining({ filename: "notes.txt", url: expect.stringMatching(/^data:text\/plain;base64,/) })], "Summarize the attached notes");
    expect(screen.queryByText("Reading 1 file…")).toBeNull();
  });

  it("does not send without a file whose read fails while the send waits for it", async () => {
    const user = userEvent.setup();
    const failReads = holdReads(true);
    const onSend = vi.fn();
    render(<RunningComposer isRunning={false} onSend={onSend} />);
    const message = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.type(message, "Summarize the attached notes");
    await user.upload(screen.getByLabelText("Upload files"), new File(["notes"], "notes.txt", { type: "text/plain" }));
    await user.type(message, "{Enter}");
    await failReads();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not read an attached file. Remove it and attach it again.");
    expect(onSend).not.toHaveBeenCalled();
    expect(message).toHaveValue("Summarize the attached notes");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("refuses a file it cannot read and keeps the draft", async () => {
    const user = userEvent.setup();
    vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader) {
      queueMicrotask(() => this.onerror?.(new ProgressEvent("error") as ProgressEvent<FileReader>));
    });
    render(<RunningComposer isRunning={false} />);
    await user.type(screen.getByRole("textbox", { name: "Message Loupist" }), "Keep this research draft");
    await user.upload(screen.getByLabelText("Upload files"), new File(["notes"], "notes.txt", { type: "text/plain" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not read an attached file. Remove it and attach it again.");
    expect(screen.queryByText("notes.txt")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveValue("Keep this research draft");
  });

  it("keeps the draft and file when sending the attached message fails", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn().mockRejectedValue(new Error("host unavailable"));
    render(<RunningComposer isRunning={false} onSend={onSend} />);
    await user.type(screen.getByRole("textbox", { name: "Message Loupist" }), "Keep this research draft");
    await user.upload(screen.getByLabelText("Upload files"), new File(["notes"], "notes.txt", { type: "text/plain" }));
    await screen.findByRole("button", { name: "Remove notes.txt" });
    await screen.findByText("notes.txt");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your draft and files have been kept");
    expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveValue("Keep this research draft");
    expect(screen.getByText("notes.txt")).toBeVisible();
    expect(onSend).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("submits a snapshot once and keeps files added during submission", async () => {
    const user = userEvent.setup();
    let resolveSend!: () => void;
    const onSend = vi.fn(() => new Promise<void>((resolve) => { resolveSend = resolve; }));
    render(<RunningComposer isRunning={false} onSend={onSend} />);
    const prompt = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.type(prompt, "Read the file");
    await user.upload(screen.getByLabelText("Upload files"), new File(["notes"], "notes.txt", { type: "text/plain" }));
    await screen.findByRole("button", { name: "Remove notes.txt" });
    await screen.findByText("notes.txt");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await user.type(prompt, " and a new thought");
    fireEvent.submit(prompt.closest("form")!);
    expect(onSend).toHaveBeenCalledOnce();
    expect(onSend).toHaveBeenCalledWith("Read the file", [expect.objectContaining({ filename: "notes.txt", url: expect.stringMatching(/^data:text\/plain;base64,/) })], "Read the file");
    await user.upload(screen.getByLabelText("Upload files"), new File(["next"], "next.txt", { type: "text/plain" }));
    await screen.findByRole("button", { name: "Remove next.txt" });
    await screen.findByText("next.txt");
    await act(async () => resolveSend());
    await waitFor(() => expect(screen.queryByText("notes.txt")).not.toBeInTheDocument());
    expect(screen.getByText("next.txt")).toBeVisible();
    expect(prompt).toHaveValue("Read the file and a new thought");
    expect(onSend).toHaveBeenCalledOnce();
  });

  it("freezes text and chips before awaiting delayed attachment reads so later typing and chips stay in the draft", async () => {
    const user = userEvent.setup();
    const finishReads = holdReads();
    const onSend = vi.fn();
    render(<RunningComposer isRunning={false} onSend={onSend} skills={[{ id: "valuation", name: "Valuation", description: "Check multiples", source: "bundled" }]} />);
    const message = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.type(message, "Summarize the attached notes");
    await user.upload(screen.getByLabelText("Upload files"), new File(["notes"], "notes.txt", { type: "text/plain" }));
    await user.type(message, "{Enter}");
    expect(onSend).not.toHaveBeenCalled();

    // While attachment reading is still pending, user types additional text and adds a new Skill chip.
    await user.type(message, " /val");
    await user.click(screen.getByRole("option", { name: "Valuation" }));
    await user.type(message, "next draft thought");

    await finishReads();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    // The submitted request must contain ONLY the frozen text and chips from submission time.
    expect(onSend).toHaveBeenCalledWith(
      "Summarize the attached notes",
      [expect.objectContaining({ filename: "notes.txt", url: expect.stringMatching(/^data:text\/plain;base64,/) })],
      "Summarize the attached notes",
    );
    // The newer text and Skill chip added during the file read survive intact in the composer.
    expect(message).toHaveValue("Summarize the attached notes next draft thought");
    expect(screen.getByRole("button", { name: "Remove Valuation" })).toBeVisible();
  });
});

it("keeps bundled commands and Skills while omitting dormant user Skills from the slash menu", async () => {
  const user = userEvent.setup();
  render(<RunningComposer userSkills={false} skills={[
    ...[...AGENT_SKILLS, ...FIXED_AGENT_SKILLS].map(skill => ({ ...skill, source: "bundled" as const })),
    { id: "local-review", name: "Local review", description: "My saved Skill", source: "loupist" },
  ]} />);
  const input = screen.getByRole("textbox", { name: "Message Loupist" });
  await user.type(input, "/");
  expect(screen.getByRole("option", { name: "World" })).toBeVisible();
  expect(screen.getByRole("option", { name: "/asof" })).toBeVisible();
  expect(screen.queryByRole("option", { name: "Local review" })).toBeNull();
  await user.keyboard("skill-creator");
  expect(screen.queryByRole("option", { name: "Skill Creator" })).toBeNull();
  await user.clear(input);
  await user.type(input, "/valuation");
  expect(screen.getByRole("option", { name: "Valuation" })).toBeVisible();
});

describe("Deep research mention truthfulness, removal and undo/redo", () => {
  const deepSkills = [
    { id: "deep-research", name: "Deep research", description: "Timed deep research", source: "bundled" as const },
  ];

  function MentionHarness({
    initialPrompt = "",
    initialPins = [] as ComponentProps<typeof ChatComposer>["knowledgePins"],
    initialChips = [] as ComposerChip[],
    isRunning = false,
    onSend = vi.fn(),
    onFollowUp = vi.fn(),
    onRemoveKnowledgePin = vi.fn(),
  }: {
    initialPrompt?: string;
    initialPins?: ComponentProps<typeof ChatComposer>["knowledgePins"];
    initialChips?: ComposerChip[];
    isRunning?: boolean;
    onSend?: ComponentProps<typeof ChatComposer>["onSend"];
    onFollowUp?: ComponentProps<typeof ChatComposer>["onFollowUp"];
    onRemoveKnowledgePin?: (pin: NonNullable<ComponentProps<typeof ChatComposer>["knowledgePins"]>[number]) => void;
  }) {
    const [prompt, setPrompt] = useState(initialPrompt);
    const [pins, setPins] = useState(initialPins ?? []);
    const [chips, setChips] = useState<ComposerChip[]>(initialChips);
    return (
      <ExtensionAvailabilityProvider value={{ userSkills: false, customConnections: false }}>
        <TooltipProvider>
          <ChatComposer
            prompt={prompt}
            onPromptChange={setPrompt}
            privateChat={false}
            isRunning={isRunning}
            error={null}
            streamAnnouncement=""
            models={[{ id: "model", provider: "test", model: "model", name: "Model", input: ["text"], reasoning: true, context_window: 10000, max_tokens: 1000, thinking_levels: ["medium"], thinking_level_map: {}, run_controls: [], credential_source: "saved" }]}
            providers={[]}
            modelSelection={{ model_profile_id: "model", thinking_level: "medium", run_options: {} }}
            modelIsDefault
            onChooseDefault={() => {}}
            skills={deepSkills}
            plugins={[]}
            knowledgePins={pins}
            onRemoveKnowledgePin={(pin) => { onRemoveKnowledgePin(pin); setPins((prev) => prev.filter((item) => item !== pin)); }}
            onAddKnowledgePin={(pin) => setPins((prev) => [...prev, pin])}
            chips={chips}
            onChipsChange={setChips}
            onPrivateChatChange={vi.fn()}
            onModelSelectionChange={vi.fn()}
            onSend={onSend}
            onFollowUp={onFollowUp}
            onAbort={vi.fn()}
          />
        </TooltipProvider>
      </ExtensionAvailabilityProvider>
    );
  }

  async function enableDeepResearch(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "Add to this message" }));
    await user.click(await screen.findByRole("menuitem", { name: /Deep research/ }));
  }

  const expectDeepOff = () => {
    expect(screen.queryByRole("button", { name: "Deep research" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Deep research" })).toBeNull();
  };

  it("shows ON for comma-terminated $deep-research, materializes minutes without duplicating, and keeps blockquotes OFF", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    render(<MentionHarness onSend={onSend} />);
    const input = screen.getByRole("textbox", { name: "Message Loupist" });

    // Blockquote stays OFF with no Row 2 Deep research toggle pill and sends no deepResearch field.
    await user.type(input, "> $deep-research");
    expectDeepOff();
    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenLastCalledWith("> $deep-research", [], "> $deep-research");

    // Comma-terminated typed mention shows ON chip, lets user change limit to 60 without duplicating token.
    await user.clear(input);
    await user.type(input, "$deep-research, compare filings");
    const minutes = screen.getByRole("button", { name: "Deep research · up to 30 min · Time limit" });
    await user.click(minutes);
    await user.click(await screen.findByRole("menuitemradio", { name: "Up to 60 min" }));
    const updatedMinutes = screen.getByRole("button", { name: "Deep research · up to 60 min · Time limit" });
    expect(updatedMinutes).toBeVisible();
    expect(updatedMinutes).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenLastCalledWith(
      "$deep-research, compare filings",
      [],
      "$deep-research, compare filings",
      { minutes: 60 },
      [expect.objectContaining({ id: "deep-research", minutes: 60 })],
    );
  });

  it("prefixes $deep-research when an explicit chip sits beside $deep-researcher or $deep-research-notes, and keeps quoted mentions ordinary", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const { unmount } = render(<MentionHarness onSend={onSend} />);
    const input = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.type(input, "Explain $deep-researcher");
    expectDeepOff();
    await enableDeepResearch(user);
    expect(screen.getByRole("group", { name: "Deep research" })).toBeVisible();
    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenLastCalledWith(
      "$deep-research\n\nExplain $deep-researcher",
      [],
      "Explain $deep-researcher",
      { minutes: 30 },
      [expect.objectContaining({ id: "deep-research" })],
    );
    unmount();

    // Pinned blueprint fixture 1: explicit 60-minute chip + "Compare $deep-research-notes".
    onSend.mockReset();
    const notesView = render(<MentionHarness onSend={onSend} />);
    await user.type(screen.getByRole("textbox", { name: "Message Loupist" }), "Compare $deep-research-notes");
    expectDeepOff();
    await enableDeepResearch(user);
    await user.click(screen.getByRole("button", { name: "Deep research · up to 30 min · Time limit" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Up to 60 min" }));
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith(
      "$deep-research\n\nCompare $deep-research-notes",
      [],
      "Compare $deep-research-notes",
      { minutes: 60 },
      [expect.objectContaining({ id: "deep-research", minutes: 60 })],
    );
    notesView.unmount();

    // Pinned blueprint fixture 2: no Deep chip + "Explain" + quote chip containing "prior $deep-research choice".
    onSend.mockReset();
    const quoteChipObj: ComposerChip = { key: "quote:src:prior", kind: "quote", id: "src", label: "“prior $deep-research choice”", text: "prior $deep-research choice" };
    render(<MentionHarness initialPrompt="Explain" initialChips={[quoteChipObj]} onSend={onSend} />);
    expectDeepOff();
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith(
      "Explain “prior $deep-research choice”",
      [],
      "Explain “prior $deep-research choice” ",
      undefined,
      [quoteChipObj],
    );
  });

  it("preserves first-line indented code examples through display, Guide eligibility, Send and Queue", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onFollowUp = vi.fn();
    const { rerender } = render(<MentionHarness isRunning={false} onSend={onSend} onFollowUp={onFollowUp} />);
    const input = screen.getByRole("textbox", { name: "Message Loupist" });

    fireEvent.change(input, { target: { value: "    $deep-research compare" } });
    expectDeepOff();
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith("```\n$deep-research compare\n```", [], "    $deep-research compare");

    // While running, indented code keeps Steer enabled and queues without Deep Research.
    rerender(<MentionHarness isRunning onSend={onSend} onFollowUp={onFollowUp} />);
    fireEvent.change(input, { target: { value: "\t$deep-research compare" } });
    expectDeepOff();
    expect(screen.getByRole("button", { name: "Guide now" })).not.toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Queue next" }));
    expect(onFollowUp).toHaveBeenCalledWith("```\n$deep-research compare\n```", [], "\t$deep-research compare");
  });

  it("preserves protected file names, curly-quoted selections and titles with unmatched quotes through Send and Queue", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onFollowUp = vi.fn();

    // 1. Inline file name containing `$deep-research` stays OFF on Send and Queue.
    const fileChip: ComposerChip = { key: "file:notes $deep-research FY.md", kind: "file", id: "notes $deep-research FY.md", label: "notes $deep-research FY.md" };
    const fileView = render(<MentionHarness initialChips={[fileChip]} onSend={onSend} onFollowUp={onFollowUp} />);
    expectDeepOff();
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith("`notes $deep-research FY.md`", [], "@notes $deep-research FY.md ", undefined, [fileChip]);
    fileView.unmount();

    onFollowUp.mockReset();
    const fileQueueView = render(<MentionHarness isRunning initialChips={[fileChip]} onSend={onSend} onFollowUp={onFollowUp} />);
    expectDeepOff();
    await user.click(screen.getByRole("button", { name: "Queue next" }));
    expect(onFollowUp).toHaveBeenCalledWith("`notes $deep-research FY.md`", [], "@notes $deep-research FY.md ", undefined, [fileChip]);
    fileQueueView.unmount();

    // 2. Inline quote selection with inner curly quotes stays OFF on Send and Queue.
    const nestedQuote: ComposerChip = { key: "quote:q1", kind: "quote", id: "q1", label: "quote", text: "He said “steady” before $deep-research choice" };
    onSend.mockReset();
    const quoteView = render(<MentionHarness initialChips={[nestedQuote]} onSend={onSend} onFollowUp={onFollowUp} />);
    expectDeepOff();
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith("“He said “steady\\” before $deep-research choice”", [], "“He said “steady” before $deep-research choice” ", undefined, [nestedQuote]);
    quoteView.unmount();

    onFollowUp.mockReset();
    const quoteQueueView = render(<MentionHarness isRunning initialChips={[nestedQuote]} onSend={onSend} onFollowUp={onFollowUp} />);
    await user.click(screen.getByRole("button", { name: "Queue next" }));
    expect(onFollowUp).toHaveBeenCalledWith("“He said “steady\\” before $deep-research choice”", [], "“He said “steady” before $deep-research choice” ", undefined, [nestedQuote]);
    quoteQueueView.unmount();

    // 3. Source title with unmatched double quote does not swallow adjacent `$deep-research` on Send or Queue.
    const forecastPin: KnowledgePin = { kind: "source", loupistId: "loupist-a", recordId: "src-f", revisionId: "rev-1", objectId: "obj-f", label: 'Forecast 12"' };
    onSend.mockReset();
    const titleView = render(<MentionHarness initialPins={[forecastPin]} onSend={onSend} onFollowUp={onFollowUp} />);
    await user.type(screen.getByRole("textbox", { name: "Message Loupist" }), "$deep-research compare");
    expect(screen.getByRole("group", { name: "Deep research" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith('“Forecast 12"” $deep-research compare', [], '⟦Forecast 12"⟧ $deep-research compare', { minutes: 30 });
    titleView.unmount();

    onFollowUp.mockReset();
    const titleQueueView = render(<MentionHarness isRunning initialPins={[forecastPin]} onSend={onSend} onFollowUp={onFollowUp} />);
    await user.type(screen.getByRole("textbox", { name: "Message Loupist" }), "$deep-research compare");
    expect(screen.getByRole("group", { name: "Deep research" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Guide now" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Queue next" }));
    expect(onFollowUp).toHaveBeenCalledWith('“Forecast 12"” $deep-research compare', [], '⟦Forecast 12"⟧ $deep-research compare', { minutes: 30 });
    titleQueueView.unmount();

    // 4. Protected inline file inside editable inline-code stays OFF and does not close surrounding backticks.
    const inlineCodeDraftPrompt = "Explain `the file @notes $deep-research FY.md`";
    const fileStart = inlineCodeDraftPrompt.indexOf("@notes $deep-research FY.md");
    const inlineCodeDraft: ChatDraft = {
      prompt: inlineCodeDraftPrompt,
      pins: [],
      files: [],
      chips: [fileChip],
      inlineReferences: [{ key: `chip:${fileChip.key}`, kind: "file", text: "@notes $deep-research FY.md", start: fileStart, end: fileStart + "@notes $deep-research FY.md".length }],
    };
    onSend.mockReset();
    function ContextDraftHarness({ draft, chips: initChips = [] as ComposerChip[], pins: initPins = [] as KnowledgePin[] }: { draft: ChatDraft; chips?: ComposerChip[]; pins?: KnowledgePin[] }) {
      const [prompt, setPrompt] = useState(draft.prompt);
      const [chips, setChips] = useState<ComposerChip[]>(initChips);
      draft.prompt = prompt;
      draft.chips = chips;
      return (
        <ExtensionAvailabilityProvider value={{ userSkills: false, customConnections: false }}>
          <TooltipProvider>
            <ChatComposer
              attachmentDraft={draft}
              prompt={prompt}
              onPromptChange={(next) => { draft.prompt = next; setPrompt(next); }}
              privateChat={false}
              isRunning={false}
              error={null}
              streamAnnouncement=""
              models={[{ id: "model", provider: "test", model: "model", name: "Model", input: ["text"], reasoning: true, context_window: 10000, max_tokens: 1000, thinking_levels: ["medium"], thinking_level_map: {}, run_controls: [], credential_source: "saved" }]}
              providers={[]}
              modelSelection={{ model_profile_id: "model", thinking_level: "medium", run_options: {} }}
              modelIsDefault
              onChooseDefault={() => {}}
              skills={deepSkills}
              plugins={[]}
              knowledgePins={initPins}
              chips={chips}
              onChipsChange={setChips}
              onPrivateChatChange={vi.fn()}
              onModelSelectionChange={vi.fn()}
              onSend={onSend}
              onFollowUp={vi.fn()}
              onAbort={vi.fn()}
            />
          </TooltipProvider>
        </ExtensionAvailabilityProvider>
      );
    }
    const codeView = render(<ContextDraftHarness draft={inlineCodeDraft} chips={[fileChip]} />);
    expectDeepOff();
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith(
      "Explain `the file notes $deep-research FY.md`",
      [],
      inlineCodeDraftPrompt,
      undefined,
      [fileChip],
    );
    codeView.unmount();

    // 5. Protected source title with `"` inside editable curly-quoted prose stays OFF and keeps quotes intact.
    const quotedTitleDraftPrompt = 'Please explain “Use ⟦Forecast 12"⟧ $deep-research example”';
    const titleStart = quotedTitleDraftPrompt.indexOf('⟦Forecast 12"⟧');
    const quotedTitleDraft: ChatDraft = {
      prompt: quotedTitleDraftPrompt,
      pins: [forecastPin],
      files: [],
      chips: [],
      inlineReferences: [{ key: `pin:${knowledgePinKey(forecastPin)}`, kind: "source", text: '⟦Forecast 12"⟧', start: titleStart, end: titleStart + '⟦Forecast 12"⟧'.length }],
    };
    onSend.mockReset();
    const quotedTitleView = render(<ContextDraftHarness draft={quotedTitleDraft} pins={[forecastPin]} />);
    expectDeepOff();
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith(
      'Please explain “Use Forecast 12" $deep-research example”',
      [],
      quotedTitleDraftPrompt,
    );
    quotedTitleView.unmount();

    // 6. Leading BOM (U+FEFF) and leading NEXT LINE (U+0085) + indented code stay OFF through Send.
    onSend.mockReset();
    const unicodeView = render(<MentionHarness onSend={onSend} />);
    const unicodeInput = screen.getByRole("textbox", { name: "Message Loupist" });
    fireEvent.change(unicodeInput, { target: { value: "\uFEFF$deep-research compare" } });
    expectDeepOff();
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenLastCalledWith("\uFEFF$deep-research compare", [], "\uFEFF$deep-research compare");

    fireEvent.change(unicodeInput, { target: { value: "\u0085\n    $deep-research compare" } });
    expectDeepOff();
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenLastCalledWith("```\n$deep-research compare\n```", [], "\u0085\n    $deep-research compare");
    unicodeView.unmount();
  });

  it("ignores $deep-research inside a protected inline reference and keeps × effective", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onRemovePin = vi.fn();
    const pin: KnowledgePin = { kind: "source", loupistId: "loupist-a", recordId: "src-1", revisionId: "rev-1", objectId: "obj-1", label: "$deep-research report" };
    render(<MentionHarness initialPins={[pin]} onSend={onSend} onRemoveKnowledgePin={onRemovePin} />);
    const input = screen.getByRole("textbox", { name: "Message Loupist" });
    expect(input).toHaveValue("⟦$deep-research report⟧ ");
    expectDeepOff();

    await enableDeepResearch(user);
    expect(screen.getByRole("group", { name: "Deep research" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Remove deep research" }));
    expectDeepOff();
    expect(onRemovePin).not.toHaveBeenCalled();

    await user.type(input, "summary{Enter}");
    expect(onSend).toHaveBeenCalledWith("“$deep-research report” summary", [], "⟦$deep-research report⟧ summary");
  });

  it("removes multiple typed $deep-research mentions around an inline reference as one undoable edit preserving reference identity and selected minutes", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onRemovePin = vi.fn();
    const pin: KnowledgePin = { kind: "source", loupistId: "loupist-a", recordId: "src-q3", revisionId: "rev-1", objectId: "obj-q3", label: "Quarterly report" };
    const initial = "$deep-research ⟦Quarterly report⟧ $deep-research Compare margins";
    const start = initial.indexOf("⟦Quarterly report⟧");
    const draft: ChatDraft = {
      prompt: initial,
      pins: [pin],
      files: [],
      chips: [],
      inlineReferences: [{ key: `pin:${knowledgePinKey(pin)}`, kind: "source", text: "⟦Quarterly report⟧", start, end: start + "⟦Quarterly report⟧".length }],
    };

    function DraftedMentionHarness() {
      const [prompt, setPrompt] = useState(initial);
      const [pins, setPins] = useState<KnowledgePin[]>([pin]);
      const [chips, setChips] = useState<ComposerChip[]>([]);
      draft.prompt = prompt;
      draft.pins = pins;
      draft.chips = chips;
      return (
        <ExtensionAvailabilityProvider value={{ userSkills: false, customConnections: false }}>
          <TooltipProvider>
            <ChatComposer
              attachmentDraft={draft}
              prompt={prompt}
              onPromptChange={(next) => { draft.prompt = next; setPrompt(next); }}
              privateChat={false}
              isRunning={false}
              error={null}
              streamAnnouncement=""
              models={[{ id: "model", provider: "test", model: "model", name: "Model", input: ["text"], reasoning: true, context_window: 10000, max_tokens: 1000, thinking_levels: ["medium"], thinking_level_map: {}, run_controls: [], credential_source: "saved" }]}
              providers={[]}
              modelSelection={{ model_profile_id: "model", thinking_level: "medium", run_options: {} }}
              modelIsDefault
              onChooseDefault={() => {}}
              skills={deepSkills}
              plugins={[]}
              knowledgePins={pins}
              onRemoveKnowledgePin={(removed) => { onRemovePin(removed); setPins((prev) => prev.filter((item) => item !== removed)); }}
              onAddKnowledgePin={(added) => setPins((prev) => [...prev, added])}
              chips={chips}
              onChipsChange={setChips}
              onPrivateChatChange={vi.fn()}
              onModelSelectionChange={vi.fn()}
              onSend={onSend}
              onFollowUp={vi.fn()}
              onAbort={vi.fn()}
            />
          </TooltipProvider>
        </ExtensionAvailabilityProvider>
      );
    }

    render(<DraftedMentionHarness />);
    const input = screen.getByRole("textbox", { name: "Message Loupist" });
    expect(screen.getByRole("group", { name: "Deep research" })).toBeVisible();

    // Explicitly choose 60 minutes (overriding default 30) before removing both mentions.
    await user.click(screen.getByRole("button", { name: "Deep research · up to 30 min · Time limit" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Up to 60 min" }));
    expect(screen.getByRole("button", { name: "Deep research · up to 60 min · Time limit" })).toBeVisible();

    // Remove both typed mentions and the 60-minute chip in one click.
    await user.click(screen.getByRole("button", { name: "Remove deep research" }));
    expect(input).toHaveValue("⟦Quarterly report⟧ Compare margins");
    expect(onRemovePin).not.toHaveBeenCalled();
    expect(draft.inlineReferences).toEqual([
      expect.objectContaining({ text: "⟦Quarterly report⟧", start: 0, end: "⟦Quarterly report⟧".length }),
    ]);
    expect(screen.queryByRole("group", { name: "Deep research" })).toBeNull();

    // Single Undo restores both mentions, original reference offset, AND the 60-minute budget.
    fireEvent.keyDown(input, { key: "z", ctrlKey: true });
    expect(input).toHaveValue(initial);
    expect(onRemovePin).not.toHaveBeenCalled();
    expect(draft.inlineReferences).toEqual([
      expect.objectContaining({ text: "⟦Quarterly report⟧", start, end: start + "⟦Quarterly report⟧".length }),
    ]);
    expect(screen.getByRole("button", { name: "Deep research · up to 60 min · Time limit" })).toBeVisible();

    // Submitting right after Undo sends the preserved 60-minute budget.
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenLastCalledWith(
      "$deep-research Quarterly report $deep-research Compare margins",
      [],
      initial,
      { minutes: 60 },
      [expect.objectContaining({ id: "deep-research", minutes: 60 })],
    );

    // Single Redo restores the cleaned ordinary draft AND rebased reference offset, then submits cleanly.
    fireEvent.keyDown(input, { key: "z", ctrlKey: true, shiftKey: true });
    expect(input).toHaveValue("⟦Quarterly report⟧ Compare margins");
    expect(onRemovePin).not.toHaveBeenCalled();
    expect(draft.inlineReferences).toEqual([
      expect.objectContaining({ text: "⟦Quarterly report⟧", start: 0, end: "⟦Quarterly report⟧".length }),
    ]);
    expect(screen.queryByRole("group", { name: "Deep research" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenLastCalledWith(
      "Quarterly report Compare margins",
      [],
      "⟦Quarterly report⟧ Compare margins",
    );
  });

  it("queues on Enter and hides Guide now when supportsSteering is false", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onFollowUp = vi.fn();
    render(<RunningComposer supportsSteering={false} onSend={onSend} onFollowUp={onFollowUp} />);
    const input = screen.getByRole("textbox", { name: "Message Loupist" });
    expect(screen.getByText("This model queues messages for the next turn while replying")).toBeInTheDocument();

    await user.click(input);
    await user.type(input, "Check Q4 margins");
    expect(screen.queryByRole("button", { name: "Guide now" })).toBeNull();
    expect(screen.getByRole("button", { name: "Queue next" })).toBeVisible();

    await user.keyboard("{Enter}");
    expect(onFollowUp).toHaveBeenCalledExactlyOnceWith("Check Q4 margins", [], "Check Q4 margins");
    expect(onSend).not.toHaveBeenCalled();
  });
});
