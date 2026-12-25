//! The [RFC 959](https://www.rfc-editor.org/rfc/rfc959#section-4.1.3) `HELP SITE` command, also
//! accepted as `SITE HELP`
//
// RFC 959 §4.1.3, SITE PARAMETERS (SITE):
//   The nature of these services and the specification of their syntax can be stated in a reply
//   to the HELP SITE command.
//
// RFC 959 §5.4 allows 211, 214, 500, 501, 502 and 421 in reply to HELP, so an unknown subcommand
// gets 502 rather than 504.

use super::md5::md5_available;
use crate::{
    auth::UserDetail,
    options::SiteCommandHelp,
    server::controlchan::{
        Reply, ReplyCode,
        error::ControlChanError,
        handler::{CommandContext, CommandHandler},
    },
    storage::{Metadata, StorageBackend},
};
use async_trait::async_trait;
use std::{collections::BTreeMap, sync::LazyLock};

#[derive(Debug)]
pub struct HelpSite {
    // The subcommand to describe, or `None` to list them all
    command: Option<String>,
}

impl HelpSite {
    pub fn new(command: Option<String>) -> Self {
        HelpSite { command }
    }
}

static HELP_HELP: LazyLock<SiteCommandHelp> = LazyLock::new(|| SiteCommandHelp::new("Show help for SITE commands").with_usage("[<name>]"));
static MD5_HELP: LazyLock<SiteCommandHelp> = LazyLock::new(|| SiteCommandHelp::new("Show the MD5 hash of a file").with_usage("<path>"));

#[async_trait]
impl<Storage, User> CommandHandler<Storage, User> for HelpSite
where
    User: UserDetail + 'static,
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: Metadata,
{
    #[tracing_attributes::instrument]
    async fn handle(&self, args: CommandContext<Storage, User>) -> Result<Reply, ControlChanError> {
        let username = args.session.lock().await.username.clone();

        let mut commands: BTreeMap<&str, &SiteCommandHelp> = args.site_handlers.iter().map(|(name, command)| (name.as_str(), &command.help)).collect();
        commands.insert("HELP", &HELP_HELP);
        if md5_available(args.sitemd5, args.storage_features, username.as_deref()) {
            commands.insert("MD5", &MD5_HELP);
        }

        let Some(name) = &self.command else {
            let width = commands.keys().map(|name| name.len()).max().unwrap_or(0);
            let mut lines = vec!["The following SITE commands are recognized:".to_string()];
            lines.extend(commands.iter().map(|(name, help)| match help.summary() {
                "" => format!(" {name}"),
                summary => format!(" {name:<width$}  {summary}"),
            }));
            lines.push("Use HELP SITE <NAME> for details".to_string());
            return Ok(Reply::new_multiline(ReplyCode::HelpMessage, lines));
        };

        let Some(help) = commands.get(name.as_str()) else {
            return Ok(Reply::new(ReplyCode::CommandNotImplemented, "Unknown SITE command"));
        };
        let mut lines = vec![match help.summary() {
            "" => format!("SITE {name}"),
            summary => format!("SITE {name}: {summary}"),
        }];
        if let Some(usage) = help.usage() {
            lines.push(format!(" Usage: SITE {name} {usage}").trim_end().to_string());
        }
        lines.extend(help.description().lines().map(|line| format!(" {line}")));
        lines.push("End".to_string());
        Ok(Reply::new_multiline(ReplyCode::HelpMessage, lines))
    }
}
