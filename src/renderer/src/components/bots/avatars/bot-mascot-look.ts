import { BOT_MASCOT_IDS, type BotMascotId } from '../../../../../shared/bot-avatar'
import { DEFAULT_BOT_AVATAR_COLOR } from '../../../../../shared/bots/bot-avatar-color'
import {
  LOUPIST_OUTFIT_FIT,
  LOUPIST_TIE_AT,
  BOT_AVATAR_OUTFITS,
  type BotAvatarOutfit
} from '../../../../../shared/bots/bot-avatar-outfit'
import { botMascotSrc, BOT_MASCOT_URLS } from './bot-mascots'
import {
  getBotOutfitSheetUrl,
  useBotOutfitLargeArt,
  useBotOutfitLayers,
  type BotOutfitLargeArt,
  type BotOutfitLayers,
  type BotOutfitSprite
} from './bot-outfit-art'

/** Which bake of an outfit's art a picture draws: small for a sidebar row or chat (up to about 48 px),
 *  large for the picker and other big pictures. */
export type BotPictureSize = 'small' | 'large'

/** An outfit's art as its own sprite slice over the picture, at x, y, width, height of the 128 px tile. */
export type BotOutfitArt = {
  sprite: BotOutfitSprite
  at: readonly [number, number, number, number]
}

/** A mascot's picture in two layers, so a new tile color redraws only the mascot, never the outfit's art. */
export type BotMascotLook = { src: string; outfit: BotOutfitArt | null }

/** Staged outfit art for a picker tile. The Loupist face always renders inline. */
export type BotMascotTileLook = {
  face: BotOutfitSprite | null
  outfit: BotOutfitArt | null
  /** The actual bake, including when a small fallback wins. */
  cacheKey: string | null
}

// Bounded, since dragging the custom color makes a new one per step; an evicted entry is rebuilt on its next read.
const MAX_CACHED = 64
// One per mascot, outfit and size: an outfit's art is never built twice.
const MAX_OUTFIT_ART = BOT_MASCOT_IDS.length * BOT_AVATAR_OUTFITS.length * 2

function cached<T>(cache: Map<string, T>, key: string, build: () => T, max = MAX_CACHED): T {
  const hit = cache.get(key)
  if (hit !== undefined) {
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  const value = build()
  cache.set(key, value)
  const oldest = cache.keys().next()
  if (cache.size > max && !oldest.done) {
    cache.delete(oldest.value)
  }
  return value
}

const pictures = new Map<string, string>()
const arts = new Map<string, BotOutfitArt>()

const NO_TILE_LOOK: BotMascotTileLook = { face: null, outfit: null, cacheKey: null }

// No mascot SVG is built here, so dragging the color builds none and the picker draws no SVG blur.
function tileLook(
  id: BotMascotId,
  outfit: BotAvatarOutfit | null,
  layers: BotOutfitLayers | null | undefined,
  largeArt: BotOutfitLargeArt | null | undefined,
  size: BotPictureSize
): BotMascotTileLook {
  const layer = outfit && layers ? layers.layers[LOUPIST_OUTFIT_FIT] : undefined
  const large = size === 'large' ? largeArt?.layers[LOUPIST_OUTFIT_FIT] : undefined
  const sheet = outfit ? getBotOutfitSheetUrl(outfit, size) : undefined
  if (!layer || !layers || !sheet || (size === 'large' && !large)) {
    return NO_TILE_LOOK
  }
  const sheetSize = size === 'large' && largeArt ? largeArt.sheet : layers.sheet
  const rect = large ? large.rect : layer.rect
  const cacheKey = `${id}|${outfit}|${size}`
  const image = cached(
    arts,
    cacheKey,
    () => ({
      sprite: { sheet, sheetSize, rect },
      at: outfit === 'tie' ? LOUPIST_TIE_AT : layer.at
    }),
    MAX_OUTFIT_ART
  )
  // Face sprites contain the original mascot. Only the accessory fits the Loupist mark.
  return { face: null, outfit: image, cacheKey }
}

function tileColor(color: string | null | undefined): string | null {
  return !color || color === DEFAULT_BOT_AVATAR_COLOR ? null : color
}

/** Each mascot's tile layers wearing `outfit`, apart from the tile color: for the picker, where the
 *  color is dragged. */
export function useBotMascotTileLooks(
  outfit: BotAvatarOutfit | null | undefined = null,
  size: BotPictureSize = 'small'
): (id: BotMascotId) => BotMascotTileLook {
  const worn = outfit ?? null
  const layers = useBotOutfitLayers(worn)
  const largeArt = useBotOutfitLargeArt(worn, size === 'large')
  return (id) => tileLook(id, worn, layers, largeArt, size)
}

/** One mascot's bitmap tile layers wearing `outfit`; pass `size = null` while awaiting a positive
 *  element measurement so folded/hidden tiles defer outfit art fetches until visible. When
 *  `fallbackToSmall` is set (auto-upgraded small tiles), serves small art until large JSON lands
 *  and also exposes `fallback` small art in case the large WebP fails on first mount. */
export function useBotMascotTileLook(
  id: BotMascotId | null,
  outfit: BotAvatarOutfit | null | undefined = null,
  size: BotPictureSize | null = 'small',
  fallbackToSmall = false
): { look: BotMascotTileLook; fallback: BotMascotTileLook | null } {
  const worn = id && size !== null ? (outfit ?? null) : null
  const layers = useBotOutfitLayers(worn)
  const largeArt = useBotOutfitLargeArt(worn, size === 'large')
  if (!id || size === null) {
    return { look: NO_TILE_LOOK, fallback: null }
  }
  if (size === 'large' && fallbackToSmall) {
    const smallLook = tileLook(id, worn, layers, null, 'small')
    if (!largeArt?.layers[LOUPIST_OUTFIT_FIT]) {
      return { look: smallLook, fallback: null }
    }
    return { look: tileLook(id, worn, layers, largeArt, 'large'), fallback: smallLook }
  }
  return { look: tileLook(id, worn, layers, largeArt, size), fallback: null }
}

/** One mascot's picture in layers, its SVG on `color` with the outfit's art apart from it: the art
 *  decodes as its own image, which costs a sidebar of avatars far less than art drawn inside the SVG. */
export function useBotMascotLayers(
  id: BotMascotId | null,
  color: string | null | undefined,
  outfit: BotAvatarOutfit | null | undefined = null,
  size: BotPictureSize = 'small'
): BotMascotLook | null {
  const worn = id ? (outfit ?? null) : null
  const layers = useBotOutfitLayers(worn)
  const largeArt = useBotOutfitLargeArt(worn, size === 'large')
  const tile = tileColor(color)
  if (!id) {
    return null
  }
  const src = tile
    ? cached(pictures, `${id}|${tile}`, () => botMascotSrc(id, tile))
    : BOT_MASCOT_URLS[id]
  return { src, outfit: tileLook(id, worn, layers, largeArt, size).outfit }
}

/** useBotMascotLayers for a mascot that is always there. */
export function useBotMascotLook(
  id: BotMascotId,
  color: string | null | undefined,
  outfit: BotAvatarOutfit | null | undefined = null,
  size: BotPictureSize = 'small'
): BotMascotLook {
  return (
    useBotMascotLayers(id, color, outfit, size) ?? {
      src: BOT_MASCOT_URLS[id],
      outfit: null
    }
  )
}
