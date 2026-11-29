/** The step trail under a research reply: the owner's reply and a hundred-step reply. */
import { prepareFixture } from "../fixtures";
import type { PreviewBridge } from "../fixtures";
import { hundredSteps, ownerTrail } from "../fixtures/ownerTrail";
import { asSession, base, click, select, until, type PreviewScenario } from "./kit";

function trailAnswer(bridge: PreviewBridge, kind: "owner" | "hundred") {
  const original = bridge.loupistSelect.bind(bridge);
  bridge.loupistSelect = async loupistId => {
    const workspace = await original(loupistId);
    const answer = workspace.threads[0]!.messages.find(message => message.role === "assistant");
    if (answer) {
      const at = Date.parse(answer.created_at) - 481_000;
      if (kind === "owner") {
        const trail = ownerTrail(at);
        answer.evidence_refs = [...answer.evidence_refs ?? [], ...trail.evidence];
        answer.progress = { startedAtMs: at, finishedAtMs: at + 481_000, items: trail.items };
      } else {
        answer.progress = { startedAtMs: at, finishedAtMs: at + 170_000, items: hundredSteps(at) };
      }
    }
    return workspace;
  };
}

const setup = (kind: "owner" | "hundred") => async (bridge: PreviewBridge) => {
  await prepareFixture(bridge, "answer");
  asSession(bridge);
  trailAnswer(bridge, kind);
};

const toggle = "[data-testid=chat-progress-toggle]";
const openTrail = async () => {
  await click(toggle);
  await until(() => select(`${toggle}[aria-expanded=true]`), "The step trail did not open");
};
/** Opens the first few groups, so a capture shows rows of several kinds. */
const openGroups = async () => {
  await openTrail();
  for (const button of [...document.querySelectorAll<HTMLElement>("[data-trail-group][aria-expanded=false]")].filter(button => !button.closest("[hidden]")).slice(0, 3)) button.click();
  document.querySelector<HTMLElement>("[data-trail-kind=problem] [data-trail-group][aria-expanded=false]")?.click();
};

export const stepTrailScenarios: PreviewScenario[] = [
  { ...base("trail-owner-collapsed", "The owner's reply with its step trail closed: one line worth reading", () => select(toggle)), setup: setup("owner") },
  { ...base("trail-owner-expanded", "The owner's reply with its step trail open: two attempts, steps by kind", () => select(`${toggle}[aria-expanded=true]`), openTrail), setup: setup("owner") },
  { ...base("trail-owner-groups", "The owner's reply with groups open: connection reads, web sources, and what did not work", () => select(`${toggle}[aria-expanded=true]`), openGroups), setup: setup("owner") },
  { ...base("trail-hundred", "A hundred steps: scanning by group, no wall of rows", () => select(`${toggle}[aria-expanded=true]`), openGroups), setup: setup("hundred") },
];
