import { expect, it } from 'vitest'
import { makeTestBot } from '../bot.test-fixture'
import type { BotGroup } from '../bot-group'
import type { BotTemplate } from '../bot-templates'
import { ensureStarterDesk, LOUPIST_STARTER_DESKS } from './loupist-desks'

it('resumes an interrupted desk in its project and reopens its room without duplicating bots', async () => {
  const bots = [
    makeTestBot({ id: 'old', templateId: 'fundamental-analyst', projectId: 'other' }),
    makeTestBot({ id: 'saved', templateId: 'devils-advocate', projectId: 'local' })
  ]
  const groups: BotGroup[] = []
  const create = () =>
    ensureStarterDesk(LOUPIST_STARTER_DESKS[0], 'local', {
      list: async () => bots.slice(),
      groups: async () => groups.slice(),
      create: async (template: BotTemplate) => {
        const bot = makeTestBot({
          projectId: 'local',
          id: String(bots.length),
          templateId: template.id
        })
        bots.push(bot)
        if (bots.length === 3) {
          throw new Error('Interrupted after save')
        }
        return bot
      },
      room: async (botIds) => {
        const group: BotGroup = {
          id: String(groups.length),
          hostId: 'local',
          name: 'Desk',
          folder: 'desk',
          folderWorkspaceId: 'room',
          createdAt: 1,
          revision: 1,
          replyMode: { kind: 'mentions' },
          members: botIds.map((botId) => ({ botId, sessionId: botId }))
        }
        groups.push(group)
        return group
      }
    })
  await expect(create()).rejects.toThrow('Interrupted after save')
  expect((await create()).members.map((m) => m.botId)).toEqual(['2', 'saved', '3'])
  expect((await create()).id).toBe('0')
  expect([bots.length, groups.length]).toEqual([4, 1])
})
