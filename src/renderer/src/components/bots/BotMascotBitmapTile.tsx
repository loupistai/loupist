import { useCallback, useState } from 'react'
import type React from 'react'
import { botIconLayers } from '../../../../shared/bots/bot-icon-paths'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { cn } from '@/lib/class-names'
import {
  useBotMascotTileLook,
  type BotMascotTileLook,
  type BotOutfitArt,
  type BotPictureSize
} from './bot-mascot-look'
import { peekDecodedMascotLook } from './bot-mascot-look-cache'
import { observeMascotTileSizeCategory, type MascotTileSizeCategory } from './bot-mascot-look-scale'
import { mascotLookSignature, type MascotImageSlot } from './bot-mascot-look-stage-state'
import { useMascotTileLayers } from './bot-mascot-look-stage'
import type { BotOutfitSprite } from './bot-outfit-art'
import type { BotMascotId } from '../../../../shared/bot-avatar'
import type { BotAvatarOutfit } from '../../../../shared/bots/bot-avatar-outfit'
import { DEFAULT_BOT_AVATAR_COLOR } from '../../../../shared/bots/bot-avatar-color'

/** Over a picture being replaced by one still being made. */
export function BotPictureGeneratingVeil(): React.JSX.Element {
  return (
    <span className="absolute inset-0 flex items-center justify-center rounded-[inherit] bg-black/40 text-white">
      <LoadingSpinner className="size-1/2 max-h-4 max-w-4" />
    </span>
  )
}

/** Draws one sprite slice from an outfit WebP sheet filling its clipped parent box. */
function OutfitSprite({
  sprite,
  slot,
  onLoad,
  onError
}: {
  sprite: BotOutfitSprite
  slot?: MascotImageSlot
  onLoad?: (event: React.SyntheticEvent<HTMLImageElement>) => void
  onError?: () => void
}): React.JSX.Element {
  const [sheetW, sheetH] = sprite.sheetSize
  const [sx, sy, sw, sh] = sprite.rect
  return (
    <img
      src={sprite.sheet}
      alt=""
      data-mascot-slot={slot}
      // Off the paint path: the mascot draws at once and its outfit joins when decoded.
      decoding="async"
      draggable={false}
      onLoad={onLoad}
      onError={onError}
      style={{
        width: `${(sheetW / sw) * 100}%`,
        height: `${(sheetH / sh) * 100}%`,
        transform: `translate(${-(sx / sheetW) * 100}%, ${-(sy / sheetH) * 100}%)`
      }}
      className="pointer-events-none block max-w-none"
    />
  )
}

// The art's place on the 128 px tile, as a share of the tile, so it fits any tile size.
export function OutfitArt({
  art,
  slot,
  onLoad,
  onError
}: {
  art: BotOutfitArt
  slot?: MascotImageSlot
  onLoad?: (event: React.SyntheticEvent<HTMLImageElement>) => void
  onError?: () => void
}): React.JSX.Element {
  const [x, y, width, height] = art.at.map((v) => `${(v / 128) * 100}%`)
  return (
    <span
      style={{ left: x, top: y, width, height }}
      className="pointer-events-none absolute overflow-hidden"
    >
      <OutfitSprite sprite={art.sprite} slot={slot} onLoad={onLoad} onError={onError} />
    </span>
  )
}

function MascotLookLayers({
  onNode,
  look,
  hidden,
  onSlotLoad,
  onSlotError
}: {
  onNode?: (node: HTMLSpanElement | null) => (() => void) | void
  look: BotMascotTileLook
  hidden: boolean
  onSlotLoad?: (
    slot: MascotImageSlot,
    url: string,
    event: React.SyntheticEvent<HTMLImageElement>
  ) => void
  onSlotError?: (url: string) => void
}): React.JSX.Element {
  return (
    <span
      ref={onNode}
      className={cn('pointer-events-none absolute inset-0', hidden && 'opacity-0')}
    >
      {look.face ? (
        <span className="pointer-events-none absolute inset-0 overflow-hidden">
          <OutfitSprite
            sprite={look.face}
            slot="face"
            onLoad={onSlotLoad ? (event) => onSlotLoad('face', look.face!.sheet, event) : undefined}
            onError={onSlotError ? () => onSlotError(look.face!.sheet) : undefined}
          />
        </span>
      ) : null}
      {look.outfit ? (
        <OutfitArt
          art={look.outfit}
          slot="outfit"
          onLoad={
            onSlotLoad
              ? (event) => onSlotLoad('outfit', look.outfit!.sprite.sheet, event)
              : undefined
          }
          onError={onSlotError ? () => onSlotError(look.outfit!.sprite.sheet) : undefined}
        />
      ) : null}
    </span>
  )
}

export function BotMascotBitmapTile({
  ref,
  id,
  color,
  outfitKey,
  cacheKey = null,
  face,
  outfit,
  fallbackLook,
  className,
  style,
  generating = false
}: {
  ref?: React.Ref<HTMLSpanElement>
  id: BotMascotId
  color: string | null | undefined
  /** Retain the last complete look during a resolution upgrade of the same outfit. */
  outfitKey?: BotAvatarOutfit | null
  /** Cache key for measuring warm remounts before first paint. */
  cacheKey?: string | null
  /** The mascot an outfit redraws (the eyes looking down), baked like the bitmaps here. */
  face?: BotOutfitSprite | null
  /** Drawn over the mascot, apart from the tile so a new color never redraws it. */
  outfit?: BotOutfitArt | null
  /** Small-sheet fallback staged independently if an auto-upgraded large sheet fails before any layer is visible. */
  fallbackLook?: BotMascotTileLook | null
  className?: string
  style?: React.CSSProperties
  /** A new picture is being made: a light veil with a spinner, the current face still showing. */
  generating?: boolean
}): React.JSX.Element {
  const tile = color ?? DEFAULT_BOT_AVATAR_COLOR
  const primaryTarget: BotMascotTileLook | null =
    face || outfit ? { face: face ?? null, outfit: outfit ?? null, cacheKey } : null
  const primarySignature = primaryTarget ? mascotLookSignature(primaryTarget) : null
  const fallbackTarget: BotMascotTileLook | null =
    fallbackLook && (fallbackLook.face || fallbackLook.outfit) ? fallbackLook : null
  const identityKey =
    outfitKey !== undefined ? `${id}|${outfitKey ?? ''}` : `${id}|${primarySignature ?? ''}`

  const {
    visible,
    renderedLayers,
    registerStageNode,
    checkCachedLayer,
    onStageSlotLoad,
    onStageSlotError,
    onVisibleSlotError
  } = useMascotTileLayers({ identityKey, primaryTarget, fallbackTarget })

  return (
    <span
      ref={ref}
      aria-hidden
      // Preserve decorative mascot contrast in forced-colors mode; controls sit outside.
      style={{ ...style, backgroundColor: tile, forcedColorAdjust: 'none' }}
      className={cn('relative block shrink-0 overflow-hidden', className)}
    >
      <svg className="absolute inset-0 size-full" viewBox="0 0 64 64">
        {botIconLayers(id, tile).map((layer) => (
          <path key={layer.d} fillRule="evenodd" {...layer} />
        ))}
      </svg>
      {renderedLayers.map((layer) => {
        const activeStage = layer.stage
        return (
          <MascotLookLayers
            key={layer.stageId}
            onNode={
              activeStage ? (node) => registerStageNode(activeStage.id, node) : checkCachedLayer
            }
            look={layer.look}
            hidden={activeStage !== null}
            onSlotLoad={
              activeStage
                ? (slot, url, event) => onStageSlotLoad(activeStage, slot, url, event.currentTarget)
                : undefined
            }
            onSlotError={
              activeStage
                ? (url) => onStageSlotError(activeStage, url)
                : visible
                  ? (url) => onVisibleSlotError(visible, url)
                  : undefined
            }
          />
        )
      })}
      {generating ? <BotPictureGeneratingVeil /> : null}
    </span>
  )
}

/** A mascot tile that resolves its own outfit layers and upgrades to the large bake when
 *  rendered device pixels exceed 96 px (Retina + zoom), suspending work while hidden/0×0. */
export function DressedBotMascotTile({
  id,
  color,
  outfit,
  size = 'small',
  className,
  style,
  generating = false
}: {
  id: BotMascotId
  color: string | null | undefined
  outfit?: BotAvatarOutfit | null
  size?: BotPictureSize
  className?: string
  style?: React.CSSProperties
  generating?: boolean
}): React.JSX.Element {
  const canMeasure = Boolean(outfit) && typeof ResizeObserver !== 'undefined'
  const [measuredCategory, setMeasuredCategory] = useState<MascotTileSizeCategory>(() => {
    if (!canMeasure || !outfit) {
      return null
    }
    if (peekDecodedMascotLook(`${id}|${outfit}|${size}`)) {
      return size
    }
    return size === 'small' && peekDecodedMascotLook(`${id}|${outfit}|large`) ? 'large' : null
  })
  const attachTile = useCallback((node: HTMLSpanElement | null) => {
    if (!node) {
      return
    }
    const stop = observeMascotTileSizeCategory(node, setMeasuredCategory)
    return () => {
      stop()
      setMeasuredCategory(null)
    }
  }, [])
  const effectiveSize: BotPictureSize | null = !outfit
    ? null
    : !canMeasure
      ? size
      : measuredCategory === null
        ? null
        : size === 'large'
          ? 'large'
          : measuredCategory
  const { look, fallback } = useBotMascotTileLook(id, outfit, effectiveSize, size !== 'large')
  return (
    <BotMascotBitmapTile
      ref={canMeasure ? attachTile : undefined}
      id={id}
      color={color}
      outfitKey={outfit ?? null}
      {...look}
      fallbackLook={fallback}
      className={className}
      style={style}
      generating={generating}
    />
  )
}
