const setup = 'you were just created. Start your first-run setup.'
export const BOT_CREATED_KICKOFF = `Loupist: ${setup}`
export const BOT_INVESTMENT_KICKOFF = 'Loupist: welcome your owner.'
const previousKickoff = `Loupist: ${setup}`

/** Older journals store a fingerprint of the whole kickoff, including any setup notes. */
export function botKickoffVersions(text: string): string[] {
  return text.startsWith(BOT_CREATED_KICKOFF)
    ? [text, previousKickoff + text.slice(BOT_CREATED_KICKOFF.length)]
    : [text]
}

/** What status shows as the kickoff turn's prompt, since the owner never typed it. */
export const BOT_CREATED_STATUS_LABEL = 'Getting set up'

/** A hook reports the kickoff as the agent's prompt, so status producers relabel it. An import's
 *  kickoff starts with it too. */
export function isBotCreatedKickoff(prompt: string): boolean {
  const text = prompt.trimStart()
  return (
    text.startsWith(BOT_CREATED_KICKOFF) ||
    text.startsWith(previousKickoff) ||
    text.startsWith(BOT_INVESTMENT_KICKOFF)
  )
}
