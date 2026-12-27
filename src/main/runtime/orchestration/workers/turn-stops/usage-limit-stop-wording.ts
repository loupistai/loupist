import type { UsageLimitFacts } from './chat-worker-usage-limit-read'
import type { StopContext } from './worker-turn-stop-wording'

export const AUTO_CONTINUED_NOTE =
  'Orca continued this worker once automatically. Wait for it to report; if it stops again, Orca will escalate it.'
export const AUTO_CONTINUE_EXHAUSTED_NOTE =
  'Orca already continued this worker once automatically on this dispatch and will not continue it again.'

/** Times are UTC: the coordinator may read them on another machine's clock. */
export function describeUsageLimitNextStep(
  limit: UsageLimitFacts | undefined,
  context: StopContext
): string[] {
  const at = (ms: number) => new Date(ms).toISOString()
  const move = `stop the worker with your Orca CLI's \`orchestration worker-stop --dispatch ${context.dispatchId}\` and retry the task on another agent with \`orchestration worker-start --task ${context.taskId} --retry-of ${context.dispatchId} --agent <other>\``
  if (limit?.stalledSince !== undefined) {
    const expected =
      limit.promisedAt !== undefined
        ? `Orca planned to continue it by ${at(limit.promisedAt)}`
        : 'Orca planned to continue it once its account had room'
    const once = (more: boolean) =>
      more
        ? 'if it is still stopped 15 minutes after that, Orca tells you once more.'
        : 'Orca sends no further reminder.'
    const now = limit.cancelled
      ? 'A person cancelled its automatic continue, so Orca will not continue it and sends no further reminder.'
      : limit.continuesAt !== undefined
        ? `It now plans to continue it at ${at(limit.continuesAt)}; ${once(limit.remindAt !== undefined)}`
        : limit.unconfirmed
          ? 'Orca could not confirm a later continue for it, and sends no further reminder.'
          : 'It has not been able to, and sends no further reminder while this limit holds.'
    return [
      `It stopped on its usage limit at ${at(limit.stalledSince)}. ${expected}, but it is still stopped. ${now}`,
      `Stop and retry it on another agent, or wait. To retry, ${move}.`
    ]
  }
  if (limit?.continues) {
    const when =
      limit.continuesAt !== undefined
        ? `at ${at(limit.continuesAt)}`
        : `once its account has room again (${limit.resetsAt !== undefined ? `the limit reported a reset at ${at(limit.resetsAt)}` : 'the agent gave no reset time'})`
    const check = limit.continuesAt !== undefined ? `after ${at(limit.continuesAt)}` : 'later'
    return [
      `Orca continues this worker by itself ${when}. If it is still stopped ${check}, ${move}.`
    ]
  }
  const reset =
    limit?.resetsAt !== undefined
      ? `the limit resets at ${at(limit.resetsAt)}`
      : 'the agent gave no reset time'
  const status = limit?.mayContinue
    ? `Its terminal or account is not ready yet, so Orca could not switch it now (${reset}). If automatic switching has an account with usage left, the worker may continue by itself later. Check on it before giving the task to another agent.`
    : `Orca has not scheduled a continue for this worker (${reset}).`
  return [`${status} To move the task, ${move}, or wait until the limit resets.`]
}
