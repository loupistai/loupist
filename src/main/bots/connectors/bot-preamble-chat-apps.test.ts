import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeTree } from '../../../shared/file-write/windows-transient-lock-removal'
import { describe, expect, it } from 'vitest'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { botRulesBlock, botRulesSections, botSessionPreamble } from '../bot-preamble'

describe('per-bot chat app rules outside the shared preamble cache', () => {
  it('never leaks one bot’s connected chat apps through the shared rules cache', async () => {
    const slackBot = {
      id: 'b-slack',
      name: 'SlackBot',
      agent: 'claude' as const,
      folderWorkspaceId: 'home-slack',
      slack: { appId: 'A1', teamId: 'T1' },
      slackApps: [{ appId: 'A1', teamId: 'T1' }]
    }
    const plainBot = {
      id: 'b-plain',
      name: 'PlainBot',
      agent: 'claude' as const,
      folderWorkspaceId: 'home-plain',
      slack: null
    }
    const folder = await mkdtemp(join(tmpdir(), 'loupist-bot-rules-'))
    try {
      const preamble = async (bot: typeof slackBot | typeof plainBot) => {
        const launchDirectory = await mkdtemp(join(folder, 'home-'))
        await writeFile(join(launchDirectory, 'SOUL.md'), `private-${bot.id}`)
        return botSessionPreamble([slackBot, plainBot], {
          workspaceId: folderWorkspaceKey(bot.folderWorkspaceId),
          launchDirectory
        })
      }
      const slackPreamble = await preamble(slackBot)
      const plainPreamble = await preamble(plainBot)
      expect(slackPreamble).toContain('private-b-slack')
      expect(slackPreamble).not.toContain('private-b-plain')
      expect(plainPreamble).toContain('private-b-plain')
      expect(plainPreamble).not.toContain('private-b-slack')
      for (const text of [slackPreamble, plainPreamble]) {
        expect(text).toContain('loupist automations create')
        expect(text).not.toContain('Slack is always you, the bot:')
        expect(text).not.toContain('--leave-thread')
        expect(text).not.toContain('slack post')
        expect(text).not.toContain('bot connectors --offer')
      }
      const rules = botRulesSections('claude').block
      expect(botRulesBlock('claude')).toBe(rules)
      expect(botRulesBlock('claude', null, ['slack'])).toBe(rules)
      expect(botRulesBlock('claude', null, [])).toBe(rules)
      expect(botRulesBlock('claude', slackBot, ['slack'])).toBe(rules)
      expect(botRulesBlock('claude', plainBot, [])).toBe(rules)
    } finally {
      await removeTree(folder)
    }
  })
})
