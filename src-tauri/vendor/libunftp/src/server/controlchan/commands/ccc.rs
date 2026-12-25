//! The RFC 2228 / RFC 4217 Clear Command Channel (`CCC`) command.
//!
//! See [RFC 2228 section 3](https://www.rfc-editor.org/rfc/rfc2228#section-3) ("CLEAR COMMAND
//! CHANNEL (CCC)") and [RFC 4217 section 5](https://www.rfc-editor.org/rfc/rfc4217#section-5)
//! ("Clearing the Control Port").

use crate::server::controlchan::error::ControlChanError;
use crate::server::controlchan::handler::{CommandContext, CommandHandler};
use crate::server::session::ControlChannelTls;
use crate::server::{Reply, ReplyCode};
use unftp_core::auth::UserDetail;
use unftp_core::storage::{Metadata, StorageBackend};

use async_trait::async_trait;

#[derive(Debug)]
pub struct Ccc;

#[async_trait]
impl<Storage, User> CommandHandler<Storage, User> for Ccc
where
    User: UserDetail + 'static,
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: Metadata,
{
    #[tracing_attributes::instrument]
    async fn handle(&self, args: CommandContext<Storage, User>) -> Result<Reply, ControlChanError> {
        if !args.tls_configured {
            return Ok(Reply::new(ReplyCode::CommandNotImplemented, "TLS/SSL not configured"));
        }

        // RFC 4217 section 5:
        // "Otherwise, if the control connection is not protected with TLS, then a 533 reply should
        // be sent."
        // "Otherwise, the server is accepting the CCC command and should do the following:
        //   o Send a 200 reply.
        //   o Shutdown the TLS session on the socket and leave it open.
        //   o Continue the control connection in plaintext, expecting the next command from the
        //     client to be in plaintext.
        //   o Not accept any more PBSZ or PROT commands. All subsequent data transfers must be
        //     protected with the current PROT settings."
        //
        // The control loop performs the TLS shutdown right after sending the 200 reply so that
        // the reply is sent over TLS and no further line is read from the TLS stream beforehand.
        let cmd_tls = args.session.lock().await.cmd_tls;
        match cmd_tls {
            ControlChannelTls::Active => Ok(Reply::new(ReplyCode::CommandOkay, "Control channel switched to plaintext")),
            ControlChannelTls::Plain | ControlChannelTls::Cleared => Ok(Reply::new(ReplyCode::Resp533, "Control channel is not protected with TLS")),
        }
    }
}
