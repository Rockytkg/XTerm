//! The [RFC 3659 File Size (`SIZE`) command](https://www.rfc-editor.org/rfc/rfc3659#section-4).
//
// RFC 3659 section 4.2:
// "Where the command is correctly parsed but the size is not available,
// perhaps because the pathname identifies no existing entity or because
// the entity named cannot be transferred in the current MODE and TYPE
// (or at all), then a 550 reply should be sent."

use crate::{
    auth::UserDetail,
    server::{
        chancomms::ControlChanMsg,
        controlchan::{Reply, ReplyCode},
        controlchan::{
            error::ControlChanError,
            handler::{CommandContext, CommandHandler},
        },
    },
    storage::{Metadata, StorageBackend},
};
use async_trait::async_trait;
use std::{path::PathBuf, sync::Arc};
use tokio::sync::mpsc::Sender;

#[derive(Debug)]
pub struct Size {
    path: PathBuf,
}

impl Size {
    pub fn new(path: PathBuf) -> Self {
        Size { path }
    }
}

#[async_trait]
impl<Storage, User> CommandHandler<Storage, User> for Size
where
    User: UserDetail,
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: 'static + Metadata,
{
    #[tracing_attributes::instrument]
    async fn handle(&self, args: CommandContext<Storage, User>) -> Result<Reply, ControlChanError> {
        let session = args.session.lock().await;
        let user = session.user.clone();
        let storage: Arc<Storage> = Arc::clone(&session.storage);
        let path = session.cwd.join(self.path.clone());
        drop(session);

        let tx: Sender<ControlChanMsg> = args.tx_control_chan;
        let logger = args.logger;

        tokio::spawn(async move {
            match storage.metadata((*user).as_ref().unwrap(), &path).await {
                Ok(metadata) => {
                    if !metadata.is_file() {
                        if let Err(err) = tx
                            .send(ControlChanMsg::CommandChannelReply(Reply::new(ReplyCode::FileError, "Not a plain file")))
                            .await
                        {
                            slog::warn!(logger, "SIZE: Could not send internal message to notify of SIZE failure: {}", err);
                        }
                        return;
                    }
                    let file_len = metadata.len();
                    slog::info!(logger, "SIZE: Successful size command for file {:?}: (size: {})", &path, file_len);
                    if let Err(err) = tx
                        .send(ControlChanMsg::CommandChannelReply(Reply::new(ReplyCode::FileStatus, file_len.to_string())))
                        .await
                    {
                        slog::warn!(logger, "SIZE: Could not send internal message to notify of SIZE success: {}", err);
                    }
                }
                Err(err) => {
                    slog::warn!(logger, "SIZE: Command failed for file {:?}: {}", &path, err);
                    if let Err(err) = tx.send(ControlChanMsg::StorageError(err)).await {
                        slog::warn!(logger, "SIZE: Could not send internal message to notify of SIZE failure: {}", err);
                    }
                }
            }
        });
        Ok(Reply::none())
    }
}
