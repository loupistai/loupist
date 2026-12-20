// A mascot's tile color: one of the picker's swatches, or any color the owner picks.
import * as z from 'zod'
import type { BotMascotId } from '../bot-avatar'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

/** Default tile for bots without a custom color. */
export const DEFAULT_BOT_AVATAR_COLOR = '#1f2126'

/** The picker's swatches, the default first. */
export const BOT_AVATAR_COLORS = [
  DEFAULT_BOT_AVATAR_COLOR,
  '#ffffff',
  '#c9b8e8',
  '#f4c4cf',
  '#f8cfa8',
  '#f6e3a1',
  '#c5dfb5',
  '#b5e3d8',
  '#8fa3b8',
  '#3a3f4b',
  '#b3dbf4'
] as const

export const BotAvatarColorSchema = lazyZodSchema(() => z.string().regex(/^#[0-9a-f]{6}$/))

function channel(hex: string): number {
  const c = Number.parseInt(hex, 16) / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function luminance(color: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => channel(color.slice(i, i + 2)))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

const DARK_TILE = 0.18

export function isDarkBotAvatarColor(color: string): boolean {
  return luminance(color) < DARK_TILE
}

// Keep the stored mascot IDs. Each picks one hue, with separate inks for light and dark tiles.
const FACE_COLORS: Record<BotMascotId, readonly [string, string]> = {
  A1: ['#6d28d9', '#9279ff'],
  B1: ['#854d0e', '#f6e3a1'],
  D1: ['#9f1239', '#fda4af'],
  E1: ['#1d4ed8', '#93c5fd'],
  F1: ['#334155', '#8fa3b8'],
  G1: ['#831843', '#fbcfe8'],
  H1: ['#3730a3', '#a5b4fc'],
  H2: ['#6d28d9', '#c4b5fd'],
  I1: ['#be185d', '#ff786e'],
  J1: ['#164e63', '#a5f3fc'],
  K2: ['#c2410c', '#fdba74'],
  L2: ['#065f46', '#a7f3d0'],
  M1: ['#0369a1', '#7dd3fc'],
  N1: ['#4d7c0f', '#c5dfb5'],
  O1: ['#7c2d12', '#fed7aa'],
  P3: ['#be185d', '#f9a8d4'],
  Q1: ['#0369a1', '#7dd3fc'],
  R3: ['#0f766e', '#62eeb3'],
  S2: ['#581c87', '#e9d5ff'],
  T1: ['#0f766e', '#b5e3d8']
}

export function botFaceColor(id: BotMascotId, tile: string): string {
  return contrastingColor(FACE_COLORS[id], tile)
}

export function botAccentColor(id: BotMascotId, tile: string): string {
  const palette = id === 'M1' ? FACE_COLORS.R3 : id === 'A1' ? FACE_COLORS.H2 : FACE_COLORS.K2
  return contrastingColor(palette, tile)
}

function contrastingColor(palette: readonly [string, string], tile: string): string {
  const background = luminance(tile)
  const dark = background < DARK_TILE
  const ink = palette[dark ? 1 : 0]
  // Blend toward white or black in linear RGB only where a custom tile would lose 3:1 contrast.
  const foreground = luminance(ink)
  const target = (background + 0.05) * (dark ? 3 : 1 / 3) - 0.05
  const end = dark ? 1 : 0
  const amount = (target - foreground) / (end - foreground)
  if (amount <= 0) {
    return ink
  }
  return ink.replace(/[0-9a-f]{2}/g, (hex) => {
    const c = channel(hex)
    const mixed = c + (end - c) * amount
    const srgb = mixed <= 0.0031308 ? mixed * 12.92 : 1.055 * mixed ** (1 / 2.4) - 0.055
    return (dark ? Math.ceil(srgb * 255) : Math.floor(srgb * 255)).toString(16).padStart(2, '0')
  })
}

export function botFaceInk(fill: string): string {
  return isDarkBotAvatarColor(fill) ? '#ffffff' : '#172554'
}
