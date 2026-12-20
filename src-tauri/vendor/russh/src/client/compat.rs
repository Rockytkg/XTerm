// PATCH(xterm): keep legacy display text separate from protocol identifiers.
use ssh_encoding::{Decode, Decoder, Error, Reader};

// OpenSSH sshbuf_get_cstring permits one terminal NUL. Never trim
// embedded NULs or apply this to opaque SSH strings (keys, data, signatures).
fn cstring(r: &mut Decoder<impl Reader>) -> Result<Vec<u8>, Error> {
    let mut bytes = Vec::<u8>::decode(r)?;
    if bytes.last() == Some(&0) {
        bytes.pop();
    }
    Ok(bytes)
}

pub(crate) fn text(r: &mut Decoder<impl Reader>) -> Result<String, Error> {
    let bytes = cstring(r)?;
    Ok(String::from_utf8(bytes).unwrap_or_else(|error| {
        let raw = error.as_bytes();
        encoding_rs::GB18030
            .decode_without_bom_handling_and_without_replacement(raw)
            .unwrap_or_else(|| String::from_utf8_lossy(raw))
            .into_owned()
    }))
}

// An unsupported request must go through the normal failure reply, never match a
// known prefix after lossy conversion. Ignore malformed optional extensions.
pub(crate) fn identifier(r: &mut Decoder<impl Reader>) -> Result<String, Error> {
    let bytes = cstring(r)?;
    Ok(if bytes.iter().all(u8::is_ascii_graphic) {
        String::from_utf8(bytes).map_err(|_| Error::CharacterEncoding)?
    } else {
        String::new()
    })
}

// ssh-encoding 0.4.2 drains one byte per read. Bound scratch space independently
// of the peer-supplied length and leave nested-field validation to Decoder.
pub(crate) fn skip(r: &mut Decoder<impl Reader>) -> Result<(), Error> {
    r.read_prefixed(|r| {
        let mut buf = [0; 256];
        while !r.is_finished() {
            let n = r.remaining_len().min(buf.len());
            r.read(buf.get_mut(..n).ok_or(Error::Length)?)?;
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ssh_encoding::Encode;

    #[test]
    fn text_keeps_boundaries_and_decodes_legacy_prompts() -> Result<(), Error> {
        let mut bytes = Vec::new();
        for item in ["中文".as_bytes(), b"\xd6\xd0\xce\xc4", b"a\xff", b"ok\0"] {
            item.encode(&mut bytes)?;
        }
        bytes.extend_from_slice(b"\0\0\0\x02x");
        let mut r = Decoder::new(bytes.as_slice())?;
        for expected in ["中文", "中文", "a\u{fffd}", "ok"] {
            assert_eq!(text(&mut r)?, expected);
        }
        assert!(text(&mut r).is_err());
        Ok(())
    }

    #[test]
    fn only_one_terminal_nul_is_ignored() -> Result<(), Error> {
        for (input, expected) in [
            ("shell", "shell"),
            ("shell\0", "shell"),
            ("shell\0\0", ""),
            ("shell\0extra", ""),
            ("shell ", ""),
        ] {
            let mut bytes = Vec::new();
            input.encode(&mut bytes)?;
            assert_eq!(identifier(&mut Decoder::new(bytes.as_slice())?)?, expected);
        }
        Ok(())
    }

    #[test]
    fn skip_unknown_fields_without_consuming_the_next_request() -> Result<(), Error> {
        for len in [0, 1, 255, 256, 257, 4096] {
            let mut bytes = Vec::new();
            "keepalive\0suffix".encode(&mut bytes)?;
            vec![0xff_u8; len].encode(&mut bytes)?;
            "exit-status\0".encode(&mut bytes)?;
            let mut r = Decoder::new(bytes.as_slice())?;
            assert!(identifier(&mut r)?.is_empty());
            skip(&mut r)?;
            assert_eq!(identifier(&mut r)?, "exit-status");
            r.ensure_finished()?;
        }
        assert!(skip(&mut Decoder::new(&b"\0\0\0\x02x"[..])?).is_err());
        Ok(())
    }
}
