use tauri::AppHandle;

use crate::{
    state::AppState,
    terminal::{
        internal::{
            open_serial_connection, ConnectionError, ConnectionOpenResult, ConnectionResult,
            ResolvedConnection,
        },
        protocol::common::{DriverFuture, ProtocolDriver},
    },
};

pub(crate) struct SerialProtocolDriver;

impl ProtocolDriver for SerialProtocolDriver {
    fn validate(&self, request: &ResolvedConnection) -> ConnectionResult<()> {
        let port = request.serial_port.as_deref().or(request.host.as_deref());
        if port.is_none_or(|value| value.trim().is_empty()) {
            return Err(ConnectionError::new(
                "serial_port_required",
                "serial port is required",
                false,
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
        Box::pin(open_serial_connection(app, state, request))
    }
}
