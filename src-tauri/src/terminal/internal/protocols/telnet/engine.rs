use flate2::{Decompress, FlushDecompress, Status};
use memchr::memchr;

pub(super) const IAC: u8 = 255;
pub(super) const SB: u8 = 250;
pub(super) const SE: u8 = 240;

pub(super) const WILL: u8 = 251;
pub(super) const WONT: u8 = 252;
pub(super) const DO: u8 = 253;
pub(super) const DONT: u8 = 254;

pub(super) const BINARY: u8 = 0;
pub(super) const ECHO: u8 = 1;
pub(super) const SGA: u8 = 3;
pub(super) const TTYPE: u8 = 24;
pub(super) const NAWS: u8 = 31;
pub(super) const NEW_ENVIRON: u8 = 39;
pub(super) const ENVIRON: u8 = 36;
pub(super) const STATUS: u8 = 5;
/// RFC 1184 LINEMODE 选项及其子命令。
pub(super) const LINEMODE: u8 = 34;
pub(super) const LINEMODE_MODE: u8 = 1;
/// RFC 1184 MODE 标志位。
pub(super) const MODE_EDIT: u8 = 1;
pub(super) const MODE_TRAPSIG: u8 = 2;
pub(super) const MODE_ACK: u8 = 4;
pub(super) const MODE_SOFT_TAB: u8 = 8;
pub(super) const MODE_LIT_ECHO: u8 = 16;
/// RFC 859 子协商命令字节；集中在此处定义，避免 `status_payload` 与会话层取值漂移。
pub(super) const STATUS_IS: u8 = 0;
pub(super) const COMPRESS2: u8 = 86;
const MCCP: u8 = 85;

const MAX_SUBNEGOTIATION_SIZE: usize = 16 * 1024;
const MAX_COMPRESSED_INPUT_SIZE: usize = 64 * 1024;

#[derive(Debug, Eq, PartialEq)]
pub(super) enum EngineEvent {
    Data(Vec<u8>),
    Send(Vec<u8>),
    Iac(u8),
    Negotiation { command: u8, option: u8 },
    Subnegotiation { option: u8, data: Vec<u8> },
    // 对端输入绝不产生致命事件：无法解码的内容降级为警告（MCCP2 回退为明文透传），
    // 避免不规范的服务器导致会话中断。
    Warning(String),
}

#[derive(Clone, Copy, Default)]
struct OptionState {
    us: QState,
    him: QState,
}

#[derive(Clone, Copy, Default, Eq, PartialEq)]
enum QState {
    #[default]
    No,
    Yes,
    WantNo,
    WantYes,
    WantNoOpposite,
    WantYesOpposite,
}

#[derive(Clone, Copy)]
enum ParseState {
    Data,
    Iac,
    Will,
    Wont,
    Do,
    Dont,
    Subnegotiation,
    SubnegotiationData,
    SubnegotiationIac,
    SubnegotiationDiscard,
    SubnegotiationDiscardIac,
    MccpV1Marker,
    MccpV1MarkerIac,
}

pub(super) struct TelnetEngine {
    state: ParseState,
    after_nvt_cr: bool,
    subnegotiation_option: u8,
    subnegotiation: Vec<u8>,
    options: [OptionState; 256],
    decompressor: Option<Decompress>,
    compressed_input: Vec<u8>,
}

impl TelnetEngine {
    pub(super) fn new() -> Self {
        Self {
            state: ParseState::Data,
            after_nvt_cr: false,
            subnegotiation_option: 0,
            subnegotiation: Vec::with_capacity(512),
            options: [OptionState::default(); 256],
            decompressor: None,
            compressed_input: Vec::with_capacity(1024),
        }
    }

    pub(super) fn receive(&mut self, data: &[u8]) -> Vec<EngineEvent> {
        let mut events = Vec::new();
        let mut pending_data = Vec::new();
        self.receive_uncompressed(data, &mut events, &mut pending_data, true);
        flush_data(&mut events, &mut pending_data);
        events
    }

    fn append_application_data(&mut self, bytes: &[u8], output: &mut Vec<u8>) {
        if self.options[BINARY as usize].him == QState::Yes {
            self.after_nvt_cr = false;
            output.extend_from_slice(bytes);
            return;
        }
        // RFC 854：立即输出 CR，仅丢弃其 NUL 填充。该字节对可能跨 TCP 读取并被 Telnet 命令隔开。
        let mut start = 0;
        for index in memchr::memchr_iter(0, bytes) {
            let padded = if index == 0 {
                self.after_nvt_cr
            } else {
                bytes[index - 1] == b'\r'
            };
            if padded {
                output.extend_from_slice(&bytes[start..index]);
                start = index + 1;
            }
        }
        output.extend_from_slice(&bytes[start..]);
        if let Some(last) = bytes.last() {
            self.after_nvt_cr = *last == b'\r';
        }
    }

    fn receive_uncompressed(
        &mut self,
        data: &[u8],
        events: &mut Vec<EngineEvent>,
        pending_data: &mut Vec<u8>,
        allow_compression: bool,
    ) {
        let mut index = 0;

        while index < data.len() {
            if allow_compression && self.decompressor.is_some() {
                flush_data(events, pending_data);
                self.receive_compressed(&data[index..], events, pending_data);
                return;
            }

            let byte = data[index];
            let mut consume = true;

            match self.state {
                ParseState::Data => {
                    // 批量路径：Data 状态只响应 IAC，将下一个 IAC 之前的整段一次性拷贝，而非逐字节压入。
                    match memchr(IAC, &data[index..]) {
                        Some(offset) => {
                            self.append_application_data(
                                &data[index..index + offset],
                                pending_data,
                            );
                            if data.get(index + offset + 1) != Some(&IAC) {
                                flush_data(events, pending_data);
                            }
                            self.state = ParseState::Iac;
                            index += offset;
                        }
                        None => {
                            self.append_application_data(&data[index..], pending_data);
                            index = data.len();
                        }
                    }
                }
                ParseState::Iac if byte == IAC => {
                    pending_data.push(IAC);
                    self.after_nvt_cr = false;
                    self.state = ParseState::Data;
                }
                ParseState::Iac => match byte {
                    SB => self.state = ParseState::Subnegotiation,
                    WILL => self.state = ParseState::Will,
                    WONT => self.state = ParseState::Wont,
                    DO => self.state = ParseState::Do,
                    DONT => self.state = ParseState::Dont,
                    command => {
                        events.push(EngineEvent::Iac(command));
                        self.state = ParseState::Data;
                    }
                },
                ParseState::Will => {
                    self.negotiate_received(WILL, byte, events);
                    self.state = ParseState::Data;
                }
                ParseState::Wont => {
                    self.negotiate_received(WONT, byte, events);
                    self.state = ParseState::Data;
                }
                ParseState::Do => {
                    self.negotiate_received(DO, byte, events);
                    self.state = ParseState::Data;
                }
                ParseState::Dont => {
                    self.negotiate_received(DONT, byte, events);
                    self.state = ParseState::Data;
                }
                ParseState::Subnegotiation => {
                    self.subnegotiation_option = byte;
                    self.subnegotiation.clear();
                    self.state = ParseState::SubnegotiationData;
                }
                ParseState::SubnegotiationData => {
                    if self.subnegotiation_option == MCCP && byte == WILL {
                        // MCCP v1 使用不规范的 IAC SB 85 WILL SE 标记。
                        self.state = ParseState::MccpV1Marker;
                    } else if byte == IAC {
                        self.state = ParseState::SubnegotiationIac;
                    } else if !self.push_subnegotiation(byte, events) {
                        self.state = ParseState::SubnegotiationDiscard;
                    }
                }
                ParseState::SubnegotiationIac => match byte {
                    SE => {
                        self.emit_subnegotiation(events);
                        self.state = ParseState::Data;
                    }
                    IAC => {
                        if self.push_subnegotiation(IAC, events) {
                            self.state = ParseState::SubnegotiationData;
                        } else {
                            self.state = ParseState::SubnegotiationDiscard;
                        }
                    }
                    command => {
                        self.warning(
                            events,
                            format!("unexpected byte after IAC inside SB: {command}"),
                        );
                        self.emit_subnegotiation(events);
                        self.state = ParseState::Iac;
                        consume = false;
                    }
                },
                ParseState::SubnegotiationDiscard => {
                    if byte == IAC {
                        self.state = ParseState::SubnegotiationDiscardIac;
                    }
                }
                ParseState::SubnegotiationDiscardIac => match byte {
                    SE => self.state = ParseState::Data,
                    IAC => self.state = ParseState::SubnegotiationDiscard,
                    command => {
                        self.warning(
                            events,
                            format!("unexpected byte after IAC in discarded SB: {command}"),
                        );
                        self.state = ParseState::Iac;
                        consume = false;
                    }
                },
                ParseState::MccpV1Marker => match byte {
                    SE => self.state = ParseState::Data,
                    IAC => self.state = ParseState::MccpV1MarkerIac,
                    _ => self.state = ParseState::SubnegotiationDiscard,
                },
                ParseState::MccpV1MarkerIac => match byte {
                    SE => self.state = ParseState::Data,
                    IAC => self.state = ParseState::MccpV1Marker,
                    command => {
                        self.warning(events, format!("invalid MCCP v1 marker suffix: {command}"));
                        self.state = ParseState::Iac;
                        consume = false;
                    }
                },
            }

            if consume {
                index += 1;
            }
        }
    }

    fn receive_compressed(
        &mut self,
        data: &[u8],
        events: &mut Vec<EngineEvent>,
        pending_data: &mut Vec<u8>,
    ) {
        if self.compressed_input.len() + data.len() > MAX_COMPRESSED_INPUT_SIZE {
            // 上限本身是防内存 DoS 保护；触发后的处理改为降级为明文而非终止会话。
            // 当前批次按普通 telnet 重新处理，不丢弃已接收字节。
            self.warning(
                events,
                "MCCP2 compressed input buffer limit reached; decompression disabled".to_string(),
            );
            self.compressed_input.clear();
            self.decompressor = None;
            self.receive_uncompressed(data, events, pending_data, true);
            return;
        }
        self.compressed_input.extend_from_slice(data);
        let mut output = [0_u8; 8192];

        // 即使 zlib 已消费完整个 TCP 分片，输出缓冲满时仍可能有已解码数据待产出。
        loop {
            let Some(decoder) = self.decompressor.as_mut() else {
                let remaining = std::mem::take(&mut self.compressed_input);
                self.receive_uncompressed(&remaining, events, pending_data, true);
                return;
            };
            let input_before = decoder.total_in();
            let output_before = decoder.total_out();
            let result =
                decoder.decompress(&self.compressed_input, &mut output, FlushDecompress::None);
            let consumed = (decoder.total_in() - input_before) as usize;
            let produced = (decoder.total_out() - output_before) as usize;

            let status = match result {
                Err(error) => {
                    // 损坏的 zlib 流（或对端误开启压缩）不应终止会话：告警、丢弃
                    // 解压器，并把全部缓冲字节（含失败调用声称已消费的部分）按普通
                    // telnet 重新解析。
                    self.warning(
                        events,
                        format!("MCCP2 decompression failed: {error}; decompression disabled"),
                    );
                    self.decompressor = None;
                    let remaining = std::mem::take(&mut self.compressed_input);
                    self.receive_uncompressed(&remaining, events, pending_data, true);
                    return;
                }
                Ok(status) => status,
            };

            if consumed > 0 {
                self.compressed_input.drain(..consumed);
            }
            if produced > 0 {
                self.receive_uncompressed(&output[..produced], events, pending_data, false);
            }

            match status {
                Status::StreamEnd => {
                    self.decompressor = None;
                    if !self.compressed_input.is_empty() {
                        let remaining = std::mem::take(&mut self.compressed_input);
                        self.receive_uncompressed(&remaining, events, pending_data, true);
                    }
                    return;
                }
                Status::Ok | Status::BufError => {
                    if (consumed == 0 && produced == 0)
                        || (self.compressed_input.is_empty() && produced < output.len())
                    {
                        // 压缩帧可能结束在任意两次 TCP 读取之间，保留未消费前缀等待下次读取。
                        return;
                    }
                }
            }
        }
    }

    pub(super) fn negotiate(&mut self, command: u8, option: u8) -> Vec<EngineEvent> {
        let mut events = Vec::new();
        match command {
            WILL => match self.options[option as usize].us {
                QState::No => {
                    self.options[option as usize].us = QState::WantYes;
                    self.send_negotiate(WILL, option, &mut events);
                }
                QState::WantNo => {
                    self.options[option as usize].us = QState::WantNoOpposite;
                }
                QState::WantYesOpposite => {
                    self.options[option as usize].us = QState::WantYes;
                }
                QState::Yes | QState::WantYes | QState::WantNoOpposite => {}
            },
            WONT => match self.options[option as usize].us {
                QState::Yes => {
                    self.options[option as usize].us = QState::WantNo;
                    self.send_negotiate(WONT, option, &mut events);
                }
                QState::WantYes => {
                    self.options[option as usize].us = QState::WantYesOpposite;
                }
                QState::WantYesOpposite => {
                    self.options[option as usize].us = QState::WantNo;
                    self.send_negotiate(WONT, option, &mut events);
                }
                QState::No | QState::WantNo | QState::WantNoOpposite => {}
            },
            DO => match self.options[option as usize].him {
                QState::No => {
                    self.options[option as usize].him = QState::WantYes;
                    self.send_negotiate(DO, option, &mut events);
                }
                QState::WantNo => {
                    self.options[option as usize].him = QState::WantNoOpposite;
                }
                QState::WantYesOpposite => {
                    self.options[option as usize].him = QState::WantYes;
                }
                QState::Yes | QState::WantYes | QState::WantNoOpposite => {}
            },
            DONT => match self.options[option as usize].him {
                QState::Yes => {
                    self.options[option as usize].him = QState::WantNo;
                    self.send_negotiate(DONT, option, &mut events);
                }
                QState::WantYes => {
                    self.options[option as usize].him = QState::WantYesOpposite;
                }
                QState::WantYesOpposite => {
                    self.options[option as usize].him = QState::WantNo;
                    self.send_negotiate(DONT, option, &mut events);
                }
                QState::No | QState::WantNo | QState::WantNoOpposite => {}
            },
            _ => {}
        }
        events
    }

    pub(super) fn encode_input(&self, data: bytes::Bytes) -> bytes::Bytes {
        // 普通按键直接保留原始 Bytes 及其输入额度，无需分配协议事件。
        let escape = if self.local_enabled(BINARY) {
            memchr(IAC, &data)
        } else {
            memchr::memchr3(IAC, b'\r', b'\n', &data)
        };
        if escape.is_none() {
            return data;
        }
        self.escape_input(&data).into()
    }

    fn escape_input(&self, data: &[u8]) -> Vec<u8> {
        let binary = self.local_enabled(BINARY);
        let mut encoded = Vec::with_capacity(data.len());
        let mut bytes = data.iter().copied().peekable();
        while let Some(byte) = bytes.next() {
            match byte {
                IAC => encoded.extend_from_slice(&[IAC, IAC]),
                b'\r' if !binary => {
                    encoded.push(b'\r');
                    match bytes.peek() {
                        Some(0 | b'\n') => encoded.push(bytes.next().unwrap()),
                        _ => encoded.push(b'\n'),
                    }
                }
                b'\n' if !binary => encoded.extend_from_slice(b"\r\n"),
                _ => encoded.push(byte),
            }
        }
        encoded
    }

    pub(super) fn subnegotiation(&mut self, option: u8, data: &[u8]) -> Vec<EngineEvent> {
        let mut frame =
            Vec::with_capacity(data.len() + 5 + data.iter().filter(|&&b| b == IAC).count());
        frame.extend_from_slice(&[IAC, SB, option]);
        append_escaped_data(&mut frame, data);
        frame.extend_from_slice(&[IAC, SE]);
        vec![EngineEvent::Send(frame)]
    }

    pub(super) fn local_enabled(&self, option: u8) -> bool {
        self.options[option as usize].us == QState::Yes
    }

    pub(super) fn status_payload(&self) -> Vec<u8> {
        let mut payload = Vec::with_capacity(32);
        payload.push(STATUS_IS);
        for (option, state) in self.options.iter().enumerate() {
            let option = option as u8;
            if state.us != QState::No {
                payload.extend_from_slice(&[
                    if state.us == QState::Yes { WILL } else { WONT },
                    option,
                ]);
            }
            if state.him != QState::No {
                payload
                    .extend_from_slice(&[if state.him == QState::Yes { DO } else { DONT }, option]);
            }
        }
        payload
    }

    fn negotiate_received(&mut self, command: u8, option: u8, events: &mut Vec<EngineEvent>) {
        let state = self.options[option as usize];
        match command {
            WILL => match state.him {
                QState::No => {
                    if supports_remote(option) {
                        self.options[option as usize].him = QState::Yes;
                        self.send_negotiate(DO, option, events);
                        events.push(EngineEvent::Negotiation {
                            command: WILL,
                            option,
                        });
                    } else {
                        self.send_negotiate(DONT, option, events);
                    }
                }
                QState::WantNo => {
                    self.options[option as usize].him = QState::No;
                    events.push(EngineEvent::Negotiation {
                        command: WONT,
                        option,
                    });
                    self.warning(events, "DONT answered by WILL".to_string());
                }
                QState::WantNoOpposite => {
                    self.options[option as usize].him = QState::Yes;
                    self.warning(events, "DONT answered by WILL".to_string());
                }
                QState::WantYes => {
                    self.options[option as usize].him = QState::Yes;
                    events.push(EngineEvent::Negotiation {
                        command: WILL,
                        option,
                    });
                }
                QState::WantYesOpposite => {
                    self.options[option as usize].him = QState::WantNo;
                    self.send_negotiate(DONT, option, events);
                    events.push(EngineEvent::Negotiation {
                        command: WILL,
                        option,
                    });
                }
                QState::Yes => {}
            },
            WONT => match state.him {
                QState::Yes => {
                    self.options[option as usize].him = QState::No;
                    self.send_negotiate(DONT, option, events);
                    events.push(EngineEvent::Negotiation {
                        command: WONT,
                        option,
                    });
                }
                QState::WantNo => {
                    self.options[option as usize].him = QState::No;
                    events.push(EngineEvent::Negotiation {
                        command: WONT,
                        option,
                    });
                }
                QState::WantNoOpposite => {
                    self.options[option as usize].him = QState::WantYes;
                    self.send_negotiate(DO, option, events);
                    events.push(EngineEvent::Negotiation {
                        command: WONT,
                        option,
                    });
                }
                QState::WantYes | QState::WantYesOpposite => {
                    self.options[option as usize].him = QState::No;
                }
                QState::No => {}
            },
            DO => match state.us {
                QState::No => {
                    if supports_local(option) {
                        self.options[option as usize].us = QState::Yes;
                        self.send_negotiate(WILL, option, events);
                        events.push(EngineEvent::Negotiation {
                            command: DO,
                            option,
                        });
                    } else {
                        self.send_negotiate(WONT, option, events);
                    }
                }
                QState::WantNo => {
                    self.options[option as usize].us = QState::No;
                    events.push(EngineEvent::Negotiation {
                        command: DONT,
                        option,
                    });
                    self.warning(events, "WONT answered by DO".to_string());
                }
                QState::WantNoOpposite => {
                    self.options[option as usize].us = QState::Yes;
                    self.warning(events, "WONT answered by DO".to_string());
                }
                QState::WantYes => {
                    self.options[option as usize].us = QState::Yes;
                    events.push(EngineEvent::Negotiation {
                        command: DO,
                        option,
                    });
                }
                QState::WantYesOpposite => {
                    self.options[option as usize].us = QState::WantNo;
                    self.send_negotiate(WONT, option, events);
                    events.push(EngineEvent::Negotiation {
                        command: DO,
                        option,
                    });
                }
                QState::Yes => {}
            },
            DONT => match state.us {
                QState::Yes => {
                    self.options[option as usize].us = QState::No;
                    self.send_negotiate(WONT, option, events);
                    events.push(EngineEvent::Negotiation {
                        command: DONT,
                        option,
                    });
                }
                QState::WantNo => {
                    self.options[option as usize].us = QState::No;
                    events.push(EngineEvent::Negotiation {
                        command: DONT,
                        option,
                    });
                }
                QState::WantNoOpposite => {
                    self.options[option as usize].us = QState::WantYes;
                    self.send_negotiate(WILL, option, events);
                    events.push(EngineEvent::Negotiation {
                        command: DONT,
                        option,
                    });
                }
                QState::WantYes | QState::WantYesOpposite => {
                    self.options[option as usize].us = QState::No;
                }
                QState::No => {}
            },
            _ => {}
        }
    }

    fn send_negotiate(&self, command: u8, option: u8, events: &mut Vec<EngineEvent>) {
        events.push(EngineEvent::Send(vec![IAC, command, option]));
    }

    fn push_subnegotiation(&mut self, byte: u8, events: &mut Vec<EngineEvent>) -> bool {
        if self.subnegotiation.len() >= MAX_SUBNEGOTIATION_SIZE {
            self.warning(
                events,
                "subnegotiation buffer size limit reached".to_string(),
            );
            return false;
        }
        self.subnegotiation.push(byte);
        true
    }

    fn emit_subnegotiation(&mut self, events: &mut Vec<EngineEvent>) {
        // 保留 self.subnegotiation 的底层分配供下一帧复用，避免对端频繁发送小段子协商时反复分配。
        let data = self.subnegotiation.clone();
        self.subnegotiation.clear();
        match self.subnegotiation_option {
            TTYPE => validate_ttype(&data, events),
            ENVIRON | NEW_ENVIRON => validate_environ(self.subnegotiation_option, &data, events),
            _ => {}
        }
        let compression_marker = self.subnegotiation_option == COMPRESS2 && data.is_empty();
        events.push(EngineEvent::Subnegotiation {
            option: self.subnegotiation_option,
            data,
        });
        if compression_marker {
            // MCCP2 在 IAC SB 86 IAC SE 之后承载 zlib 封装的 DEFLATE 流。仅在对方
            // 显式发送 WILL COMPRESS2（Q 状态为 Yes）后才启用：本端启动时会主动
            // 提供 DO COMPRESS2，WantYes 始终处于待命状态，若仅凭标记就解压，任意
            // 五个杂散字节都可能让后续会话静默损坏。
            if self.options[COMPRESS2 as usize].him == QState::Yes {
                self.decompressor = Some(Decompress::new(true));
            } else {
                self.warning(
                    events,
                    "MCCP2 activation marker without prior negotiation".to_string(),
                );
            }
        }
    }

    fn warning(&self, events: &mut Vec<EngineEvent>, message: String) {
        events.push(EngineEvent::Warning(message));
    }
}

fn supports_local(option: u8) -> bool {
    matches!(
        option,
        BINARY | SGA | TTYPE | NAWS | ENVIRON | NEW_ENVIRON | STATUS | LINEMODE
    )
}

fn supports_remote(option: u8) -> bool {
    matches!(option, BINARY | ECHO | SGA | COMPRESS2)
}

fn append_escaped_data(output: &mut Vec<u8>, data: &[u8]) {
    for &byte in data {
        output.push(byte);
        if byte == IAC {
            output.push(IAC);
        }
    }
}

fn flush_data(events: &mut Vec<EngineEvent>, pending_data: &mut Vec<u8>) {
    if !pending_data.is_empty() {
        events.push(EngineEvent::Data(std::mem::take(pending_data)));
    }
}

fn validate_ttype(data: &[u8], events: &mut Vec<EngineEvent>) {
    let Some(&command) = data.first() else {
        events.push(EngineEvent::Warning(
            "incomplete TERMINAL-TYPE request".to_string(),
        ));
        return;
    };
    if !matches!(command, 0 | 1) {
        events.push(EngineEvent::Warning(
            "TERMINAL-TYPE request has invalid type".to_string(),
        ));
    }
}

fn validate_environ(option: u8, data: &[u8], events: &mut Vec<EngineEvent>) {
    let Some(&command) = data.first() else {
        return;
    };
    if !matches!(command, 0..=2) {
        events.push(EngineEvent::Warning(format!(
            "telopt {option} subneg has invalid command"
        )));
        return;
    }
    if data.len() == 1 {
        return;
    }
    if !matches!(data[1], 0 | 3) {
        events.push(EngineEvent::Warning(format!(
            "telopt {option} subneg missing variable type"
        )));
        return;
    }
    if data.last() == Some(&2) {
        events.push(EngineEvent::Warning(format!(
            "telopt {option} subneg ends with ESC"
        )));
    }
}

#[cfg(test)]
mod tests {
    use super::{EngineEvent, TelnetEngine, BINARY, COMPRESS2, DO, IAC, NAWS, SGA, WILL, WONT};

    fn sent(events: &[EngineEvent]) -> Vec<u8> {
        events
            .iter()
            .filter_map(|event| match event {
                EngineEvent::Send(data) => Some(data.as_slice()),
                _ => None,
            })
            .flatten()
            .copied()
            .collect()
    }

    fn data(events: &[EngineEvent]) -> Vec<u8> {
        events
            .iter()
            .filter_map(|event| match event {
                EngineEvent::Data(data) => Some(data.as_slice()),
                _ => None,
            })
            .flatten()
            .copied()
            .collect()
    }

    #[test]
    fn q_method_suppresses_duplicate_acknowledgements() {
        let mut engine = TelnetEngine::new();
        assert_eq!(sent(&engine.negotiate(DO, SGA)), [IAC, DO, SGA]);
        assert!(sent(&engine.receive(&[IAC, WILL, SGA])).is_empty());
        assert!(sent(&engine.receive(&[IAC, WILL, SGA])).is_empty());
    }

    #[test]
    fn input_escaping_preserves_cr_nul_nvt_and_binary_iac() {
        let engine = TelnetEngine::new();
        for (input, expected) in [
            (b"\r".as_slice(), b"\r\n".as_slice()),
            (b"\r\n", b"\r\n"),
            (b"\n", b"\r\n"),
            (b"\r\0", b"\r\0"),
            (b"a\r\nb\r\0c\rd\n\xff", b"a\r\nb\r\0c\r\nd\r\n\xff\xff"),
        ] {
            assert_eq!(engine.escape_input(input), expected);
        }
        let mut binary = TelnetEngine::new();
        binary.negotiate(WILL, BINARY);
        binary.receive(&[IAC, DO, BINARY]);
        assert_eq!(binary.escape_input(b"\r\0"), b"\r\0");
        assert_eq!(binary.escape_input(&[b'\r', IAC]), [b'\r', IAC, IAC]);
    }

    #[test]
    fn receive_unescapes_iac_and_handles_nvt_cr_nul_across_splits() {
        let input = b"a\r\0b\r\n\0c\r\xff\xf1\0d";
        for split in 0..=input.len() {
            let mut engine = TelnetEngine::new();
            engine.receive(&[IAC, DO, BINARY]);
            let mut result = data(&engine.receive(&input[..split]));
            result.extend(data(&engine.receive(&input[split..])));
            assert_eq!(result, b"a\rb\r\n\0c\rd");
        }
        let mut engine = TelnetEngine::new();
        let events = engine.receive(&[IAC; 2048]);
        assert_eq!(events.len(), 1);
        assert_eq!(data(&events), vec![IAC; 1024]);
        assert_eq!(data(&engine.receive(&[IAC, IAC, b'X'])), [IAC, b'X']);
    }

    #[test]
    fn subnegotiation_escapes_and_reassembles_fragmented_iac() {
        let mut engine = TelnetEngine::new();
        assert_eq!(
            sent(&engine.subnegotiation(NAWS, &[1, IAC, 2])),
            [IAC, super::SB, NAWS, 1, IAC, IAC, 2, IAC, super::SE]
        );
        assert!(engine.receive(&[IAC, super::SB, NAWS, 0]).is_empty());
        assert!(engine.receive(&[80, 0, 24, IAC]).is_empty());
        assert!(
            matches!(engine.receive(&[super::SE]).as_slice(), [EngineEvent::Subnegotiation { option: NAWS, data }] if data == &[0, 80, 0, 24])
        );
    }

    #[test]
    fn subnegotiation_warnings_recover_data_stream() {
        let mut malformed = TelnetEngine::new();
        let events = malformed.receive(&[IAC, super::SB, super::TTYPE, 9, IAC, super::SE]);
        assert!(events
            .iter()
            .any(|e| matches!(e, EngineEvent::Warning(m) if m.contains("invalid type"))));

        let mut oversized = TelnetEngine::new();
        let mut input = vec![IAC, super::SB, NAWS];
        input.extend(std::iter::repeat_n(
            b'x',
            super::MAX_SUBNEGOTIATION_SIZE + 1,
        ));
        input.extend([IAC, super::SE]);
        input.extend(b"prompt> ");
        let events = oversized.receive(&input);
        assert!(events
            .iter()
            .any(|e| matches!(e, EngineEvent::Warning(m) if m.contains("size limit"))));
        assert_eq!(data(&events), b"prompt> ");
    }

    #[test]
    fn unnegotiated_and_malformed_mccp_markers_never_leak_or_arm() {
        for (prefix, expect_warning) in [
            (vec![IAC, super::SB, COMPRESS2, IAC, super::SE], true),
            (vec![IAC, super::SB, super::MCCP, WILL, super::SE], false),
        ] {
            let mut input = prefix;
            input.extend(b"ok");
            let mut engine = TelnetEngine::new();
            let events = engine.receive(&input);
            assert_eq!(data(&events), b"ok");
            let warned = events.iter().any(|e| matches!(e, EngineEvent::Warning(_)));
            assert_eq!(warned, expect_warning);
        }
    }

    #[test]
    fn mccp2_decompresses_whole_and_fragmented_streams() {
        use flate2::{write::ZlibEncoder, Compression};
        use std::io::Write;
        for text in [b"compressed prompt> ".as_slice(), b"fragmented"] {
            let mut compressed = ZlibEncoder::new(Vec::new(), Compression::fast());
            compressed.write_all(text).unwrap();
            let mut input = vec![IAC, super::SB, COMPRESS2, IAC, super::SE];
            input.extend_from_slice(&compressed.finish().unwrap());

            let mut whole = TelnetEngine::new();
            whole.receive(&[IAC, WILL, COMPRESS2]);
            assert_eq!(data(&whole.receive(&input)), text);

            let mut fragmented = TelnetEngine::new();
            fragmented.receive(&[IAC, WILL, COMPRESS2]);
            let mut events = Vec::new();
            for byte in input {
                events.extend(fragmented.receive(&[byte]));
            }
            assert_eq!(data(&events), text);
        }
    }

    #[test]
    fn mccp2_invalid_stream_degrades_to_plaintext_instead_of_failing() {
        let mut engine = TelnetEngine::new();
        engine.receive(&[IAC, WILL, COMPRESS2]);
        let mut input = vec![IAC, super::SB, COMPRESS2, IAC, super::SE];
        input.extend([0xde, 0xad, 0xbe, 0xef]);
        let events = engine.receive(&input);
        assert!(events.iter().any(
            |e| matches!(e, EngineEvent::Warning(m) if m.contains("MCCP2 decompression failed"))
        ));
        assert_eq!(data(&events), &[0xde, 0xad, 0xbe, 0xef]);
        assert_eq!(data(&engine.receive(b"still alive")), b"still alive");
    }
    #[test]
    fn crossed_negotiation_requests_follow_rfc1143() {
        let mut engine = TelnetEngine::new();
        assert_eq!(sent(&engine.negotiate(WILL, SGA)), [IAC, WILL, SGA]);
        assert!(sent(&engine.negotiate(WONT, SGA)).is_empty());
        let events = engine.receive(&[IAC, DO, SGA]);
        assert_eq!(sent(&events), [IAC, WONT, SGA]);
        assert!(events.iter().any(|event| {
            matches!(
                event,
                EngineEvent::Negotiation {
                    command: DO,
                    option: SGA
                }
            )
        }));
    }
}
