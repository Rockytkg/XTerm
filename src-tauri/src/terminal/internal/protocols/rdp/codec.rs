//! RDP 回环桥帧协议编解码（自定义二进制，全部小端序）。
//!
//! 每条 WebSocket binary message 恰好承载一条消息，首字节为消息类型。
//! 该布局是前后端共享契约，任何改动必须与前端实现逐字节一致。
//!
//! S→C（后端 → 前端）：
//! - `0x01 Hello {w:u16,h:u16}`：客户端接入即发，携带当前桌面尺寸。
//! - `0x02 Frame {count:u16, [x:u16,y:u16,w:u16,h:u16, RGBA w*h*4]×count}`：脏矩形批量更新。
//! - `0x03 Resize {w:u16,h:u16}`：远端桌面尺寸变化（动态分辨率生效后）。
//! - `0x04 ClipboardText {len:u32, utf8}`：远端剪贴板文本 → 本地。
//! - `0x05 Disconnect {len:u16, utf8 reason}`：会话结束原因。
//! - `0x06 ClipboardStalled {stalled:u8}`：远端剪贴板响应超时或恢复。
//!
//! C→S（前端 → 后端）：
//! - `0x01 PointerMove {x:u16,y:u16}`
//! - `0x02 PointerButton {button:u8(0左1右2中), pressed:u8}`
//! - `0x03 Wheel {delta:i16}`：正=向上，单位为"格"，后端转成 WheelRotations。
//! - `0x04 Key {scancode:u16, pressed:u8, extended:u8}`
//! - `0x05 ResizeRequest {w:u16,h:u16}`
//! - `0x06 ClipboardText {len:u32, utf8}`：本地剪贴板文本 → 远端。

/// 后端发往前端的消息。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ServerMessage {
    Hello { width: u16, height: u16 },
    Resize { width: u16, height: u16 },
    ClipboardText(String),
    Disconnect(String),
    ClipboardStalled(bool),
}

/// 前端发往后端的消息。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ClientMessage {
    PointerMove {
        x: u16,
        y: u16,
    },
    PointerButton {
        button: u8,
        pressed: bool,
    },
    Wheel {
        delta: i16,
    },
    Key {
        scancode: u16,
        pressed: bool,
        extended: bool,
    },
    ResizeRequest {
        width: u16,
        height: u16,
    },
    ClipboardText(String),
}

impl ServerMessage {
    pub(crate) fn encode(&self) -> Vec<u8> {
        match self {
            Self::Hello { width, height } => {
                let mut out = Vec::with_capacity(5);
                out.push(0x01);
                out.extend_from_slice(&width.to_le_bytes());
                out.extend_from_slice(&height.to_le_bytes());
                out
            }
            Self::Resize { width, height } => {
                let mut out = Vec::with_capacity(5);
                out.push(0x03);
                out.extend_from_slice(&width.to_le_bytes());
                out.extend_from_slice(&height.to_le_bytes());
                out
            }
            Self::ClipboardText(text) => {
                let bytes = text.as_bytes();
                let mut out = Vec::with_capacity(5 + bytes.len());
                out.push(0x04);
                out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
                out.extend_from_slice(bytes);
                out
            }
            Self::ClipboardStalled(stalled) => vec![0x06, u8::from(*stalled)],
            Self::Disconnect(reason) => {
                let bytes = &reason.as_bytes()[..reason.floor_char_boundary(usize::from(u16::MAX))];
                // reason 长度用 u16 足够：断连原因是人读的短文本。
                let len = bytes.len() as u16;
                let mut out = Vec::with_capacity(3 + usize::from(len));
                out.push(0x05);
                out.extend_from_slice(&len.to_le_bytes());
                out.extend_from_slice(bytes);
                out
            }
        }
    }
}

pub(crate) fn encode_frame(rects: &[[u16; 4]], data: &[u8], stride: usize) -> Vec<u8> {
    let count = u16::try_from(rects.len()).expect("frame rectangle count");
    let size = rects
        .iter()
        .map(|&[_, _, w, h]| 8 + usize::from(w) * usize::from(h) * 4)
        .sum::<usize>();
    let mut out = Vec::with_capacity(3 + size);
    out.push(0x02);
    out.extend_from_slice(&count.to_le_bytes());
    for &bounds in rects {
        for value in bounds {
            out.extend_from_slice(&value.to_le_bytes());
        }
        let [x, y, width, height] = bounds;
        let row_bytes = usize::from(width) * 4;
        let start = usize::from(y) * stride + usize::from(x) * 4;
        for row in data[start..].chunks(stride).take(usize::from(height)) {
            out.extend_from_slice(&row[..row_bytes]);
        }
    }
    out
}

impl ClientMessage {
    /// 解码一条 WS binary message。长度不符或 UTF-8 非法时返回错误描述，
    /// 调用方记录日志后丢弃该消息（桥协议错误不等于会话失败）。
    pub(crate) fn decode(data: &[u8]) -> Result<Self, String> {
        let Some((&tag, body)) = data.split_first() else {
            return Err("empty bridge message".to_string());
        };
        match tag {
            0x01 => {
                let body = expect_len(body, 4, "PointerMove")?;
                Ok(Self::PointerMove {
                    x: u16::from_le_bytes([body[0], body[1]]),
                    y: u16::from_le_bytes([body[2], body[3]]),
                })
            }
            0x02 => {
                let body = expect_len(body, 2, "PointerButton")?;
                Ok(Self::PointerButton {
                    button: body[0],
                    pressed: body[1] != 0,
                })
            }
            0x03 => {
                let body = expect_len(body, 2, "Wheel")?;
                Ok(Self::Wheel {
                    delta: i16::from_le_bytes([body[0], body[1]]),
                })
            }
            0x04 => {
                let body = expect_len(body, 4, "Key")?;
                Ok(Self::Key {
                    scancode: u16::from_le_bytes([body[0], body[1]]),
                    pressed: body[2] != 0,
                    extended: body[3] != 0,
                })
            }
            0x05 => {
                let body = expect_len(body, 4, "ResizeRequest")?;
                Ok(Self::ResizeRequest {
                    width: u16::from_le_bytes([body[0], body[1]]),
                    height: u16::from_le_bytes([body[2], body[3]]),
                })
            }
            0x06 => {
                if body.len() < 4 {
                    return Err("ClipboardText message too short".to_string());
                }
                let len = u32::from_le_bytes([body[0], body[1], body[2], body[3]]) as usize;
                let payload = body.get(4..4 + len).ok_or_else(|| {
                    "ClipboardText payload shorter than declared length".to_string()
                })?;
                let text = std::str::from_utf8(payload).map_err(|error| {
                    format!("ClipboardText payload is not valid UTF-8: {error}")
                })?;
                Ok(Self::ClipboardText(text.to_string()))
            }
            other => Err(format!("unknown bridge message type 0x{other:02x}")),
        }
    }
}

fn expect_len<'a>(body: &'a [u8], expected: usize, name: &str) -> Result<&'a [u8], String> {
    if body.len() == expected {
        Ok(body)
    } else {
        Err(format!(
            "{name} message expects {expected} bytes, got {}",
            body.len()
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::{encode_frame, ClientMessage, ServerMessage};

    #[test]
    fn disconnect_truncates_to_u16_without_splitting_utf8() {
        let prefix = "a".repeat(65534);
        let encoded = ServerMessage::Disconnect(format!("{prefix}断开")).encode();
        assert_eq!(&encoded[..3], &[5, 254, 255]);
        assert_eq!(&encoded[3..], prefix.as_bytes());

        let bytes = ServerMessage::Disconnect("x".repeat(usize::from(u16::MAX) + 10)).encode();
        assert_eq!(u16::from_le_bytes([bytes[1], bytes[2]]), u16::MAX);
        assert_eq!(bytes.len(), 3 + usize::from(u16::MAX));
    }

    #[test]
    fn server_message_encodings_have_exact_wire_layout() {
        let hello = ServerMessage::Hello {
            width: 1920,
            height: 1080,
        };
        assert_eq!(hello.encode(), [0x01, 0x80, 0x07, 0x38, 0x04]);
        let resize = ServerMessage::Resize {
            width: 800,
            height: 600,
        };
        assert_eq!(resize.encode(), [0x03, 0x20, 0x03, 0x58, 0x02]);
        assert_eq!(ServerMessage::ClipboardStalled(true).encode(), [0x06, 1]);
        assert_eq!(
            ServerMessage::Disconnect("bye".into()).encode(),
            [5, 3, 0, b'b', b'y', b'e']
        );
        let text = ServerMessage::ClipboardText("héllo".into()).encode();
        assert_eq!(
            (text[0], u32::from_le_bytes(text[1..5].try_into().unwrap())),
            (4, 6)
        );
        assert_eq!(&text[5..], "héllo".as_bytes());
    }

    #[test]
    fn frame_layout_is_le_and_tightly_packed() {
        let data: Vec<u8> = (0..36).collect();
        let bytes = encode_frame(&[[1, 1, 1, 2], [0, 0, 1, 1]], &data, 12);
        assert_eq!(
            bytes,
            [
                2, 2, 0, 1, 0, 1, 0, 1, 0, 2, 0, 16, 17, 18, 19, 28, 29, 30, 31, 0, 0, 0, 0, 1, 0,
                1, 0, 0, 1, 2, 3,
            ]
        );
    }

    #[test]
    fn client_messages_decode_known_frames() {
        use ClientMessage as M;
        let key = |scancode| M::Key {
            scancode,
            pressed: true,
            extended: false,
        };
        let cases: &[(&[u8], ClientMessage)] = &[
            (&[0x01, 5, 0, 10, 0], M::PointerMove { x: 5, y: 10 }),
            (
                &[0x02, 1, 1],
                M::PointerButton {
                    button: 1,
                    pressed: true,
                },
            ),
            (&[0x03, 0x78, 0xff], M::Wheel { delta: -136 }),
            (&[0x04, 0x1c, 0, 1, 0], key(0x1c)),
            (
                &[0x05, 0, 4, 0, 3],
                M::ResizeRequest {
                    width: 1024,
                    height: 768,
                },
            ),
            (
                &[0x06, 2, 0, 0, 0, b'o', b'k'],
                M::ClipboardText("ok".into()),
            ),
        ];
        assert!(cases
            .iter()
            .all(|(bytes, expected)| ClientMessage::decode(bytes).unwrap() == *expected));
    }

    #[test]
    fn client_decode_rejects_malformed_messages() {
        assert!(ClientMessage::decode(&[]).is_err());
        assert!(ClientMessage::decode(&[0x01, 0x00]).is_err());
        assert!(ClientMessage::decode(&[0xff]).is_err());
        // 声明长度超过实际负载
        assert!(ClientMessage::decode(&[0x06, 0x10, 0x00, 0x00, 0x00, b'a']).is_err());
        // 负载不是合法 UTF-8
        assert!(ClientMessage::decode(&[0x06, 0x01, 0x00, 0x00, 0x00, 0xff]).is_err());
    }
}
