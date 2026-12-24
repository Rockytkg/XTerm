use std::time::{Duration, Instant};

use crate::{
    credentials::credential_secret_by_id,
    state::AppState,
    terminal::internal::core::{
        ConnectionError, ResolvedConnection, STARTUP_AUTH_FOLLOWUP_TIMEOUT_MS,
    },
};

/// Bounded tail of recent session output scanned for login/password prompts.
/// Peers may print banners first or split a prompt across transport reads, so
/// detection cannot rely on individual output chunks.
const PROMPT_SCAN_BUFFER_BYTES: usize = 512;

/// 凭据行的缺省提交终止符（CR）：串口等无 NVT 层的链路直接使用；telnet 工厂
/// 按会话选项覆盖（默认 CR NUL，显式 CRLF 时回到 CR 由引擎编成 CR LF）。
pub(super) const LINE_ENDING_CR: &[u8] = b"\r";
/// CR NUL：RFC 854 对"裸 CR"的合法编码，也是 telnet 会话的默认终止符。部分
/// 设备链路（嵌套 telnet 的中间跳等）把 CR 与 LF 各自算作一次行提交，CR LF
/// 会被执行为两次；CR NUL 整链只有一个终止符，NUL 被任何 NVT 接收方吞掉。
pub(super) const LINE_ENDING_CR_NUL: &[u8] = b"\r\0";

// 刻意不派生 Debug/Clone：凭据含明文密码，只在 worker 内移动、随认证窗口结束
// 被丢弃，不应进入日志或被复制。
pub(super) struct StartupPasswordAuth {
    pub(super) username: Option<String>,
    pub(super) password: Option<String>,
    /// 追加在每条凭据行末尾的提交字节；telnet 会话由选项决定（默认 CR NUL）。
    pub(super) line_ending: &'static [u8],
}

pub(super) struct SessionAuth {
    active: Option<StartupAuthState>,
    pending_probes: usize,
    autofill_requested: bool,
}

impl SessionAuth {
    pub(super) fn new(auth: Option<StartupPasswordAuth>) -> Self {
        Self {
            active: auth.map(StartupAuthState::new),
            pending_probes: 0,
            autofill_requested: false,
        }
    }

    pub(super) fn begin_redetect(&mut self) {
        self.active = None;
        self.pending_probes += 1;
        self.autofill_requested = true;
    }

    // 串口 actor 串行探测。连续点击时仅最后一轮确认后才读取凭据并开始计时。
    pub(super) fn finish_redetect(
        &mut self,
        port: Option<&str>,
        resolve: impl FnOnce(&str) -> Option<StartupPasswordAuth>,
    ) {
        // 异常重复完成事件下也要防 usize 计数下溢。
        self.pending_probes = self.pending_probes.saturating_sub(1);
        if self.pending_probes == 0 && std::mem::take(&mut self.autofill_requested) {
            self.active = port.and_then(resolve).map(StartupAuthState::new);
        }
    }

    pub(super) fn on_input(&mut self, bytes: &[u8]) {
        if self.autofill_requested && !is_wakeup(bytes) {
            self.autofill_requested = false;
        }
        if self
            .active
            .as_ref()
            .is_some_and(|state| !state.keep_after_input(bytes))
        {
            self.active = None;
        }
    }

    pub(super) fn deadline(&self) -> Option<Instant> {
        self.active.as_ref().map(StartupAuthState::deadline)
    }

    pub(super) fn expire(&mut self) {
        self.active = None;
    }

    pub(super) fn observe(&mut self, text: &str) -> Option<Vec<u8>> {
        let state = self.active.as_mut()?;
        let payload = state.observe(text);
        if state.is_finished() {
            self.active = None;
        }
        payload
    }
}

struct StartupAuthState {
    auth: StartupPasswordAuth,
    phase: StartupAuthPhase,
    scan: String,
    deadline: Instant,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum StartupAuthPhase {
    AwaitPrompt,
    ManualUsername,
    AwaitPassword,
    Done,
}

impl StartupAuthState {
    fn new(mut auth: StartupPasswordAuth) -> Self {
        // Telnet 和串口留空时由用户接管密码提示，避免自动发送回车。
        auth.password = auth.password.filter(|password| !password.is_empty());
        Self {
            auth,
            phase: StartupAuthPhase::AwaitPrompt,
            scan: String::new(),
            deadline: followup_deadline(),
        }
    }

    /// Observes decoded session output and returns the credential line to write
    /// once a login/password prompt is recognized. Keeps waiting until a prompt
    /// matches or the deadline passes; once finished it stays finished.
    fn observe(&mut self, text: &str) -> Option<Vec<u8>> {
        if self.phase == StartupAuthPhase::Done {
            return None;
        }
        if Instant::now() > self.deadline {
            self.phase = StartupAuthPhase::Done;
            return None;
        }
        self.push_scan(text);
        let tail = self.prompt_tail();
        if tail.is_empty() {
            return None;
        }
        let mut prompt = strip_ansi_controls(tail);
        prompt.make_ascii_lowercase();
        let prompt = prompt.trim();
        if looks_like_password_prompt(prompt) {
            self.phase = StartupAuthPhase::Done;
            return Some(credential_line(
                self.auth.password.as_deref()?,
                self.auth.line_ending,
            ));
        }
        if self.phase == StartupAuthPhase::AwaitPrompt && looks_like_username_prompt(prompt) {
            if let Some(username) = self.auth.username.as_deref() {
                self.phase = if self.auth.password.is_some() {
                    StartupAuthPhase::AwaitPassword
                } else {
                    StartupAuthPhase::Done
                };
                self.deadline = followup_deadline();
                self.scan.clear();
                return Some(credential_line(username, self.auth.line_ending));
            }
            // 密码-only 配置无法代答用户名：流程转为用户驱动，刷新一次截止时间，
            // 让用户输完用户名后出现的密码提示仍能被自动应答。
            self.phase = StartupAuthPhase::ManualUsername;
            self.deadline = followup_deadline();
        }
        None
    }

    fn is_finished(&self) -> bool {
        self.phase == StartupAuthPhase::Done
    }

    fn deadline(&self) -> Instant {
        self.deadline
    }

    // 回车可唤醒静默 Console。其余输入视作手动接管，避免自动凭据拼到半行输入后。
    // 仅配置密码时允许用户手输用户名，提交后继续等待密码提示。
    fn keep_after_input(&self, bytes: &[u8]) -> bool {
        self.phase == StartupAuthPhase::ManualUsername || is_wakeup(bytes)
    }

    fn push_scan(&mut self, text: &str) {
        // 仅当前行可触发登录。完整横幅和已换行的提示无需复制或再次匹配。
        let tail = if let Some((_, tail)) = text.rsplit_once(['\r', '\n']) {
            self.scan.clear();
            tail
        } else {
            text
        };
        let excess = (self.scan.len() + tail.len()).saturating_sub(PROMPT_SCAN_BUFFER_BYTES);
        if excess >= self.scan.len() {
            let mut start = excess - self.scan.len();
            self.scan.clear();
            while !tail.is_char_boundary(start) {
                start += 1;
            }
            self.scan.push_str(&tail[start..]);
        } else {
            let mut start = excess;
            while !self.scan.is_char_boundary(start) {
                start += 1;
            }
            self.scan.drain(..start);
            self.scan.push_str(tail);
        }
    }

    fn prompt_tail(&self) -> &str {
        self.scan.trim_end_matches(['\0', ' ']).trim()
    }
}

fn is_wakeup(bytes: &[u8]) -> bool {
    bytes.iter().all(|b| matches!(*b, b'\r' | b'\n' | 0))
}

fn followup_deadline() -> Instant {
    Instant::now() + Duration::from_millis(STARTUP_AUTH_FOLLOWUP_TIMEOUT_MS)
}

pub(super) fn resolve_startup_password_auth(
    state: &AppState,
    request: &ResolvedConnection,
    error_code: &'static str,
) -> Result<Option<StartupPasswordAuth>, ConnectionError> {
    resolve_startup_password_auth_inner(state, request).map_err(|error| {
        ConnectionError::with_args(
            error_code,
            error.clone(),
            serde_json::json!({ "detail": error }),
            false,
        )
    })
}

fn resolve_startup_password_auth_inner(
    state: &AppState,
    request: &ResolvedConnection,
) -> Result<Option<StartupPasswordAuth>, String> {
    if !request.protocol.requires_password_credential() {
        return Ok(None);
    }

    let user = request
        .user
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);

    // Inline password from a deep-link URI takes priority.
    if let Some(password) = request.inline_password.as_deref() {
        return Ok(Some(StartupPasswordAuth {
            username: user,
            password: Some(password.to_string()),
            line_ending: LINE_ENDING_CR,
        }));
    }

    // Fall back to saved credential.
    let Some(credential_id) = request
        .saved_credential_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return Ok(user.map(|username| StartupPasswordAuth {
            username: Some(username),
            password: None,
            line_ending: LINE_ENDING_CR,
        }));
    };
    let secret = credential_secret_by_id(state, credential_id)?
        .ok_or_else(|| format!("selected credential '{credential_id}' does not exist"))?;
    if secret.cred_type() != "password" {
        return Err(format!(
            "saved credential '{credential_id}' cannot be used for {} startup authentication",
            request.protocol
        ));
    }
    let password = secret
        .password()
        .ok_or_else(|| "saved password credential is missing its password".to_string())?
        .to_string();
    Ok(Some(StartupPasswordAuth {
        username: user,
        password: Some(password),
        line_ending: LINE_ENDING_CR,
    }))
}

fn credential_line(value: &str, line_ending: &[u8]) -> Vec<u8> {
    let mut payload = Vec::with_capacity(value.len() + line_ending.len());
    payload.extend_from_slice(value.as_bytes());
    payload.extend_from_slice(line_ending);
    payload
}

/// 提示匹配前剥掉 ANSI 转义：带颜色/光标控制的提示符（如
/// "\x1b[1mPassword:\x1b[0m"）不以 ':' 结尾会整体失配。只处理 CSI
/// （ESC [ … 终止字符）与两字符 ESC 序列，普通文本原样保留。
/// 全程按 char 迭代，多字节字符不会被切碎。
fn strip_ansi_controls(text: &str) -> String {
    if !text.contains('\x1b') {
        return text.to_string();
    }
    let mut stripped = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\x1b' {
            stripped.push(ch);
            continue;
        }
        if chars.peek() == Some(&'[') {
            chars.next();
            // CSI 参数/中间字节落在 0x30..=0x3F 与 0x20..=0x2F，终止字符在
            // 0x40..=0x7E；对端发来的畸形序列一直消费到文本结束也无妨。
            for inner in chars.by_ref() {
                if ('\x40'..='\x7e').contains(&inner) {
                    break;
                }
            }
        } else {
            chars.next();
        }
    }
    stripped
}

// 只匹配完整提示词，避免 Last login、密码策略或修改密码提示触发自动填写。
fn looks_like_password_prompt(prompt: &str) -> bool {
    let Some(label) = prompt.strip_suffix(':').map(str::trim_end) else {
        return false;
    };
    matches!(
        label,
        "password" | "passcode" | "pass phrase" | "passphrase" | "enter password"
    )
}

fn looks_like_username_prompt(prompt: &str) -> bool {
    let Some(label) = prompt.strip_suffix(':').map(str::trim_end) else {
        return false;
    };
    if matches!(
        label,
        "login" | "username" | "user name" | "user" | "enter username"
    ) {
        return true;
    }
    // Unix 控制台常见的主机名前缀。
    label.strip_suffix(" login").is_some_and(|host| {
        !host.is_empty()
            && host != "last"
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    })
}

#[cfg(test)]
mod tests {
    use super::{
        SessionAuth, StartupAuthState, StartupPasswordAuth, LINE_ENDING_CR, LINE_ENDING_CR_NUL,
    };

    fn auth(username: Option<&str>, password: &str) -> StartupPasswordAuth {
        StartupPasswordAuth {
            username: username.map(ToOwned::to_owned),
            password: Some(password.to_string()),
            line_ending: LINE_ENDING_CR,
        }
    }

    #[test]
    fn redetect_restarts_completed_and_expired_login() {
        let mut session = SessionAuth::new(Some(auth(Some("admin"), "secret")));
        assert_eq!(session.observe("Password:"), Some(b"secret\r".to_vec()));
        for _ in 0..2 {
            assert!(session.deadline().is_none());
            session.begin_redetect();
            assert_eq!(session.observe("Password:"), None);
            session.on_input(b"\r");
            session.finish_redetect(Some("COM1"), |_| Some(auth(Some("admin"), "secret")));
            assert!(session.deadline().is_some());
            assert_eq!(session.observe("router log"), None);
            assert_eq!(session.observe("in:"), Some(b"admin\r".to_vec()));
            assert_eq!(session.observe("Password:"), Some(b"secret\r".to_vec()));
            assert_eq!(session.observe("Password:"), None);
            session.begin_redetect();
            session.finish_redetect(Some("COM1"), |_| Some(auth(Some("admin"), "secret")));
            session.expire();
        }
    }

    #[test]
    fn stale_unconfirmed_and_user_cancelled_probes_never_load_credentials() {
        let mut session = SessionAuth::new(Some(auth(Some("admin"), "secret")));
        session.observe("Pass");
        session.begin_redetect();
        session.begin_redetect();
        session.finish_redetect(Some("COM1"), |_| panic!());
        session.finish_redetect(None, |_| panic!());
        assert_eq!(session.observe("word:"), None);
        session.begin_redetect();
        session.on_input(b"manual");
        session.finish_redetect(Some("COM1"), |_| panic!());
        assert_eq!(session.observe("login:"), None);
        session.begin_redetect();
        session.finish_redetect(Some("COM1"), |_| Some(auth(Some("admin"), "secret")));
        session.on_input(b"manual");
        assert_eq!(session.observe("Password:"), None);
    }

    #[test]
    fn extra_finish_redetect_never_underflows_probe_counter() {
        let mut session = SessionAuth::new(Some(auth(Some("admin"), "secret")));
        session.finish_redetect(Some("COM1"), |_| {
            panic!("extra finish without pending probe must not load credentials")
        });
        session.begin_redetect();
        session.finish_redetect(Some("COM1"), |port| {
            assert_eq!(port, "COM1");
            Some(auth(Some("admin"), "secret"))
        });
        assert_eq!(session.observe("Password:"), Some(b"secret\r".to_vec()));
    }

    #[test]
    fn username_prompt_transitions_to_password_prompt() {
        let mut state = StartupAuthState::new(auth(Some("admin"), "secret"));

        assert_eq!(state.observe("login:"), Some(b"admin\r".to_vec()));
        assert!(!state.is_finished());
        assert_eq!(
            state.observe("admin\r\nPassword:"),
            Some(b"secret\r".to_vec())
        );
        assert!(state.is_finished());
        assert_eq!(state.observe("Password:"), None);
    }

    #[test]
    fn password_prompt_can_be_answered_directly() {
        let mut state = StartupAuthState::new(auth(None, "secret"));

        assert_eq!(state.observe("Password: "), Some(b"secret\r".to_vec()));
        assert!(state.is_finished());
    }

    #[test]
    fn banner_before_prompt_does_not_abort_detection() {
        let mut state = StartupAuthState::new(auth(Some("admin"), "secret"));

        assert_eq!(state.observe("Welcome to the device\r\n"), None);
        assert!(!state.is_finished());
        assert_eq!(state.observe("login:"), Some(b"admin\r".to_vec()));
    }

    #[test]
    fn prompt_split_across_chunks_still_matches() {
        let mut state = StartupAuthState::new(auth(None, "secret"));

        assert_eq!(state.observe("Pass"), None);
        assert_eq!(state.observe("word:"), Some(b"secret\r".to_vec()));
    }

    #[test]
    fn login_prompt_without_username_keeps_waiting_for_password() {
        let mut state = StartupAuthState::new(auth(None, "secret"));

        assert_eq!(state.observe("login:"), None);
        assert!(!state.is_finished());
        assert_eq!(state.observe("\r\nPassword:"), Some(b"secret\r".to_vec()));
    }

    #[test]
    fn manual_username_keeps_password_armed() {
        let mut state = StartupAuthState::new(auth(None, "secret"));
        assert_eq!(state.observe("Username:"), None);
        assert!(state.keep_after_input(b"admin\r"));
        assert!(!state.is_finished());

        assert_eq!(
            state.observe("admin\r\nPassword:"),
            Some(b"secret\r".to_vec())
        );
        assert!(state.is_finished());
    }

    #[test]
    fn styled_prompts_match_after_stripping_ansi_controls() {
        let mut state = StartupAuthState::new(auth(Some("admin"), "secret"));

        assert_eq!(
            state.observe("\x1b[1m\x1b[37mUsername:\x1b[0m "),
            Some(b"admin\r".to_vec())
        );
        assert_eq!(
            state.observe("\x1b[32mPassword:\x1b[0m"),
            Some(b"secret\r".to_vec())
        );
        assert!(state.is_finished());
    }

    #[test]
    fn ansi_stripping_tolerates_malformed_and_multibyte_sequences() {
        let mut state = StartupAuthState::new(auth(Some("admin"), "secret"));

        // ESC 后紧跟多字节字符、CSI 缺终止字符：都不能 panic，且不影响匹配。
        assert_eq!(
            state.observe("\x1b中\x1b[31mlogin:"),
            Some(b"admin\r".to_vec())
        );
    }

    #[test]
    fn credential_lines_use_the_configured_line_ending() {
        let mut auth = auth(Some("admin"), "secret");
        auth.line_ending = LINE_ENDING_CR_NUL;
        let mut state = StartupAuthState::new(auth);

        assert_eq!(state.observe("Username:"), Some(b"admin\r\0".to_vec()));
        assert_eq!(state.observe("Password:"), Some(b"secret\r\0".to_vec()));
    }

    #[test]
    fn informational_labels_do_not_consume_login() {
        let mut state = StartupAuthState::new(auth(Some("admin"), "secret"));
        for label in [
            "Last login:",
            "Login failed:",
            "New password:",
            "Password policy:",
        ] {
            assert_eq!(state.observe(&format!("\r\n{label}")), None);
        }
        assert_eq!(
            state.observe("\r\nrouter-1 login: "),
            Some(b"admin\r".to_vec())
        );
        assert_eq!(state.observe("PASSWORD :"), Some(b"secret\r".to_vec()));
    }

    #[test]
    fn completed_banner_line_cannot_trigger_login() {
        let mut state = StartupAuthState::new(auth(Some("admin"), "secret"));
        assert_eq!(state.observe("Password:\r\n"), None);
        assert_eq!(state.observe(&"界".repeat(10000)), None);
        assert!(state.scan.len() <= super::PROMPT_SCAN_BUFFER_BYTES);
        assert_eq!(state.observe("\r\nLog"), None);
        assert_eq!(state.observe("in: "), Some(b"admin\r".to_vec()));
    }

    #[test]
    fn blank_password_skips_prompt_but_spaces_are_sent() {
        let mut username_only = auth(Some("admin"), "");
        username_only.password = None;
        let mut state = StartupAuthState::new(username_only);
        assert_eq!(state.observe("Login:"), Some(b"admin\r".to_vec()));
        assert!(state.is_finished());
        assert_eq!(state.observe("Password:"), None);
        let mut blank = StartupAuthState::new(auth(None, ""));
        assert_eq!(blank.observe("Password:"), None);
        for value in ["  ", " a+b "] {
            let mut state = StartupAuthState::new(auth(None, value));
            assert_eq!(
                state.observe("Password:"),
                Some(format!("{value}\r").into_bytes())
            );
        }
    }

    #[test]
    fn wakeup_preserves_login_and_typing_takes_over() {
        for ending in [LINE_ENDING_CR, LINE_ENDING_CR_NUL, b"\r\n"] {
            let mut state = StartupAuthState::new(auth(Some("admin"), "secret"));
            assert!(state.keep_after_input(ending));
            assert!(!state.keep_after_input(b"show"));
            assert_eq!(state.observe("login:"), Some(b"admin\r".to_vec()));
            assert!(!state.keep_after_input(b"manual password"));
            assert_eq!(state.observe("Password:"), Some(b"secret\r".to_vec()));
        }
    }
}
