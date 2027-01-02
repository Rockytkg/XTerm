//! 纯 TFTP 报文编解码：请求解析、选项协商（RFC 2347/2348/2349/7440）、
//! 报文编解码与 netascii 转换。不涉及套接字或文件系统访问，便于单元测试。

use std::time::Duration;

use super::error::TransferError;

pub(super) const TFTP_DEFAULT_BLOCK_SIZE: usize = 512;
pub(super) const TFTP_MAX_BLOCK_SIZE: usize = 1468;
pub(super) const TFTP_MAX_WINDOW_SIZE: usize = 64;
/// 接收缓冲区大小：头部 + 最大协商分块 + 选项余量。
/// 同时限制 RRQ/WRQ 报文长度，因此请求无需单独做长度检查。
pub(super) const MAX_PACKET_SIZE: usize = 4 + TFTP_MAX_BLOCK_SIZE + 1024;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(super) enum Opcode {
    Read = 1,
    Write = 2,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum TransferMode {
    Octet,
    Netascii,
}

#[derive(Debug)]
pub(super) struct Request {
    pub(super) opcode: Opcode,
    pub(super) filename: String,
    pub(super) mode: TransferMode,
    pub(super) options: Vec<(String, String)>,
}

#[derive(Debug)]
pub(super) struct Negotiated {
    pub(super) block_size: usize,
    pub(super) window_size: usize,
    pub(super) timeout: Duration,
    pub(super) oack: Vec<(String, String)>,
}

/// 已建立传输过程中收到的报文（非 RRQ/WRQ）。
pub(super) enum TransferPacket<'a> {
    Data { block: u16, payload: &'a [u8] },
    Ack(u16),
    Error { code: u16, message: String },
}

fn be16(packet: &[u8], offset: usize) -> u16 {
    u16::from_be_bytes([packet[offset], packet[offset + 1]])
}

pub(super) fn parse_request(packet: &[u8]) -> Result<Request, TransferError> {
    if packet.len() < 4 {
        return Err(TransferError::illegal("request is too short"));
    }
    let opcode = match be16(packet, 0) {
        1 => Opcode::Read,
        2 => Opcode::Write,
        value => {
            return Err(TransferError::illegal(format!(
                "unsupported opcode {value}"
            )))
        }
    };
    // 刻意宽松解析（Postel 原则）：boot-ROM TFTP 客户端常发出严格 RFC 2347 解析器
    // 会拒绝的请求——开启 CONFIG_MCAST_TFTP 的 U-Boot 会附加空值的 `multicast` 选项
    // （`multicast\0\0`），其它固件会用 NUL 或垃圾字节填充到固定缓冲区长度，或漏掉
    // 末尾 NUL。严格服务端会回 ERROR 4（报文格式错误），而 tftpd32 等宽松实现能正常
    // 兼容。这里解析前导 NUL 分隔字段、允许空选项值、遇空选项名即停止，并静默忽略尾部字节。
    let mut fields = packet[2..].split(|byte| *byte == 0);
    let raw = fields.next().unwrap_or_default();
    log::debug!(
        target: "tftp.protocol",
        "tftp.request.filename opcode={opcode:?} raw={raw:02X?} escaped={}",
        raw.escape_ascii()
    );
    // 部分 CLI 客户端会附带命令终止符；仅去掉末尾换行，保留真实文件名中的空格。
    let filename = std::str::from_utf8(raw)
        .map_err(|_| TransferError::illegal("invalid filename"))?
        .trim_end_matches(['\r', '\n']);
    if filename.is_empty() || !filename.bytes().all(|byte| matches!(byte, b' '..=b'~')) {
        return Err(TransferError::illegal("invalid filename"));
    }
    let mode = fields.next().unwrap_or_default();
    let mode = if mode.eq_ignore_ascii_case(b"octet") {
        TransferMode::Octet
    } else if mode.eq_ignore_ascii_case(b"netascii") {
        TransferMode::Netascii
    } else if mode.eq_ignore_ascii_case(b"mail") {
        return Err(TransferError::illegal(
            "mail transfer mode is obsolete and unsupported",
        ));
    } else {
        return Err(TransferError::illegal("unsupported transfer mode"));
    };
    let mut options: Vec<(String, String)> = Vec::new();
    while let Some(name) = fields.next() {
        if name.is_empty() {
            break; // NUL 填充标志选项列表结束
        }
        let Some(value) = fields.next() else { break }; // 落单的选项名直接忽略
        if !name.iter().all(u8::is_ascii) || !value.iter().all(u8::is_ascii) {
            continue; // 非 ASCII 的垃圾尾部，忽略该选项对
        }
        let key = String::from_utf8_lossy(name).to_ascii_lowercase();
        if options.iter().any(|(existing, _)| existing == &key) {
            continue; // 重复选项以首个值为准
        }
        options.push((key, String::from_utf8_lossy(value).into_owned()));
    }
    Ok(Request {
        opcode,
        filename: filename.to_owned(),
        mode,
        options,
    })
}

/// 为请求的 RFC 2347 选项生成 OACK 应答。协商同样刻意宽松（理由同 `parse_request`）：
/// 选项值为空、无法解析或超出范围时不确认该选项，使传输回退到 RFC 1350 默认值而非直接失败。
/// 按 RFC 2347 §4，未知选项同样忽略（不确认）。
pub(super) fn negotiate(request: &Request, transfer_size: u64, read: bool) -> Negotiated {
    let mut block_size = TFTP_DEFAULT_BLOCK_SIZE;
    let mut timeout_seconds = 3u64;
    let mut window_size = 1usize;
    let mut oack = Vec::new();
    for (key, value) in &request.options {
        match key.as_str() {
            "blksize" => {
                if let Ok(value) = value.parse::<usize>() {
                    if (8..=65464).contains(&value) {
                        // 服务端可确认小于请求值的块大小。
                        block_size = value.min(TFTP_MAX_BLOCK_SIZE);
                        oack.push(("blksize".to_string(), block_size.to_string()));
                    }
                }
            }
            "timeout" => {
                if let Ok(value) = value.parse::<u64>() {
                    if (1..=255).contains(&value) {
                        timeout_seconds = value;
                        oack.push(("timeout".to_string(), timeout_seconds.to_string()));
                    }
                }
            }
            "tsize" => {
                // RFC 2349 报告的是客户端将接收的字节数。RRQ 中客户端请求的值（应为 0）
                // 无关紧要，有些客户端会发空值或乱值，这里统一回实际文件大小。
                if read {
                    oack.push(("tsize".to_string(), transfer_size.to_string()));
                } else if let Ok(value) = value.parse::<u64>() {
                    oack.push(("tsize".to_string(), value.to_string()));
                }
            }
            "windowsize" => {
                if let Ok(value) = value.parse::<usize>() {
                    if (1..=65535).contains(&value) {
                        window_size = value.min(TFTP_MAX_WINDOW_SIZE);
                        oack.push(("windowsize".to_string(), window_size.to_string()));
                    }
                }
            }
            _ => {}
        }
    }
    Negotiated {
        block_size,
        window_size,
        timeout: Duration::from_secs(timeout_seconds),
        oack,
    }
}

/// 客户端在 WRQ 中声明的 tsize（未提供或 0 表示未知）。
pub(super) fn request_tsize(request: &Request) -> u64 {
    request
        .options
        .iter()
        .find(|(key, _)| key == "tsize")
        .and_then(|(_, value)| value.parse().ok())
        .unwrap_or(0)
}

pub(super) fn decode_transfer_packet(packet: &[u8]) -> Result<TransferPacket<'_>, TransferError> {
    if packet.len() < 4 {
        return Err(TransferError::illegal("packet is too short"));
    }
    match be16(packet, 0) {
        3 => Ok(TransferPacket::Data {
            block: be16(packet, 2),
            payload: &packet[4..],
        }),
        // boot-ROM 客户端可能将固定 4 字节 ACK 填充到对齐的 UDP 长度；尾部字节无意义，直接忽略。
        4 => Ok(TransferPacket::Ack(be16(packet, 2))),
        5 => {
            if packet.len() < 5 || !packet.ends_with(&[0]) {
                return Err(TransferError::illegal("malformed ERROR packet"));
            }
            Ok(TransferPacket::Error {
                code: be16(packet, 2),
                message: String::from_utf8_lossy(&packet[4..packet.len() - 1]).into_owned(),
            })
        }
        opcode => Err(TransferError::illegal(format!(
            "unexpected opcode {opcode} during transfer"
        ))),
    }
}

pub(super) fn ack_packet(block: u16) -> [u8; 4] {
    [0, 4, (block >> 8) as u8, block as u8]
}

pub(super) fn oack_packet(options: &[(String, String)]) -> Vec<u8> {
    let mut packet = vec![0, 6];
    for (key, value) in options {
        packet.extend_from_slice(key.as_bytes());
        packet.push(0);
        packet.extend_from_slice(value.as_bytes());
        packet.push(0);
    }
    packet
}

pub(super) fn error_packet(code: u16) -> Vec<u8> {
    // 本地路径和本地化系统错误详情只留在服务端日志，不回发给客户端。
    let message = match code {
        1 => "File not found",
        2 => "Access violation",
        3 => "Disk full",
        4 => "Illegal TFTP operation",
        5 => "Unknown transfer ID",
        _ => "Transfer failed",
    };
    let mut packet = vec![0, 5];
    packet.extend_from_slice(&code.to_be_bytes());
    packet.extend_from_slice(message.as_bytes());
    packet.push(0);
    packet
}

/// 将本地数据编码为 netascii（RFC 764）：LF 转为 CRLF，CR 转为 CR NUL。
pub(super) fn encode_netascii(input: &[u8], output: &mut Vec<u8>) {
    for byte in input {
        match byte {
            b'\n' => output.extend_from_slice(b"\r\n"),
            b'\r' => output.extend_from_slice(b"\r\0"),
            byte => output.push(*byte),
        }
    }
}

/// 将收到的 netascii 数据解码回本地字节表示，追加到 `output`（跨分块复用的缓冲区，
/// 接收路径因此不做逐块内存分配）。`pending_cr` 在两次调用间保存跨 DATA 分块拆开的 CR。
pub(super) fn decode_netascii_into(input: &[u8], pending_cr: &mut bool, output: &mut Vec<u8>) {
    for byte in input {
        if *pending_cr {
            match byte {
                b'\n' => output.push(b'\n'),
                0 => output.push(b'\r'),
                byte => {
                    output.push(b'\r');
                    output.push(*byte);
                }
            }
            *pending_cr = false;
        } else if *byte == b'\r' {
            *pending_cr = true;
        } else {
            output.push(*byte);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        decode_transfer_packet, encode_netascii, negotiate, parse_request, Opcode, TransferError,
        TransferPacket, TFTP_DEFAULT_BLOCK_SIZE, TFTP_MAX_BLOCK_SIZE,
    };

    #[test]
    fn parse_request_tolerates_uboot_quirks_and_rejects_bad_names() {
        for ending in ["", "\r", "\n", "\r\n"] {
            let packet = format!("\0\x01 CS6200-28X-Pro.img {ending}\0octet\0");
            assert_eq!(
                parse_request(packet.as_bytes()).unwrap().filename,
                " CS6200-28X-Pro.img "
            );
        }
        for name in ["\r\n", "a\rb", "a\nb", "a\t", "\x08b", "a\x7f", "é"] {
            assert!(matches!(
                parse_request(format!("\0\x02{name}\0octet\0").as_bytes()),
                Err(TransferError::Send(4, _))
            ));
        }
        for packet in [
            &b"\0\x01"[..],
            b"\0\x01\0\0",
            b"\0\x01nos.img\0",
            b"\0\x01nos.img\0mail\0",
            b"\0\x09a\0octet\0",
            b"\0\x01\xff\0octet\0",
        ] {
            assert!(parse_request(packet).is_err(), "accepted {packet:?}");
        }
        let req = parse_request(b"\x00\x02aa\0octet\0tsize\0\x30\0timeout\0\x33\0").unwrap();
        assert_eq!((req.opcode, req.filename.as_str()), (Opcode::Write, "aa"));
        assert_eq!(req.options.len(), 2);
        assert_eq!(
            parse_request(b"\0\x01nos.img\0octet\0blksize\x001468\0\0\0")
                .unwrap()
                .options
                .len(),
            1
        );
        assert_eq!(
            parse_request(b"\0\x01nos.img\0octet\0blksize\x001468")
                .unwrap()
                .options
                .len(),
            1
        );
        let dup =
            parse_request(b"\0\x01nos.img\0octet\0blksize\x001024\0blksize\x00512\0").unwrap();
        assert_eq!(dup.options, [("blksize".to_string(), "1024".to_string())]);
    }

    #[test]
    fn negotiate_clamps_options_and_handles_vendor_quirks() {
        let large =
            parse_request(b"\x00\x02a\0octet\0blksize\x0065464\0tsize\x0042\0windowsize\x008\0")
                .unwrap();
        let options = negotiate(&large, 0, false);
        assert_eq!(
            (options.block_size, options.window_size),
            (TFTP_MAX_BLOCK_SIZE, 8)
        );
        assert!(options.oack.contains(&("tsize".into(), "42".into())));

        let uboot =
            parse_request(b"\0\x01nos.img\0octet\0timeout\x005\0blksize\x001468\0multicast\0\0")
                .unwrap();
        let negotiated = negotiate(&uboot, 14601478, true);
        assert_eq!(negotiated.block_size, TFTP_MAX_BLOCK_SIZE);
        assert!(negotiated.oack.contains(&("timeout".into(), "5".into())));
        assert!(!negotiated.oack.iter().any(|(key, _)| key == "multicast"));

        let bad = parse_request(
            b"\0\x01nos.img\0octet\0blksize\x007\0timeout\x000\0windowsize\x0099999999\0",
        )
        .unwrap();
        let fallback = negotiate(&bad, 0, false);
        assert_eq!(
            (
                fallback.block_size,
                fallback.window_size,
                fallback.oack.is_empty()
            ),
            (TFTP_DEFAULT_BLOCK_SIZE, 1, true)
        );

        let tsize = parse_request(b"\0\x01nos.img\0octet\0tsize\x0099\0").unwrap();
        assert!(negotiate(&tsize, 1234, true)
            .oack
            .contains(&("tsize".into(), "1234".into())));
    }

    #[test]
    fn transfer_packet_codec_validates_headers_and_netascii() {
        assert!(
            matches!(decode_transfer_packet(&[0, 3, 0, 7, b'a', b'b']).unwrap(), TransferPacket::Data { block: 7, payload } if payload == b"ab")
        );
        for tail in [&[0][..], &[0, 0][..], &[1][..]] {
            let mut pkt = vec![0, 4, 0, 7];
            pkt.extend_from_slice(tail);
            assert!(matches!(
                decode_transfer_packet(&pkt).unwrap(),
                TransferPacket::Ack(7)
            ));
        }
        assert!(decode_transfer_packet(&[0, 3, 0]).is_err());
        assert!(
            matches!(decode_transfer_packet(&[0, 5, 0, 1, b'x', 0]).unwrap(), TransferPacket::Error { code: 1, message } if message == "x")
        );
        assert!(decode_transfer_packet(&[0, 5, 0, 1]).is_err());
        assert!(decode_transfer_packet(&[0, 5, 0, 1, b'x']).is_err());

        let mut encoded = Vec::new();
        encode_netascii(b"a\nb\rc", &mut encoded);
        assert_eq!(encoded, b"a\r\nb\r\0c");
        let mut pending = false;
        let mut decoded = Vec::new();
        super::decode_netascii_into(&encoded[..4], &mut pending, &mut decoded);
        assert_eq!(decoded, b"a\nb");
        decoded.clear();
        super::decode_netascii_into(&encoded[4..], &mut pending, &mut decoded);
        assert_eq!(decoded, b"\rc");
    }
}
