use crate::options::{FtpsClientAuth, TlsFlags};
use rustls::{
    NoKeyLog, RootCertStore, ServerConfig, SupportedProtocolVersion,
    pki_types::{
        CertificateDer, PrivateKeyDer,
        pem::{self, PemObject},
    },
    server::{ClientCertVerifierBuilder, NoServerSessionStorage, ProducesTickets, StoresServerSessions, WebPkiClientVerifier},
    version::{TLS12, TLS13},
};

// Enable aws_lc_rs, unless the flag is disabled (in which case ring has to be enabled).
// If both are enabled, aws_lc_rs is preferred.
#[cfg(feature = "aws_lc_rs")]
use rustls::crypto::{aws_lc_rs as crypto_impl, aws_lc_rs::Ticketer};
#[cfg(all(not(feature = "aws_lc_rs"), feature = "ring"))]
use rustls::crypto::{ring as crypto_impl, ring::Ticketer};

use std::{
    collections::VecDeque,
    fmt::{self, Formatter},
    fs::File,
    io::{self, BufReader},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use thiserror::Error;

/// Maximum number of TLS sessions retained per FTP control connection when server-side session
/// caching is enabled. A single control connection only needs a handful of entries (the control
/// handshake plus any TLS 1.3 stateful tickets).
const PER_CONNECTION_CACHE_CAPACITY: usize = 16;

/// Size in bytes of the random per-control-connection scope token embedded into TLS session tickets.
const CONNECTION_TOKEN_LEN: usize = 16;

// FTPSConfig shows how TLS security is configured for the server or a particular channel.
#[derive(Clone)]
pub enum FtpsConfig {
    Off,
    Building { certs_file: PathBuf, key_file: PathBuf },
    On { tls_config: Arc<ServerConfig> },
}

impl FtpsConfig {
    /// Returns whether at least one TLS session resumption mechanism (server-side session storage
    /// or session tickets) is active on this configuration.
    pub fn resumption_enabled(&self) -> bool {
        match self {
            FtpsConfig::On { tls_config } => tls_config.session_storage.can_cache() || tls_config.ticketer.enabled(),
            FtpsConfig::Off | FtpsConfig::Building { .. } => false,
        }
    }

    /// Creates a per-control-connection clone of this TLS configuration with isolated resumption
    /// state.
    ///
    /// Both server-side session storage (Session IDs and stateful TLS 1.3 tickets) and stateless
    /// session tickets are scoped to this single control connection. As a result, a TLS data
    /// connection using this configuration can only resume a TLS session that was established on
    /// this control connection, and once the control connection closes its resumption state is
    /// dropped.
    pub fn for_control_connection(&self) -> Self {
        match self {
            FtpsConfig::On { tls_config } => {
                let mut scoped = (**tls_config).clone();
                if scoped.session_storage.can_cache() {
                    scoped.session_storage = SessionCache::new(PER_CONNECTION_CACHE_CAPACITY);
                }
                if scoped.ticketer.enabled() {
                    scoped.ticketer = ScopedTicketer::new(scoped.ticketer);
                }
                // SessionCache::take() intentionally preserves stateful TLS 1.3 tickets so a
                // client can perform multiple data transfers on one control connection. Disabling
                // 0-RTT early data prevents replay even if a manual ServerConfig sets it > 0.
                scoped.max_early_data_size = 0;
                FtpsConfig::On { tls_config: Arc::new(scoped) }
            }
            other => other.clone(),
        }
    }
}

impl fmt::Debug for FtpsConfig {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        match self {
            FtpsConfig::Off => write!(f, "Off"),
            FtpsConfig::Building { .. } => write!(f, "Building"),
            FtpsConfig::On { .. } => write!(f, "On"),
        }
    }
}

#[allow(dead_code)]
#[derive(Debug, Copy, Clone)]
pub struct FtpsNotAvailable;

impl fmt::Display for FtpsNotAvailable {
    fn fmt(&self, f: &mut Formatter) -> fmt::Result {
        write!(f, "FTPS not configured/available")
    }
}

impl std::error::Error for FtpsNotAvailable {}

// The error returned by new_config
#[derive(Error, Debug)]
#[error("TLS configuration error")]
pub enum ConfigError {
    #[error("found no private key")]
    NoPrivateKey,

    #[error("error reading key/cert input")]
    Load(#[from] io::Error),

    #[error("error reading PEM file")]
    LoadPem(#[from] pem::Error),

    #[error("error building root certs")]
    RootCerts(rustls::Error),

    #[error("error initialising Rustls")]
    RustlsInit(#[from] rustls::Error),

    #[error("error initialising the client cert verifier")]
    ClientVerifier(#[from] rustls::server::VerifierBuilderError),
}

pub fn new_config<P: AsRef<Path>>(
    certs_file: P,
    key_file: P,
    flags: TlsFlags,
    client_auth: FtpsClientAuth,
    trust_store: P,
) -> Result<Arc<ServerConfig>, ConfigError> {
    let certs: Vec<CertificateDer> = load_certs(certs_file)?;
    let privkey: PrivateKeyDer = load_private_key(key_file)?;

    let provider = Arc::new(crypto_impl::default_provider());

    let client_auther = match client_auth {
        FtpsClientAuth::Off => Ok(WebPkiClientVerifier::no_client_auth()),
        FtpsClientAuth::Request => {
            let builder: ClientCertVerifierBuilder = WebPkiClientVerifier::builder_with_provider(Arc::new(root_cert_store(trust_store)?), provider.clone());
            builder.allow_unauthenticated().build()
        }
        FtpsClientAuth::Require => {
            let builder: ClientCertVerifierBuilder = WebPkiClientVerifier::builder_with_provider(Arc::new(root_cert_store(trust_store)?), provider.clone());
            builder.build()
        }
    }
    .map_err(ConfigError::ClientVerifier)?;

    let mut versions: Vec<&SupportedProtocolVersion> = vec![];
    if flags.contains(TlsFlags::V1_2) {
        versions.push(&TLS12)
    }
    if flags.contains(TlsFlags::V1_3) {
        versions.push(&TLS13)
    }

    let mut config = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&versions)
        .map_err(ConfigError::RustlsInit)?
        .with_client_cert_verifier(client_auther)
        .with_single_cert(certs, privkey)
        .map_err(ConfigError::RustlsInit)?; // No SNI, single certificate

    // Support session resumption with server-side state (Session IDs / stateful TLS 1.3 tickets).
    // Each control connection gets its own isolated SessionCache via FtpsConfig::for_control_connection().
    config.session_storage = if flags.contains(TlsFlags::RESUMPTION_SESS_ID) {
        SessionCache::new(PER_CONNECTION_CACHE_CAPACITY)
    } else {
        Arc::new(NoServerSessionStorage {})
    };
    // Support session resumption with tickets. See RFC 5077 (TLS 1.2:
    // https://www.rfc-editor.org/rfc/rfc5077) and RFC 9846 (§2.2 and §4.7.1 for TLS 1.3:
    // https://www.rfc-editor.org/rfc/rfc9846).
    // Each control connection wraps this ticketer in a ScopedTicketer via
    // FtpsConfig::for_control_connection().
    if flags.contains(TlsFlags::RESUMPTION_TICKETS) {
        config.ticketer = Ticketer::new().map_err(ConfigError::RustlsInit)?;
    };
    // Don't allow dumping session keys
    config.key_log = Arc::new(NoKeyLog {});

    Ok(Arc::new(config))
}

fn root_cert_store<P: AsRef<Path>>(trust_pem: P) -> Result<RootCertStore, ConfigError> {
    let mut store = RootCertStore::empty();
    let certs = load_certs(trust_pem)?;
    for cert in certs.iter() {
        store.add(cert.clone()).map_err(ConfigError::RootCerts)?
    }
    Ok(store)
}

fn load_certs<P: AsRef<Path>>(filename: P) -> Result<Vec<CertificateDer<'static>>, ConfigError> {
    let certfile: File = File::open(filename)?;
    let mut reader: BufReader<File> = BufReader::new(certfile);
    Ok(CertificateDer::pem_reader_iter(&mut reader).collect::<Result<_, pem::Error>>()?)
}

fn load_private_key<P: AsRef<Path>>(filename: P) -> Result<PrivateKeyDer<'static>, ConfigError> {
    let keyfile = File::open(&filename)?;
    let mut reader = BufReader::new(keyfile);

    if let Some(key) = PrivateKeyDer::pem_reader_iter(&mut reader).next() {
        return Ok(key?);
    }
    Err(ConfigError::NoPrivateKey)
}

/// Bounded in-memory TLS session store scoped to a single FTP control connection.
///
/// Entries do not expire on an idle timer while the control connection is alive, so long-lived
/// FTP sessions with session reuse enabled do not unexpectedly lose their cached TLS session
/// between transfers. All entries are dropped automatically when the control connection closes.
#[derive(Debug)]
struct SessionCache {
    entries: Mutex<VecDeque<(Vec<u8>, Vec<u8>)>>,
    capacity: usize,
}

impl SessionCache {
    fn new(capacity: usize) -> Arc<Self> {
        debug_assert!(capacity > 0);
        Arc::new(Self {
            entries: Mutex::new(VecDeque::new()),
            capacity,
        })
    }
}

impl StoresServerSessions for SessionCache {
    fn put(&self, key: Vec<u8>, value: Vec<u8>) -> bool {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pos) = entries.iter().position(|(k, _)| *k == key) {
            entries.remove(pos);
        } else if entries.len() >= self.capacity {
            entries.pop_front();
        }
        entries.push_back((key, value));
        true
    }

    fn get(&self, key: &[u8]) -> Option<Vec<u8>> {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let pos = entries.iter().position(|(k, _)| k.as_slice() == key)?;
        // Refresh recency so a control-channel session reused across many transfers is not evicted
        // by newer post-handshake tickets.
        let entry = entries.remove(pos)?;
        let value = entry.1.clone();
        entries.push_back(entry);
        Some(value)
    }

    fn take(&self, key: &[u8]) -> Option<Vec<u8>> {
        // rustls calls take() during TLS 1.3 stateful resumption, which would invalidate a ticket
        // after a single data transfer and break clients that reuse the same ticket across
        // multiple data connections (e.g. FileZilla). Keep the entry until the session closes.
        self.get(key)
    }

    fn can_cache(&self) -> bool {
        true
    }
}

/// Wraps a [`ProducesTickets`] implementation so that tickets encrypted for one FTP control
/// connection cannot be decrypted by any other control connection.
///
/// A random 128-bit connection token is prepended to the ticket plaintext before encrypting with
/// the inner authenticated ticketer, and verified on decryption. Because the inner ticketer
/// provides AEAD authentication, an attacker cannot forge or strip the token.
struct ScopedTicketer {
    inner: Arc<dyn ProducesTickets>,
    token: [u8; CONNECTION_TOKEN_LEN],
}

impl ScopedTicketer {
    fn new(inner: Arc<dyn ProducesTickets>) -> Arc<Self> {
        let mut token = [0u8; CONNECTION_TOKEN_LEN];
        getrandom::fill(&mut token).expect("Error generating random TLS connection scope token");
        Arc::new(Self { inner, token })
    }
}

impl fmt::Debug for ScopedTicketer {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.debug_struct("ScopedTicketer")
            .field("inner", &self.inner)
            .field("token", &"<redacted>")
            .finish()
    }
}

impl ProducesTickets for ScopedTicketer {
    fn enabled(&self) -> bool {
        self.inner.enabled()
    }

    fn lifetime(&self) -> u32 {
        self.inner.lifetime()
    }

    fn encrypt(&self, plain: &[u8]) -> Option<Vec<u8>> {
        let mut scoped = Vec::with_capacity(CONNECTION_TOKEN_LEN + plain.len());
        scoped.extend_from_slice(&self.token);
        scoped.extend_from_slice(plain);
        self.inner.encrypt(&scoped)
    }

    fn decrypt(&self, cipher: &[u8]) -> Option<Vec<u8>> {
        let scoped = self.inner.decrypt(cipher)?;
        if scoped.len() < CONNECTION_TOKEN_LEN {
            return None;
        }
        let diff = scoped[..CONNECTION_TOKEN_LEN]
            .iter()
            .zip(self.token.iter())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b));
        if diff != 0 {
            return None;
        }
        Some(scoped[CONNECTION_TOKEN_LEN..].to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_cache_preserves_entries_on_take_and_bounds_capacity() {
        let cache = SessionCache::new(2);
        assert!(cache.put(b"k1".to_vec(), b"v1".to_vec()));
        assert!(cache.put(b"k2".to_vec(), b"v2".to_vec()));
        assert_eq!(cache.get(b"k1"), Some(b"v1".to_vec()));
        // take() does not remove the entry so repeated data connections can resume
        assert_eq!(cache.take(b"k1"), Some(b"v1".to_vec()));
        assert_eq!(cache.get(b"k1"), Some(b"v1".to_vec()));

        // Updating an existing key replaces its value without evicting the other key
        assert!(cache.put(b"k1".to_vec(), b"v1_new".to_vec()));
        assert_eq!(cache.get(b"k2"), Some(b"v2".to_vec()));
        assert_eq!(cache.get(b"k1"), Some(b"v1_new".to_vec()));

        // Inserting a third key evicts the least-recently-used entry (k2, since k1 was accessed last)
        assert!(cache.put(b"k3".to_vec(), b"v3".to_vec()));
        assert_eq!(cache.get(b"k2"), None);
        assert_eq!(cache.get(b"k1"), Some(b"v1_new".to_vec()));
        assert_eq!(cache.get(b"k3"), Some(b"v3".to_vec()));

        // Accessing k1 refreshes its recency so k3 is evicted next, not k1
        assert_eq!(cache.take(b"k1"), Some(b"v1_new".to_vec()));
        assert!(cache.put(b"k4".to_vec(), b"v4".to_vec()));
        assert_eq!(cache.get(b"k3"), None);
        assert_eq!(cache.get(b"k1"), Some(b"v1_new".to_vec()));
        assert_eq!(cache.get(b"k4"), Some(b"v4".to_vec()));
    }

    #[test]
    fn scoped_ticketer_isolates_tickets_between_sessions() {
        let base = Ticketer::new().unwrap();
        let session_a = ScopedTicketer::new(base.clone());
        let session_b = ScopedTicketer::new(base);

        let plaintext = b"tls-session-state";
        let ticket_a = session_a.encrypt(plaintext).expect("encrypt ticket for session A");

        assert_eq!(session_a.decrypt(&ticket_a).as_deref(), Some(plaintext.as_slice()));
        assert_eq!(session_b.decrypt(&ticket_a), None);
        assert!(format!("{session_a:?}").contains("<redacted>"));
    }

    #[test]
    fn for_control_connection_disables_early_data() {
        let certs = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/resources/ftps/server.pem");
        let key = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/resources/ftps/server.key");
        let base = new_config(certs, key, TlsFlags::V1_3 | TlsFlags::RESUMPTION_SESS_ID, FtpsClientAuth::Off, "").unwrap();
        let mut with_early_data = (*base).clone();
        with_early_data.max_early_data_size = 4096;

        let config = FtpsConfig::On {
            tls_config: Arc::new(with_early_data),
        };
        match config.for_control_connection() {
            FtpsConfig::On { tls_config } => assert_eq!(tls_config.max_early_data_size, 0),
            other => panic!("expected FtpsConfig::On, got {other:?}"),
        }
    }
}
