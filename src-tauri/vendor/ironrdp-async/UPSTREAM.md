# ironrdp-async 0.14.0

来源为 crates.io 的 ironrdp-async 0.14.0，提交号见 .cargo_vcs_info.json。

Rust 1.97.1 在把 RDP 打开流程装入 DriverFuture 时无法证明 connect_finalize 返回的 Future 满足 Send。原实现将默认回调传给 connect_finalize_with_multitransport，再通过借用回调的 async 闭包转发给 finalize_with_multitransport。

src/connector.rs 的 PATCH(xterm) 让默认 TCP 路径直接调用同一个内部实现。回调忽略额外的请求数据，仍返回 E_ABORT 并继续 TCP 连接。自定义多路传输接口和协议处理不变。

升级时先删除 Cargo.toml 中的覆盖项并更新锁文件，执行 cargo check --tests。若默认 RDP 功能可编译且连接流程正常，即可删除本目录。
