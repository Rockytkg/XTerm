use super::{
    Reply,
    command::Command,
    error::{ControlChanError, ControlChanErrorKind},
    line_parser,
};

use bytes::BytesMut;
use std::io::Write;
use tokio_util::codec::{Decoder, Encoder};

// The most bytes we buffer while waiting for the '\n' that ends a command line. RFC 959 sets no
// limit (vsftpd uses 4096); without one, a client could make the buffer grow until the idle timeout.
const MAX_LINE_LENGTH: usize = 8192;

// FTPCodec implements tokio's `Decoder` and `Encoder` traits for the control channel, that we'll
// use to decode FTP commands and encode their responses.
pub struct FtpCodec {
    // Stored index of the next index to examine for a '\n' character. This is used to optimize
    // searching. For example, if `decode` was called with `abc`, it would hold `3`, because that
    // is the next index to examine. The next time `decode` is called with `abcde\n`, we will only
    // look at `de\n` before returning.
    next_index: usize,
}

impl FtpCodec {
    pub fn new() -> Self {
        FtpCodec { next_index: 0 }
    }
}

impl Decoder for FtpCodec {
    // A malformed line is an item, not a decoder error: Framed ends the stream after a decoder
    // error, and the control loop would then close the connection.
    type Item = Result<Command, ControlChanError>;
    type Error = ControlChanError;

    // Here we decode the incoming bytes into a meaningful command. We'll split on newlines, and
    // parse the resulting line using `Command::parse()`. This method will be called by tokio.
    fn decode(&mut self, buf: &mut BytesMut) -> Result<Option<Self::Item>, Self::Error> {
        if let Some(newline_offset) = buf[self.next_index..].iter().position(|b| *b == b'\n') {
            let newline_index = newline_offset + self.next_index;
            let line = buf.split_to(newline_index + 1);
            self.next_index = 0;
            Ok(Some(line_parser::parse(line).map_err(ControlChanError::from)))
        } else if buf.len() > MAX_LINE_LENGTH {
            Err(ControlChanErrorKind::CommandLineTooLong.into())
        } else {
            self.next_index = buf.len();
            Ok(None)
        }
    }
}

impl Encoder<Reply> for FtpCodec {
    type Error = ControlChanError;

    // Here we encode the outgoing response
    fn encode(&mut self, reply: Reply, buf: &mut BytesMut) -> Result<(), Self::Error> {
        let mut buffer = vec![];
        match reply {
            Reply::None => {
                return Ok(());
            }
            Reply::CodeAndMsg { code, msg } => {
                writeln!(buffer, "{} {}\r", code as u32, msg)?;
            }
            Reply::MultiLine { code, lines } => {
                if let Some((last, [first, rest @ ..])) = lines.split_last() {
                    let code = code as u32;
                    write!(buffer, "{code}-")?;
                    for line in std::iter::once(first).chain(rest) {
                        if line.as_str().as_bytes().first().is_some_and(u8::is_ascii_digit) {
                            buffer.push(b' ');
                        }
                        write!(buffer, "{line}\r\n")?;
                    }
                    write!(buffer, "{code} {last}\r\n")?;
                } else {
                    let message = lines.first().map_or("", |line| line.as_str());
                    write!(buffer, "{} {message}\r\n", code as u32)?;
                }
            }
        }
        buf.extend(&buffer);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::ReplyCode;
    use super::*;

    #[test]
    fn encode_empty_reply_message_keeps_the_separator() {
        let mut codec = FtpCodec::new();
        let mut buf = BytesMut::new();
        codec.encode(Reply::new(ReplyCode::SystemStatus, ""), &mut buf).unwrap();

        assert_eq!(buf, &b"211 \r\n"[..]);
    }

    #[test]
    fn encode_reply_escapes_line_breaks_in_message_text() {
        let mut codec = FtpCodec::new();
        let mut buf = BytesMut::new();
        let reply = Reply::new(ReplyCode::CommandOkay, "Résumé\r\nsaved");
        codec.encode(reply, &mut buf).unwrap();

        assert_eq!(buf, "200 Résumé\\r\\nsaved\r\n".as_bytes());
    }

    #[test]
    fn encode_multiline_reply_escapes_line_breaks_within_an_item() {
        let mut codec = FtpCodec::new();
        let mut buf = BytesMut::new();
        let reply = Reply::new_multiline(ReplyCode::HelpMessage, ["Usage", "one\rtwo\nthree\r\nfour", "End"]);
        codec.encode(reply, &mut buf).unwrap();

        assert_eq!(buf, &b"214-Usage\r\none\\rtwo\\nthree\\r\\nfour\r\n214 End\r\n"[..]);
    }

    #[test]
    fn encode_multiline_reply_with_blank_line_does_not_panic() {
        let mut codec = FtpCodec::new();
        let mut buf = BytesMut::new();
        let reply = Reply::new_multiline(ReplyCode::HelpMessage, vec!["Usage: foo", "", "Options:"]);

        codec.encode(reply, &mut buf).unwrap();

        assert_eq!(buf, "214-Usage: foo\r\n\r\n214 Options:\r\n".as_bytes());
    }

    #[test]
    fn decode_rejects_a_line_longer_than_the_limit() {
        let mut codec = FtpCodec::new();
        let mut buf = BytesMut::from(&[b'a'; MAX_LINE_LENGTH][..]);
        assert!(codec.decode(&mut buf).unwrap().is_none());

        buf.extend_from_slice(b"a");
        let err = codec.decode(&mut buf).unwrap_err();
        assert!(matches!(err.kind(), ControlChanErrorKind::CommandLineTooLong));
    }
}
