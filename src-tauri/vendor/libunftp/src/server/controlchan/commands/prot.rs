//! The RFC 2228 Data Channel Protection Level (`PROT`) command.

use crate::{
    auth::UserDetail,
    options::FtpsSessionReuse,
    server::controlchan::{
        Reply, ReplyCode,
        error::ControlChanError,
        handler::{CommandContext, CommandHandler},
    },
    storage::{Metadata, StorageBackend},
};
use async_trait::async_trait;

// The parameter that can be given to the `PROT` command.
#[derive(Debug, PartialEq, Eq, Clone)]
pub enum ProtParam {
    // 'C' - Clear - neither Integrity nor Privacy
    Clear,
    // 'S' - Safe - Integrity without Privacy
    Safe,
    // 'E' - Confidential - Privacy without Integrity
    Confidential,
    // 'P' - Private - Integrity and Privacy
    Private,
}

#[derive(Debug)]
pub struct Prot {
    param: ProtParam,
}

impl Prot {
    pub fn new(param: ProtParam) -> Self {
        Prot { param }
    }
}

#[async_trait]
impl<Storage, User> CommandHandler<Storage, User> for Prot
where
    User: UserDetail,
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: 'static + Metadata,
{
    #[tracing_attributes::instrument]
    async fn handle(&self, args: CommandContext<Storage, User>) -> Result<Reply, ControlChanError> {
        if !args.tls_configured {
            return Ok(Reply::new(ReplyCode::CommandNotImplemented, "TLS/SSL not configured"));
        }

        // RFC 4217 section 5: after CCC has been accepted, the server must not accept any more
        // PBSZ or PROT commands; subsequent data transfers keep the current PROT setting.
        let mut session = args.session.lock().await;
        if session.cmd_tls.is_cleared() {
            return Ok(Reply::new(ReplyCode::BadCommandSequence, "PROT not allowed after CCC"));
        }

        match self.param.clone() {
            ProtParam::Clear => {
                session.data_tls = false;
                Ok(Reply::new(ReplyCode::CommandOkay, "PROT OK. Switching data channel to plaintext"))
            }
            ProtParam::Private => {
                if session.ftps_session_reuse == FtpsSessionReuse::Required && !session.cmd_tls.was_established() {
                    return Ok(Reply::new(
                        ReplyCode::FtpsRequired,
                        "PROT P requires TLS on the control channel when session reuse is required",
                    ));
                }
                session.data_tls = true;
                Ok(Reply::new(ReplyCode::CommandOkay, "PROT OK. Securing data channel"))
            }
            _ => Ok(Reply::new(ReplyCode::CommandNotImplementedForParameter, "PROT S/E not implemented")),
        }
    }
}
