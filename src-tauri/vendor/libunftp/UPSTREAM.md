# libunftp 0.27.2

来源为 crates.io 的 libunftp 0.27.2，提交号见 `.cargo_vcs_info.json`。官方 `.crate` 包的 SHA-256 记录在 `src-tauri/Cargo.toml` 的 `package.metadata.vendor-checksums`（`libunftp-0.27.2`）。

通过 ServerBuilder::notify_data 注册 DataListener。可选的 start_transfer 为每次 RETR、STOR、APPE 创建独立 TransferObserver，复用 datachan/transport.rs 已有的 MeasuringReader 和 MeasuringWriter 统计有效载荷。回调同步执行，应快速返回。下载时尝试查询文件大小，上传只计本次接收字节。存储返回后调用 finish，取消时释放观察者由应用发出中断事件。升级时复核 notification、session、control_loop 及 datachan 的回调传递和释放顺序。应用的 FtpStorage 负责 120 秒停滞超时和临时文件原子替换。

- `src/server/chancomms.rs` 与 `controlchan/commands/{retr,stor,stou,appe,list,mlsd,nlst}.rs`、`control_loop.rs`：对齐上游 PR #683（`DataChanRequest.start_pos`），`REST` 偏移在命令到达时即被取出并只作用于该次传输。上游在 `StorageError`、数据通道 425/550 失败时不重置 `session.start_pos`，会把旧偏移套到下一次传输导致静默错位写坏文件。可向上游升级时移除。
- `src/server/datachan/mod.rs`：
  - 修复传输全程持有 `session_arc` 锁的问题；原实现持有锁期间 `ABOR` 处理器（需要同一把锁取 `data_abort_tx`）无法运行。
  - `exec_retr` / `exec_stor` / `exec_appe` 在传输期间同时 select `data_abort_rx`，`ABOR` 到达即丢弃存储读写 future 并关闭/断开数据通道；不额外发 `StorageError`，由 `ABOR` 命令处理器统一回复唯一的 226，避免交换机收到多余 426/550 失步。上游 PR #584 提出类似修复但未合入 0.27.2（master 也仍未合入）。
- `src/server/controlchan/control_loop.rs` 与 `commands/{mod,quit,cwd,rmd,rnto}.rs`：
  - `control_msg_tx` 队列容量由 1 扩到 64。原实现容量 1，而 `Quit` / `Rmd` / `Rnto` / `Cwd` 在控制循环自己的 handler 内 `await tx.send(...)` 到同一个只有控制循环才能消费且同时被 handler 阻塞的队列；队列一旦有堆积消息（或流水线 `QUIT`）就会自死锁。
  - `Cwd` / `Rmd` / `Rnto` 同时改为不在慢存储操作和内部消息发送期间持有 session 锁（符合上游 `AGENTS.md` 约定），统一经 `notify_control`（先 `try_send`，满队列转后台任务 `send`）非阻塞通知。

数据停滞超时不在 vendor 补丁里另设固定总时长，而由 `FtpStorage` 读写循环按“无字节流动 120 秒”判定并映射为 `ErrorKind::ConnectionClosed`（426），避免误杀慢交换机上的长传输。

升级步骤：先删除 `Cargo.toml` 的 `[patch.crates-io].libunftp` 并更新锁文件，`cargo check` 确认上游是否已合入上述修复（特别是 #584/#683 以及 PR #704 的会话挂死修复）；仍需本地补丁时，解包对应官方 `.crate` 后执行 `git apply --check /tmp/vendor.patch` 重审 `PATCH(xterm)` 段落，更新 `vendor-checksums` SHA-256 和本文件。验证至少运行 `cd src-tauri && cargo test --lib file_service::`（含实时进度、原子落盘、传输中 STOR/RETR 的 ABOR、REST 单次有效、流水线 QUIT 集成测试）以及 `cargo clippy -- -D warnings`。
