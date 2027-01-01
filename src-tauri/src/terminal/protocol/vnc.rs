use tauri::AppHandle;

use crate::{
    state::AppState,
    terminal::{
        internal::{
            open_vnc_connection, ConnectionError, ConnectionOpenResult, ConnectionResult,
            ResolvedConnection,
        },
        protocol::common::{DriverFuture, ProtocolDriver},
    },
};

pub(crate) struct VncProtocolDriver;

impl ProtocolDriver for VncProtocolDriver {
    fn validate(&self, request: &ResolvedConnection) -> ConnectionResult<()> {
        if request
            .host
            .as_deref()
            .is_none_or(|value| value.trim().is_empty())
        {
            return Err(ConnectionError::validation(
                "vnc_host_required",
                "VNC host is required",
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
        Box::pin(open_vnc_connection(app, state, request))
    }
}
