import { BOT_MASCOT_IDS, type BotMascotId } from '../../../../../shared/bot-avatar'
import {
  BotAvatarColorSchema,
  DEFAULT_BOT_AVATAR_COLOR
} from '../../../../../shared/bots/bot-avatar-color'
import { botIconLayers } from '../../../../../shared/loupist/bot-icon-paths'

export const botMascotLayers = botIconLayers

/** The same face as the inline bot tile, for image URLs and raster exports. */
export function botMascotSvg(id: BotMascotId, color?: string | null): string {
  const tile =
    color && BotAvatarColorSchema.safeParse(color).success ? color : DEFAULT_BOT_AVATAR_COLOR
  const paths = botMascotLayers(id, tile)
    .map(
      ({ d, fill, transform }) =>
        `<path fill="${fill}" fill-rule="evenodd" d="${d}"${transform ? ` transform="${transform}"` : ''}/>`
    )
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${tile}"/>${paths}</svg>`
}

export function botMascotSrc(id: BotMascotId, color?: string | null): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(botMascotSvg(id, color))}`
}

export const BOT_MASCOT_URLS = Object.fromEntries(
  BOT_MASCOT_IDS.map((id) => [id, botMascotSrc(id)] as const)
)
