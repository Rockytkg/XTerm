# Changelog

### libunftp 0.27.2

- Retry another passive port when listening on a selected port fails. Concurrent
  Linux `PASV` sessions can otherwise choose the same port, leaving one control
  connection without a reply. Custom binder listen failures now receive `425`
  instead ([#679](https://github.com/Cloudinvoke/libunftp/pull/679)).
- Apply the `PROT` level in force when a transfer command is sent, so a data
  connection opened before a `PROT` change cannot silently transfer without the
  TLS protection the command requires
  ([#668](https://github.com/Cloudinvoke/libunftp/pull/668)).
- Accept IPv6 addresses in PROXY protocol mode, allowing IPv6 clients to reach
  servers behind a trusted proxy
  ([#669](https://github.com/Cloudinvoke/libunftp/pull/669)).
- Let `RNFR` rename symbolic links as entries with the filesystem back-end,
  including links with missing or out-of-root targets, while retaining root
  confinement ([#674](https://github.com/Cloudinvoke/libunftp/pull/674)).
- Resolve `MLSD` symlink facts through the stored link name, so listings describe
  the target consistently with `MLST`
  ([#670](https://github.com/Cloudinvoke/libunftp/pull/670)).
- Refresh compatible HTTP/TLS and logging dependencies before publication so
  new consumers pick up current patch releases without a separate dependency
  update.

### unftp-core 0.1.3

- Redact password contents from `Credentials` debug output, including logs made
  by third-party authentication back-ends
  ([#667](https://github.com/Cloudinvoke/libunftp/pull/667)).
- Add a defaulted `StorageBackend::symlink_metadata` method so back-ends can
  describe a link itself for `RNFR` without breaking existing implementations
  ([#674](https://github.com/Cloudinvoke/libunftp/pull/674)).

### unftp-sbe-fs 0.4.3

- Follow symbolic links for ordinary metadata and listing facts, matching file
  transfers and allowing clients to inspect linked targets
  ([#670](https://github.com/Cloudinvoke/libunftp/pull/670)).
- Rename symbolic links themselves, including dangling links, without moving
  their targets or allowing a rename outside the configured root
  ([#674](https://github.com/Cloudinvoke/libunftp/pull/674)).

### unftp-auth-rest 0.3.3

- Add `RestUserDetailProvider` to `unftp-auth-rest` so applications can fetch account
  settings such as home directories and enabled status from an HTTP API after login
  credentials are validated. It works with any authenticator. A caller-supplied
  decoder maps the response into the application's `UserDetail`, keeping the
  account schema and policy in the application
  ([#665](https://github.com/Cloudinvoke/libunftp/pull/665)).
- Reuse HTTP connections across account lookups, encode usernames in request URLs,
  and allow service credentials in request headers with redacted values in
  diagnostics. A five-second request deadline and a 1 MiB response-size limit
  protect logins from slow or oversized responses. Both limits are configurable.
  HTTP 404 means the account is missing, and other non-success statuses fail the
  lookup before decoding the response
  ([#665](https://github.com/Cloudinvoke/libunftp/pull/665)).
- Add a runnable `rest_user_detail` example that shows how account settings can
  enable or disable new FTP sessions without restarting the server
  ([#665](https://github.com/Cloudinvoke/libunftp/pull/665)).

### unftp-auth-pam 0.4.0

- Replace `pam` with `nonstick2` to remove the unmaintained `users` dependency
  and its audit findings without dropping macOS support. Upgrading `pam` alone
  would have retained `users` and broken macOS builds
  ([#663](https://github.com/Cloudinvoke/libunftp/pull/663)).
- **BREAKING:** direct callers of `PamAuthenticator::authenticate` must run it
  within a Tokio runtime. Native PAM transactions now run on blocking workers
  so slow system or directory authentication does not stall the async server.
  Applications using libunftp's Tokio server already satisfy this requirement
  ([#663](https://github.com/Cloudinvoke/libunftp/pull/663)).
- Preserve both password and account-policy checks so locked or expired accounts
  and required password changes remain rejected. Add native PAM and real FTP/FTPS
  coverage, including same-connection retries and exact-byte transfers, to catch
  regressions when changing wrappers
  ([#663](https://github.com/Cloudinvoke/libunftp/pull/663)).
- Exclude credentials from authentication tracing to prevent passwords appearing
  in instrumented calls ([#663](https://github.com/Cloudinvoke/libunftp/pull/663)).

### libunftp 0.27.1

- [#661](https://github.com/Cloudinvoke/libunftp/pull/661) Support `EPSV` in pooled listener mode, on IPv4 and
  IPv6 control connections, and list it in `FEAT` again. IPv6 clients of a pooled server can now open
  passive data connections.
- `EPSV` is refused with `502` in active-only mode, as `PASV` is, and `FEAT` leaves it out there ([#661](https://github.com/Cloudinvoke/libunftp/pull/661)).
- [#662](https://github.com/Cloudinvoke/libunftp/pull/662) Add `ServerBuilder::proxy_protocol_peer_filter`. In PROXY
  protocol mode it decides from each accepted connection's peer address, before anything is read, whether the
  connection is served. Refused connections are logged and closed, so their PROXY header is never trusted.

  **Action required for PROXY protocol deployments:** upgrading alone does not restrict peers.
  Configure `proxy_protocol_peer_filter` to allow only trusted proxy TCP source addresses, or
  enforce equivalent network access restrictions. Untrusted peers that can reach the listener
  can claim arbitrary client addresses, affecting IP-based authentication and failed-login controls.
  Allowing every loopback peer does not isolate the proxy from other local processes. For same-host
  isolation, use exact source endpoints reserved by the proxy or OS-level access restrictions.
- Verify that rejected PROXY peers are closed even when they send no bytes.
- Pass the selected crypto provider explicitly to rustls client-certificate verifier builders
  ([#662](https://github.com/Cloudinvoke/libunftp/pull/662)).

### libunftp 0.27.0

- **BREAKING**: Move `SiteCommandHandler` and `SiteCommandContext` into `unftp_core::site`,
  and move `Reply` and `ReplyCode` into `unftp_core::controlchan`. The existing
  `libunftp::options` imports still work. SITE extension crates can now depend on
  `unftp-core` and use libunftp as a dev-dependency for server examples and tests.
  This builds on the SITE handler API introduced in [#571](https://github.com/Cloudinvoke/libunftp/pull/571)
  and the session context added in [#604](https://github.com/Cloudinvoke/libunftp/pull/604)
  ([#652](https://github.com/Cloudinvoke/libunftp/pull/652)).
  - `SiteCommandContext` no longer exposes `logger`. Drop the logger argument from
    `SiteCommandContext::new`. Handlers that log can receive a logger at construction
    and use `ctx.trace_id()` to correlate records with the session.
  - Context fields are private. Replace field access with `arguments()`, `storage()`,
    `user()`, `username()`, `command()`, `cwd()`, `source_ip()`, and `trace_id()`.
    Use `with_*` methods to construct fixtures. Clone the context to retain it in a
    background task; storage and user types need not implement `Clone`
    ([#660](https://github.com/Cloudinvoke/libunftp/pull/660)).
  - `Reply::CodeAndMsg::msg` now holds a `ReplyLine` and `Reply::MultiLine::lines`
    holds a `Vec<ReplyLine>`. Use `ReplyLine::new` to reject CR and LF in a line and
    `as_str()` to read its text. The `Reply` constructors render embedded CR and LF
    as visible escapes. Replace `Reply::new_with_string` with `Reply::new`, which now
    accepts owned and borrowed text.
  - `ReplyCode` is now `#[non_exhaustive]`. Add a wildcard arm to exhaustive matches.
    `Reply::is_positive()` has been removed.
  - Removed the internal markers `ReplyCode::NoReply`, `GroupPreliminaryReply`, and
    `GroupPositiveCompletion`. Use `Reply::none()` to suppress a reply.
  - The public `ReplyCode::TLS_NEGOTIATION_FAILED` alias has been removed.
    Use `ReplyCode::UnsupportedNetworkProtocol` for the same numeric reply code, `522`.
- Advertise each custom `SITE` subcommand registered through `ServerBuilder::site_command`
  as `SITE <NAME>` in the [RFC 2389](https://www.rfc-editor.org/rfc/rfc2389#section-3.2)
  `FEAT` reply, so clients can discover it without probing. Existing registrations are
  advertised without code changes ([#657](https://github.com/Cloudinvoke/libunftp/pull/657)).
- **BREAKING**: Answer `HELP SITE` and `HELP SITE <NAME>`, also accepted as
  `SITE HELP [<NAME>]`, as described in [RFC 959 §4.1.3](https://www.rfc-editor.org/rfc/rfc959#section-4.1.3)
  ([#659](https://github.com/Cloudinvoke/libunftp/pull/659)). The reply lists the `SITE`
  subcommands available to the logged-in user, including `SITE MD5`, and describes one
  subcommand with its usage. Unknown names get `502`. `HELP SITE` requires login, and the
  text set with `ServerBuilder::help_text` no longer answers it.
  - `SiteCommandHandler` has a new required method, `help`, which returns a
    `SiteCommandHelp`. Implement it to describe the command, for example
    `SiteCommandHelp::new("Show the hash of a file").with_usage("[<algorithm>] <path>")`.
  - `HELP` is now reserved: `ServerBuilder::site_command("HELP", ...)` makes `build()`
    return an error, as `MD5` already did.
- Include the space after the numeric code when a single-line reply has empty text,
  as specified by [RFC 959 §4.2](https://www.rfc-editor.org/rfc/rfc959.html#section-4.2).
  `MLST` returns `550` for paths containing CR or LF instead of emitting a malformed
  facts line ([#652](https://github.com/Cloudinvoke/libunftp/pull/652)).
- [#598](https://github.com/Cloudinvoke/libunftp/issues/598) Leave `EPSV` out of the `FEAT` reply in pooled listener
  mode, where the command is refused with `502` ([#654](https://github.com/Cloudinvoke/libunftp/pull/654)).

- Replace chrono with time internally and handle unrepresentable modification dates
  without panicking. `LIST` uses an unknown-date placeholder, machine listings omit
  the unrepresentable modification fact, and `MDTM` replies with `550`
  ([#651](https://github.com/Cloudinvoke/libunftp/pull/651), [#656](https://github.com/Cloudinvoke/libunftp/pull/656)).
- Depend on the published `unftp-core` 0.1.2.

### unftp-core 0.1.2

- Add custom SITE extension interfaces (`SiteCommandHandler`, `SiteCommandContext`, and `SiteCommandHelp`) and shared control reply types (`Reply`, `ReplyCode`, and `ReplyLine`). Extension crates can depend on core without depending on the server ([#652](https://github.com/Cloudinvoke/libunftp/pull/652), [#659](https://github.com/Cloudinvoke/libunftp/pull/659)).
- Give SITE contexts borrowed accessors and construction methods. Contexts can be cloned for background tasks without requiring storage backends or user types to implement `Clone` ([#660](https://github.com/Cloudinvoke/libunftp/pull/660)).
- Replace internal chrono usage with time and handle out-of-range modification timestamps without panicking ([#651](https://github.com/Cloudinvoke/libunftp/pull/651)).
- Clarify that `Metadata::is_file` identifies regular files retrievable with `RETR`; the server rejects `SIZE` for other entries. Existing authentication and storage trait signatures are unchanged ([#627](https://github.com/Cloudinvoke/libunftp/pull/627)).

### unftp-sbe-fs 0.4.2

- [#612](https://github.com/Cloudinvoke/libunftp/pull/612) Stop reading a filesystem listing when its client disconnects without panicking.
- Update compatible dependencies and integration tests to use OS-assigned control ports.

### unftp-auth-jsonfile 0.4.2

- [#636](https://github.com/Cloudinvoke/libunftp/pull/636) Match `allowed_ip_ranges` for an IPv4 client
  of a dual-stack listener (`[::]`), whose address arrives IPv4-mapped (`::ffff:a.b.c.d`). It was refused with
  `IpDisallowed`.
- Update compatible dependencies.

### libunftp 0.26.0

- [#646](https://github.com/Cloudinvoke/libunftp/pull/646) On Windows, don't set `SO_REUSEADDR` on passive
  data ports in legacy passive mode. There it let two sessions listen on the same port, so a data connection could
  reach the wrong session or be reset.
- **BREAKING**: [#621](https://github.com/Cloudinvoke/libunftp/pull/621) Enforce TLS session reuse on FTPS data connections by default to prevent data
  connection stealing ([#320](https://github.com/Cloudinvoke/libunftp/issues/320)). Data
  connections using TLS must now resume a TLS session established on the same control connection;
  otherwise the transfer is rejected with `522 TLS session reuse required on data connection`
  ([RFC 4217 §10.2](https://www.rfc-editor.org/rfc/rfc4217#section-10.2)) while keeping the control
  connection open.
  - Added `options::FtpsSessionReuse` (`Required` by default, or `Optional`) and
    `ServerBuilder::ftps_session_reuse`, which also accepts a `bool`. Servers that must support
    legacy FTPS clients without TLS session resumption can opt out with
    `.ftps_session_reuse(FtpsSessionReuse::Optional)` or `.ftps_session_reuse(false)`.
  - `ServerBuilder::build()` now returns a configuration error when FTPS and
    `FtpsSessionReuse::Required` are both active but neither `TlsFlags::RESUMPTION_SESS_ID` nor
    `TlsFlags::RESUMPTION_TICKETS` (nor a custom ticketer/session store via `ftps_manual`) is
    enabled.
  - Isolated TLS session caches and session tickets per control connection so a session or ticket
    from one control connection cannot be replayed on another, forced `max_early_data_size = 0` to
    prevent 0-RTT replay, and removed the 5-minute idle cache expiry (and the `moka` dependency) so
    long-lived control connections do not lose resumption state mid-session. Note for experimental
    `ftps_manual` callers: any custom `StoresServerSessions` implementation with `can_cache() == true`
    is now replaced by the isolated per-connection cache.
  - Dropped `TlsFlags::RESUMPTION_TICKETS` from `TlsFlags::default()` (keeping
    `TlsFlags::RESUMPTION_SESS_ID`, which handles both TLS 1.2 session IDs and TLS 1.3 stateful
    tickets in the per-connection cache) so long-lived control connections do not fail after
    `rustls`'s 6–12 hour ticket key rotation.
  - Verified that mTLS data connections present the same client certificate chain as their control
    connection, added a 30-second TLS handshake timeout and graceful `522` error handling on data
    connections (replacing `.unwrap()` panics), rejected `PROT P` with `534` on plaintext control
    connections when reuse is required, and updated legacy passive mode to skip mismatched-IP
    connections until the passive accept deadline instead of aborting the listener.
- [#627](https://github.com/Cloudinvoke/libunftp/pull/627) Return `550 Not a plain file` from
  `SIZE` when `Metadata::is_file()` is `false` (such as for directories), instead of replying
  with `213` and the stat length ([#626](https://github.com/Cloudinvoke/libunftp/issues/626)).
- [#615](https://github.com/Cloudinvoke/libunftp/pull/615) Refuse a `PORT` that names an address other than the client's own, or a port below 1024, with
  `501` and without connecting ([RFC 2577](https://www.rfc-editor.org/rfc/rfc2577)). Before, in
  active mode the server connected to any address a client named, so a client could probe the
  ports of other hosts through it. Also align the data-channel peer IP check with the PROXY header
  client address so active and passive transfers work in proxy protocol mode when the proxy IP
  differs from the client IP.
- [#616](https://github.com/Cloudinvoke/libunftp/pull/616) Fix active mode for an IPv4 client of a dual-stack listener (`[::]`): its data connection was
  closed as coming from another address than the control connection, and the transfer got no
  final reply.
- [#610](https://github.com/Cloudinvoke/libunftp/pull/610) Fix proxy protocol mode using the load balancer's
  address instead of the client address from the PROXY header. The JSON-file authenticator's
  `allowed_ip_ranges` now match client addresses rather than the load balancer's.
  Thanks to [@abeljouve](https://github.com/abeljouve).

- [#635](https://github.com/Cloudinvoke/libunftp/pull/635) Add the FTPS `CCC` command to clear the control channel after authentication.
- [#631](https://github.com/Cloudinvoke/libunftp/pull/631) Enforce configured data-channel TLS policy for every transfer command.
- [#634](https://github.com/Cloudinvoke/libunftp/pull/634) Return `530` for unauthenticated data commands before checking data TLS policy.
- [#617](https://github.com/Cloudinvoke/libunftp/pull/617) Support extended active FTP connections with `EPRT`.
- [#638](https://github.com/Cloudinvoke/libunftp/pull/638) Fix `PASV` for IPv4 clients on dual-stack listeners; [#639](https://github.com/Cloudinvoke/libunftp/pull/639) reject `PASV` over IPv6 in pooled mode without panicking.
- [#643](https://github.com/Cloudinvoke/libunftp/pull/643) Accept a prebound FTP control listener.
- [#613](https://github.com/Cloudinvoke/libunftp/pull/613) Allow repeated calls to `Server::service` and share failed-login state ([#630](https://github.com/Cloudinvoke/libunftp/pull/630)) and the configured binder across connections.
- [#649](https://github.com/Cloudinvoke/libunftp/pull/649) Update compatible dependencies.

### libunftp 0.25.1

- [#607](https://github.com/Cloudinvoke/libunftp/pull/607) Keep the control connection open after
  an invalid command parameter receives a `501` reply.
- [#609](https://github.com/Cloudinvoke/libunftp/pull/609) Add `ServerBuilder::help_text` to
  customize the multiline `HELP` reply. Reject carriage returns and line feeds within each
  configured line at build time.
- Update compatible dependencies (`bytes`, `nix`, and `uuid`).

### libunftp 0.25.0

- [#602](https://github.com/Cloudinvoke/libunftp/pull/602) Move libunftp and unFTP from bol.com to [CloudInvoke](https://github.com/Cloudinvoke).
  The GitHub repository is now [Cloudinvoke/libunftp](https://github.com/Cloudinvoke/libunftp).
- **BREAKING**: [#604](https://github.com/Cloudinvoke/libunftp/pull/604) Add the current directory,
  client IP, and trace ID to custom `SITE` command contexts. `SiteCommandContext` is now
  `#[non_exhaustive]`, so code constructing it with a struct literal must use
  `SiteCommandContext::new` instead.
- [#606](https://github.com/Cloudinvoke/libunftp/pull/606) Start TLS on the control channel right after the
  `234` reply to `AUTH TLS`, so a client that sends its ClientHello at once is no longer answered in plain text
  ([#605](https://github.com/Cloudinvoke/libunftp/issues/605)).
- Reject buffered command lines exceeding 8192 bytes without a newline, replying with `500` and closing the connection.
- Reject oversized PROXY protocol headers without panicking and time out incomplete headers after five seconds.
- Depend on `unftp-core` 0.1.1 and update dependencies.
- Fix README links, logo rendering, and examples.

### unftp-auth-jsonfile 0.4.1, unftp-auth-pam 0.3.1, unftp-auth-rest 0.3.2, unftp-sbe-fs 0.4.1, unftp-sbe-gcs 0.3.2

- Depend on `unftp-core` 0.1.1 and update dependencies.
- [#601](https://github.com/bolcom/libunftp/pull/601) Upgrade `base64` to 0.23.1 for the JSON-file
  authenticator, and the filesystem backend's test dependencies to `nix` 0.31.3
  and `rstest` 0.28.0.
- Expand backend READMEs, correct documentation links and examples, and clarify JSON-file
  certificate matching and PBKDF2 salt generation.

### unftp-core 0.1.1

- [#601](https://github.com/bolcom/libunftp/pull/601) Upgrade `unftp-core`'s `md-5` dependency to 0.11.0 while preserving
  the default storage implementation's 32-character lowercase hexadecimal MD5 output.
- [#595](https://github.com/bolcom/libunftp/pull/595) Clarify authentication and storage contracts,
  correct rustdoc links, and improve the README in `unftp-core`. Public trait signatures are unchanged.
- [#602](https://github.com/Cloudinvoke/libunftp/pull/602) Update repository and author metadata, and use an absolute URL for the README logo so it displays on crates.io.
- Explain prominently that backend implementers should use `unftp-core`.

### unftp-auth-rest v0.3.1

- [#592](https://github.com/bolcom/libunftp/pull/592) Require patched `rustls-webpki` 0.103.16 or later
  to reject compromised eMudhra intermediate CA keys
  ([RUSTSEC-2026-0382](https://rustsec.org/advisories/RUSTSEC-2026-0382)).
- Upgrade dependencies, including `regex` 1.13.1.

### unftp-sbe-gcs v0.3.1

- [#592](https://github.com/bolcom/libunftp/pull/592) Require patched `rustls-webpki` 0.103.16 or later
  to reject compromised eMudhra intermediate CA keys
  ([RUSTSEC-2026-0382](https://rustsec.org/advisories/RUSTSEC-2026-0382)).
- [#601](https://github.com/bolcom/libunftp/pull/601) Upgrade `base64` to 0.23.1 and other dependencies.

### libunftp 0.24.0

- [#583](https://github.com/bolcom/libunftp/pull/583) Document custom `SITE` commands in the README,
  list `unftp-site-hash` as an extension, and recommend the `unftp-site-*` prefix for extension crates.
- [#592](https://github.com/bolcom/libunftp/pull/592) Require patched `rustls-webpki` 0.103.16 or later in
  libunftp to reject compromised eMudhra intermediate CA keys
  ([RUSTSEC-2026-0382](https://rustsec.org/advisories/RUSTSEC-2026-0382)).
- [#582](https://github.com/bolcom/libunftp/pull/582) End a PROXY protocol header read with an
  unexpected EOF error when the peer closes before sending a complete header, avoiding an endless
  read loop.
- **BREAKING**: [#569](https://github.com/bolcom/libunftp/pull/569) Include the FTP working directory in
  `DataEvent::Got` (`RETR`) and `DataEvent::Put` (`STOR` and `APPE`) paths. For example, uploading
  `photo.jpg` in `/uploads` now reports `/uploads/photo.jpg` instead of `photo.jpg`; at the FTP root
  it reports `/photo.jpg`. Listeners that compare paths or construct storage keys from them must
  handle paths rooted at the user's FTP root rather than raw command arguments. These paths are
  not backend filesystem paths or object URLs, and are not canonicalized. Delete, rename, and
  directory events already use this convention.
- [#578](https://github.com/bolcom/libunftp/pull/578) and
  [#594](https://github.com/bolcom/libunftp/pull/594) Preserve leading, embedded, and trailing
  whitespace in `LIST` pathnames, including after options and `--`.
- [#601](https://github.com/bolcom/libunftp/pull/601) Upgrade `nix` to 0.31.3.

### libunftp 0.23.1

- [#571](https://github.com/bolcom/libunftp/pull/571) Add custom `SITE` subcommands through `ServerBuilder::site_command` and the public
  `SiteCommandHandler`, `SiteCommandContext`, `Reply`, and `ReplyCode` types in `libunftp::options`.
  Handlers run after authentication and receive the command arguments, user details, storage backend,
  and session logger. The built-in `SITE MD5` remains available. Unknown `SITE` subcommands
  now return `502` instead of `500`.
- [#576](https://github.com/bolcom/libunftp/pull/576) Validate custom `SITE` registrations when building the server: reject invalid names, duplicate
  names (case-insensitive), attempts to replace `MD5`, and registrations made before calling
  `user_detail_provider`.
- [#573](https://github.com/bolcom/libunftp/pull/573) Fix a panic when encoding multiline replies containing blank lines.
- [#568](https://github.com/bolcom/libunftp/pull/568) Use the accepted control connection's local address in pooled listener mode, including when the
  listener binds to a wildcard address.
- Update dependencies, including [#567](https://github.com/bolcom/libunftp/pull/567) and
  [#574](https://github.com/bolcom/libunftp/pull/574), and expand tests and documentation for custom
  `SITE` commands ([#571](https://github.com/bolcom/libunftp/pull/571)).
  Consumers pinning `async-trait` below 0.1.92 must update that pin to resolve dependencies.

### libunftp 0.23.0, unftp-auth-jsonfile v0.4.0, unftp-auth-pam v0.3.0, unftp-auth-rest v0.3.0, unftp-sbe-fs v0.4.0, unftp-sbe-gcs v0.3.0

- **BREAKING**: Introduced `unftp-core` and moved backend-facing auth/storage traits and types there.
  Backends now depend on `unftp-core` directly and `libunftp` depends on this core crate. Backends
  depending on `libunftp` will no longer compile. For those, updating Cargo.toml to use `unftp-core` should be
  sufficient though, as no other code level breaking changes were introduced.
- **BREAKING**: Updated backend crates in this repository to use `unftp-core` and removed the `ServerExt`
  helpers in the `unftp-sbe-*` crates. Examples now use `ServerBuilder` directly. This was needed to avoid
  these back-ends to depend on `libunftp`.
- Bump versions for `unftp-auth-*` and `unftp-sbe-*` crates to reflect the API split.

### libunftp 0.22.0

- [#550](https://github.com/bolcom/libunftp/pull/550) Split Authenticators from the Subject Resolving (UserDetail
  Providing) concern:
    - **BREAKING**: Refactored `Authenticator` trait to be non-generic and return `Principal` instead of a generic
      `User`
      type. This decouples authentication (verifying credentials) from user detail retrieval (obtaining full user
      information).
    - Introduced `Principal` struct representing an authenticated user's identity (username). This is the minimal
      information returned by authentication.
    - Introduced `UserDetailProvider` trait to convert a `Principal` into a full `UserDetail` implementation. This
      allows
      authentication and user detail lookup to be separated.
    - Introduced `AuthenticationPipeline` struct that combines an `Authenticator` and a `UserDetailProvider` to provide
      a
      complete authentication flow.
    - Added `DefaultUserDetailProvider` implementation that returns `DefaultUser` for convenience.
    - **BREAKING**: Updated all `unftp-auth-*` crates (`unftp-auth-jsonfile`, `unftp-auth-pam`, `unftp-auth-rest`) to
      use
      the new non-generic `Authenticator` trait.
    - Updated all examples and tests to use the new authentication pattern.
- [#551](https://github.com/bolcom/libunftp/pull/551) Let authenticators know the FTP Command channel TLS state
- [#553](https://github.com/bolcom/libunftp/pull/553) Introduced a new "pooled listener" mode
  (.pooled_listener_mode()) for high-traffic servers.
    - This mode improves passive connection performance and security by pre-binding all passive ports.
    - Fixed a memory leak in the passive port Switchboard (used by Pooled and Proxy modes). A new scavenger task now
      cleans up expired and orphaned port reservations.
    - Fixed the PORT command (Active Mode) so that it now works correctly in all listener modes.
    - Fixed that the EPSV command is now correctly disabled in Proxy Protocol mode where it is not (yet) supported.
- **BREAKING**: Removed the deprecated `Server::new` and `Server::with_authenticator` methods. The `ServerBuilder`
  struct should be used instead.

### libunftp 0.21.1

- Compile against Rust 1.92.0 in CI
- [#547](https://github.com/bolcom/libunftp/pull/547) Put metrics and proxy-protocol functionality behind features (
  `prometheus` and `proxy_protocol`).
- [#548](https://github.com/bolcom/libunftp/pull/548) Fix error message typos
- [#541](https://github.com/bolcom/libunftp/pull/541) Initial MLSD (Machine List Directory) command implementation (RFC
    3659)
- [#541](https://github.com/bolcom/libunftp/pull/541) Fix MLST output formatting
- [#541](https://github.com/bolcom/libunftp/pull/541) Fix MLSx facts must have a terminating semicolon according to RFC
  3659 section 7.2
- [#541](https://github.com/bolcom/libunftp/pull/541) Fix wrong use of metadata.uid() instead of metadata.gid()
- [#540](https://github.com/bolcom/libunftp/pull/540) Fix build with "ring" instead of "aws_lc_rs" feature
- Implement 550 error code for RNFR command
- Bump dependencies

### unftp-sbe-gcs v0.2.8

- Upgrade to libunftp v0.21.0
- Upgrade dependencies

### unftp-sbe-fs v0.3.0

- Upgrade to libunftp v0.21.0
- Breaking: Don't panic during Filesystem::new
- Upgrade dependencies

### unftp-auth-jsonfile v0.3.6, unftp-auth-pam v0.2.7, unftp-auth-rest v0.2.8

- Upgrade to libunftp v0.21.0
- Upgrade dependencies

### libunftp 0.21.0

- Upgraded dependencies
- Compiling against Rust 1.85.0
- Bumped codebase to Edition 2024
- [#531](https://github.com/bolcom/libunftp/pull/531) Implement EPSV FTP command
- [#533](https://github.com/bolcom/libunftp/pull/533) BREAKING: Make passive port range inclusive
- [#519](https://github.com/bolcom/libunftp/pull/519) Create new `ring` feature to use `ring` over `aws-lc-rs`
- [#536](https://github.com/bolcom/libunftp/pull/536) Implement MLST command
- Add `ftps_manual` method to ServerBuilder, hiding it behind a `experimental` feature.

### libunftp 0.20.3

_tag: libunftp-0.20.3_

- [#528](https://github.com/bolcom/libunftp/pull/528) Fix to enable socket reuse that caused 425 errors in passive mode

## 2024-12-15 Release of all crates

### libunftp 0.20.2

_tag: libunftp-0.20.2_

- Upgraded dependencies

### unftp-auth-jsonfile v0.3.5, unftp-auth-pam v0.2.6

- Compiled against libunftp v0.20.2
- Upgraded dependencies

### unftp-auth-rest v0.2.7

- [520](https://github.com/bolcom/libunftp/pull/520) Allow https for auth rest url
- Compiled against libunftp v0.20.2
- Upgraded dependencies

### unftp-sbe-fs v0.2.6, unftp-sbe-gcs v0.2.7

- Compiled against libunftp v0.20.2
- Upgraded dependencies

### libunftp 0.20.1

- Fixed a build issue on Windows
- Upgraded dependencies
- Fixed examples on FreeBSD

### unftp-auth-jsonfile v0.3.4, unftp-auth-pam v0.2.5, unftp-auth-rest v0.2.5

- Compiled against libunftp v0.20.0
- Upgraded dependencies

### unftp-sbe-fs v0.2.5

- Compiled against libunftp v0.20.0
- Fixed the format of the LIST command
- Upgraded dependencies

### unftp-sbe-gcs v0.2.6

- Compiled against libunftp v0.20.0
- Fix listing when root path is set (#509)
- Upgraded dependencies

### libunftp 0.20.0

_tag: libunftp-0.10.0_

- Compile against Rust 1.78.0
- Added support for Capsicum on FreeBSD (#481)
- Fixed proxy protocol issue #494 when removing stale data channel
- Upgraded dependencies
- Code cleanup and documentation improvements
- BREAKING: Introduced a new `ServerBuilder` struct to build the `Server`.

### libunftp 0.19.1

_tag: libunftp-0.19.1_

- Upgraded dependencies

### unftp-auth-rest v0.2.4

- [#492](https://github.com/bolcom/libunftp/pull/492) Added source IP parameter support
- compiled against libunftp v0.19.1

### unftp-auth-jsonfile v0.3.3, unftp-auth-pam v0.2.4

- compiled against libunftp v0.19.1

### unftp-sbe-fs v0.2.4, unftp-auth-pam v0.2.5

- compiled against libunftp v0.19.1

### libunftp 0.19.0

_tag: libunftp-0.19.0_

- [#471](https://github.com/bolcom/libunftp/pull/471) Added unFTP documentation link to help command output
- Include libunftp version in help command output
- [#470](https://github.com/bolcom/libunftp/pull/470) Fixed issue with modified datetime formatting for `Fileinfo` where
  old
  dates didn't render correctly.
- [#482](https://github.com/bolcom/libunftp/pull/482) Fixed RUSTSEC-2023-0052
- Compile against Rust 1.72.0
- BREAKING: Upgrade to latest bitflags dependency. Bitflags are exposed in the API
  for the TlsFlags option.
- Improved tests
- Upgraded dependencies

### unftp-sbe-gcs v0.2.3

- [#449](https://github.com/bolcom/libunftp/pull/449) GCS Backend has had a cleanup (deduplication, modularization)
- [#461](https://github.com/bolcom/libunftp/pull/461) Better GCS error mapping to FTP and convey the causing
- [#465](https://github.com/bolcom/libunftp/pull/465) Handle paginated results for LIST fixing issue #464
- [#466](https://github.com/bolcom/libunftp/pull/465) Fixed an (unreleased) issue regarding root directory affecting
  list and cwd
- [#467](https://github.com/bolcom/libunftp/pull/467) Added more verbose error details for HTTP responses with error
  body
- [#478](https://github.com/bolcom/libunftp/pull/468) Fixed CWD on / error when the directory was empty

### libunftp 0.18.9

_tag: libunftp-0.18.9_

- [#461](https://github.com/bolcom/libunftp/pull/461) Cleaned INFO log output
- [#461](https://github.com/bolcom/libunftp/pull/461) New metrics (ftp_transferred_total, ftp_sent_bytes,
  ftp_received_bytes)
- [#461](https://github.com/bolcom/libunftp/pull/461) Useful new log messages such as data command summary with transfer
  speed
- [#461](https://github.com/bolcom/libunftp/pull/461) Fixed bug where REST command didn't work correctly
- [#461](https://github.com/bolcom/libunftp/pull/461) Various other bug fixes (RETR reply on missing data connection,
  mapping to correct ftp errors)
- [#458](https://github.com/bolcom/libunftp/pull/458), [66756f1](https://github.com/bolcom/libunftp/commit/66756f1af19515c2df65fa58518d7c874fb2497a)
  Added partial support for FTP Active Mode. See `Server::active_passive_mode`
- [#453](https://github.com/bolcom/libunftp/pull/453) Added support for the BYE command
- Upgraded dependencies and Rust version

## 2023-01-25 Release of all crates

### libunftp 0.18.8

_tag: libunftp-0.18.8_

- Upgraded dependencies

### unftp-sbe-gcs v0.2.2

- [#384](https://github.com/bolcom/libunftp/issues/384) Implemented caching of the access token for GCS
- Upgraded dependencies
- compiled against libunftp v0.18.8

### unftp-auth-jsonfile v0.3.1, unftp-auth-{rest,pam} v0.2.2

- Upgraded dependencies
- compiled against libunftp v0.18.8

### 2022-12-07 unftp-auth-jsonfile v0.3.0

- [#441](https://github.com/bolcom/libunftp/issues/441) JsonFile authenticator: support gzipped and base64-encoded file

### 2022-10-26 libunftp 0.18.7

- [#430](https://github.com/bolcom/libunftp/pull/430) Fix issue with proxy protocol hash construction
- [#432](https://github.com/bolcom/libunftp/pull/432) Show Trace ID as hex in debug output
- [#434](https://github.com/bolcom/libunftp/issues/434) Time out if client doesn't connect on data port after PASV
- Upgraded dependencies

### 2022-09-25 libunftp 0.18.6

- [#429](https://github.com/bolcom/libunftp/pull/429) Await proxy protocol header in a separate task, fixes
  issue [#208](https://github.com/bolcom/libunftp/issues/208)
- [#428](https://github.com/bolcom/libunftp/pull/428) Support Elliptic Curve Private Keys
- Upgraded dependencies

## 2022-06-25 Release of all crates

### unftp-auth-gcs v0.2.1

_tag: unftp-auth-jsonfile-0.2.1_

- [#416](https://github.com/bolcom/libunftp/pull/416) GCS support for `RMD`. Plus `CWD` now checks target directory
  existence
- [#415](https://github.com/bolcom/libunftp/pull/415) Support directory timestamps in GCS. To resolve issues with some
  UI FTP clients, such as Cyberduck

### unftp-auth-* v0.2.1

- compiled unftp-auth-pam against libunftp v0.18.5
- compiled unftp-auth-rest against libunftp v0.18.5

### unftp-sbe-* v0.2.1

- compiled unftp-sbe-fs against libunftp v0.18.5
- compiled unftp-sbe-gcs against libunftp v0.18.5

### 2022-06-24 libunftp 0.18.5

_tag: libunftp-0.18.5_

- [#414](https://github.com/bolcom/libunftp/pull/414) Fixed path display issues for Windows clients.
- [#413](https://github.com/bolcom/libunftp/pull/413) Fixed issue where the `OPTS UTF8` command was not handled
  correctly
  as seen with the FTP client included in Windows Explorer.
- Upgraded dependencies

## 2022-01-21 libunftp 0.18.4

_tag: libunftp-0.18.4_

- [#343](https://github.com/bolcom/libunftp/pull/343), anti - brute force password guessing feature, choose from
  different failed login attempts policies: deters
  successive failed login attempts based on IP, username or the combination of both
- [#403](https://github.com/bolcom/libunftp/pull/403), [#404](https://github.com/bolcom/libunftp/pull/404) Improved
  logging: The username and file path are logged in
  separate fields in more places.
- [#405](https://github.com/bolcom/libunftp/pull/405) Improved metrics: The `ftp_reply_total` and `ftp_error_total`
  counters now have new labels `event` and `event_type` to allow correlation with the event for which a reply is given
  or for which an error occurred.
- [#402](https://github.com/bolcom/libunftp/pull/402) Allow `OPTS UTF8 ..` without needing to authenticate.
- Upgraded dependencies

## 2022-01-21 libunftp 0.18.3

_tag: libunftp-0.18.3_

- [#394](https://github.com/bolcom/libunftp/pull/394) Implemented a new API (`Server.notify_data`
  and `Server.notify_presence`)
  to allow listening for file events.
- Upgraded dependencies

## 2021-09-25 libunftp 0.18.2

_tag: libunftp-0.18.2_

- [#386](https://github.com/bolcom/libunftp/issues/386) Implemented graceful shutdown through the
  Server.shutdown_indicator method.
- Upgraded to rustls v0.20.0
- Upgraded other minor dependency versions
- Testing improvements

## 2021-09-25 libunftp 0.18.1

_tag: libunftp-0.18.1_

- Replace futures with futures-util and use Tokio's mpsc channels
- [#371](https://github.com/bolcom/libunftp/pull/371), [#377](https://github.com/bolcom/libunftp/pull/377) Fixed an
  issue where rclone reported all file sizes as 0. The fix was to include the number of links to a file in the output
  to the client.
- Fixed a unit tests
- Upgraded dependencies
- [#379](https://github.com/bolcom/libunftp/pull/379) Fixed an issue where the `Permissions` struct could not be used
  even though it was public.
- [#380](https://github.com/bolcom/libunftp/pull/380), [#381](https://github.com/bolcom/libunftp/pull/381) Return STAT
  response as a multi-line in accordance with RFC 959 in order to fix an issue with the Cyberduck client.

## 2021-07-13 Release of all crates

### libunftp 0.18.0

_tag: libunftp-0.18.0_

- [#356](https://github.com/bolcom/libunftp/pull/356) Authenticators can now also take the connection source IP, and
  the client certificate chain into account in addition to the password when performing authentication.
- [#356](https://github.com/bolcom/libunftp/pull/356/files) **Breaking**: The `Authenticator::authenticate` method now
  takes a `Credentials` structure reference instead of a `str` reference for the second parameter.
- [#373](https://github.com/bolcom/libunftp/pull/373) **Breaking**: The `StorageBackend` methods were all changed to
  take a reference of a user (`&User`) instead of an optional reference to it (`&Option<User>`).
- Dependency upgrades and cleanups
- Fixed an issue where OPTS UTF8 returned the wrong FTP reply code
- [#361](https://github.com/bolcom/libunftp/issues/361) Don't allow consecutive PASS commands
- Added support for TLS client certificates
- [#358](https://github.com/bolcom/libunftp/pull/358/files) Added the ability for authenticators to do password-less
  authentication when the user presents a valid client certificate. See the `Authenticator.cert_auth_sufficient` method.

### unftp-auth-jsonfile v0.2.0

_tag: unftp-auth-jsonfile-0.2.0_

- Added support for per-user IP allow lists
- [#369](https://github.com/bolcom/libunftp/issues/369) Added support for per-user client certificate CN matching
- [#355](https://github.com/bolcom/libunftp/pull/355) Created a new Docker image that generates PBKDF2 keys for the
  authenticator.

### unftp-auth-* v0.2.0

- compiled unftp-auth-pam against libunftp v0.18.0
- compiled unftp-auth-rest against libunftp v0.18.0

### unftp-sbe-* v0.2.0

- compiled unftp-sbe-fs against libunftp v0.18.0
- compiled unftp-sbe-gcs against libunftp v0.18.0

## 2021-05-22 unftp-sbe-gcs v0.1.1

_tag: unftp-sbe-gcs-0.1.1_

- Added an extension trait that adds a `Server::with_gcs` constructor.
- Added support for the `SITE MD5` FTP command. Also
  see [Server::sitemd5](https://docs.rs/libunftp/0.17.4/libunftp/struct.Server.html#method.sitemd5) in libunftp.

## 2021-05-22 libunftp 0.17.4

_tag: libunftp-0.17.4_

- Added a new `SITE MD5` command that allows FTP clients to obtain the MD5 checksum of a remote file. The feature is
  disabled for anonymous users by default.
  See [Server::sitemd5](https://docs.rs/libunftp/0.17.4/libunftp/struct.Server.html#method.sitemd5).

## 2021-05-02 libunftp v0.17.3

_tag: libunftp-0.17.3_

- Added Mutual TLS support.

## 2021-05-01 unftp-auth-jsonfile v0.1.1

_tag: unftp-auth-jsonfile-0.1.1_

- Added support for PBKDF2 encoded passwords

## 2021-04-25 libunftp v0.17.2

_tag: libunftp-0.17.2_

- Fixed output formatting of the FEAT command.
- Fixed the SIZE command that wrongly took the REST restart position into account and also caused number overflows
  because of that.
- Removed panics that could happen when failing to load the TLS certificate or key, these errors are now propagated via
  the `Server::listen` method.
- Implemented TLS session resumption with server side session IDs.
- Implemented TLS session resumption with [tickets](https://tools.ietf.org/html/rfc5077).
- Added the `Server::ftps_tls_flags` method to allow switching TLS features on or off.

## 2021-04-18 libunftp v0.17.1

_tag: libunftp-0.17.1_

Changes in this release:

- [#327](https://github.com/bolcom/libunftp/issues/327) Allow PROT and PBSZ without requiring authentication.
- [#330](https://github.com/bolcom/libunftp/pull/330) Load TLS certificates only once at startup instead of on every
  connect.

## 2021-03-26 Newly splitted auth and storage back-ends

- Released [unftp-sbe-gcs](https://crates.io/crates/unftp-sbe-gcs)
- Released [unftp-sbe-fs](https://crates.io/crates/unftp-sbe-fs)
- Released [unftp-auth-jsonfile](https://crates.io/crates/unftp-auth-jsonfile)
- Released [unftp-auth-pam](https://crates.io/crates/unftp-auth-pam)
- Released [unftp-auth-rest](https://crates.io/crates/unftp-auth-rest)

## 2021-03-26 libunftp v0.17.0

_tag: libunftp-0.17.0_

The main focus of this release was the removal of contained authentication and storage back-ends from the libunftp crate
and into their own crates. As you can imagine this brings about breaking changes.

Source code for these crates can still be found in this repository under the `crates` directory.

Breaking Changes:

- Split the GCS back-end into crate [unftp-sbe-gcs](https://crates.io/crates/unftp-sbe-gcs)
- Split the Filesystem back-end into crate [unftp-sbe-fs](https://crates.io/crates/unftp-sbe-fs)
- Split the JSON file authenticator into crate [unftp-auth-jsonfile](https://crates.io/crates/unftp-auth-jsonfile)
- Split the PAM authenticator into crate [unftp-auth-pam](https://crates.io/crates/unftp-auth-pam)
- Split the REST authenticator into crate [unftp-auth-rest](https://crates.io/crates/unftp-auth-rest)
- Changed some public API names to adhere to Rust naming conventions:
    - PAMAuthenticator became PamAuthenticator
    - PassiveHost::IP became PassiveHost::Ip
    - PassiveHost::DNS became PassiveHost::Dns
    - RestError::HTTPStatusError became RestError::HttpStatusError
    - RestError::JSONDeserializationError became RestError::JsonDeserializationError
    - RestError::JSONSerializationError became RestError::JsonSerializationError
- The `Server::with_fs` method moved into the `ServerExt` extension trait of `unftp-sbe-fs`
- The `Server::with_fs_and_auth` method was removed. Use the `Server::with_authenticator` method instead.

Other changes:

- Upgraded outdated dependencies
