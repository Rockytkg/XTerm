use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use std::io::Cursor;

pub(super) fn prepare(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    let Ok(format @ (ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::Bmp | ImageFormat::Tiff)) =
        image::guess_format(&bytes)
    else {
        return Ok(bytes);
    };
    let mut reader = ImageReader::with_format(Cursor::new(&bytes), format);
    let mut limits = Limits::default();
    limits.max_alloc = Some(192 * 1024 * 1024);
    limits.max_image_width = Some(32768);
    limits.max_image_height = Some(32768);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|e| e.to_string())?;
    let (w, h) = decoder.dimensions();
    let pixels = u64::from(w) * u64::from(h);
    if pixels > 48_000_000 || decoder.total_bytes() > 192 * 1024 * 1024 {
        return Err("tooLarge".into());
    }
    if pixels <= 12_000_000 && format != ImageFormat::Tiff {
        drop(decoder);
        return Ok(bytes);
    }
    let orientation = decoder.orientation().ok();
    let mut source = DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;
    if let Some(orientation) = orientation {
        source.apply_orientation(orientation)
    }
    let scale = (3072.0 / source.width().max(source.height()) as f64).min(1.0);
    let alpha = source.color().has_alpha();
    let (w, h) = (
        (source.width() as f64 * scale).max(1.) as u32,
        (source.height() as f64 * scale).max(1.) as u32,
    );
    let (source, mut output, format) = if alpha {
        (
            DynamicImage::ImageRgba8(source.into_rgba8()),
            DynamicImage::new_rgba8(w, h),
            ImageFormat::Png,
        )
    } else {
        (
            DynamicImage::ImageRgb8(source.into_rgb8()),
            DynamicImage::new_rgb8(w, h),
            ImageFormat::Jpeg,
        )
    };
    fast_image_resize::Resizer::new()
        .resize(&source, &mut output, None)
        .map_err(|e| e.to_string())?;
    let mut encoded = Cursor::new(Vec::new());
    output
        .write_to(&mut encoded, format)
        .map_err(|e| e.to_string())?;
    Ok(encoded.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tiff_is_scaled_and_converted_for_webview() {
        let mut input = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(4096, 32)
            .write_to(&mut input, ImageFormat::Tiff)
            .unwrap();
        let output = prepare(input.into_inner()).unwrap();
        assert_eq!(image::guess_format(&output).unwrap(), ImageFormat::Jpeg);
        assert_eq!(image::load_from_memory(&output).unwrap().width(), 3072);
    }
}
