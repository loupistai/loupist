// A new bot's first run in a chat: which rules its turn carries, from SOUL.md as the turn starts.
import { join } from 'node:path'
import { isStarterSoul } from '../../shared/bot-soul'
import { isProposalSoul } from '../../shared/bots/bot-proposal'
import type { BotHomeFilesystem } from './bot-home'
import {
  APPEND_SOUL_RULE,
  BOT_APPEND_FIRST_RUN_RULES,
  BOT_FIRST_RUN_RULES,
  WRITE_SOUL_RULE
} from './bot-preamble'
import type { BotFirstRun } from './bot-turn-context-types'
import type { BotTurnGiven } from './bot-turn-given'

// An unreadable file may contain owner edits. Even a fresh identity requires an explicit request.
export async function botTurnFirstRunRules(
  fs: Partial<Pick<BotHomeFilesystem, 'fileMissing'>>,
  firstRun: Pick<BotFirstRun, 'active'>,
  sessionId: string,
  entry: Pick<BotTurnGiven, 'botId' | 'folder'>,
  soul: string | null,
  hasRoleNote = false,
  soulEdited = false
): Promise<string | null> {
  if (!firstRun.active(entry.botId, sessionId)) {
    return null
  }
  const fresh = soulEdited
    ? false
    : soul === null
      ? (await fs.fileMissing?.(join(entry.folder, 'SOUL.md'))) === true
      : isStarterSoul(soul) || isProposalSoul(soul)
  if (hasRoleNote) {
    return fresh ? WRITE_SOUL_RULE : APPEND_SOUL_RULE
  }
  return fresh ? BOT_FIRST_RUN_RULES : BOT_APPEND_FIRST_RUN_RULES
}
