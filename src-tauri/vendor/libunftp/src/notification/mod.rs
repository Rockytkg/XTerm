//!
//! Allows users to listen to events emitted by libunftp.
//!
//! To listen for changes in data implement the [`DataListener`]
//! trait and use the [`ServerBuilder::notify_data`](crate::ServerBuilder::notify_data) method
//! to make libunftp notify it.
//!
//! To listen to logins and logouts implement the [`PresenceListener`]
//! trait and use the [`ServerBuilder::notify_presence`](crate::ServerBuilder::notify_data) method
//! to make libunftp use it.
//!

// PATCH(xterm): one observer per file, independent of the storage backend.
/// Data channel callbacks run synchronously and should return promptly.
/// Dropping the observer without calling finish indicates cancellation.
pub trait TransferObserver: Send + Sync {
    /// File length when available before RETR.
    fn download_size(&self, _offset: u64, _size: u64) {}
    /// Number of new payload bytes accepted by the data channel.
    fn advance(&self, bytes: usize);
    /// Called once after storage returns, including any commit error.
    fn finish(&self, error: Option<String>);
}

pub(crate) mod event;
pub(crate) mod nop;

pub use event::{DataEvent, DataListener, EventMeta, PresenceEvent, PresenceListener};
