use crate::app::CommandError;

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum ClipboardImage {
    #[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
    Image {
        #[serde(rename = "dataBase64")]
        data_base64: String,
    },
    #[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
    NoImage,
    #[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
    TooLarge,
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    Unavailable,
}

#[tauri::command]
pub(crate) fn clipboard_read_image(
    webview: tauri::Webview,
) -> Result<ClipboardImage, CommandError> {
    if webview.label() != "main" || webview.window().label() != "main" {
        return Err(CommandError::invalid(
            "clipboard images are available only to the main webview",
        ));
    }
    #[cfg(target_os = "macos")]
    return Ok(macos::read_image(
        &objc2_app_kit::NSPasteboard::generalPasteboard(),
    ));
    #[cfg(windows)]
    return Ok(windows::read_image());
    #[cfg(not(any(target_os = "macos", windows)))]
    Ok(ClipboardImage::Unavailable)
}

#[cfg(target_os = "macos")]
mod macos {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSPasteboard, NSPasteboardTypePNG,
        NSPasteboardTypeTIFF,
    };
    use objc2_foundation::{NSData, NSDictionary, NSString};

    use super::ClipboardImage;
    use crate::commands::attachments::MAX_CHAT_IMAGE_ATTACHMENT_BYTES;

    pub(super) fn read_image(pasteboard: &NSPasteboard) -> ClipboardImage {
        // SAFETY: AppKit provides both type constants for the process lifetime.
        if let Some(png) = pasteboard.dataForType(unsafe { NSPasteboardTypePNG }) {
            return encode_png(&png);
        }
        let Some(tiff) = pasteboard.dataForType(unsafe { NSPasteboardTypeTIFF }) else {
            return ClipboardImage::NoImage;
        };
        if tiff.length() > MAX_CHAT_IMAGE_ATTACHMENT_BYTES {
            return ClipboardImage::TooLarge;
        }
        let Some(bitmap) = NSBitmapImageRep::imageRepWithData(&tiff) else {
            return ClipboardImage::NoImage;
        };
        // SAFETY: The dictionary is empty, so it contains no incompatible properties.
        let png = unsafe {
            bitmap.representationUsingType_properties(
                NSBitmapImageFileType::PNG,
                &NSDictionary::<NSString>::new(),
            )
        };
        png.as_deref().map_or(ClipboardImage::NoImage, encode_png)
    }

    fn encode_png(png: &NSData) -> ClipboardImage {
        if png.length() > MAX_CHAT_IMAGE_ATTACHMENT_BYTES {
            return ClipboardImage::TooLarge;
        }
        let bytes = png.to_vec();
        if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            return ClipboardImage::NoImage;
        }
        ClipboardImage::Image {
            data_base64: STANDARD.encode(bytes),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn clipboard_read_image_prefers_png_converts_tiff_and_bounds_bytes() {
            // A private pasteboard keeps the test independent of the user's clipboard.
            let board = NSPasteboard::pasteboardWithUniqueName();
            assert_eq!(read_image(&board), ClipboardImage::NoImage);
            let png_base64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC";
            let png = NSData::from_vec(STANDARD.decode(png_base64).unwrap());
            let tiff = NSBitmapImageRep::imageRepWithData(&png)
                .unwrap()
                .TIFFRepresentation()
                .unwrap();
            // SAFETY: AppKit provides both type constants for the process lifetime.
            let (png_type, tiff_type) = unsafe { (NSPasteboardTypePNG, NSPasteboardTypeTIFF) };
            board.clearContents();
            assert!(board.setData_forType(Some(&tiff), tiff_type));
            let ClipboardImage::Image { data_base64 } = read_image(&board) else {
                panic!("expected PNG converted from TIFF");
            };
            assert!(STANDARD
                .decode(data_base64)
                .unwrap()
                .starts_with(b"\x89PNG"));
            assert!(board.setData_forType(Some(&png), png_type));
            assert_eq!(
                read_image(&board),
                ClipboardImage::Image {
                    data_base64: png_base64.into()
                }
            );
            let oversized = NSData::from_vec(vec![0; MAX_CHAT_IMAGE_ATTACHMENT_BYTES + 1]);
            for kind in [png_type, tiff_type] {
                board.clearContents();
                assert!(board.setData_forType(Some(&oversized), kind));
                assert_eq!(read_image(&board), ClipboardImage::TooLarge);
            }
            board.clearContents();
        }
    }
}

#[cfg(windows)]
mod windows;

#[cfg(any(windows, test))]
mod dib {
    use super::ClipboardImage;

    pub(super) const MAX_BITMAP: usize = 64 * 1024 * 1024;
    const BI_RGB: u32 = 0;
    const BI_BITFIELDS: u32 = 3;

    fn read_u16(bytes: &[u8], offset: usize) -> Option<u16> {
        bytes
            .get(offset..offset + 2)
            .and_then(|slice| slice.try_into().ok())
            .map(u16::from_le_bytes)
    }

    fn read_u32(bytes: &[u8], offset: usize) -> Option<u32> {
        bytes
            .get(offset..offset + 4)
            .and_then(|slice| slice.try_into().ok())
            .map(u32::from_le_bytes)
    }

    fn read_i32(bytes: &[u8], offset: usize) -> Option<i32> {
        bytes
            .get(offset..offset + 4)
            .and_then(|slice| slice.try_into().ok())
            .map(i32::from_le_bytes)
    }

    // In a packed V5 DIB, an embedded profile or linked profile name follows the pixels.
    fn before_color_profile(bytes: &[u8], header_size: usize) -> Option<&[u8]> {
        const PROFILE_EMBEDDED: u32 = u32::from_be_bytes(*b"MBED");
        const PROFILE_LINKED: u32 = u32::from_be_bytes(*b"LINK");
        if header_size == 124 && matches!(read_u32(bytes, 56)?, PROFILE_EMBEDDED | PROFILE_LINKED) {
            let start = read_u32(bytes, 112)? as usize;
            let size = read_u32(bytes, 116)? as usize;
            bytes.get(start..start.checked_add(size)?)?;
            return bytes.get(..start);
        }
        Some(bytes)
    }

    fn extract_channel(pixel: u32, mask: u32) -> u8 {
        if mask == 0 {
            return 0;
        }
        let shift = mask.trailing_zeros();
        let max = mask >> shift;
        if max == 0 {
            return 0;
        }
        let raw = (pixel & mask) >> shift;
        ((u64::from(raw) * 255 + u64::from(max) / 2) / u64::from(max)) as u8
    }

    fn promote_opaque_if_all_zero_alpha(rgba: &mut [u8], any_alpha: bool) {
        if !any_alpha {
            for pixel in rgba.chunks_exact_mut(4) {
                pixel[3] = 255;
            }
        }
    }

    /// Parses common 24-bpp and 32-bpp DIB payloads (`BI_RGB` / `BI_BITFIELDS`,
    /// `BITMAPINFOHEADER` / `BITMAPV4HEADER` / `BITMAPV5HEADER`) into RGBA8.
    /// Returns `Ok(None)` for exotic/compressed variants so callers can fall back.
    pub(super) fn parse_dib_rgba(
        bytes: &[u8],
    ) -> Result<Option<(u32, u32, Vec<u8>)>, ClipboardImage> {
        let Some(header_size) = read_u32(bytes, 0).map(|v| v as usize) else {
            return Ok(None);
        };
        if header_size < 40 || header_size > bytes.len() {
            return Ok(None);
        }
        let (Some(width_i), Some(height_i)) = (read_i32(bytes, 4), read_i32(bytes, 8)) else {
            return Ok(None);
        };
        if width_i <= 0 || height_i == 0 || height_i == i32::MIN {
            return Ok(None);
        }
        let width = width_i as u32;
        let height = height_i.unsigned_abs();
        let top_down = height_i < 0;
        let Some(rgba_len) = (width as usize)
            .checked_mul(height as usize)
            .and_then(|px| px.checked_mul(4))
        else {
            return Err(ClipboardImage::TooLarge);
        };
        if rgba_len > MAX_BITMAP {
            return Err(ClipboardImage::TooLarge);
        }
        let (Some(planes), Some(bpp), Some(compression)) = (
            read_u16(bytes, 12),
            read_u16(bytes, 14),
            read_u32(bytes, 16),
        ) else {
            return Ok(None);
        };
        if planes != 1 {
            return Ok(None);
        }
        let bi_clr_used = read_u32(bytes, 32).unwrap_or(0) as usize;
        let Some(palette_bytes) = bi_clr_used.checked_mul(4) else {
            return Ok(None);
        };

        let Some(bytes) = before_color_profile(bytes, header_size) else {
            return Ok(None);
        };

        match (bpp, compression) {
            (24, BI_RGB) => {
                let row_stride = (width as usize * 3).div_ceil(4) * 4;
                let Some(needed) = row_stride.checked_mul(height as usize) else {
                    return Err(ClipboardImage::TooLarge);
                };
                let Some(pixel_offset) = header_size.checked_add(palette_bytes) else {
                    return Ok(None);
                };
                if bytes
                    .len()
                    .checked_sub(pixel_offset)
                    .is_none_or(|rem| rem < needed)
                {
                    return Ok(None);
                }
                let mut rgba = vec![0u8; rgba_len];
                let pixels = &bytes[pixel_offset..];
                for y in 0..height as usize {
                    let src_y = if top_down { y } else { height as usize - 1 - y };
                    let row = &pixels[src_y * row_stride..src_y * row_stride + width as usize * 3];
                    let dst = &mut rgba[y * width as usize * 4..(y + 1) * width as usize * 4];
                    for (src_px, dst_px) in row.chunks_exact(3).zip(dst.chunks_exact_mut(4)) {
                        dst_px[0] = src_px[2];
                        dst_px[1] = src_px[1];
                        dst_px[2] = src_px[0];
                        dst_px[3] = 255;
                    }
                }
                Ok(Some((width, height, rgba)))
            }
            (32, BI_RGB) => {
                let row_stride = width as usize * 4;
                let Some(needed) = row_stride.checked_mul(height as usize) else {
                    return Err(ClipboardImage::TooLarge);
                };
                let Some(pixel_offset) = header_size.checked_add(palette_bytes) else {
                    return Ok(None);
                };
                if bytes
                    .len()
                    .checked_sub(pixel_offset)
                    .is_none_or(|rem| rem < needed)
                {
                    return Ok(None);
                }
                let mut rgba = vec![0u8; rgba_len];
                let pixels = &bytes[pixel_offset..];
                let mut any_alpha = false;
                for y in 0..height as usize {
                    let src_y = if top_down { y } else { height as usize - 1 - y };
                    let row = &pixels[src_y * row_stride..(src_y + 1) * row_stride];
                    let dst = &mut rgba[y * row_stride..(y + 1) * row_stride];
                    for (src_px, dst_px) in row.chunks_exact(4).zip(dst.chunks_exact_mut(4)) {
                        dst_px[0] = src_px[2];
                        dst_px[1] = src_px[1];
                        dst_px[2] = src_px[0];
                        dst_px[3] = src_px[3];
                        any_alpha |= src_px[3] != 0;
                    }
                }
                promote_opaque_if_all_zero_alpha(&mut rgba, any_alpha);
                Ok(Some((width, height, rgba)))
            }
            (32, BI_BITFIELDS) => {
                let (r_mask, g_mask, b_mask, a_mask, mask_end) = if header_size == 40 {
                    let (Some(r), Some(g), Some(b)) = (
                        read_u32(bytes, 40),
                        read_u32(bytes, 44),
                        read_u32(bytes, 48),
                    ) else {
                        return Ok(None);
                    };
                    (r, g, b, 0, 52usize)
                } else if header_size >= 56 {
                    let (Some(r), Some(g), Some(b), Some(a)) = (
                        read_u32(bytes, 40),
                        read_u32(bytes, 44),
                        read_u32(bytes, 48),
                        read_u32(bytes, 52),
                    ) else {
                        return Ok(None);
                    };
                    (r, g, b, a, header_size)
                } else if header_size >= 52 {
                    let (Some(r), Some(g), Some(b)) = (
                        read_u32(bytes, 40),
                        read_u32(bytes, 44),
                        read_u32(bytes, 48),
                    ) else {
                        return Ok(None);
                    };
                    (r, g, b, 0, header_size)
                } else {
                    return Ok(None);
                };
                let Some(pixel_offset) = mask_end.checked_add(palette_bytes) else {
                    return Ok(None);
                };
                let Some(mut pixels) = bytes.get(pixel_offset..) else {
                    return Ok(None);
                };
                // GDI may repeat the embedded masks immediately after the header, before
                // any palette. The three mask values can also be genuine red/green/blue
                // pixels, so skip them only when the entire image still fits.
                let image_size = read_u32(bytes, 20).unwrap_or(0) as usize;
                let rgb_masks = &bytes[40..52];
                if header_size >= 52
                    && bytes[header_size..].starts_with(rgb_masks)
                    && pixels.len().saturating_sub(rgb_masks.len()) >= rgba_len.max(image_size)
                {
                    pixels = &pixels[rgb_masks.len()..];
                }
                if pixels.len() < rgba_len {
                    return Ok(None);
                }
                let row_stride = width as usize * 4;
                let mut rgba = vec![0u8; rgba_len];
                for y in 0..height as usize {
                    let src_y = if top_down { y } else { height as usize - 1 - y };
                    let row = &pixels[src_y * row_stride..(src_y + 1) * row_stride];
                    let dst = &mut rgba[y * row_stride..(y + 1) * row_stride];
                    for (src_px, dst_px) in row.chunks_exact(4).zip(dst.chunks_exact_mut(4)) {
                        let px = u32::from_le_bytes([src_px[0], src_px[1], src_px[2], src_px[3]]);
                        dst_px[0] = extract_channel(px, r_mask);
                        dst_px[1] = extract_channel(px, g_mask);
                        dst_px[2] = extract_channel(px, b_mask);
                        dst_px[3] = if a_mask == 0 {
                            255
                        } else {
                            extract_channel(px, a_mask)
                        };
                    }
                }
                Ok(Some((width, height, rgba)))
            }
            _ => Ok(None),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn dib_header(
            header_size: usize,
            width: i32,
            height: i32,
            bpp: u16,
            compression: u32,
        ) -> Vec<u8> {
            let mut dib = vec![0u8; header_size];
            dib[..4].copy_from_slice(&(header_size as u32).to_le_bytes());
            dib[4..8].copy_from_slice(&width.to_le_bytes());
            dib[8..12].copy_from_slice(&height.to_le_bytes());
            dib[12..14].copy_from_slice(&1u16.to_le_bytes());
            dib[14..16].copy_from_slice(&bpp.to_le_bytes());
            dib[16..20].copy_from_slice(&compression.to_le_bytes());
            dib
        }

        #[test]
        fn decodes_24bpp_bi_rgb_and_rejects_short_or_oversized() {
            let mut dib = dib_header(40, 2, 1, 24, BI_RGB);
            dib.extend_from_slice(&[0, 0, 255, 255, 0, 0, 0, 0]);
            assert_eq!(
                parse_dib_rgba(&dib),
                Ok(Some((2, 1, vec![255, 0, 0, 255, 0, 0, 255, 255])))
            );
            assert_eq!(parse_dib_rgba(&dib[..8]), Ok(None));
            let oversized = dib_header(40, 12000, 12000, 24, BI_RGB);
            assert_eq!(parse_dib_rgba(&oversized), Err(ClipboardImage::TooLarge));
        }

        #[test]
        fn promotes_all_zero_alpha_to_opaque_and_preserves_nonzero_alpha() {
            let mut zero_alpha = dib_header(40, 2, 1, 32, BI_RGB);
            zero_alpha.extend_from_slice(&[0, 0, 255, 0, 255, 0, 0, 0]);
            assert_eq!(
                parse_dib_rgba(&zero_alpha),
                Ok(Some((2, 1, vec![255, 0, 0, 255, 0, 0, 255, 255])))
            );

            let mut real_alpha = dib_header(40, 2, 1, 32, BI_RGB);
            real_alpha.extend_from_slice(&[0, 0, 255, 128, 255, 0, 0, 0]);
            assert_eq!(
                parse_dib_rgba(&real_alpha),
                Ok(Some((2, 1, vec![255, 0, 0, 128, 0, 0, 255, 0])))
            );
        }

        #[test]
        fn decodes_v5_and_v1_bitfields_top_down_and_bottom_up() {
            // 124-byte BITMAPV5HEADER with explicit alpha mask preserves all-zero transparency
            // and non-zero alpha values without promoting transparent pixels to opaque.
            let mut v5 = dib_header(124, 1, -2, 32, BI_BITFIELDS);
            v5[40..44].copy_from_slice(&0x00FF_0000u32.to_le_bytes());
            v5[44..48].copy_from_slice(&0x0000_FF00u32.to_le_bytes());
            v5[48..52].copy_from_slice(&0x0000_00FFu32.to_le_bytes());
            v5[52..56].copy_from_slice(&0xFF00_0000u32.to_le_bytes());
            v5.extend_from_slice(&0x0000_FF00u32.to_le_bytes());
            v5.extend_from_slice(&0x0000_00FFu32.to_le_bytes());
            assert_eq!(
                parse_dib_rgba(&v5),
                Ok(Some((1, 2, vec![0, 255, 0, 0, 0, 0, 255, 0])))
            );

            // Non-zero explicit alpha is preserved alongside transparent pixels.
            v5[124..128].copy_from_slice(&0x8000_FF00u32.to_le_bytes());
            assert_eq!(
                parse_dib_rgba(&v5),
                Ok(Some((1, 2, vec![0, 255, 0, 128, 0, 0, 255, 0])))
            );

            // 124-byte BITMAPV5HEADER with zero alpha mask defaults alpha to 255.
            v5[52..56].copy_from_slice(&0u32.to_le_bytes());
            assert_eq!(
                parse_dib_rgba(&v5),
                Ok(Some((1, 2, vec![0, 255, 0, 255, 0, 0, 255, 255])))
            );

            // 40-byte BITMAPINFOHEADER with appended 12-byte masks (Chromium style), bottom-up.
            let mut v1 = dib_header(40, 1, 2, 32, BI_BITFIELDS);
            v1.extend_from_slice(&0x00FF_0000u32.to_le_bytes());
            v1.extend_from_slice(&0x0000_FF00u32.to_le_bytes());
            v1.extend_from_slice(&0x0000_00FFu32.to_le_bytes());
            // Row 0 in memory (bottom): blue; Row 1 in memory (top): red.
            v1.extend_from_slice(&0x0000_00FFu32.to_le_bytes());
            v1.extend_from_slice(&0x00FF_0000u32.to_le_bytes());
            assert_eq!(
                parse_dib_rgba(&v1),
                Ok(Some((1, 2, vec![255, 0, 0, 255, 0, 0, 255, 255])))
            );
        }

        const RGB_MASK_BYTES: [u8; 12] = [0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 0];

        #[test]
        fn decodes_gdi_bitfields_with_duplicate_rgb_masks() {
            let red_blue = [0, 0, 255, 0, 255, 0, 0, 0];
            for (header_size, palette_entries) in [(124, 0u32), (108, 2), (52, 1), (40, 0)] {
                let mut dib = dib_header(header_size, 2, 1, 32, BI_BITFIELDS);
                dib[20..24].copy_from_slice(&8u32.to_le_bytes());
                dib[32..36].copy_from_slice(&palette_entries.to_le_bytes());
                if header_size >= 52 {
                    dib[40..52].copy_from_slice(&RGB_MASK_BYTES);
                }
                dib.extend_from_slice(&RGB_MASK_BYTES);
                dib.resize(dib.len() + 4 * palette_entries as usize, 0x22);
                dib.extend_from_slice(&red_blue);
                assert_eq!(
                    parse_dib_rgba(&dib),
                    Ok(Some((2, 1, vec![255, 0, 0, 255, 0, 0, 255, 255]))),
                    "header size {header_size}"
                );
            }
        }

        #[test]
        fn keeps_mask_colored_pixels_in_a_standard_v5_bitmap_with_or_without_profile() {
            let mut dib = dib_header(124, 3, 1, 32, BI_BITFIELDS);
            dib[40..52].copy_from_slice(&RGB_MASK_BYTES);
            dib.extend_from_slice(&RGB_MASK_BYTES); // Three pixels, no external masks.
            let expected = Ok(Some((
                3,
                1,
                vec![255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255],
            )));
            assert_eq!(parse_dib_rgba(&dib), expected);

            // A packed DIB can have a color profile after its last pixel.
            dib[56..60].copy_from_slice(&u32::from_be_bytes(*b"MBED").to_le_bytes());
            dib[112..116].copy_from_slice(&136u32.to_le_bytes());
            dib[116..120].copy_from_slice(&128u32.to_le_bytes());
            dib.resize(136 + 128, 0);
            assert_eq!(parse_dib_rgba(&dib), expected);
        }

        #[test]
        fn honors_bi_clr_used_palette_offset_and_rejects_short_pixel_payload() {
            let mut rgb = dib_header(40, 2, 1, 32, BI_RGB);
            rgb[32..36].copy_from_slice(&2u32.to_le_bytes());
            rgb.extend_from_slice(&[0x11; 8]); // two RGBQUAD palette entries
            rgb.extend_from_slice(&[0, 0, 255, 0, 0, 255, 0, 0]);
            assert_eq!(
                parse_dib_rgba(&rgb),
                Ok(Some((2, 1, vec![255, 0, 0, 255, 0, 255, 0, 255])))
            );
            // Removing one pixel byte makes the payload shorter than header + palette + pixels.
            rgb.pop();
            assert_eq!(parse_dib_rgba(&rgb), Ok(None));

            let mut bitfields = dib_header(40, 2, 1, 32, BI_BITFIELDS);
            bitfields[32..36].copy_from_slice(&2u32.to_le_bytes());
            bitfields.extend_from_slice(&0x00FF_0000u32.to_le_bytes());
            bitfields.extend_from_slice(&0x0000_FF00u32.to_le_bytes());
            bitfields.extend_from_slice(&0x0000_00FFu32.to_le_bytes());
            bitfields.extend_from_slice(&[0x22; 8]); // two RGBQUAD palette entries after masks
            bitfields.extend_from_slice(&0x00FF_0000u32.to_le_bytes());
            bitfields.extend_from_slice(&0x0000_00FFu32.to_le_bytes());
            assert_eq!(
                parse_dib_rgba(&bitfields),
                Ok(Some((2, 1, vec![255, 0, 0, 255, 0, 0, 255, 255])))
            );
        }
    }
}
