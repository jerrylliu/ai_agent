// AppHandle 两端通用；其余窗口管理导入仅桌面端使用（Android 为单 Activity 架构，无多窗口概念）
use tauri::AppHandle;
#[cfg(desktop)]
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
#[cfg(desktop)]
use tauri_plugin_decorum::WebviewWindowExt;

#[tauri::command]
pub fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}
#[tauri::command]
pub fn chat(message: &str) -> String {
    format!("You said: {}", message)
}

#[tauri::command]
pub fn test() -> String {
    format!("test")
}

/// 系统状态快照（欢迎页小卡片数据源）
///
/// 内存为即时值；CPU 占用是"两次刷新间隔"的差值——sysinfo 的机制是
/// 第一次 `refresh_cpu` 拿到的是自上次刷新（或进程启动）以来的均值，
/// 因此命令内部睡 200ms 做两次刷新，保证返回的是当前真实占用。
#[cfg(desktop)]
#[tauri::command]
pub fn get_system_stats() -> Result<serde_json::Value, String> {
    use sysinfo::System;

    let mut sys = System::new_all();
    // 第一次刷新建立基准，等待采样间隔后二次刷新得到即时 CPU 占用
    sys.refresh_cpu_usage();
    std::thread::sleep(std::time::Duration::from_millis(200));
    sys.refresh_cpu_usage();
    sys.refresh_memory();

    let total = sys.total_memory(); // 字节（sysinfo 0.33 起已是字节，非 KB）
    let used = sys.used_memory();
    let mem_percent = if total > 0 {
        (used as f64 / total as f64) * 100.0
    } else {
        0.0
    };
    let cpu_percent: f32 = sys.global_cpu_usage();

    Ok(serde_json::json!({
        "memTotalGb": total as f64 / 1024.0 / 1024.0 / 1024.0,
        "memUsedGb": used as f64 / 1024.0 / 1024.0 / 1024.0,
        "memPercent": (mem_percent * 10.0).round() / 10.0,
        "cpuPercent": (cpu_percent * 10.0).round() / 10.0,
    }))
}

/// 移动端：无"电脑占用"语义，返回错误（前端 Hook 收到后自动隐藏卡片）
#[cfg(mobile)]
#[tauri::command]
pub fn get_system_stats() -> Result<serde_json::Value, String> {
    Err("系统状态仅桌面端支持".to_string())
}

/// 打开编辑器独立窗口
///
/// - `document_id`: 文档 ID；不传则进入草稿模式（label = `editor-new-{timestamp}`）
/// - `title`: 窗口标题，不传时使用默认值
/// - `transient_token`: 跨窗口传递内容的 token，会被附加到 URL query
/// - `anchor`: 引用定位锚点文本（前端已 encodeURIComponent），附加到 URL query；
///   编辑器窗口加载后滚动高亮到该片段所在位置（RAG 引用定位闭环）
///
/// 行为：
/// - 同一 documentId 的窗口已存在时 → 激活前置而非重复创建，
///   并通过 `editor-anchor` 事件把新锚点推给已打开的窗口（前端监听后重新定位）
/// - 草稿窗口每次都新建（label 带时间戳）
/// - 默认尺寸 1200x800，最小 800x600，居中显示
/// - 移动端（Android/iOS）单 Activity 架构无多窗口，返回降级提示，前端应走应用内路由打开编辑器
#[tauri::command]
pub async fn open_editor_window(
    app: AppHandle,
    document_id: Option<i64>,
    title: Option<String>,
    transient_token: Option<String>,
    anchor: Option<String>,
) -> Result<String, String> {
    #[cfg(desktop)]
    {
        let label = match document_id {
            Some(id) => format!("editor-doc-{}", id),
            None => format!(
                "editor-new-{}",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis())
                    .unwrap_or(0)
            ),
        };

        // 已存在则激活前置，并通过事件推送新锚点（前端监听 editor-anchor 重新定位）
        if let Some(existing) = app.get_webview_window(&label) {
            existing.set_focus().map_err(|e| e.to_string())?;
            existing.unminimize().ok();
            if let Some(a) = anchor {
                let _ = existing.emit("editor-anchor", a);
            }
            return Ok(label);
        }

        // 构造 hash 路由路径
        // hash 内部约定：#/editor/{id}?windowMode=standalone&transientToken=xxx&anchor=xxx
        // router.ts parseHash 会从 hash 的 ? 之后解析 query
        let token_param = match &transient_token {
            Some(t) => format!("&transientToken={}", t),
            None => String::new(),
        };
        let anchor_param = match &anchor {
            Some(a) => format!("&anchor={}", a),
            None => String::new(),
        };
        let route_path = match document_id {
            Some(id) => format!("/#/editor/{}?windowMode=standalone{}{}", id, token_param, anchor_param),
            None => format!("/#/editor/new?windowMode=standalone{}{}", token_param, anchor_param),
        };

        let window_title = title.unwrap_or_else(|| "文档编辑器 - 以太忆核".to_string());

        let editor_window =
            WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(route_path.into()))
                .title(window_title)
                .inner_size(1200.0, 800.0)
                .min_inner_size(800.0, 600.0)
                .center()
                .resizable(true)
                // 与主窗口一致：隐藏系统装饰，使用 decorum 自定义标题栏
                .decorations(false)
                .build()
                .map_err(|e| e.to_string())?;

        // 创建自定义标题栏（窗口控制按钮由 decorum 插件注入到 webview 内）
        editor_window.create_overlay_titlebar().unwrap();

        Ok(label)
    }

    #[cfg(mobile)]
    {
        // 移动端降级：无多窗口能力，吞掉未使用参数避免告警
        let _ = (&app, &document_id, &title, &transient_token, &anchor);
        Err("独立编辑器窗口为桌面端专属功能，移动端请通过应用内路由打开文档".to_string())
    }
}
