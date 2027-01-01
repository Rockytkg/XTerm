use tauri::AppHandle;

use crate::{
    state::AppState,
    terminal::{
        internal::{ConnectionError, ConnectionOpenResult, ConnectionResult, ResolvedConnection},
        protocol::common::{DriverFuture, ProtocolDriver},
    },
};

pub(crate) struct RdpProtocolDriver;

impl ProtocolDriver for RdpProtocolDriver {
    fn validate(&self, request: &ResolvedConnection) -> ConnectionResult<()> {
        if request
            .host
            .as_deref()
            .is_none_or(|value| value.trim().is_empty())
        {
            return Err(ConnectionError::validation(
                "rdp_host_required",
                "RDP host is required",
            ));
        }
        Ok(())
    }

    fn open<'a>(
        &'a self,
        app: AppHandle,
        state: &'a AppState,
        request: ResolvedConnection,
    ) -> DriverFuture<'a, ConnectionResult<ConnectionOpenResult>> {
        #[cfg(feature = "rdp")]
        {
            Box::pin(crate::terminal::internal::open_rdp_connection(
                app, state, request,
            ))
        }
        #[cfg(not(feature = "rdp"))]
        {
            let _ = (app, state, request);
            Box::pin(async {
                Err(ConnectionError::new(
                    "rdp_not_supported",
                    "RDP support is not compiled into this build (cargo feature `rdp` is disabled)",
                    false,
                ))
            })
        }
    }
}
