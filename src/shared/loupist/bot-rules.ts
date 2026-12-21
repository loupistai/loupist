import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

export const botTopic = lazyZodSchema(() => z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/))

export const botRuleRequest = lazyZodSchema(() => {
  const token = z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s))
  const source = z.strictObject({
    kind: z.enum(['chart', 'program', 'watchlist', 'portfolio', 'lens', 'world']),
    target: token,
    sourceCreatedAt: z.iso.datetime().optional()
  })
  const base = { selector: z.string().min(1).max(4096), source }
  const link = {
    botId: token,
    createdAt: z.int().nonnegative(),
    selectedAt: z.int().nonnegative().optional()
  }
  return z.discriminatedUnion('action', [
    z.strictObject({ ...link, action: z.literal('source-list') }),
    z.strictObject({
      ...link,
      action: z.literal('source-set'),
      choice: z.string().regex(/^[a-f0-9]{16}$/)
    }),
    z.strictObject({
      action: z.literal('reference'),
      botId: token,
      reply: z
        .strictObject({
          session: token,
          message: z.string().min(1).max(2048),
          at: z.int().positive(),
          url: z.string().min(1).max(2048),
          operation: token.optional(),
          room: token.optional()
        })
        .optional()
    }),
    z.strictObject({ ...base, action: z.literal('list') }),
    z.strictObject({
      ...base,
      action: z.literal('create'),
      name: token.max(100),
      botId: token,
      prompt: z.string().trim().min(1).max(4096),
      once: z.boolean(),
      topic: botTopic.optional()
    }),
    z.strictObject({
      ...base,
      action: z.enum(['enable', 'pause', 'remove']),
      id: token,
      updatedAt: z.int().nonnegative()
    })
  ])
})

export type BotRuleRequest = z.infer<typeof botRuleRequest>
export type BotSource = Extract<BotRuleRequest, { selector: string }>['source']
export type BotRuleView = {
  choices?: {
    project?: string
    workspace: string
    choice: string
    selected: boolean
    singleWorkspace?: boolean
  }[]
  reference?: { workspace: string; name: string; selectedAt: number }
  bots: { id: string; name: string; signalOnly?: boolean }[]
  rules: {
    id: string
    name: string
    botId: string
    prompt: string
    enabled: boolean
    consumed: boolean
    workspaceOnly?: boolean
    reconnect?: boolean
    updatedAt: number
    once: boolean
    topic?: string
    lastRunAt?: number
  }[]
  createdId?: string
}
