import { z } from 'zod'
import { botTopic } from '../../shared/loupist/bot-rules'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { redactSecretLike } from '../../shared/crash-reporting/crash-report-redaction'
import { hasBotEvent, publishBotEvent } from './bot-events'

const message = lazyZodSchema(() =>
  z.strictObject({
    topic: botTopic,
    id: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
    at: z.int().positive(),
    text: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s) && redactSecretLike(s) === s),
    recovery: z.boolean().optional()
  })
)

export function programEvent(packet: unknown, now: number) {
  const value = message.safeParse(packet)
  if (
    !value.success ||
    value.data.recovery ||
    value.data.at > now ||
    now - value.data.at > 120000
  ) {
    return
  }
  return value.data
}

export function programEvents(
  workspace: string,
  target: string,
  digest: string,
  current: () => boolean
) {
  return (packet: unknown) => {
    if (!packet) {
      return
    }
    const event = programEvent(packet, Date.now())
    if (!event || !hasBotEvent(workspace, 'program') || !current()) {
      return
    }
    publishBotEvent({
      kind: 'program',
      workspace,
      target,
      digest,
      topic: event.topic,
      id: event.id,
      at: event.at,
      detail: event.text,
      current
    })
  }
}
