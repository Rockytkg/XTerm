use std::{future::Future, pin::Pin};

use tauri::AppHandle;

use crate::{
    state::AppState,
    terminal::{
        domain::ProtocolKind,
        internal::{ConnectionOpenResult, ConnectionResult, ResolvedConnection},
    },
};

use super::{
    rdp::RdpProtocolDriver, serial::SerialProtocolDriver, ssh::SshProtocolDriver,
    telnet::TelnetProtocolDriver, vnc::VncProtocolDriver,
};

pub(crate) type DriverFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub(crate) trait ProtocolDriver: Send + Sync {
    fn validate(&self, _request: &ResolvedConnection) -> ConnectionResult<()> {
        Ok(())
    }

    fn open<'a>(
        &'a self,
        app: AppHandle,
        state: &'a AppState,
        request: ResolvedConnection,
    ) -> DriverFuture<'a, ConnectionResult<ConnectionOpenResult>>;
}

static SSH_DRIVER: SshProtocolDriver = SshProtocolDriver;
static TELNET_DRIVER: TelnetProtocolDriver = TelnetProtocolDriver;
static SERIAL_DRIVER: SerialProtocolDriver = SerialProtocolDriver;
static VNC_DRIVER: VncProtocolDriver = VncProtocolDriver;
// RDP 驱动无论 `rdp` cargo feature 是否开启都注册：feature 关闭时 open 返回
// rdp_not_supported 错误码，前端可据此提示该构建不含 RDP 支持。
static RDP_DRIVER: RdpProtocolDriver = RdpProtocolDriver;

pub(crate) fn protocol_driver(protocol: ProtocolKind) -> &'static dyn ProtocolDriver {
    match protocol {
        ProtocolKind::Ssh => &SSH_DRIVER,
        ProtocolKind::Telnet => &TELNET_DRIVER,
        ProtocolKind::Serial => &SERIAL_DRIVER,
        ProtocolKind::Vnc => &VNC_DRIVER,
        ProtocolKind::Rdp => &RDP_DRIVER,
    }
}
