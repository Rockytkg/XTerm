//! Human-readable transfer log formatters and storage-error metric classification for the data
//! channel.

use crate::{
    metrics,
    storage::{Error, ErrorKind},
};
use std::{fmt, time::Duration};

/// Formats a transfer [`Duration`] into a compact human-readable string for transfer logs.
pub(super) struct HumanDuration(pub(super) Duration);

impl fmt::Display for HumanDuration {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let total_secs = self.0.as_secs();

        let hours = total_secs / 3600;
        let minutes = (total_secs % 3600) / 60;
        let seconds = total_secs % 60;
        let millis = self.0.subsec_millis();

        if hours > 0 {
            write!(f, "{}h {}m {}s {}ms", hours, minutes, seconds, millis)
        } else if minutes > 0 {
            write!(f, "{}m {}s {}ms", minutes, seconds, millis)
        } else if seconds > 0 {
            write!(f, "{}s {}ms", seconds, millis)
        } else {
            write!(f, "{}ms", millis)
        }
    }
}

/// Formats a byte count using IEC binary units (`B`, `KiB`, `MiB`, `GiB`, `TiB`).
pub(super) struct HumanBytes(pub(super) u64);

impl fmt::Display for HumanBytes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        const KIB: u64 = 1024;
        const MIB: u64 = KIB * 1024;
        const GIB: u64 = MIB * 1024;
        const TIB: u64 = GIB * 1024;

        if self.0 >= TIB {
            write!(f, "{:.2} TiB", (self.0 as f64) / (TIB as f64))
        } else if self.0 >= GIB {
            write!(f, "{:.2} GiB", (self.0 as f64) / (GIB as f64))
        } else if self.0 >= MIB {
            write!(f, "{:.2} MiB", (self.0 as f64) / (MIB as f64))
        } else if self.0 >= KIB {
            write!(f, "{:.2} KiB", (self.0 as f64) / (KIB as f64))
        } else {
            write!(f, "{} B", self.0)
        }
    }
}

/// Formats a transfer throughput in bytes per second (`B/s`, `KB/s`, `MB/s`, `GB/s`).
pub(super) struct TransferSpeed(pub(super) f64);

impl fmt::Display for TransferSpeed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let kb_per_second = self.0 / 1024.0;
        if kb_per_second < 1.0 {
            return write!(f, "{:.2} B/s", self.0);
        }

        let mb_per_second = kb_per_second / 1024.0;
        if mb_per_second < 1.0 {
            return write!(f, "{:.2} KB/s", kb_per_second);
        }

        let gb_per_second = mb_per_second / 1024.0;
        if gb_per_second < 1.0 {
            return write!(f, "{:.2} MB/s", mb_per_second);
        }

        write!(f, "{:.2} GB/s", gb_per_second)
    }
}

/// Maps a storage [`ErrorKind`] into coarse Prometheus transfer outcome labels
/// (`client-error`, `server-error`, `permission-error`, `client-interrupted`, `network-error`, or
/// `unknown-error`).
///
/// `PermissionDenied` is tracked separately because whether it indicates a client or server error
/// depends on deployment configuration. `BrokenPipe` on `RETR` is ignored because some clients
/// (such as Cyberduck) intentionally close chunked downloads early.
pub(super) fn categorize_and_register_error(logger: &slog::Logger, err: &Error, command: &'static str) {
    match err.kind() {
        ErrorKind::PermanentFileNotAvailable => metrics::inc_transferred(command, "client-error"),
        ErrorKind::TransientFileNotAvailable | ErrorKind::LocalError => metrics::inc_transferred(command, "server-error"),
        ErrorKind::PermissionDenied => metrics::inc_transferred(command, "permission-error"),
        ErrorKind::ConnectionClosed => {
            if let Some(io_error) = err.get_io_error() {
                match io_error.kind() {
                    std::io::ErrorKind::ConnectionReset => metrics::inc_transferred(command, "client-interrupted"),
                    std::io::ErrorKind::BrokenPipe => {
                        // Clients like Cyberduck appear to close the connection prematurely for chunked downloading, generating many "errors"
                        if command != "retr" {
                            metrics::inc_transferred(command, "client-interrupted");
                        }
                    }
                    std::io::ErrorKind::ConnectionAborted => metrics::inc_transferred(command, "network-error"), // Could be a network issue
                    _ => {
                        slog::debug!(logger, "Unmapped ConnectionClosed io error: {:?}", io_error);
                        metrics::inc_transferred(command, "server-error")
                    }
                }
            }
        }
        _ => {
            slog::debug!(logger, "Unmapped error: {:?}", err);
            metrics::inc_transferred(command, "unknown-error")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{HumanBytes, HumanDuration, TransferSpeed};
    use std::time::Duration;

    #[test]
    fn formats_human_duration() {
        assert_eq!(HumanDuration(Duration::from_millis(42)).to_string(), "42ms");
        assert_eq!(HumanDuration(Duration::from_millis(2_500)).to_string(), "2s 500ms");
        assert_eq!(HumanDuration(Duration::from_millis(125_003)).to_string(), "2m 5s 3ms");
        assert_eq!(HumanDuration(Duration::from_millis(3_661_009)).to_string(), "1h 1m 1s 9ms");
    }

    #[test]
    fn formats_human_bytes() {
        assert_eq!(HumanBytes(512).to_string(), "512 B");
        assert_eq!(HumanBytes(2048).to_string(), "2.00 KiB");
        assert_eq!(HumanBytes(3 * 1024 * 1024).to_string(), "3.00 MiB");
        assert_eq!(HumanBytes(2 * 1024 * 1024 * 1024).to_string(), "2.00 GiB");
    }

    #[test]
    fn formats_transfer_speed() {
        assert_eq!(TransferSpeed(500.0).to_string(), "500.00 B/s");
        assert_eq!(TransferSpeed(2048.0).to_string(), "2.00 KB/s");
        assert_eq!(TransferSpeed(5.0 * 1024.0 * 1024.0).to_string(), "5.00 MB/s");
        assert_eq!(TransferSpeed(2.0 * 1024.0 * 1024.0 * 1024.0).to_string(), "2.00 GB/s");
    }
}
