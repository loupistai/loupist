// Which bot changes an agent's CLI may not make; the owner's Orca and phone make them all.
import { InvalidArgumentError, type RpcContext } from '../core'
import { isAgentRpcCaller } from '../callers/rpc-caller-identity'
import { getActiveRpcAgentSessionId } from '../callers/active-call'
import { sessionCallerOf } from '../../orchestration/addressing/orchestration-caller-identity'
import { isFinalAutomationRunStatus } from '../../../../shared/automations/history/automation-run'
import { teamSharingOn } from '../../../bots/team-share/team-sharing-switch'

const SHARING_OFF = 'Sharing with teammates is not on for this Loupist account.'

/** Buttons in the owner's Orca; an agent's CLI never presses them. */
export function ownerOnly(context: RpcContext, refusal: string): void {
  if (isAgentRpcCaller(context.caller)) {
    throw new InvalidArgumentError(refusal)
  }
}

/** An event can supply research material, never permission to change the bot. */
export function requireNonEventTurn(
  {
    runtime,
    orchestrationCaller
  }: Pick<RpcContext, 'orchestrationCaller'> & {
    runtime: Pick<RpcContext['runtime'], 'listAutomationRuns'>
  },
  caller?: string
) {
  const sessionId =
    sessionCallerOf(orchestrationCaller)?.sessionId ?? getActiveRpcAgentSessionId() ?? caller
  if (
    sessionId &&
    runtime
      .listAutomationRuns()
      .some(
        (run) =>
          run.chatSessionId === sessionId &&
          run.trigger === 'event' &&
          !isFinalAutomationRunStatus(run.status)
      )
  ) {
    throw new InvalidArgumentError('Event runs cannot change bot settings or memory.')
  }
}

/** Refuses team-sharing RPCs while the account's team-sharing switch is off. */
export function requireTeamSharing(): void {
  if (!teamSharingOn()) {
    throw new InvalidArgumentError(SHARING_OFF)
  }
}
