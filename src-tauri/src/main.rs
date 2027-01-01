// 防止 Windows release 构建额外弹出控制台窗口，请勿删除！
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    xterm_lib::install_early_panic_hook();
    xterm_lib::run()
}
