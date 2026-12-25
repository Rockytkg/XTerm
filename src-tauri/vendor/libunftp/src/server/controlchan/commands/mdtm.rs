//! The RFC 3659 Modification Time (`MDTM`) command.
//!
//! See [RFC 3659 section 3](https://www.rfc-editor.org/rfc/rfc3659.html#section-3).

use crate::{
    auth::UserDetail,
    server::{
        chancomms::ControlChanMsg,
        controlchan::{
            Reply, ReplyCode,
            error::ControlChanError,
            handler::{CommandContext, CommandHandler},
        },
    },
    storage::{Metadata, StorageBackend},
};
use async_trait::async_trait;
use std::{path::PathBuf, sync::Arc};
use time::{format_description::FormatItem, macros::format_description};
use tokio::sync::mpsc::Sender;

const RFC3659_TIME: &[FormatItem<'_>] = format_description!("[year][month][day][hour][minute][second]");

#[derive(Debug)]
pub struct Mdtm {
    path: PathBuf,
}

impl Mdtm {
    pub fn new(path: PathBuf) -> Self {
        Mdtm { path }
    }
}

#[async_trait]
impl<Storage, User> CommandHandler<Storage, User> for Mdtm
where
    User: UserDetail,
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: 'static + Metadata,
{
    #[tracing_attributes::instrument]
    async fn handle(&self, args: CommandContext<Storage, User>) -> Result<Reply, ControlChanError> {
        let session = args.session.lock().await;
        let user = session.user.clone();
        let storage = Arc::clone(&session.storage);
        let path = session.cwd.join(self.path.clone());
        let tx_success: Sender<ControlChanMsg> = args.tx_control_chan.clone();
        let tx_fail: Sender<ControlChanMsg> = args.tx_control_chan.clone();
        let logger = args.logger;

        tokio::spawn(async move {
            match storage.metadata((*user).as_ref().unwrap(), &path).await {
                Ok(metadata) => {
                    let modification_time = match metadata.modified() {
                        Ok(v) => Some(v),
                        Err(err) => {
                            slog::warn!(
                                logger,
                                "MDTM: Could not get the modified time from the fetched metadata for path {:?}: {}",
                                path,
                                err
                            );
                            if let Err(err) = tx_fail.send(ControlChanMsg::StorageError(err)).await {
                                slog::warn!(logger, "MDTM: Could not send internal message to notify of MDTM failure: {}", err);
                            };
                            None
                        }
                    };

                    if let Some(mtime) = modification_time {
                        let formatted = super::utc_from_system_time(mtime).and_then(|mtime| mtime.format(RFC3659_TIME).ok());
                        let reply = match formatted {
                            Some(mtime) => {
                                slog::info!(logger, "MDTM: Successfully fetched modification time for path {:?}", path);
                                Reply::new(ReplyCode::FileStatus, mtime)
                            }
                            None => {
                                slog::warn!(logger, "MDTM: could not format modification time for path {:?}", path);
                                // RFC 3659 section 3.2: when modification time information is
                                // unavailable for the named entity, a 550 reply should be sent.
                                Reply::new(ReplyCode::FileError, "Modification time is out of range")
                            }
                        };
                        if let Err(err) = tx_success.send(ControlChanMsg::CommandChannelReply(reply)).await {
                            slog::warn!(logger, "MDTM: Could not send internal message to notify of MDTM result: {}", err);
                        }
                    }
                }
                Err(err) => {
                    if let Err(err) = tx_fail.send(ControlChanMsg::StorageError(err)).await {
                        slog::warn!(logger, "{}", err);
                    }
                }
            }
        });
        Ok(Reply::none())
    }
}
