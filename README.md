<div align="center">

<img src="favicon.svg" width="84" alt="XTerm">

# XTerm

**从机房串口到远程桌面，把终端、文件和自动化放在同一个工作区。**

[![稳定版本](https://img.shields.io/github/v/release/Rockytkg/XTerm?label=Release)](https://github.com/Rockytkg/XTerm/releases/latest)
[![构建状态](https://github.com/Rockytkg/XTerm/actions/workflows/build-release.yml/badge.svg?branch=main)](https://github.com/Rockytkg/XTerm/actions/workflows/build-release.yml)
[![MIT](https://img.shields.io/badge/license-MIT-25866b)](LICENSE)

**[下载 XTerm](https://github.com/Rockytkg/XTerm/releases/latest)** · [预发布版](https://github.com/Rockytkg/XTerm/releases) · [反馈问题](https://github.com/Rockytkg/XTerm/issues)

[安装](#选择安装包)　·　[连接](#第一次连接)　·　[目录跟随](#sftp-follow)　·　[脚本](docs/SCRIPTING.md)　·　[高亮](docs/HIGHLIGHTING.md)　·　[开发](#从源码运行)

</div>

---

**在终端执行 `cd /var/log`，文件面板也跟着打开日志目录。** 找到故障发生时的日志，可以直接预览无后缀文件，下载留档，再回到同一会话检查服务状态。[配置目录跟随 ↓](#sftp-follow)

| 工作场景 | 你可以这样用 |
| --- | --- |
| 🖥️ 多主机维护 | 在标签页之间切换 SSH、Telnet、串口、VNC 和 RDP 会话，复用常用凭证 |
| 📂 远程文件 | 从本地拖入文件上传，在 SFTP 面板浏览、编辑、下载并查看传输进度 |
| 🔎 读日志 | 搜索终端回滚区，给链路状态、IP 地址和错误信息配色，按明暗主题切换方案 |
| ⚙️ 设备开局 | 通过表单收集参数，按设备回显决定下一步，用快捷按钮运行常用脚本 |
| 📡 现场传输 | 临时启动 TFTP、FTP 或 SFTP 服务，选择监听接口与共享目录 |

## 选择安装包

先确认操作系统和处理器架构。Intel 和 AMD 的 64 位处理器通常选择 x64 或 x86_64，Apple 芯片和其他 64 位 ARM 设备选择 arm64 或 aarch64。

| 系统 | 安装方式 |
| --- | --- |
| Windows | 运行 NSIS 安装程序 |
| macOS | 打开 DMG，将应用拖入「应用程序」 |
| Ubuntu / Debian | 下载 deb，在下载目录运行 `sudo apt install ./文件名.deb` |
| Fedora | 下载 rpm，运行 `sudo dnf install ./文件名.rpm` |
| Arch Linux | 下载对应架构的包，运行 `sudo pacman -U ./文件名.pkg.tar.zst` |
| 其他 Linux 发行版 | 为 AppImage 添加执行权限后启动 |

将命令里的文件名替换为实际下载的名称。Linux 发布包以 Ubuntu 24.04 为构建环境，旧系统遇到 GLIBC 版本错误时请使用兼容系统或在本机编译。

默认更新通道只接收正式版。在「设置 → 关于」切换到 dev 可以接收带 `-rc.N` 的预发布版。两个通道都使用生产构建。

## 第一次连接

1. 新建 SSH 会话，填写主机、端口和用户名。可以临时输入认证信息，也可以选择已保存的凭证。
2. 首次连接时，通过设备控制台或管理员核对主机密钥指纹。指纹发生变化时，先确认设备是否重装或更换过密钥。
3. 连接成功后打开 SFTP 面板，选择一个小文件试传。查看远程文件时，预览器会结合内容和扩展名判断格式。
4. 遇到中文乱码时，先确认设备输出编码。设备固定使用 GBK 等编码时，可以在连接中明确指定。

Telnet 和 FTP 会明文传送认证信息。优先使用 SSH 和 SFTP。当前 RDP 客户端接受未经验证的服务器证书，请通过可信网络连接。

<a id="sftp-follow"></a>

## 让 SFTP 跟随终端目录

在 **SSH 远端** 打开交互式 Shell，并展开同一会话的 SFTP 面板。XTerm 读取提示符发出的 `OSC 1337;CurrentDir`，需要远端主动报告当前路径。

**先试一次**　在 Bash 或 Zsh 中执行以下两行，检查文件面板是否进入 `/tmp`。

```sh
cd /tmp
printf '\033]1337;CurrentDir=%s\007' "$PWD"
```

**Bash**　把下面的代码放在远端 `~/.bashrc` 末尾，位于主题和提示符设置之后。也可以直接粘贴到当前会话试用。重复加载时会跳过已有标记。

```bash
if [[ $PS1 != *'1337;CurrentDir='* ]]; then
  export PS1="$PS1"'\[\e]1337;CurrentDir=${PWD}\a\]'
fi
```

单引号让 Bash 在每次绘制提示符时读取最新的 `$PWD`。保留默认的 `promptvars` 选项，`\[` 和 `\]` 用于标记不可见字符，避免长命令换行错位。

<details>
<summary><strong>Zsh</strong> · 添加到远端 ~/.zshrc</summary>

```zsh
autoload -Uz add-zsh-hook
xterm_report_pwd() {
  printf '\033]1337;CurrentDir=%s\007' "$PWD"
}
add-zsh-hook precmd xterm_report_pwd
```

使用钩子可以保留主题已有的 `precmd` 函数。

</details>

<details>
<summary><strong>Fish</strong> · 添加到远端 ~/.config/fish/config.fish</summary>

```fish
function xterm_report_pwd --on-event fish_prompt
    printf '\033]1337;CurrentDir=%s\007' "$PWD"
end
```

</details>

保存后重新登录，分别执行 `cd /tmp` 和 `cd ~`，每次等提示符出现后核对面板路径。要取消跟随，移除添加的配置并重新登录。

| 现象 | 先检查这里 |
| --- | --- |
| 单次测试有效，重新登录无效 | 确认实际使用的 Shell。Bash 登录配置需要加载 `~/.bashrc`，提示符主题也可能重新赋值 `PS1` |
| 只在 tmux 或 screen 内失效 | 退出复用器后再测试，确认控制序列能到达客户端 |
| 只有部分目录打不开 | 用面板手动访问同一路径。容器、二次 SSH、切换用户或 SFTP 根目录限制都可能让两端看到不同路径 |

## 常用任务

| 任务 | 从这里开始 |
| --- | --- |
| 区分链路状态、地址和告警 | [导入深色或浅色高亮方案](docs/HIGHLIGHTING.md) |
| 执行重复的终端操作 | [编写和运行脚本](docs/SCRIPTING.md) |
| 为交换机创建 VLAN | [查看 VRP 开局脚本](examples/scripts/switch-provisioning.js)，先确认设备提示符 |
| 让设备从本机取文件 | 启动内置 TFTP、FTP 或 SFTP 服务，核对共享目录和监听接口，用完关闭 |
| 排查连接故障 | 在「设置 → 通用」查看日志，反馈时附上系统、版本、协议和复现步骤，并删去敏感内容 |

## 从源码运行

安装 Git、Node.js 24+、Rust 稳定版及 [Tauri 2 平台依赖](https://v2.tauri.app/start/prerequisites/)。仅使用 pnpm（`preinstall` 会拒绝 npm/yarn 安装），建议使用最新版 pnpm（`engines.pnpm` 只声明最低主版本范围，不锁定精确版本；依赖版本由 `pnpm-lock.yaml` 锁定）。

```sh
git clone https://github.com/Rockytkg/XTerm.git
cd XTerm
pnpm install --frozen-lockfile
pnpm tauri dev
```

`pnpm dev` 单独启动前端，原生连接和文件操作需要桌面运行环境。使用 `pnpm typecheck` 做 TS 类型检查，使用 `pnpm test` 运行前端测试，使用 `pnpm build` 检查生产构建，使用 `pnpm release` 打包当前平台。

维护者可查阅[设计与实现](docs/DESIGN.md)、[仓库约定](AGENTS.md)和[发布工作流](.github/workflows/build-release.yml)。

## 许可证

Copyright © 2026 Rockytkg

XTerm 使用 [MIT 许可证](LICENSE)。分发软件副本或其中的实质性部分时，请保留版权声明和许可声明。第三方组件遵循各自的许可证。
