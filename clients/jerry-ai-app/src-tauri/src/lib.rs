// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
mod commands;
mod disk_elevate;
mod disk_probe;
mod disk_profile;
mod disk_scanner;

// Manager 仅桌面端 setup 使用（移动端跳过标题栏创建）
#[cfg(desktop)]
use tauri::Manager;
// decorum 自定义标题栏仅桌面端使用（移动端主窗口由原生 Activity 承载）
#[cfg(desktop)]
use tauri_plugin_decorum::WebviewWindowExt;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 深度扫描提权子进程：命中 --disk-elevated-scan 参数时以 headless 模式
    // 执行扫描并写交接文件，随后直接退出（不创建任何窗口/WebView）
    disk_elevate::run_headless_scan_if_requested();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_decorum::init())
        // 自动更新仅桌面端有意义（安卓系统禁止应用静默自装，由前端跳浏览器下载 APK）
        .setup(|app| {
            // 创建自定义标题栏：Windows 上隐藏系统装饰并创建自定义窗口控制按钮
            // macOS 上使用 hiddenTitle + titleBarStyle: overlay
            // 移动端无系统窗口装饰概念，跳过
            #[cfg(desktop)]
            {
                app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
                app.handle().plugin(tauri_plugin_process::init())?;
                let main_window = app.get_webview_window("main").unwrap();
                main_window.create_overlay_titlebar().unwrap();
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::greet,
            commands::chat,
            commands::test,
            commands::open_editor_window,
            commands::get_system_stats,
            // 磁盘空间分析（桌面端专属，移动端命令返回 Err 由前端隐藏入口）
            commands::get_volumes,
            commands::disk_is_elevated,
            commands::scan_volume,
            commands::cancel_scan,
            // 深度扫描：提权子进程方案（UAC 弹窗 → headless 扫描 → 文件交接回主进程）
            disk_elevate::start_elevated_scan,
            commands::get_scan_status,
            commands::get_children,
            commands::get_node_path,
            // 磁盘探测（AI 客户端工具：由前端在收到 disk_tool_call 后 invoke）
            commands::disk_list_dir,
            commands::disk_profile_dir,
            commands::disk_find_signatures,
            commands::disk_read_version,
            commands::disk_probe_bundle,
            commands::open_disk_analyzer_window,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
