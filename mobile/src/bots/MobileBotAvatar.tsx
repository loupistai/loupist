import { Image, StyleSheet, Text, View } from 'react-native'
import Svg, { Path } from 'react-native-svg'
import { themedStyleSheet, useThemedStyles } from '../theme/themed-styles'
import type { MobileBotAvatarSource } from './host-bot-row-facts'
import { useBotAvatarUpload } from './bot-avatar-uploads'
import { botIconLayers } from '../../../src/shared/bots/bot-icon-paths'
import {
  mobileBotOutfitAsset,
  mobileBotOutfitReplacesPicture,
  OUTFIT_SHEET_COLUMNS,
  OUTFIT_SHEET_ROWS
} from './mobile-bot-outfit-assets'
import {
  LOUPIST_OUTFIT_FIT,
  LOUPIST_TIE_AT,
  type BotAvatarOutfit
} from '../../../src/shared/bots/bot-avatar-outfit'
import { DEFAULT_BOT_AVATAR_COLOR } from '../../../src/shared/bots/bot-avatar-color'

/** A bot at the top of a page (create, identity, import, share); an inline one, beside rows, takes 48. */
export const BOT_HERO_FACE = 72
export const BOT_INLINE_FACE = 48

/** The bot's picture as the desktop sidebar draws it: a mascot, its upload, or its emoji or initial. */
export function MobileBotAvatar({
  avatar,
  size = 16,
  circular = false
}: {
  avatar: MobileBotAvatarSource
  size?: number
  circular?: boolean
}) {
  const styles = useThemedStyles(stylesSheet)
  const upload = useBotAvatarUpload(
    avatar.kind === 'upload' ? avatar.botId : null,
    avatar.kind === 'upload' ? avatar.avatar : null,
    avatar.kind === 'upload' ? avatar.hostKey : undefined
  )
  const frame = { width: size, height: size, borderRadius: circular ? size / 2 : size / 4 }
  const picture = (uri: string) => (
    <Image source={{ uri }} style={[styles.tile, frame]} accessibilityIgnoresInvertColors />
  )
  if (avatar.kind === 'image') {
    return picture(avatar.uri)
  }
  if (upload) {
    return picture(upload)
  }
  if (avatar.kind !== 'mascot') {
    return (
      <View style={[styles.tile, frame]}>
        <Text style={[styles.letter, { fontSize: Math.round(size * 0.6) }]}>{avatar.text}</Text>
      </View>
    )
  }
  const color = avatar.color ?? DEFAULT_BOT_AVATAR_COLOR
  return (
    <View style={[styles.tile, frame, { backgroundColor: color }]}>
      <Svg width={size} height={size} viewBox="0 0 64 64">
        {botIconLayers(avatar.id, color).map((layer) => (
          <Path key={layer.d} fillRule="evenodd" {...layer} />
        ))}
      </Svg>
      {avatar.outfit ? <OutfitLayer outfit={avatar.outfit} size={size} /> : null}
    </View>
  )
}

/** The mascot's cell of its outfit's sheet: the sheet drawn at `size` per cell, shifted under a `size` window. */
function OutfitLayer({ outfit, size }: { outfit: BotAvatarOutfit; size: number }) {
  const styles = useThemedStyles(stylesSheet)
  if (outfit === 'tie' || mobileBotOutfitReplacesPicture(outfit)) {
    // Use desktop accessory crops for the repositioned tie and the reviewer without its original face.
    const art =
      outfit === 'tie'
        ? require('../../../src/shared/bot-mascots/outfits/tie.json')
        : require('../../../src/shared/bot-mascots/outfits/reviewer.json')
    const layer = art.layers[LOUPIST_OUTFIT_FIT]
    const at = outfit === 'tie' ? LOUPIST_TIE_AT : layer.at
    const rect = layer.rect
    const scale = size / 128
    const pixel = (at[2] * scale) / rect[2]
    return (
      <View
        style={[
          styles.window,
          {
            position: 'absolute',
            left: at[0] * scale,
            top: at[1] * scale,
            width: at[2] * scale,
            height: at[3] * scale
          }
        ]}
      >
        <Image
          source={
            outfit === 'tie'
              ? require('../../../src/shared/bot-mascots/outfits/small/tie.webp')
              : require('../../../src/shared/bot-mascots/outfits/small/reviewer.webp')
          }
          style={{
            position: 'absolute',
            left: -rect[0] * pixel,
            top: -rect[1] * pixel,
            width: art.sheet[0] * pixel,
            height: art.sheet[1] * pixel
          }}
          accessibilityIgnoresInvertColors
        />
      </View>
    )
  }
  const { sheet, left, top } = mobileBotOutfitAsset(outfit, LOUPIST_OUTFIT_FIT)
  return (
    <View style={[StyleSheet.absoluteFill, styles.window]}>
      <Image
        source={sheet}
        style={{
          position: 'absolute',
          left: left * size,
          top: top * size,
          width: size * OUTFIT_SHEET_COLUMNS,
          height: size * OUTFIT_SHEET_ROWS
        }}
        accessibilityIgnoresInvertColors
      />
    </View>
  )
}

const stylesSheet = themedStyleSheet((colors) => ({
  tile: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.bgRaised,
    overflow: 'hidden'
  },
  window: {
    overflow: 'hidden'
  },
  letter: {
    color: colors.textSecondary,
    fontWeight: '600'
  }
}))
