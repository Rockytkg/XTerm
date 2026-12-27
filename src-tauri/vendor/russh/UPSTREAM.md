# russh 0.66.2

基线为 crates.io 的 russh 0.66.2，提交号见 .cargo_vcs_info.json。补丁导出方法见仓库 AGENTS.md。

## 兼容边界

- src/ssh_read.rs 参考 OpenSSH kex.c 的 kex_exchange_identification，按字节匹配服务端 SSH-2.0 和 SSH-1.99 标识，原样保留厂商注释和预读的报文。客户端使用 256 字节缓冲分块跳过标识之前的欢迎语。本项目允许最多 1024 行、累计 64 KiB 的欢迎语，实际标识仍限制为含换行 255 字节。服务端继续拒绝客户端前置欢迎语。
- 参考 OpenSSH sshbuf-getput-basic.c 的 sshbuf_get_cstring，客户端展示文本、请求和扩展名称、通道类型以及整个名称列表允许一个结尾 NUL。标识符内嵌 NUL 或重复 NUL 不会按前缀匹配。密钥、签名、转发地址、套接字路径和通道数据不做此转换。
- src/parsing.rs 将服务端发来的非法通道类型交给未知通道拒绝路径，避免连带断开终端和其他通道。已知通道仍按上游校验结构和剩余字节。StreamLocal 的保留字段按字节跳过。

- src/client/compat.rs 的 text 先复用 UTF-8 原始缓冲。仅在 UTF-8 失败后，使用项目已有的 encoding_rs 严格尝试 GB18030（含 GBK），仍失败时替换非法字节。该策略面向旧设备的 banner、交互提示和错误文本，无法可靠识别所有地区的单字节编码。终端输出、凭据及密钥字节不走该路径。
- src/client/encrypted.rs 对不支持的请求沿用上游拒绝逻辑，跳过非法扩展名及对应的值。跳过字段仍由 ssh-encoding 校验长度，固定大小的缓冲避免按字段长度分配和逐字节读取。未知扩展值不进入日志。
- src/helpers.rs 的 decode_server 仅用于客户端读取服务端列表。OpenSSH match.c 的 match_list 会在空项处停止；为兼容旧设备，此处继续检查后续项，每个异常名称保留空占位，避免删除首项改变 first_kex_packet_follows 的判断。仍限制为 16 KiB 和 1024 项，空占位计入上限。服务端接收的名称列表继续使用上游严格解析。
- src/negotiation.rs 仅选择读取方式，保留上游算法选择、优先级和完整性检查。0.66.2 已支持单个尾逗号并处理压缩关闭时的常量告警。两方向的 cipher 列表均由上游协商，不能按旧补丁丢弃其中一个。

- 客户端主动关闭通道时同步移除消息发送端。等待 OPEN 确认的接收端已取消时，收到确认后立即关闭该通道。升级时复核 client/session.rs、client/encrypted.rs 和回归测试 local_close_and_cancelled_open_retire_channel_senders。

## 升级验证

导出补丁后检查新版的 Decoder、名称列表限制、请求分发和扩展处理。若上游已实现兼容，优先移除对应改动。修改清单后同步更新应用与本目录的 Cargo.lock。在本目录运行以下命令验证实际启用的功能组合。

```sh
cargo test --locked --lib --no-default-features --features ring,key-rsa,key-encryption,key-ecdsa,hash-sha1,cipher-3des,cipher-aes-ctr,cipher-aes-gcm,kex-dh,kex-ecdh,kex-mlkem,kex-mlkem-nistp
```
