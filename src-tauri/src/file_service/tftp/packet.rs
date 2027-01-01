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
        decode_transfer_packet, encode_netascii, negotiate, parse_request, Opcode, TransferPacket,
        TFTP_MAX_BLOCK_SIZE,
    };

    #[test]
    fn filename_only_tolerates_trailing_line_endings() {
        for ending in ["", "\r", "\n", "\r\n"] {
            let packet = format!("\0\x01 CS6200-28X-Pro.img {ending}\0octet\0");
            assert_eq!(
                parse_request(packet.as_bytes()).unwrap().filename,
                " CS6200-28X-Pro.img "
            );
        }
        for name in ["\r\n", "a\rb", "a\nb", "a\t", "\x08b", "a\x7f", "é"] {
            let packet = format!("\0\x02{name}\0octet\0");
            assert!(matches!(
                parse_request(packet.as_bytes()),
                Err(super::TransferError::Send(4, _))
            ));
        }
    }

    #[test]
    fn parses_rfc1350_wrq_and_rfc2349_options() {
        let request = parse_request(b"\x00\x02aa\0octet\0tsize\0\x30\0timeout\0\x33\0").unwrap();
        assert_eq!(request.opcode, Opcode::Write);
        assert_eq!(request.filename, "aa");
        assert_eq!(request.options[0], ("tsize".to_string(), "0".to_string()));
        assert_eq!(request.options[1], ("timeout".to_string(), "3".to_string()));
    }

    #[test]
    fn write_options_clamp_block_size_and_echo_client_size_and_window() {
        let request =
            parse_request(b"\x00\x02a\0octet\0blksize\x0065464\0tsize\x0042\0windowsize\x008\0")
                .unwrap();
        let options = negotiate(&request, 0, false);
        assert_eq!(options.block_size, TFTP_MAX_BLOCK_SIZE);
        assert_eq!(options.window_size, 8);
        assert!(options.oack.contains(&("tsize".into(), "42".into())));
        assert_eq!(super::oack_packet(&options.oack)[..2], [0, 6]);
    }

    #[test]
    fn packet_codec_validates_rfc_packet_headers() {
        let packet = [0, 3, 0, 7, b'a', b'b', b'c'];
        match decode_transfer_packet(&packet).unwrap() {
            TransferPacket::Data { block, payload } => {
                assert_eq!(block, 7);
                assert_eq!(payload, b"abc");
            }
            _ => panic!("expected DATA packet"),
        }
        match decode_transfer_packet(&[0, 4, 0, 7]).unwrap() {
            TransferPacket::Ack(block) => assert_eq!(block, 7),
            _ => panic!("expected ACK packet"),
        }
        // 忽略 ACK 尾部的多余字节（boot-ROM 填充）。
        assert!(matches!(
            decode_transfer_packet(&[0, 4, 0, 7, 1]).unwrap(),
            TransferPacket::Ack(7)
        ));
        assert!(matches!(
            decode_transfer_packet(&[0, 4, 0, 7, 0, 0]).unwrap(),
            TransferPacket::Ack(7)
        ));
        assert!(decode_transfer_packet(&[0, 3, 0]).is_err());
    }

    #[test]
    fn decodes_error_packets_and_rejects_malformed_ones() {
        match decode_transfer_packet(&[0, 5, 0, 1, b'x', 0]).unwrap() {
            TransferPacket::Error { code, message } => {
                assert_eq!(code, 1);
                assert_eq!(message, "x");
            }
            _ => panic!("expected ERROR packet"),
        }
        assert!(decode_transfer_packet(&[0, 5, 0, 1]).is_err()); // 缺少结束 NUL
        assert!(decode_transfer_packet(&[0, 5, 0, 1, b'x']).is_err()); // 缺少结束 NUL
    }

    /// 构造 RRQ 字节序列 `00 01 <字段...>`，每个字段以 NUL 结尾。
    fn rrq(fields: &[&[u8]]) -> Vec<u8> {
        let mut packet = vec![0, 1];
        for field in fields {
            packet.extend_from_slice(field);
            packet.push(0);
        }
        packet
    }

    #[test]
    fn tolerates_uboot_mcast_empty_option_value() {
        // 回归测试：开启 CONFIG_MCAST_TFTP 的 U-Boot（如 Marvell 交换机 egiga 驱动的
        // boot ROM）会附加空值的 `multicast` 选项（`multicast\0\0`）。拒绝空值会回
        // ERROR 4（报文格式错误），这正是这些设备对严格服务端失败、而 tftpd32 正常的原因。
        let request = parse_request(&rrq(&[
            b"nos.img",
            b"octet",
            b"timeout",
            b"5",
            b"blksize",
            b"1468",
            b"multicast",
            b"",
        ]))
        .unwrap();
        assert_eq!(request.filename, "nos.img");
        assert_eq!(request.options.len(), 3);
        let negotiated = negotiate(&request, 14601478, true);
        assert_eq!(negotiated.block_size, TFTP_MAX_BLOCK_SIZE);
        assert!(negotiated
            .oack
            .iter()
            .any(|option| option == &("timeout".into(), "5".into())));
        // 空值选项不会被确认。
        assert!(!negotiated.oack.iter().any(|(key, _)| key == "multicast"));
    }

    #[test]
    fn tolerates_padded_and_unterminated_requests() {
        // 填充 NUL 到固定缓冲区长度。
        let mut padded = rrq(&[b"nos.img", b"octet", b"blksize", b"1468"]);
        padded.extend_from_slice(&[0; 200]);
        let request = parse_request(&padded).unwrap();
        assert_eq!(request.filename, "nos.img");
        assert_eq!(request.options.len(), 1);

        // 缺少末尾 NUL 也能正常解析。
        let mut unterminated = rrq(&[b"nos.img", b"octet", b"blksize", b"1468"]);
        unterminated.pop();
        assert_eq!(parse_request(&unterminated).unwrap().options.len(), 1);

        // 最后一个字段后的垃圾字节会被忽略。
        let mut junk = rrq(&[b"nos.img", b"octet"]);
        junk.extend_from_slice(&[0xff, 0xfe, 0xfd]);
        assert_eq!(parse_request(&junk).unwrap().filename, "nos.img");

        // 重复选项保留首个值。
        let request = parse_request(&rrq(&[
            b"nos.img", b"octet", b"blksize", b"1024", b"blksize", b"512",
        ]))
        .unwrap();
        assert_eq!(
            request.options,
            [("blksize".to_string(), "1024".to_string())]
        );
    }

    #[test]
    fn invalid_option_values_fall_back_to_defaults_instead_of_failing() {
        let request = parse_request(&rrq(&[
            b"nos.img",
            b"octet",
            b"blksize",
            b"7", // 低于 RFC 2348 最小值 8
            b"timeout",
            b"0", // 低于 RFC 2349 最小值 1
            b"windowsize",
            b"99999999", // 高于 RFC 7440 最大值 65535
            b"tsize",
            b"not-a-size", // 无法解析
        ]))
        .unwrap();
        let negotiated = negotiate(&request, 0, false);
        assert_eq!(negotiated.block_size, super::TFTP_DEFAULT_BLOCK_SIZE);
        assert_eq!(negotiated.window_size, 1);
        assert!(negotiated.oack.is_empty());
    }

    #[test]
    fn rrq_tsize_is_answered_even_when_the_value_is_not_zero() {
        // RFC 2349 严格规定 RRQ 的 tsize 必须为 0，但真实客户端常发非零值；直接回实际大小而不报错。
        let request = parse_request(&rrq(&[b"nos.img", b"octet", b"tsize", b"99"])).unwrap();
        let negotiated = negotiate(&request, 1234, true);
        assert!(negotiated
            .oack
            .iter()
            .any(|option| option == &("tsize".into(), "1234".into())));
    }

    #[test]
    fn still_rejects_unservable_requests() {
        assert!(parse_request(&[0, 1]).is_err()); // 长度不足以容纳文件名和模式
        assert!(parse_request(&[0, 1, 0, 0]).is_err()); // 文件名为空
        assert!(parse_request(&rrq(&[b"nos.img"])).is_err()); // 缺少传输模式
        assert!(parse_request(&rrq(&[b"nos.img", b"mail"])).is_err()); // 已过时的 mail 模式
        assert!(parse_request(&[0, 9, b'a', 0, b'o', b'c', b't', b'e', b't', 0]).is_err());
        // 文件名包含 0xff，不属于允许的可打印 ASCII 范围。
        assert!(parse_request(&[0, 1, 0xff, 0, b'o', b'c', b't', b'e', b't', 0]).is_err());
    }

    #[test]
    fn preserves_netascii_conversion() {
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
