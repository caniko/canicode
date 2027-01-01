use rxing::{BinaryBitmap, Luma8Source, Reader, common::HybridBinarizer, qrcode::QRCodeReader};

use crate::{MobileError, PairingTarget, Result, parse_pairing_uri};

/// Pass the remaining bytes of CameraX's Y plane starting at the first pixel.
/// The final row need not include its padding. No ImageProxy or JVM pointer is retained.
#[uniffi::export]
pub fn decode_pairing_qr(
    mut luma: Vec<u8>,
    width: u32,
    height: u32,
    row_stride: u32,
    pixel_stride: u32,
) -> Result<Option<PairingTarget>> {
    if !(1..=4096).contains(&width) || !(1..=4096).contains(&height) || pixel_stride == 0 {
        return Err(MobileError::InvalidFrame);
    }
    let span = u64::from(width - 1) * u64::from(pixel_stride) + 1;
    if span > u64::from(row_stride)
        || u64::from(height - 1) * u64::from(row_stride) + span > luma.len() as u64
    {
        return Err(MobileError::InvalidFrame);
    }
    let cols = width as usize;
    let stride = row_stride as usize;
    if stride != cols || pixel_stride != 1 {
        for y in 0..height as usize {
            let start = y * stride;
            if pixel_stride == 1 {
                luma.copy_within(start..start + cols, y * cols);
            } else {
                for x in 0..cols {
                    luma[y * cols + x] = luma[start + x * pixel_stride as usize];
                }
            }
        }
    }
    luma.truncate(cols * height as usize);
    let source = Luma8Source::new(luma, width, height).map_err(|_| MobileError::InvalidFrame)?;
    let mut image = BinaryBitmap::new(HybridBinarizer::new(source));
    let Ok(result) = QRCodeReader::new().decode(&mut image) else {
        return Ok(None);
    };
    parse_pairing_uri(result.getText().to_owned()).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use qrcode::{Color, QrCode};

    #[test]
    fn camerax_padding_and_strides_preserve_the_pairing_credential() -> Result<()> {
        let qr = QrCode::new(
            "canicode://pair?url=http%3A%2F%2F%5Bfd42%3A%3A1%5D%3A3773%2Fpair&token=a%2Bb%26c",
        )
        .unwrap();
        let size = (qr.width() + 8) * 4;
        for (step, padding) in [(1, 0), (1, 16), (2, 7)] {
            let stride = size * step + padding;
            let mut plane = vec![255; (size - 1) * stride + (size - 1) * step + 1];
            for y in 16..size - 16 {
                for x in 16..size - 16 {
                    if qr[(x / 4 - 4, y / 4 - 4)] == Color::Dark {
                        plane[y * stride + x * step] = 0;
                    }
                }
            }
            let target =
                decode_pairing_qr(plane, size as u32, size as u32, stride as u32, step as u32)?
                    .unwrap();
            assert_eq!(target.origin, "http://[fd42::1]:3773");
            assert_eq!(target.token, "a+b&c");
        }
        Ok(())
    }

    #[test]
    fn no_code_is_distinct_from_a_bad_plane() {
        assert!(
            decode_pairing_qr(vec![255; 4096], 64, 64, 64, 1)
                .unwrap()
                .is_none()
        );
        for (w, h, stride, step) in [
            (0, 1, 1, 1),
            (3, 2, 4, 1),
            (4, 1, 4, 2),
            (1, 1, 1, 0),
            (2, 2, u32::MAX, u32::MAX),
        ] {
            assert!(matches!(
                decode_pairing_qr(vec![0; 6], w, h, stride, step),
                Err(MobileError::InvalidFrame)
            ));
        }
    }
}
