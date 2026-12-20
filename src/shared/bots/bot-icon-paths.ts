import type { BotMascotId } from '../bot-avatar'
import { LOUPIST_MARK_PATH } from '../loupist/mark'
import { botFaceColor, botFaceInk, botAccentColor } from './bot-avatar-color'

type Shape = {
  body: string
  accent?: string
  face: readonly [x: number, y: number, scale: number]
}

// Coordinates are in the same 64px square as the Loupist mark.
const shapes: Record<Exclude<BotMascotId, 'S2'>, Shape> = {
  A1: {
    // Technical analysis
    body: 'M5 52V40a5 5 0 0 1 10 0V52Q15 56 11 56H9Q5 56 5 52ZM18 52V28a5 5 0 0 1 10 0V52Q28 56 24 56H22Q18 56 18 52ZM31 52V21a14 14 0 0 1 28 0V52Q59 56 55 56H35Q31 56 31 52Z',
    accent: 'M16 12L19 10L24 17L21 19ZM25 5L29 4L31 13L27 14Z',
    face: [43, 24, 0.83]
  },
  B1: {
    // Opportunity scout
    body: 'M28 8Q32 1 36 8L43 20L56 22Q63 23 58 29L48 39L50 53Q51 60 44 57L32 51L20 57Q13 60 14 53L16 39L6 29Q1 23 8 22L21 20Z',
    face: [32, 32, 0.92]
  },
  D1: {
    body: 'M8 44Q13 39 13 27Q13 12 27 10a5 5 0 0 1 10 0Q51 12 51 27Q51 39 56 44Q60 49 54 49H10Q4 49 8 44ZM24 53H40Q32 66 24 53Z',
    face: [32, 29, 0.95]
  },
  E1: {
    // Financial report
    body: 'M11 12Q11 6 17 6H37V19Q37 23 41 23H53V52Q53 58 47 58H17Q11 58 11 52Z M18 14H31V18H18Z',
    accent: 'M41 6L54 19H41Z',
    face: [32, 36, 1]
  },
  F1: {
    // Counterargument
    body: 'M6 27Q6 9 32 9Q58 9 58 29Q58 49 35 50L20 59Q17 60 18 56L20 49Q6 46 6 27Z',
    face: [32, 28, 1.15]
  },
  G1: {
    body: 'M6 18Q6 14 10 14H45V47Q45 54 51 54H14Q6 54 6 46ZM49 22H58V46Q58 51 53 51Q49 51 49 46ZM12 20H38V24H12Z',
    face: [25, 35, 0.91]
  },
  H1: {
    body: 'M7 26L18 11H46L57 26V49Q57 54 52 54H12Q7 54 7 49ZM19 16L13 25H51L45 16Z',
    face: [32, 36, 1]
  },
  H2: {
    // Industry
    body: 'M6 52V29L23 18V28L39 18V28L46 24L48 7H56L58 52Q58 56 54 56H10Q6 56 6 52Z',
    face: [32, 37, 1]
  },
  I1: {
    // Portfolio allocation
    body: 'M33 6A26 26 0 1 0 57 23L35 27Z',
    accent: 'M38 4Q50 6 56 18L39 22Z',
    face: [29, 35, 1.08]
  },
  J1: {
    body: 'M6 25Q6 19 12 19H52Q58 19 58 25V49Q58 55 52 55H12Q6 55 6 49ZM20 16V12Q20 7 25 7H39Q44 7 44 12V16H39V12H25V16Z',
    face: [32, 35, 1.1]
  },
  K2: {
    // Crypto
    body: 'M29 5Q32 3 35 5L54 16Q57 18 57 21V43Q57 46 54 48L35 59Q32 61 29 59L10 48Q7 46 7 43V21Q7 18 10 16Z',
    face: [32, 31, 1.16]
  },
  L2: {
    body: 'M5 22L32 7L59 22V39L32 52L5 39Z',
    accent: 'M6 44L32 56L58 44V49L32 61L6 49Z',
    face: [32, 29, 1.05]
  },
  M1: {
    // Global markets
    body: 'M6 32a26 26 0 1 0 52 0a26 26 0 1 0 -52 0Z',
    accent:
      'M9 20L17 12L25 8L30 13L23 20L22 24L14 23ZM39 8L50 14L56 23L49 21L45 16L37 14ZM40 47L50 42L53 46L44 54L36 56Z',
    face: [31, 32, 1.06]
  },
  N1: {
    body: 'M6 22Q6 17 11 17H48Q54 17 54 23V26H45a10 10 0 0 0 0 20H54V50Q54 55 49 55H11Q6 55 6 50ZM9 13L43 5Q47 4 47 8V13Z',
    accent: 'M45 30H59V42H45a6 6 0 0 1 0-12Z',
    face: [20, 34, 0.76]
  },
  O1: {
    body: 'M9 35a23 23 0 1 0 46 0a23 23 0 1 0 -46 0ZM24 4H40V9H24ZM49 13L53 9L59 15L55 19Z',
    face: [32, 34, 1.1]
  },
  P3: {
    body: 'M14 7H50V31H58Q62 31 59 35L35 58Q32 61 29 58L5 35Q2 31 6 31H14Z',
    face: [32, 24, 0.9]
  },
  Q1: {
    body: 'M14 57H50V33H58Q62 33 59 29L35 6Q32 3 29 6L5 29Q2 33 6 33H14Z',
    face: [32, 36, 0.9]
  },
  R3: {
    // Risk
    body: 'M8 14Q21 11 30 5Q32 4 34 5Q43 11 56 14Q59 14 58 19Q57 44 35 59Q32 61 29 59Q7 44 6 19Q5 14 8 14Z',
    face: [32, 29, 1.13]
  },
  T1: {
    // Company tracker
    body: 'M7 56V28H15V56ZM19 56V11Q19 6 24 6H45Q50 6 50 11V56ZM54 56V35H60V56ZM25 13H31V19H25ZM37 13H43V19H37ZM30 47H39V56H30Z',
    face: [34, 32, 0.78]
  }
}

type Layer = { d: string; fill: string; transform?: string }

export function botIconLayers(id: BotMascotId, tile: string): Layer[] {
  const fill = botFaceColor(id, tile)
  if (id === 'S2') {
    return [{ d: LOUPIST_MARK_PATH, fill }]
  }
  const {
    body,
    accent,
    face: [x, y, scale]
  } = shapes[id]
  const transform = `translate(${x} ${y}) scale(${scale})`
  const ink = botFaceInk(fill)
  const layers: Layer[] = [{ d: body, fill }]
  if (accent) {
    layers.push({ d: accent, fill: botAccentColor(id, tile) })
  }
  layers.push(
    {
      d: 'M-11 0a2.8 4.2 0 1 0 5.6 0a2.8 4.2 0 1 0 -5.6 0ZM5 0a2.8 4.2 0 1 0 5.6 0a2.8 4.2 0 1 0 -5.6 0ZM-8 9Q-2 14 4 9Q7 8 6 12Q-2 19 -10 12Q-11 8 -8 9Z',
      fill: ink,
      transform
    },
    {
      d: 'M12.3 7.6a9 9 0 1 1 3.1-3.1L22 11L19 14ZM2.7 0a5.2 5.2 0 1 0 10.4 0a5.2 5.2 0 1 0 -10.4 0Z',
      fill: ink === '#ffffff' ? '#b3dbf4' : '#ffffff',
      transform
    }
  )
  return layers
}
