# vendored winscard 0.3.3

来源：crates.io `winscard` 0.3.3，经 `src-tauri/Cargo.toml` 的 `[patch.crates-io]`
生效，替代 registry 版本。`sspi` 0.21.3 的 `scard` 功能（ironrdp-connector 经
 CredSSP/SmartCard 传递启用）依赖 winscard。

## 为什么 vendor

winscard 全部历史版本把 `rsa` 精确钉在 `=0.10.0-rc.18`（上游 Devolutions 生态
跟随节奏慢于 russh）。russh 0.65 起升级到 rsa 0.10 正式版（经 ssh-key），
`pkcs1/pkcs8/pkcs5` 也同为正式版，winscard 的 rc pin 使全图无法统一解析。

## 补丁点（相对 crates.io 0.3.3，仅 Cargo.toml，未动任何源码）

- 放宽：`rsa = "=0.10.0-rc.18" → "0.10"`。
- 保留：`picky = "=7.0.0-rc.25"`（由 vendor/picky 满足）；`crypto-bigint = "0.7"`
  本来就是宽松声明。

## 升级注意

winscard 发布使用 rsa 0.10 正式版（或 sspi 升级 winscard 到兼容版本）后，删除
本目录与 `[patch.crates-io]` 中的 `winscard` 条目即可。
