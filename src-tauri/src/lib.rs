//! Inksight（见字如面）Tauri 后端入口。
//!
//! 代码按职责拆分：
//! - `app_paths`  应用级路径（数据目录 / 打开文件夹 / 版本信息）
//! - `vault`      知识库目录扫描（含置顶虚拟文件夹）
//! - `pins`       置顶列表持久化（.md-rust.json）
//! - `doc`        文档读写（原子写）
//! - `node`       节点操作（新建 / 复制 / 重命名 / 回收站）
//! - `asset`      图片导入
//! - `archive`    导入 / 导出（zip）
//! - `git_sync`   git 多机同步
//! - `tray`       托盘常驻与窗口唤回
//! - `util`       共享的文件 / 命名工具

mod app_paths;
mod archive;
mod asset;
mod doc;
mod git_sync;
mod localfs;
mod node;
mod pins;
mod sftp;
mod secrets;
mod template;
mod terminal;
mod tray;
mod util;
mod vault;

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::window::{Color, Effect, EffectsBuilder};
use tauri::{Emitter, Manager};

/// 系统亚克力（Acrylic）是否成功挂到主窗口上。
/// 前端启动后查询一次：true → 撤掉 CSS 兜底壁纸，交给系统透明；false → 保留壁纸。
struct AcrylicState(AtomicBool);

/// 浅色 / 深色亚克力着色（Windows 上由窗口合成器负责着色，这里给的是叠在桌面模糊上的底色）
const ACRYLIC_LIGHT: Color = Color(243, 242, 242, 90);
const ACRYLIC_DARK: Color = Color(28, 29, 32, 110);

fn apply_acrylic(window: &tauri::WebviewWindow, color: Color) -> tauri::Result<()> {
    window.set_effects(EffectsBuilder::new().effect(Effect::Acrylic).color(color).build())
}

#[tauri::command]
fn acrylic_state(state: tauri::State<'_, AcrylicState>) -> bool {
    state.0.load(Ordering::Relaxed)
}

/// 深浅色切换时同步亚克力着色；没挂上亚克力（或非 Windows）时静默跳过。
#[tauri::command]
fn acrylic_set_theme(app: tauri::AppHandle, dark: bool) -> bool {
    let state = app.state::<AcrylicState>();
    if !state.0.load(Ordering::Relaxed) {
        return false;
    }
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    apply_acrylic(&window, if dark { ACRYLIC_DARK } else { ACRYLIC_LIGHT }).is_ok()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 单实例锁：托盘常驻后二次启动 → 唤回已有窗口，不再多开（必须是第一个插件）
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::show_main(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // 终端会话表：前端只拿 id，PTY 句柄留在后端
        .manage(terminal::TermState::default())
        // SFTP 连接表
        .manage(sftp::SftpState::default())
        // 点 ✕ 不退出：隐藏窗口、进程驻留托盘；真正退出走托盘菜单「退出」
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.emit("tray://minimized", ());
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            // assetProtocol.scope 已在配置里收紧为空；vault 根是运行时决定的，
            // 这里把实际数据目录（含子目录）动态加入白名单，保证库内本地图片
            // 仍能加载，同时不再允许 asset:// 读取本机任意文件。
            match app_paths::resolve_vault_dir(app.handle()) {
                Ok(vault) => {
                    if let Err(e) = app.asset_protocol_scope().allow_directory(&vault.path, true) {
                        eprintln!("[Inksight] 放行 asset 协议目录失败：{e}");
                    }
                }
                Err(e) => eprintln!("[Inksight] 解析数据目录失败，本地图片可能无法加载：{e}"),
            }
            // 亚克力半透明主题：给主窗口套上系统 Acrylic（衬在无边框透明窗口之下），
            // 失败（旧系统 / 远程桌面等）时不报错，前端会保留 CSS 兜底壁纸。
            let mut acrylic_on = false;
            if let Some(window) = app.get_webview_window("main") {
                match apply_acrylic(&window, ACRYLIC_LIGHT) {
                    Ok(()) => acrylic_on = true,
                    Err(e) => eprintln!("[Inksight] 系统亚克力不可用，使用壁纸兜底：{e}"),
                }
            }
            app.manage(AcrylicState(AtomicBool::new(acrylic_on)));
            // 原托盘行为保持不变；托盘初始化失败仍会中断启动
            tray::setup(app)
        })
        .invoke_handler(tauri::generate_handler![
            acrylic_state,
            acrylic_set_theme,
            vault::vault_scan,
            doc::doc_read,
            doc::doc_write,
            node::doc_create,
            node::dir_create,
            node::node_copy,
            node::node_rename,
            node::node_move,
            node::node_trash,
            asset::asset_import,
            asset::asset_import_bytes,
            asset::repair_images,
            asset::export_doc_inlined,
            app_paths::app_info,
            app_paths::data_dir,
            app_paths::open_data_dir,
            archive::import_docs,
            archive::export_zip,
            archive::export_file,
            git_sync::git_sync_status,
            git_sync::git_sync_setup,
            git_sync::git_sync_now,
            git_sync::git_sync_from_remote,
            git_sync::git_sync_to_remote,
            git_sync::git_sync_abort,
            git_sync::git_sync_reset_remote,
            template::template_list,
            template::template_save,
            template::template_delete,
            pins::pin_list,
            pins::pin_set,
            terminal::term_open,
            terminal::term_write,
            terminal::term_resize,
            terminal::term_close,
            terminal::term_history,
            sftp::sftp_connect,
            sftp::sftp_list,
            sftp::sftp_download,
            sftp::sftp_disconnect,
            sftp::sftp_profiles_load,
            sftp::sftp_profiles_save,
            sftp::sftp_rename,
            sftp::sftp_remove,
            sftp::sftp_cancel,
            sftp::sftp_mkdir,
            secrets::secrets_list,
            secrets::secrets_save,
            secrets::secrets_remove,
            secrets::secrets_location,
            localfs::local_list,
            localfs::local_mkdir,
            localfs::local_remove,
            localfs::local_read_text,
            localfs::local_write_text,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
