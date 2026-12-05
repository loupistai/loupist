use std::{ffi::OsStr, io::Cursor, os::windows::ffi::OsStrExt, ptr};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use image::{
    codecs::{bmp::BmpDecoder, png::PngEncoder},
    DynamicImage, ImageDecoder, ImageError,
};
use windows_sys::Win32::System::{
    DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
        RegisterClipboardFormatW,
    },
    Memory::{GlobalLock, GlobalSize, GlobalUnlock},
};

use super::ClipboardImage;
use crate::commands::attachments::MAX_CHAT_IMAGE_ATTACHMENT_BYTES as MAX_PNG;

const MAX_BITMAP: usize = 64 * 1024 * 1024;
const CF_DIB: u32 = 8;
const CF_DIBV5: u32 = 17;

struct OpenBoard;

impl Drop for OpenBoard {
    fn drop(&mut self) {
        // SAFETY: this thread opened the clipboard and is closing it exactly once.
        unsafe { CloseClipboard() };
    }
}

impl OpenBoard {
    fn bytes(&self, format: u32, maximum: usize) -> Result<Vec<u8>, ClipboardImage> {
        // SAFETY: only HGLOBAL-backed PNG and DIB formats reach this function.
        let handle = unsafe { GetClipboardData(format) };
        if handle.is_null() {
            return Err(ClipboardImage::Unavailable);
        }
        let size = unsafe { GlobalSize(handle) };
        if size > maximum {
            return Err(ClipboardImage::TooLarge);
        }
        if size == 0 {
            return Err(ClipboardImage::NoImage);
        }
        // SAFETY: the clipboard remains open; GlobalSize bounded this allocation.
        let bytes = unsafe { GlobalLock(handle) }.cast::<u8>();
        if bytes.is_null() {
            return Err(ClipboardImage::Unavailable);
        }
        let copy = unsafe { std::slice::from_raw_parts(bytes, size) }.to_vec();
        unsafe { GlobalUnlock(handle) };
        Ok(copy)
    }
}

pub(super) fn read_image() -> ClipboardImage {
    let png: Vec<_> = OsStr::new("PNG").encode_wide().chain([0]).collect();
    // SAFETY: the format name is NUL-terminated. A null HWND is valid for reading.
    let png = unsafe { RegisterClipboardFormatW(png.as_ptr()) };
    if unsafe { OpenClipboard(ptr::null_mut()) } == 0 {
        return ClipboardImage::Unavailable;
    }
    let board = OpenBoard;
    for format in [png, CF_DIBV5, CF_DIB] {
        if format == 0 || unsafe { IsClipboardFormatAvailable(format) } == 0 {
            continue;
        }
        let is_png = format == png;
        let bytes = match board.bytes(format, if is_png { MAX_PNG } else { MAX_BITMAP }) {
            Ok(bytes) => bytes,
            Err(status) => return status,
        };
        if is_png && !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            continue;
        }
        drop(board);
        return if is_png {
            encoded(&bytes)
        } else {
            from_bitmap(&bytes)
        };
    }
    ClipboardImage::NoImage
}

fn encoded(bytes: &[u8]) -> ClipboardImage {
    ClipboardImage::Image {
        data_base64: STANDARD.encode(bytes),
    }
}

fn from_bitmap(bytes: &[u8]) -> ClipboardImage {
    let Ok(decoder) = BmpDecoder::new_without_file_header(Cursor::new(bytes)) else {
        return ClipboardImage::NoImage;
    };
    if decoder.total_bytes() > MAX_BITMAP as u64 {
        return ClipboardImage::TooLarge;
    }
    let Ok(bitmap) = DynamicImage::from_decoder(decoder) else {
        return ClipboardImage::NoImage;
    };
    let mut buffer = vec![0; MAX_PNG];
    let mut output = Cursor::new(buffer.as_mut_slice());
    match bitmap.write_with_encoder(PngEncoder::new(&mut output)) {
        Ok(()) => {
            let size = output.position() as usize;
            encoded(&buffer[..size])
        }
        Err(ImageError::IoError(error)) if error.kind() == std::io::ErrorKind::WriteZero => {
            ClipboardImage::TooLarge
        }
        Err(_) => ClipboardImage::NoImage,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires the disposable Windows CI two-pixel clipboard fixture"]
    fn reads_the_disposable_runner_bitmap() {
        assert_eq!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
        let ClipboardImage::Image { data_base64 } = read_image() else {
            panic!("missing clipboard PNG")
        };
        let png = STANDARD.decode(data_base64).unwrap();
        let image = image::load_from_memory_with_format(&png, image::ImageFormat::Png)
            .unwrap()
            .to_rgb8();
        assert_eq!(image.dimensions(), (2, 1));
        assert_eq!(image.as_raw(), &[255, 0, 0, 0, 0, 255]);
    }

    #[test]
    fn clipboard_bitmap_keeps_pixels_and_rejects_bad_headers() {
        let mut dib = vec![0; 40];
        dib[..4].copy_from_slice(&40u32.to_le_bytes());
        dib[4..8].copy_from_slice(&2i32.to_le_bytes());
        dib[8..12].copy_from_slice(&1i32.to_le_bytes());
        dib[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib[14..16].copy_from_slice(&24u16.to_le_bytes());
        dib.extend_from_slice(&[0, 0, 255, 255, 0, 0, 0, 0]);
        let ClipboardImage::Image { data_base64 } = from_bitmap(&dib) else {
            panic!("missing PNG");
        };
        let png = STANDARD.decode(data_base64).unwrap();
        let image = image::load_from_memory_with_format(&png, image::ImageFormat::Png)
            .unwrap()
            .to_rgb8();
        assert_eq!(image.dimensions(), (2, 1));
        assert_eq!(image.as_raw(), &[255, 0, 0, 0, 0, 255]);
        assert_eq!(from_bitmap(&dib[..8]), ClipboardImage::NoImage);
        dib[4..8].copy_from_slice(&12000i32.to_le_bytes());
        dib[8..12].copy_from_slice(&12000i32.to_le_bytes());
        assert_eq!(from_bitmap(&dib), ClipboardImage::TooLarge);
    }
}
