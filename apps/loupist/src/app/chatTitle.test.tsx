import { act, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { LoupistChatItem } from "@/components/app/LoupistChatItem";
import { SidebarProvider } from "@/components/ui/sidebar";
import { MockLoupistBridge } from "../bridge/mockBridge";
import { chatTitle, waitedOnChatTitle } from "./chatTitle";
import { requestTitle } from "../lib/requestTitle";
import type { ChatMessage } from "../types";
import { emptyChatThread } from "./emptyChat";
import { useAppDialogs } from "./AppDialogs";
import { renderHook } from "@testing-library/react";

afterEach(async () => { await i18n.changeLanguage("en"); });

it("localizes untitled saved chats when the language changes", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const thread = await bridge.chatCreate({ loupist_id: "loupist-quality" });
  expect(thread.title).toBe("");
  render(<SidebarProvider><LoupistChatItem thread={thread} active running={false} onSelect={vi.fn()} onRename={vi.fn()} onDelete={vi.fn()} /></SidebarProvider>);
  expect(screen.getByRole("button", { name: i18n.t("app:emptyChat.newChat") })).toBeVisible();
  await act(async () => { await i18n.changeLanguage("ko"); });
  expect(screen.getByRole("button", { name: "제목 없는 리서치 세션" })).toBeVisible();
  expect(thread.title).toBe("");
});

it("uses the localized label for blank titles and preserves user titles", async () => {
  await i18n.changeLanguage("ko");
  expect(emptyChatThread("loupist").title).toBe("");
  expect(chatTitle({ title: " \t\n" })).toBe("제목 없는 리서치 세션");
  expect(chatTitle({ title: "  My research  " })).toBe("  My research  ");
  const { result } = renderHook(() => useAppDialogs());
  act(() => result.current.openRenameThread(emptyChatThread("loupist")));
  expect(result.current.threadNameDraft).toBe("제목 없는 리서치 세션");
});

it("names the briefing's session as the briefing reads in the interface language", async () => {
  const request = { id: "request", role: "user" as const, content: "This is a scheduled briefing.", created_at: "2026-11-19T08:00:00Z",
    scheduled: { task_id: "briefing-loupist", run_id: "scheduled-run", task_title: "Briefings", task_kind: "briefing" } };
  const briefing = { title: "Briefings", home: false, messages: [request] };
  expect(chatTitle(briefing)).toBe("Briefing");
  await i18n.changeLanguage("ko");
  expect(chatTitle(briefing)).toBe("브리핑");
  // A name the user gave it is kept, and a custom task's session keeps its task's title.
  expect(chatTitle({ ...briefing, title: "Morning notes" })).toBe("Morning notes");
  const custom = { ...request, scheduled: { ...request.scheduled, task_title: "Daily chip check", task_kind: "custom" } };
  expect(chatTitle({ title: "Daily chip check", home: false, messages: [custom] })).toBe("Daily chip check");
});

it("names a session whose first reply still runs from its request, as the host titles it", async () => {
  // Requests and titles the host stored in the 0.1.5 acceptance run.
  const request = (content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id: `ask-${content.length}`, role: "user", content, created_at: "2026-11-23T04:32:09Z", ...extra });
  const running = (...messages: ChatMessage[]) => ({ title: "", home: false, messages });
  expect(waitedOnChatTitle(running(request("Compare Coca-Cola and PepsiCo using each company's latest annual report on Form 10-K: revenue growth over the last three fiscal years, operating margin, and the three largest risk factors each one names. Read both filings before answering and finish with a comparison table."))))
    .toBe("Compare Coca-Cola and PepsiCo using…");
  expect(waitedOnChatTitle(running(request("Write a 3000-word primer on how to read a cash flow statement, section by section, with worked examples, without using any tools."))))
    .toBe("Write a 3000-word primer on how to read…");
  // The first line only, its spacing collapsed; a steer is not the request.
  expect(waitedOnChatTitle(running(request("  Review   peer filings\nthen compare margins"), request("Also check Pepsi", { steer: true })))).toBe("Review peer filings");
  // A request that is only a file takes the file's name.
  expect(waitedOnChatTitle(running(request("", { attachments: [{ id: "file", filename: "annual-report.pdf", media_type: "application/pdf", size_bytes: 4 }] })))).toBe("annual-report.pdf");
  // A cut never splits a grapheme.
  expect(requestTitle(`${"a".repeat(38)}👩🏽‍💻bc`)).toBe(`${"a".repeat(38)}…`);
  expect(requestTitle("x".repeat(40))).toBe("x".repeat(40));
  expect(requestTitle(`$research\n${"x".repeat(40)}`)).toBe("x".repeat(40));
  expect(requestTitle(`$deep-research\n${"a".repeat(38)}👩🏽‍💻bc`)).toBe(`${"a".repeat(38)}…`);
  // A title, the Bot and a session with no request keep their usual names.
  expect(waitedOnChatTitle({ title: "Peer margins", home: false, messages: [request("Compare margins")] })).toBe("Peer margins");
  expect(waitedOnChatTitle({ title: "", home: true, messages: [request("Compare margins")] })).toBe(chatTitle({ title: "", home: true }));
  expect(waitedOnChatTitle(running())).toBe("Untitled research session");
  await i18n.changeLanguage("ko");
  expect(waitedOnChatTitle(running(request("   ")))).toBe("제목 없는 리서치 세션");
});

it("names a skill session from the question, not the leading skill mention", async () => {
  const request = (content: string): ChatMessage => ({ id: "ask", role: "user", content, created_at: "2026-11-30T00:00:00Z" });
  const question = "2026년 11월 국내 증시 분석해줘";
  expect(requestTitle(`$deep-research\n${question}`)).toBe(question);
  expect(requestTitle("$deep-research\n\n2026년 11월 국내 증시")).toBe("2026년 11월 국내 증시");
  expect(requestTitle("$deep-research 2026년 11월 국내 증시")).toBe("2026년 11월 국내 증시");
  expect(requestTitle("$world $deep-research\nQuestion")).toBe("Question");
  expect(requestTitle("$skill:world $skill:lens\nOpen the method")).toBe("Open the method");
  expect(requestTitle("$100 billion revenue")).toBe("$100 billion revenue");
  expect(requestTitle("$NVDA earnings")).toBe("$NVDA earnings");
  expect(requestTitle("Revenue includes $100 billion and $NVDA")).toBe("Revenue includes $100 billion and $NVDA");
  expect(requestTitle("$deep-research질문")).toBe("$deep-research질문");
  expect(requestTitle("$world-extra notes")).toBe("$world-extra notes");
  expect(requestTitle("$pre-market notes")).toBe("$pre-market notes");
  expect(requestTitle("$world.example")).toBe("$world.example");
  expect(requestTitle("$worldview")).toBe("$worldview");
  expect(requestTitle("$triggers\nQuestion")).toBe("Question");
  expect(requestTitle("$learning $world\nOpen the book")).toBe("Open the book");
  expect(requestTitle("$deep-research")).toBe("");
  expect(requestTitle("$triggers")).toBe("");
  // A title already stored as the mention shows the question, or the Skill's name when there is none.
  const saved = (title: string, content: string) => chatTitle({ title, home: false, messages: [request(content)] });
  expect(saved("$deep-research", `$deep-research\n${question}`)).toBe(question);
  expect(saved("$deep-research", `$deep-research\r\n \t\r\n${question}`)).toBe(question);
  expect(saved("$world $deep-research", "$world $deep-research\nQuestion")).toBe("Question");
  expect(saved("$100 billion revenue", "$100 billion revenue")).toBe("$100 billion revenue");
  expect(chatTitle({ title: "Peer margins", home: false, messages: [request(`$deep-research\n${question}`)] })).toBe("Peer margins");
  expect(saved("$deep-research", "$deep-research")).toBe("Deep research");
  expect(saved("$world $deep-research", "$world $deep-research")).toBe("World · Deep research");
  expect(chatTitle({ title: "", home: false, messages: [request("$deep-research")] })).toBe("Deep research");
  expect(waitedOnChatTitle({ title: "", home: false, messages: [request(`$deep-research\n${question}`)] })).toBe(question);
  // A host-only Skill has no settings name. The question is still the title; a mention alone stays as stored.
  expect(saved("$triggers", `$triggers\n${question}`)).toBe(question);
  expect(saved("$learning", `$learning\n${question}`)).toBe(question);
  expect(saved("$learning $world", "$learning $world\nOpen the book")).toBe("Open the book");
  expect(saved("$triggers $deep-research", `$triggers $deep-research\n${question}`)).toBe(question);
  expect(saved("$triggers", "$triggers")).toBe("$triggers");
  expect(saved("$learning $world", "$learning $world")).toBe("$learning $world");
  await i18n.changeLanguage("ko");
  expect(saved("$deep-research", "$deep-research")).toBe("심층 리서치");
  expect(saved("$world $deep-research", "$world $deep-research")).toBe("월드 · 심층 리서치");
  expect(saved("$deep-research", `$deep-research\n${question}`)).toBe(question);
  expect(saved("$triggers", `$triggers\n${question}`)).toBe(question);
  expect(saved("$learning $world", "$learning $world\nOpen the book")).toBe("Open the book");
});

it("keeps a rename to a skill mention and a skill mention in a file name", async () => {
  const request = (content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id: "ask", role: "user", content, created_at: "2026-11-30T00:00:00Z", ...extra });
  const file = { id: "file", filename: "$world outlook.pdf", media_type: "application/pdf", size_bytes: 4 };
  // Opened as "Compare margins", then renamed to "$world". The opening request does not start with that mention.
  const renamed = { ...emptyChatThread("loupist"), id: "chat-renamed", title: "$world", messages: [request("Compare margins")] };
  expect(chatTitle(renamed)).toBe("$world");
  expect(chatTitle({ title: "$world", home: false, messages: [request("$world $deep-research\nQuestion")] })).toBe("$world");
  expect(chatTitle({ title: "$world", home: false, messages: [request("$deep-research\nCompare margins")] })).toBe("$world");
  render(<SidebarProvider><LoupistChatItem thread={renamed} active running={false} onSelect={vi.fn()} onRename={vi.fn()} onDelete={vi.fn()} /></SidebarProvider>);
  expect(screen.getByTestId("loupist-chat-title")).toHaveTextContent("$world");
  const { result } = renderHook(() => useAppDialogs());
  act(() => result.current.openRenameThread(renamed));
  expect(result.current.threadNameDraft).toBe("$world");
  // The same mention on an attachment stays in the name. Message text still drops it.
  expect(waitedOnChatTitle({ title: "", home: false, messages: [request("", { attachments: [file] })] })).toBe("$world outlook.pdf");
  expect(waitedOnChatTitle({ title: "", home: false, messages: [request("$world outlook.pdf")] })).toBe("outlook.pdf");
  expect(chatTitle({ title: "$world outlook.pdf", home: false, messages: [request("", { attachments: [file] })] })).toBe("$world outlook.pdf");
});
