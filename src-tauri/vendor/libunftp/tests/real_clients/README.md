# Real FTP client interoperability (phase 1)

## Why this suite exists

Rust integration clients give us precise control over malformed commands and
TLS handshakes. They do not reproduce a shipping client's command ordering,
TLS session cache, reply parser, or shutdown behavior. This suite runs actual
curl, lftp, Python `ftplib`, and GNU wget processes against the library being
built. It catches interoperability regressions in the libunftp change that
introduces them, before a downstream application upgrades its dependency.

These are library tests, not unFTP executable/CLI/configuration tests. Phase 2
clients and pooled-listener coverage are deliberately outside this suite.

## Running locally and in CI

```sh
# Ubuntu prerequisites (OpenSSL creates disposable mTLS identities):
sudo apt-get install curl lftp wget python3 openssl
make test-interop
# Equivalent, or add a test-name filter to investigate a single client:
cargo test --test real_clients --test passive_listen_failure -- --ignored --nocapture
```

Every test is ignored by default. `cargo test --workspace` compiles the suite
but launches no client binaries. An explicit run fails clearly if a required
executable is missing; it never silently reduces coverage. The `interop` job
in `.github/workflows/rust.yml` installs and prints the client versions, then
runs the suite on Ubuntu for PRs and pushes to master.

Executables normally come from PATH. To select a specific build, set
`UNFTP_INTEROP_CURL`, `UNFTP_INTEROP_LFTP`, `UNFTP_INTEROP_WGET`,
`UNFTP_INTEROP_PYTHON3`, or `UNFTP_INTEROP_OPENSSL` to its executable path.
For example, on Apple Silicon with Homebrew curl:

```sh
UNFTP_INTEROP_CURL=/opt/homebrew/opt/curl/bin/curl make test-interop
```

Use an OpenSSL curl build for the complete CCC matrix. Apple's system curl
crashed with SIGSEGV in active CCC during development; selecting Homebrew curl
resolved it. This is an explicit executable choice, not an automatic fallback
that would hide which client was tested.

The PROXY protocol scenario requires IPv6 loopback and the `proxy_protocol`
feature, which is enabled by default.

## Coverage and why the assertions matter

| Test | Scenarios | Regression it detects |
| --- | --- | --- |
| `python_passive_listen_failure_preserves_session` (Linux, `passive_listen_failure.rs`) | Forced bind/listen collision for PASV and EPSV | Verifies ftplib receives exactly 425 and can issue NOOP on the same connection, rather than seeing EOF. |
| `curl_transfers` | Plain EPSV, PASV, EPRT, PORT; explicit TLS 1.2, TLS 1.3 and defaults; PROT P with required reuse; PROT C; active/passive CCC with both protections | Data socket setup and TLS resumption must still work after the control stream becomes plaintext. Every successful download must equal the original bytes. |
| `curl_epsv_through_tcp6_proxy` | IPv6 control and EPSV data connections through relays that send PROXY v1 TCP6 headers to libunftp over IPv4 | Verifies a real IPv6 client can follow the 229 reply through the proxy and receive the exact file bytes and a 226 completion reply. |
| `python_pam_authentication` | Plain FTP and FTPS: wrong password, unknown user, locked/expired account, and required password change (530); same-connection recovery (230); denied unauthenticated download; listing, upload and exact-byte downloads (226) | Verifies both PAM authentication and account policy, transaction cleanup after rejection, and transfer permissions through a real client. Runs in the dedicated PAM CI job with the fixture below. |
| `python_commands` | Plain/TLS upload, append, REST download, LIST/MLSD/MLST/NLST, rename, delete, MKD/RMD, SIZE/MDTM, active/passive; CCC with clear data | Exercises a full filesystem lifecycle and Python's strict TLS `unwrap()`. Checks listing names, MLST framing and missing-path rejection, size, resumed bytes and post-CCC PBSZ/PROT (503) and AUTH TLS (534). |
| `python_symlink_transfers` | APPE, RETR, SIZE and MDTM through filesystem symlinks (Unix) | APPE must use the target's size to preserve all existing bytes. RETR through both names must return the original bytes plus the append, SIZE and MDTM must describe the target, and both metadata commands must reply 550 for dangling links or targets outside the root. |
| `python_timestamp_ranges` | Synthetic out-of-range, epoch and pre-epoch metadata through MDTM, LIST, MLST and MLSD | Checks Python sees permanent MDTM rejection (550), can continue on the same control connection, and receives the LIST placeholder and omitted `modify` fact only for the unavailable timestamp. Uses a backend fixture because filesystem timestamp limits vary by platform. |
| `python_symlink_rename` | Unix only. Rename a link to a file and a dangling link. Reject an existing source outside the root and a destination outside the root, both reached through a link to the parent. | ftplib's `rename` requires 350 after RNFR, so a link whose target is missing must still be accepted. An existing outside file makes the source check test confinement. RNFR and RNTO must each return 550 for their respective outside paths, and the session must stay usable. The harness checks the links and file contents on disk. |
| `python_help_site` | `HELP SITE` before and after login, `HELP SITE <NAME>`, the `SITE HELP` alias, an unknown name, then a custom SITE command | Checks that Python's multiline reply parser accepts the indented listing and detail replies, receives 530 before login and 502 for an unknown name, and can keep using the control connection. |
| `python_empty_greeting` | Empty greeting followed by login and NOOP | Checks that the client receives the space after `220` and can continue using the control connection. |
| `lftp_transfers` | Explicit TLS 1.2, TLS 1.3 and defaults, optional reuse, with/without CCC | lftp uses its own buffering and shutdown sequence. Successful downloads must retain all bytes. |
| `lftp_ccc_reuse_policy` | CCC with PROT C/P under Required/Optional reuse | lftp discards its control TLS session after CCC. Required+P must produce 522; Optional+P and clear transfers must succeed. A generic nonzero exit is insufficient. |
| `wget_transfers` | Explicit TLS 1.2, TLS 1.3 and defaults; protected/clear data; TLS 1.2 required reuse | Exercises wget's FTPS handshake and resumption flag without weakening the server's required-reuse rule. See the TLS 1.3 limitation below. |
| `plain_clients_and_wget_restart` | Plain lftp/wget downloads, wget REST continuation | A seeded partial file must become exactly the source file: no duplicated prefix or truncation. |
| `python_ftps_policy` | Named-user CCC under All/Accounts control policy; clear data under All | A successful authenticated TLS login must not permit a policy downgrade. Expected reply is 534. |
| `clients_reject_clear_data_when_required` | curl, wget and lftp clear data under All | Checks the actual clients observe 534, rather than mistaking a connection error for policy enforcement. |
| `curl_mutual_tls` | Request/Require; trusted, untrusted and missing client identity | Request permits absence but rejects an invalid supplied identity. Require rejects both missing and untrusted identities. Valid certificates must transfer exact bytes. TLS alerts distinguish rejection from local command-line errors. |

FTPS policy is enforced when opening/using the data channel. `PROT C` itself
can return success; a subsequent PASV/EPSV/transfer is rejected with 534. The
Accounts scenario uses a named test account because anonymous users are exempt.

Wget's OpenSSL implementation saves `SSL_get0_session()` immediately after
connecting, before TLS 1.3 post-handshake tickets are processed. In the tested
build this prevents TLS 1.3 data-session resumption. We therefore enforce reuse
for wget's TLS 1.2 case and use Optional for its TLS 1.3/default cases. **Curl
still must pass Required for both versions**; the server policy is never
relaxed to accommodate wget. See the upstream
[OpenSSL transport implementation](https://github.com/mirror/wget/blob/master/src/openssl.c)
(`ssl_connect_wget`). This is the explicit limitation on the proposed matrix,
not a skipped test or a claim that wget resumes TLS 1.3 successfully.

## Harness design

Most tests use `tests/common.rs` to hold an OS-assigned control listener open
before accepting connections. Passive listeners also use port 0. Independent
temporary storage roots allow concurrent tests without port or file collisions.
The current-thread Tokio runtime stays responsive while subprocesses run.

The TCP6 proxy fixture holds two ephemeral IPv6 listeners for curl and relays
their connections to a single IPv4 backend listener. The raw socket tests in
`tests/proxy_protocol.rs` can independently vary the addresses in each header
to verify that libunftp rejects a mismatched source and preserves the EPSV
reservation for the matching client.

The runner drains stdout/stderr concurrently to avoid pipe-buffer deadlocks.
Each command has a 30-second deadline; timeout kills and reaps the child and
reports the command and captured output. Explicit runs print command arguments
for reproduction. Credentials here are disposable test values only.

Client config files are disabled where supported; curl and wget bypass proxies.
lftp negative transfers use `get` into a temporary file: its `cat` output job
can stay alive after a failed transfer. Short retry settings prevent a rejected
transfer from turning into a long retry loop. Python runs in isolated mode.

General protocol cases use the existing server certificate and disable trust
verification so they test FTP behavior. The mTLS case verifies the server with
`--cacert` and `localhost`, and generates two short-lived self-signed client
identities with OpenSSL. Only one is trusted by the server. Client keys and
certificates are deleted with the temporary directory; no private CA key or
new expiring fixture is committed.

## Upload shutdown regression

The initial Python run exposed a real server bug: after STOR/APPE read EOF,
the backend dropped its TLS reader without sending the server's `close_notify`.
Python waits for that alert in `SSLSocket.unwrap()` and rejected the bare TCP
close. The upload transport now completes TLS shutdown before reporting EOF to
the storage backend, so this behavior is consistent across storage backends.
See [TLS closure alerts, RFC 8446 §6.1](https://www.rfc-editor.org/rfc/rfc8446#section-6.1).

The ordinary `tests/ftps.rs::tls_upload_replies_with_close_notify` regression
test checks STOR and APPE under TLS 1.2 and 1.3 without external executables.
It requires clean TLS EOF, a 226 reply, and the exact stored bytes; ignoring an
EOF error or merely checking the FTP reply would miss the original defect.

## Investigating a failure

Run the failing test alone with `--ignored --nocapture`, record the executable
and TLS-library versions, and inspect the protocol trace. A timeout, process
crash, TLS alert, unexpected FTP reply, and content mismatch are different
failures. Do not replace a specific reply/content assertion with a generic
exit-code check or suppress an SSL EOF error to make a client pass.

## PAM authentication fixture

`python_pam_authentication` additionally needs a configured PAM service and a
disposable password account. Run it separately from `make test-interop`, using
this Linux container fixture (Docker required):

```sh
docker build -t libunftp-pam-test - < tests/real_clients/pam.Dockerfile
docker run --rm -v "$PWD:/work" -v libunftp-pam-target:/work/target \
  -v libunftp-pam-cargo:/usr/local/cargo libunftp-pam-test \
  sh -c 'cargo test -p unftp-auth-pam -- --include-ignored && cargo test --test pam -- --ignored --nocapture'
```

The fixture installs PAM development libraries, creates only container-local
test accounts, and configures `pam_unix` for password and account checks. It sets
`UNFTP_PAM_SERVICE`, `UNFTP_PAM_USERNAME`, and `UNFTP_PAM_PASSWORD`, plus
`UNFTP_PAM_EXPIRED_USERNAME`, `UNFTP_PAM_LOCKED_USERNAME`, and
`UNFTP_PAM_CHANGE_USERNAME` for the rejected accounts. A separate
`UNFTP_PAM_SLOW_SERVICE` uses `pam_exec` with a one-second delay to verify that
native PAM does not block the current-thread Tokio runtime. When using an
existing test host, supply these explicitly. Never use production
credentials. The test passes credentials through the environment rather than
printing them in command arguments. The container runs as root so PAM can
read its disposable shadow database. It does not alter host PAM configuration.

The dedicated `pam` CI job runs the native tests and FTP/FTPS client scenario
inside this fixture on every push to master and pull request. The general
interoperability job has no PAM account fixture; `make test-interop` continues
to run the other clients without needing a PAM account.

The backend's ordinary unit tests cover missing passwords, invalid service
names, repeated conversation prompts, and unsupported interactive challenges.
Native tests also check empty passwords, retained error sources, principal
usernames, and successful reuse after rejection. PAM account validation must
remain separate from password authentication; removing it would allow the
expired-account and password-change scenarios to log in incorrectly.


The Linux-only listen-collision regression also has a Python ftplib scenario in
`tests/passive_listen_failure.rs`. Run it with
`cargo test --test passive_listen_failure -- --include-ignored`.
It forces a custom Binder to lose the bind/listen race and checks the exact 425
reply for both PASV and EPSV, followed by a successful NOOP on the same session.
This deterministic fixture covers an ordering that ordinary concurrent client
transfers cannot reliably reproduce.
