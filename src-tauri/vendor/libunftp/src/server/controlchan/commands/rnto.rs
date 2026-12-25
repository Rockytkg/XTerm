//! The RFC 959 Rename To (`RNTO`) command

use crate::server::ControlChanMsg;
use crate::server::controlchan::{
    Reply, ReplyCode,
    error::ControlChanError,
    handler::{CommandContext, CommandHandler},
};
use async_trait::async_trait;
use std::{path::PathBuf, sync::Arc};
use unftp_core::auth::UserDetail;
use unftp_core::storage::{Metadata, StorageBackend};

#[derive(Debug)]
pub struct Rnto {
    path: PathBuf,
}

impl Rnto {
    pub fn new(path: PathBuf) -> Self {
        Rnto { path }
    }
}

#[async_trait]
impl<Storage, User> CommandHandler<Storage, User> for Rnto
where
    User: UserDetail + 'static,
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: Metadata,
{
    #[tracing_attributes::instrument]
    async fn handle(&self, args: CommandContext<Storage, User>) -> Result<Reply, ControlChanError> {
        let CommandContext {
            logger,
            session,
            tx_control_chan,
            ..
        } = args;
        // PATCH(xterm): release the session lock across the storage call and notify without blocking the loop.
        let (storage, user, from, to) = {
            let mut session = session.lock().await;
            let storage = Arc::clone(&session.storage);
            let from = match session.rename_from.take() {
                Some(from) => from,
                None => return Ok(Reply::new(ReplyCode::TransientFileError, "Please tell me what file you want to rename first")),
            };
            let to = session.cwd.join(self.path.clone());
            (storage, session.user.clone(), from, to)
        };
        let old_path = from.to_string_lossy().to_string();
        let new_path = to.to_string_lossy().to_string();
        match storage.rename((*user).as_ref().unwrap(), &from, &to).await {
            Ok(_) => {
                slog::info!(logger, "RNTO: Successfully renamed {:?} to {:?}", from, to);
                super::notify_control(&tx_control_chan, ControlChanMsg::RenameSuccess { old_path, new_path });
            }
            Err(err) => {
                super::notify_control(&tx_control_chan, ControlChanMsg::StorageError(err));
            }
        }
        Ok(Reply::none())
    }
}
