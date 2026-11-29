import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ChatEvidenceRef, ChatMessage } from "../../types";
import { evidenceFixture } from "../../test/evidenceFixtures";
import { destinations, renderWithOpen } from "../../test/open";
import { SOURCE_ANSWERS_PAGE, WorkspaceSources, sourceGroups } from "./WorkspaceSources";

const source = (id: string, title: string, host: string): ChatEvidenceRef =>
  evidenceFixture({ id, title, url: `https://${host}/${id}`, provider: host, excerpt: title });
const ask = (id: string, content: string): ChatMessage => ({ id, role: "user", content, created_at: "2026-11-02T08:00:00Z" });
const answer = (id: string, refs: ChatEvidenceRef[], status: ChatMessage["status"] = "complete"): ChatMessage =>
  ({ id, role: "assistant", content: "Answer", created_at: "2026-11-02T08:01:00Z", status, evidence_refs: refs });

const hanul = source("ev-hanul", "한울정밀 3분기 실적 발표", "hanul.example");
const morrow = source("ev-morrow", "Morrow Steel supplier survey", "morrow.example");
const lindqvist = source("ev-lindqvist", "Lindqvist Verkstad delårsrapport", "lindqvist.example");

describe("sourceGroups", () => {
  it("groups sources by answer, newest first, under the question asked, and skips answers that used nothing", () => {
    const groups = sourceGroups([
      ask("q1", "How did Hanul's margin move?\nSecond line"), answer("a1", [hanul]),
      ask("q2", "And without sources?"), answer("a2", []),
      answer("post", [lindqvist]),
      ask("q3", "Compare suppliers"), answer("a3", [morrow, hanul], "streaming"),
    ]);
    expect(groups.map((group) => [group.id, group.question, group.running, group.sources.map((item) => item.evidence.id)])).toEqual([
      ["a3", "Compare suppliers", true, ["ev-morrow", "ev-hanul"]],
      ["post", undefined, false, ["ev-lindqvist"]],
      ["a1", "How did Hanul's margin move?", false, ["ev-hanul"]],
    ]);
  });
});

describe("WorkspaceSources", () => {
  it("says what will appear when the conversation has no sources, with no summary row", () => {
    render(<WorkspaceSources loupistId="loupist" messages={[ask("q", "Hello"), answer("a", [])]} />);
    expect(screen.getByText("Pages, filings and data your Loupist reads for an answer appear here.")).toBeVisible();
    expect(document.querySelector(".panel-summary")).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("opens a row through the answer's own destination and marks the source the reader showed", async () => {
    const { open } = renderWithOpen(<WorkspaceSources loupistId="loupist" currentEvidenceId="ev-morrow"
      messages={[ask("q", "Compare suppliers"), answer("a", [hanul, morrow])]} />);
    expect(document.querySelector(".panel-summary")).toHaveTextContent("2 sources");
    const group = screen.getByRole("region", { name: /Compare suppliers/ });
    const rows = within(group).getAllByRole("button");
    // The panel keeps the numbers the answer's citations carry.
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringMatching(/^1한울정밀 3분기 실적 발표/), expect.stringMatching(/^2Morrow Steel supplier survey/)]);
    expect(rows[1]).toHaveAttribute("aria-current", "true");
    expect(rows[0]).not.toHaveAttribute("aria-current");
    await userEvent.click(rows[0]!);
    expect(destinations(open)).toEqual([{ kind: "evidence", evidence: hanul }]);
  });

  it("marks the running answer, appends its sources, and keeps the place of a reader scrolled past it", () => {
    const earlier = [ask("q1", "Earlier question"), answer("a1", [hanul])];
    const running = (refs: ChatEvidenceRef[]) => [...earlier, ask("q2", "Now reading"), answer("a2", refs, "streaming")];
    const view = render(<WorkspaceSources loupistId="loupist" messages={running([morrow])} />);
    const first = screen.getByRole("region", { name: /Now reading/ });
    expect(within(first).getByText("Reading…")).toBeVisible();
    const list = document.querySelector<HTMLElement>(".source-index")!;
    let height = 400;
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(first, "offsetTop", { configurable: true, get: () => 40 });
    Object.defineProperty(first, "offsetHeight", { configurable: true, get: () => 80 });
    // Record the layout, then scroll to the earlier answer under the running group.
    view.rerender(<WorkspaceSources loupistId="loupist" messages={running([morrow, lindqvist])} />);
    list.scrollTop = 200;
    height = 456;
    act(() => view.rerender(<WorkspaceSources loupistId="loupist" messages={running([morrow, lindqvist, source("ev-new", "Nueva fuente", "fuente.example")])} />));
    expect(within(first).getAllByRole("listitem")).toHaveLength(3);
    expect(list.scrollTop).toBe(256);
    // At the top of the list the new row simply appears under the others.
    list.scrollTop = 0;
    height = 512;
    act(() => view.rerender(<WorkspaceSources loupistId="loupist" messages={running([morrow, lindqvist, source("ev-new", "Nueva fuente", "fuente.example"), source("ev-more", "Weitere Quelle", "quelle.example")])} />));
    expect(list.scrollTop).toBe(0);
  });

  it("pages sixty sources by answer and filters them by title or publisher", async () => {
    const user = userEvent.setup();
    const messages = Array.from({ length: 12 }, (_, turn) => [
      ask(`q${turn}`, `Question ${turn + 1}`),
      answer(`a${turn}`, Array.from({ length: 5 }, (_, index) => source(`ev-${turn}-${index}`, turn === 0 && index === 0 ? "鋼材価格の月次統計" : `Filing ${turn + 1}.${index + 1}`, `issuer${turn}.example`))),
    ]).flat();
    render(<WorkspaceSources loupistId="loupist" messages={messages} />);
    expect(document.querySelector(".panel-summary")).toHaveTextContent(/^60 sources$/);
    expect(screen.getAllByRole("region")).toHaveLength(SOURCE_ANSWERS_PAGE);
    expect(screen.getAllByRole("region")[0]).toHaveAccessibleName(/Question 12/);
    await user.click(screen.getByRole("button", { name: "Show earlier answers" }));
    expect(screen.getAllByRole("region")).toHaveLength(12);
    expect(screen.queryByRole("button", { name: "Show earlier answers" })).toBeNull();
    const filter = screen.getByRole("searchbox", { name: "Filter sources" });
    await user.type(filter, "鋼材");
    expect(screen.getByText("1 of 60 sources")).toBeVisible();
    expect(screen.getAllByRole("region")).toHaveLength(1);
    await user.clear(filter);
    await user.type(filter, "ISSUER3.example");
    expect(screen.getByText("5 of 60 sources")).toBeVisible();
    await user.clear(filter);
    await user.type(filter, "no such source");
    expect(screen.getByText("No source matches “no such source”.")).toBeVisible();
    await user.keyboard("{Escape}");
    expect(filter).toHaveValue("");
    expect(document.querySelector(".panel-summary")).toHaveTextContent(/^60 sources$/);
  });

  it("searches across all answer groups before paginating matching results", async () => {
    const user = userEvent.setup();
    const messages = Array.from({ length: 12 }, (_, turn) => [
      ask(`q${turn}`, `Question ${turn + 1}`),
      answer(`a${turn}`, Array.from({ length: 5 }, (_, index) => source(`ev-${turn}-${index}`, turn === 0 && index === 0 ? "鋼材価格の月次統計" : `Filing ${turn + 1}.${index + 1}`, `issuer${turn}.example`))),
    ]).flat();
    render(<WorkspaceSources loupistId="loupist" messages={messages} />);
    expect(screen.getAllByRole("region")).toHaveLength(SOURCE_ANSWERS_PAGE);
    const filter = screen.getByRole("searchbox", { name: "Filter sources" });
    // Turn 1 (oldest) is outside the initial page, yet filtering finds it immediately.
    await user.type(filter, "鋼材");
    expect(screen.getByText("1 of 60 sources")).toBeVisible();
    expect(screen.getByText("鋼材価格の月次統計")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show earlier answers" })).toBeNull();
    // A query matching more than one page of answers paginates the matching groups.
    await user.clear(filter);
    await user.type(filter, "Filing");
    expect(screen.getByText("59 of 60 sources")).toBeVisible();
    expect(screen.getAllByRole("region")).toHaveLength(SOURCE_ANSWERS_PAGE);
    await user.click(screen.getByRole("button", { name: "Show earlier answers" }));
    expect(screen.getAllByRole("region")).toHaveLength(12);
  });

  it("offers no filter for a short list", () => {
    render(<WorkspaceSources loupistId="loupist" messages={[ask("q", "Compare"), answer("a", [hanul, morrow, lindqvist])]} />);
    expect(screen.queryByRole("searchbox")).toBeNull();
  });
});
