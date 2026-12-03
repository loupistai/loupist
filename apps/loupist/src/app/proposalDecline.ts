import type { LoupistBridge } from "../types";

type Intent = { declined: boolean; write: () => Promise<unknown> };
type Job = { owner: string; task: string; visit: number; intent: Intent; done: Promise<void> };

const queues = new WeakMap<object, Set<Job>>();
export type VisitBridge = Pick<LoupistBridge, "scheduledProposalVisitStart" | "scheduledProposalVisitEnd">;
type Registration = { ready: () => Promise<void>; pending?: Promise<void> };
const visits = new WeakMap<object, Map<number, Registration>>();

/** A tab can send its first decision before the native window registration replies. */
export function startProposalVisit(bridge: VisitBridge, owner: string, visit: number) {
  let entries = visits.get(bridge);
  if (!entries) { entries = new Map(); visits.set(bridge, entries); }
  const registration: Registration = {
    ready: () => registration.pending ??= bridge.scheduledProposalVisitStart({ loupist_id: owner, visit })
      .catch(error => { registration.pending = undefined; throw error; }),
  };
  entries.set(visit, registration);
  void registration.ready().catch(() => { /* Retry on an actual decision. */ });
}

/** Serialize the visit writes shared by the proposal card and worklist. */
export function setProposalDecline(bridge: object, owner: string, task: string, visit: number, { current, ...intent }: Intent & { current: () => boolean }) {
  if (!current()) return Promise.resolve();
  let queue = queues.get(bridge);
  if (!queue) {
    queue = new Set();
    queues.set(bridge, queue);
  }
  const previous = [...queue].reverse().find(job => job.owner === owner && job.task === task);
  if (previous?.visit === visit) {
    previous.intent = intent;
    return previous.done;
  }

  const ownerQueue = queue;
  const job: Job = {
    owner, task, visit,
    intent,
    done: Promise.resolve().then(async () => {
      try {
        await previous?.done.catch(() => undefined);
        await visits.get(bridge)?.get(visit)?.ready();
        // Each action toggles the displayed state. An accepted toggle survives navigation.
        let committed = !intent.declined;
        while (job.intent.declined !== committed) {
          const writing = job.intent;
          try {
            await writing.write();
            committed = writing.declined;
          } catch (error) {
            if (job.intent === writing) throw error;
          }
        }
      } finally {
        ownerQueue.delete(job);
      }
    }),
  };
  queue.add(job);
  return job.done;
}

/** Finish accepted decisions before the host sweeps the closed visit. */
export async function endProposalVisit(bridge: VisitBridge, owner: string, visit: number) {
  const pending = [...(queues.get(bridge) ?? [])].filter(job => job.owner === owner && job.visit === visit);
  await Promise.allSettled(pending.map(job => job.done));
  const entries = visits.get(bridge);
  try {
    await entries?.get(visit)?.pending;
    await bridge.scheduledProposalVisitEnd({ loupist_id: owner, visit });
  } finally {
    entries?.delete(visit);
  }
}
