use super::*;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        OnceLock,
    },
};
use tauri::Emitter;
use tokio::sync::oneshot;

#[derive(serde::Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub(crate) enum Answer {
    Cancel,
    Once,
    Save,
    Password {
        username: String,
        password: String,
    },
    Key {
        username: String,
        #[serde(rename = "privateKey")]
        private_key: String,
        passphrase: String,
    },
}

type Replies = HashMap<u64, oneshot::Sender<Answer>>;
static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);
static REPLIES: OnceLock<Mutex<Replies>> = OnceLock::new();

fn replies() -> &'static Mutex<Replies> {
    REPLIES.get_or_init(Default::default)
}

#[tauri::command]
pub(crate) fn ssh_jump_answer(token: u64, answer: Answer) {
    if let Some(tx) = replies().lock().remove(&token) {
        let _ = tx.send(answer);
    }
}

// Dropping the open future (including cancellation) invalidates the UI challenge.
struct Pending<'a>(&'a AppHandle, u64);

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        replies().lock().remove(&self.1);
        let _ = self.0.emit("ssh-jump-close", self.1);
    }
}

pub(super) enum Credential {
    Ready(SshAuth),
    Missing(&'static str),
}

pub(super) struct Context<'a> {
    pub app: &'a AppHandle,
    pub state: &'a AppState,
    pub id: &'a str,
    pub host: &'a str,
    pub port: u16,
    pub index: usize,
}

impl Context<'_> {
    async fn ask(&self, mut data: serde_json::Value) -> ConnectionResult<Answer> {
        let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        replies().lock().insert(token, tx);
        let _pending = Pending(self.app, token);
        data["token"] = token.into();
        data["index"] = self.index.into();
        data["host"] = self.host.into();
        data["port"] = self.port.into();
        self.app
            .emit("ssh-jump-prompt", data)
            .map_err(|_| ConnectionError::cancelled())?;
        tokio::time::timeout(PENDING_HOST_KEY_TIMEOUT, rx)
            .await
            .map_err(|_| jump_timeout(self.host, self.port))?
            .map_err(|_| ConnectionError::cancelled())
    }

    pub(super) async fn verify(&self, algorithm: &str, fingerprint: &str) -> ConnectionResult<()> {
        let key = format!(
            "jump:{}:{}:{}:{}",
            self.id.len(),
            self.id,
            self.host,
            self.port
        );
        let failed = |_: String| {
            ConnectionError::new("jump_trust_failed", "jump trust storage failed", false)
        };
        let saved = self.state.store().host_key(&key).map_err(failed)?;
        if saved.as_deref() == Some(fingerprint) {
            return Ok(());
        }
        match self
            .ask(serde_json::json!({
                "algorithm": algorithm, "fingerprint": fingerprint, "changed": saved.is_some()
            }))
            .await?
        {
            Answer::Once => Ok(()),
            Answer::Save => save_host_key(self.state, &key, fingerprint).map_err(failed),
            _ => Err(ConnectionError::cancelled()),
        }
    }

    pub(super) async fn authenticate(
        &self,
        session: &mut russh::client::Handle<RusshClient>,
        mut user: String,
        credential: Credential,
        legacy: bool,
    ) -> ConnectionResult<()> {
        let mut auth = match credential {
            Credential::Ready(auth) => auth,
            Credential::Missing(method) => {
                let (username, auth) = self.request_credentials(&user, method, "missing").await?;
                user = username;
                auth
            }
        };
        loop {
            let method = if matches!(&auth, SshAuth::Key { .. }) {
                "key"
            } else {
                "password"
            };
            let result = tokio::time::timeout(
                Duration::from_millis(CONNECT_TIMEOUT_MS),
                authenticate_russh_session(session, &user, auth, legacy),
            )
            .await
            .map_err(|_| jump_timeout(self.host, self.port))?;
            let Err(error) = result else { return Ok(()) };
            if !matches!(error.code, "ssh_auth_rejected" | "ssh_key_decode_failed") {
                return Err(ConnectionError::with_args(
                    "jump_auth_failed",
                    error.code,
                    serde_json::json!({"index":self.index,"host":self.host,"port":self.port}),
                    false,
                ));
            }
            (user, auth) = self.request_credentials(&user, method, error.code).await?;
        }
    }

    async fn request_credentials(
        &self,
        user: &str,
        method: &str,
        reason: &str,
    ) -> ConnectionResult<(String, SshAuth)> {
        let answer = self
            .ask(serde_json::json!({
                "user": user,
                "authMethod": method,
                "missing": reason == "missing",
                "invalidKey": reason == "ssh_key_decode_failed"
            }))
            .await?;
        match answer {
            Answer::Password { username, password } => Ok((username, SshAuth::Password(password))),
            Answer::Key {
                username,
                private_key,
                passphrase,
            } => Ok((
                username,
                SshAuth::Key {
                    private_key,
                    passphrase: (!passphrase.is_empty()).then_some(passphrase),
                },
            )),
            _ => Err(ConnectionError::cancelled()),
        }
    }
}
