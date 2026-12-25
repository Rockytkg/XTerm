//! This module contains the implementations for the FTP commands defined in
//!
//! - [RFC 959 - FTP](https://tools.ietf.org/html/rfc959)
//! - [RFC 3659 - Extensions to FTP](https://tools.ietf.org/html/rfc3659)
//! - [RFC 2228 - FTP Security Extensions](https://tools.ietf.org/html/rfc2228)

mod abor;
mod acct;
mod active_common;
mod allo;
mod appe;
mod auth;
mod ccc;
mod cdup;
mod cwd;
mod dele;
mod eprt;
mod epsv;
mod feat;
mod help;
mod help_site;
mod list;
mod md5;
mod mdtm;
mod mkd;
mod mlsd;
pub(crate) mod mlst;
mod mode;
mod nlst;
mod noop;
mod opts;
mod pass;
pub(crate) mod passive_common;
mod pasv;
mod pbsz;
mod port;
mod prot;
mod pwd;
mod quit;
mod rest;
mod retr;
mod rmd;
mod rnfr;
mod rnto;
mod site;
mod size;
mod stat;
mod stor;
mod stou;
mod stru;
mod syst;
mod type_;
mod user;

pub use self::md5::Md5;
pub use abor::Abor;
pub use acct::Acct;
pub use allo::Allo;
pub use appe::Appe;
pub use auth::{Auth, AuthParam};
pub use ccc::Ccc;
pub use cdup::Cdup;
pub use cwd::Cwd;
pub use dele::Dele;
pub use eprt::Eprt;
pub use epsv::Epsv;
pub use epsv::make_epsv_reply;
pub use feat::Feat;
pub use help::Help;
pub use help_site::HelpSite;
pub use list::List;
pub use mdtm::Mdtm;
pub use mkd::Mkd;
pub use mlsd::Mlsd;
pub use mlst::Mlst;
pub use mode::{Mode, ModeParam};
pub use nlst::Nlst;
pub use noop::Noop;
pub use opts::{Opt, Opts};
pub use pass::Pass;
pub use pasv::Pasv;
pub use pasv::make_pasv_reply;
pub use pbsz::Pbsz;
pub use port::Port;
pub use prot::{Prot, ProtParam};
pub use pwd::Pwd;
pub use quit::Quit;
pub use rest::Rest;
pub use retr::Retr;
pub use rmd::Rmd;
pub use rnfr::Rnfr;
pub use rnto::Rnto;
pub use site::Site;
pub use size::Size;
pub use stat::Stat;
pub use stor::Stor;
pub use stou::Stou;
pub use stru::{Stru, StruParam};
pub use syst::Syst;
pub use type_::Type;
pub use user::User;

// PATCH(xterm): command handlers run on the control loop task itself, so awaiting
// a full internal reply channel can deadlock the loop. Fall back to a spawned
// send only when the (now larger) queue is momentarily full.
pub(super) fn notify_control(tx: &tokio::sync::mpsc::Sender<crate::server::ControlChanMsg>, msg: crate::server::ControlChanMsg) {
    use tokio::sync::mpsc::error::TrySendError;
    if let Err(TrySendError::Full(msg)) = tx.try_send(msg) {
        let tx = tx.clone();
        tokio::spawn(async move {
            let _ = tx.send(msg).await;
        });
    }
}

fn utc_from_system_time(system_time: std::time::SystemTime) -> Option<time::UtcDateTime> {
    match system_time.duration_since(std::time::SystemTime::UNIX_EPOCH) {
        Ok(duration) => time::UtcDateTime::UNIX_EPOCH.checked_add(time::Duration::try_from(duration).ok()?),
        Err(error) => time::UtcDateTime::UNIX_EPOCH.checked_sub(time::Duration::try_from(error.duration()).ok()?),
    }
}

#[cfg(test)]
mod timestamp_tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    #[test]
    fn out_of_range_modified_time_has_no_utc_date() {
        let year_10000 = SystemTime::UNIX_EPOCH + Duration::from_secs(253_402_300_800);
        assert!(utc_from_system_time(year_10000).is_none());
        assert!(utc_from_system_time(SystemTime::UNIX_EPOCH).is_some());
    }
}
