use std::sync::Arc;

use tauri::{AppHandle, Manager};

use crate::{
    file_service::{
        ftp,
        models::{default_port, prepare_service, FileServiceConfig},
        password,
        runtime::Runtime,
        sftp, tftp, FileServiceProtocol,
    },
    network_interface::effective_bind_ip,
    state::AppState,
    storage::repository::SettingsRepository,
};

/// Shared, hot-updatable authentication secrets for the running FTP/SFTP
/// servers. The runtimes hold a clone of this handle so `set_password` can
/// update authentication without restarting the listener.
pub(crate) type SharedPassword = Arc<parking_lot::RwLock<String>>;

pub(crate) struct FileServiceManager {
    config: FileServiceConfig,
    runtime: Option<Runtime>,
    password_handle: SharedPassword,
    password_init: Arc<tokio::sync::OnceCell<()>>,
}

impl FileServiceManager {
    pub(crate) fn from_store(store: &impl SettingsRepository) -> Self {
        let config = FileServiceConfig::from_store(store);
        let password_handle = Arc::new(parking_lot::RwLock::new(config.password.clone()));
        Self {
            config,
            runtime: None,
            password_handle,
            password_init: Arc::new(tokio::sync::OnceCell::new()),
        }
    }

    fn snapshot(&self) -> FileServiceConfig {
        FileServiceConfig {
            running: self.runtime.as_ref().is_some_and(Runtime::is_running),
            ..self.config.clone()
        }
    }
}

async fn stop_runtime(state: &AppState) -> Result<(), String> {
    let runtime = state.file_service().runtime.take();
    if let Some(runtime) = runtime {
        runtime.stop().await?;
    }
    Ok(())
}

pub(crate) struct FileServiceService<'a> {
    app: AppHandle,
    state: &'a AppState,
}

impl<'a> FileServiceService<'a> {
    pub(crate) fn new(app: AppHandle, state: &'a AppState) -> Self {
        Self { app, state }
    }

    pub(crate) fn config(&self) -> FileServiceConfig {
        self.state.file_service().snapshot()
    }

    pub(crate) async fn loaded_config(&self) -> FileServiceConfig {
        self.ensure_password_loaded().await;
        self.config()
    }

    // 独立 OnceCell 不占用 file_service_operation_lock，避免与持有该锁的
    // start/update_* 调用互等。所有会覆盖或落盘口令的方法都先 await 它完成，
    // 确保后台读到的旧口令不会回写到用户刚写入的新口令之上。
    async fn ensure_password_loaded(&self) {
        let password_init = { self.state.file_service().password_init.clone() };
        password_init
            .get_or_init(|| async {
                let resolved = tokio::task::spawn_blocking(|| {
                    password::resolve_password(&password::KeyringPasswordVault)
                })
                .await
                .unwrap_or_else(|_| password::DEFAULT_FILE_SERVICE_PASSWORD.to_string());
                let mut manager = self.state.file_service();
                manager.config.password = resolved.clone();
                *manager.password_handle.write() = resolved;
            })
            .await;
    }

    pub(crate) async fn start(
        &self,
        protocol: String,
        bind_ip: String,
        shared_dir: String,
    ) -> Result<FileServiceConfig, String> {
        let protocol = FileServiceProtocol::parse(&protocol)?;
        let operation_lock = self.state.file_service_operation_lock();
        let _guard = operation_lock.lock().await;
        self.ensure_password_loaded().await;
        let mut config = self.config();
        config.protocol = protocol.as_str().to_string();
        config.bind_ip = bind_ip;
        config.shared_dir = shared_dir;
        // 监听端口固定为协议默认值（TFTP 69 / FTP 21 / SFTP 22），随协议切换。
        config.port = default_port(protocol.as_str());
        self.apply_protocol(config, protocol).await
    }

    pub(crate) async fn stop(&self) -> Result<FileServiceConfig, String> {
        let operation_lock = self.state.file_service_operation_lock();
        let _guard = operation_lock.lock().await;
        self.ensure_password_loaded().await;
        stop_runtime(self.state).await?;
        Ok(self.config())
    }

    pub(crate) async fn update_bind_ip(
        &self,
        bind_ip: String,
    ) -> Result<FileServiceConfig, String> {
        let operation_lock = self.state.file_service_operation_lock();
        let _guard = operation_lock.lock().await;
        self.ensure_password_loaded().await;
        let mut config = self.config();
        config.bind_ip = bind_ip;
        self.apply_or_save(config).await
    }

    pub(crate) async fn update_shared_dir(
        &self,
        shared_dir: String,
    ) -> Result<FileServiceConfig, String> {
        let operation_lock = self.state.file_service_operation_lock();
        let _guard = operation_lock.lock().await;
        self.ensure_password_loaded().await;
        let mut config = self.config();
        config.shared_dir = shared_dir;
        self.apply_or_save(config).await
    }

    pub(crate) async fn update_credentials(
        &self,
        username: String,
        password: String,
    ) -> Result<FileServiceConfig, String> {
        let operation_lock = self.state.file_service_operation_lock();
        let _guard = operation_lock.lock().await;
        self.ensure_password_loaded().await;
        let mut config = self.config();
        config.username = username;
        // An empty password keeps the current one; a non-empty password is
        // stored in the keyring, never in redb.
        if !password.is_empty() {
            config.password = password::store(password).await?;
        }
        self.apply_or_save(config).await
    }

    /// Stores the file service password in the OS credential vault and
    /// hot-updates the running server's authentication without a restart.
    /// An empty password resets the service to the built-in default.
    pub(crate) async fn set_password(
        &self,
        new_password: String,
    ) -> Result<FileServiceConfig, String> {
        let operation_lock = self.state.file_service_operation_lock();
        let _guard = operation_lock.lock().await;
        self.ensure_password_loaded().await;
        let resolved = password::store(new_password).await?;
        let mut manager = self.state.file_service();
        manager.config.password = resolved.clone();
        *manager.password_handle.write() = resolved;
        Ok(manager.snapshot())
    }

    async fn apply_or_save(
        &self,
        mut config: FileServiceConfig,
    ) -> Result<FileServiceConfig, String> {
        if config.running {
            let protocol = FileServiceProtocol::parse(&config.protocol)?;
            return self.apply_protocol(config, protocol).await;
        }
        stop_runtime(self.state).await?;
        config.bind_ip = effective_bind_ip(&config.bind_ip);
        let config = self.persist(config).await?;
        self.state.file_service().config = config;
        Ok(self.config())
    }

    async fn apply_protocol(
        &self,
        mut config: FileServiceConfig,
        protocol: FileServiceProtocol,
    ) -> Result<FileServiceConfig, String> {
        config.bind_ip = effective_bind_ip(&config.bind_ip);
        config.running = false;
        // 在停止现有服务前校验目录和凭证，三种协议只解析一次监听地址和目录。
        let (root, address) = prepare_service(&config).await?;
        let config = self.persist(config).await?;
        crate::firewall::restarting(async {
            stop_runtime(self.state).await?;
            let password = {
                let mut manager = self.state.file_service();
                manager.config = config.clone();
                *manager.password_handle.write() = config.password.clone();
                manager.password_handle.clone()
            };
            let config = config.into();
            let app = self.app.clone();
            let runtime = match protocol {
                FileServiceProtocol::Tftp => {
                    tftp::start_runtime(app, config, root, address).await?
                }
                FileServiceProtocol::Ftp => {
                    ftp::start_runtime(app, config, root, address, password).await?
                }
                FileServiceProtocol::Sftp => {
                    sftp::start_runtime(app, self.state, config, root, address, password).await?
                }
            };
            self.state.file_service().runtime = Some(runtime);
            Ok(self.config())
        })
        .await
    }

    async fn persist(&self, config: FileServiceConfig) -> Result<FileServiceConfig, String> {
        self.state
            .run_store_blocking(move |store| {
                config.persist(store)?;
                Ok(config)
            })
            .await
    }
}

pub(crate) async fn shutdown_runtime<R: tauri::Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let operation_lock = state.file_service_operation_lock();
    let _guard = operation_lock.lock().await;
    if let Err(error) = stop_runtime(&state).await {
        crate::logging::event("file_service.manager", "file_service.shutdown.failed")
            .field("error", error)
            .warn();
    }
}
