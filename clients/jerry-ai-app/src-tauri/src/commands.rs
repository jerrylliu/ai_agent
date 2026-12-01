// AppHandle 两端通用；其余窗口管理导入仅桌面端使用（Android 为单 Activity 架构，无多窗口概念）
use tauri::AppHandle;
#[cfg(desktop)]
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
#[cfg(desktop)]
use tauri_plugin_decorum::WebviewWindowExt;

use crate::disk_probe;
use crate::disk_profile;
use crate::disk_scanner;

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
    "test".to_string()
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

// ==================== 磁盘空间分析 ====================

/// 枚举本机可用盘符（A-Z 逐个探测，返回如 ["C", "D"]）
///
/// 必须 async + spawn_blocking：Tauri 2 的同步命令运行在主线程，
/// 探测断开的网络驱动器/光驱会让整个应用卡死数十秒
#[cfg(desktop)]
#[tauri::command]
pub async fn get_volumes() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut drives = Vec::new();
        for c in b'A'..=b'Z' {
            let letter = c as char;
            if std::fs::metadata(format!(r"{letter}:\")).is_ok() {
                drives.push(letter.to_string());
            }
        }
        drives
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(mobile)]
#[tauri::command]
pub fn get_volumes() -> Result<Vec<String>, String> {
    Err("磁盘空间分析仅桌面端支持".to_string())
}

/// 扫描前探测当前进程是否以管理员身份运行
///
/// 用途：主聊天自动打开磁盘窗口后，只有具备管理员权限才自动开始扫描；
/// 非管理员会降级到 fs 兼容模式（慢且占用磁盘 IO），必须停在"已选盘、等待点击"。
#[tauri::command]
pub fn disk_is_elevated() -> bool {
    disk_scanner::is_elevated()
}

/// 解析扫描目标：盘符形态（"C" / "C:"）统一成 `X:\` 根路径；其余原样作为目录根。
/// 旧实现还返回 `\\.\X:` 卷路径供 MFT 直解使用，该方案已由原生批量枚举取代，
/// 卷路径不再需要
fn resolve_scan_target(path: &str) -> String {
    let trimmed = path.trim().trim_end_matches(['\\', '/']);
    let bytes = trimmed.as_bytes();
    // 盘符形态："C" / "C:"（trim 后）
    if bytes.len() <= 2
        && !bytes.is_empty()
        && (bytes[0] as char).is_ascii_alphabetic()
        && (bytes.len() == 1 || bytes[1] == b':')
    {
        let drive = (bytes[0] as char).to_ascii_uppercase();
        format!(r"{drive}:\")
    } else {
        path.trim().to_string()
    }
}

/// 从 panic payload 提取可读信息（downcast 常见的 &str / String）
#[cfg(desktop)]
fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic".to_string()
    }
}

/// 发起磁盘扫描（异步：立即返回受理结果，进度通过 disk-scan-progress / done / error 事件推送）
///
/// - 统一使用原生批量枚举（Windows 系统 API），大小与资源管理器同口径，无需管理员权限
/// - 同一时刻仅允许一个扫描任务；取消用 cancel_scan
/// - 事件定向发给磁盘分析窗口（label = "disk-analyzer"），不再全局广播
#[cfg(desktop)]
#[tauri::command]
pub fn scan_volume(app: AppHandle, path: String) -> Result<serde_json::Value, String> {
    let fs_root = resolve_scan_target(&path);
    let mode = disk_scanner::ScanMode::Native;
    // 并发保护：检查与置位在全局锁内原子完成，避免两个线程同时写索引。
    // 每次扫描拿到独立代次 + 专属取消标志，异常/卡死的旧扫描线程无法污染新会话
    let Some(session) = disk_scanner::try_begin_scan(&path, mode) else {
        return Err("已有扫描任务正在进行，请先取消或等待完成".to_string());
    };
    let generation = session.generation;

    // 后台线程执行扫描（CPU/IO 密集，不阻塞命令线程）
    let app_handle = app.clone();
    let display_volume = path.trim().to_string();
    std::thread::spawn(move || {
        let cancel_local = session.cancel.clone();
        let progress_cb = |scanned: u64, total: u64| {
            // 过代线程的进度既不更新状态也不广播，防止污染新一代扫描会话
            if disk_scanner::update_progress(generation, scanned, total) {
                let _ = app_handle.emit_to(
                    "disk-analyzer",
                    "disk-scan-progress",
                    serde_json::json!({ "scanned": scanned, "total": total }),
                );
            }
        };

        // catch_unwind 兜底：扫描线程 panic 时也必须走 fail_scan 置 Error 并通知前端，
        // 否则 phase 永久停在 Scanning、之后所有 scan_volume 都会被拒绝
        let scan_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            // 启动前显式校验扫描根可枚举：盘符不存在/路径无效必须报错，
            // 而不是让 worker 把根记成 inaccessible 后静默产出"成功"的空扫描
            disk_scanner::validate_scan_root(std::path::Path::new(&fs_root))?;
            disk_scanner::scan_volume_native(
                std::path::Path::new(&fs_root),
                &cancel_local,
                &progress_cb,
            )
            .map(|index| (index, disk_scanner::ScanMode::Native))
        }));

        match scan_result {
            Ok(Ok((index, mode))) => {
                let payload = serde_json::json!({
                    "mode": mode,
                    "volume": display_volume,
                    "totalFiles": index.total_files,
                    "totalDirs": index.total_dirs,
                    // 无权限目录数：这些目录的大小统计不到，UI 需据此说明差额来源
                    "inaccessibleDirs": index.inaccessible_count(),
                    "isElevated": disk_scanner::is_elevated(),
                    "degradedReason": serde_json::Value::Null,
                });
                // 代次不匹配（已被新扫描顶替）时丢弃结果且不发事件
                if disk_scanner::finish_scan(generation, index, mode) {
                    let _ = app_handle.emit_to("disk-analyzer", "disk-scan-done", payload);
                }
            }
            Ok(Err(e)) => {
                let is_cancel = e.is_cancelled();
                let message = e.message();
                if disk_scanner::fail_scan(generation, message.clone(), is_cancel) {
                    let _ = app_handle.emit_to(
                        "disk-analyzer",
                        "disk-scan-error",
                        serde_json::json!({ "message": message, "cancelled": is_cancel }),
                    );
                }
            }
            Err(panic_payload) => {
                let message =
                    format!("扫描线程异常崩溃: {}", panic_message(panic_payload.as_ref()));
                if disk_scanner::fail_scan(generation, message.clone(), false) {
                    let _ = app_handle.emit_to(
                        "disk-analyzer",
                        "disk-scan-error",
                        serde_json::json!({ "message": message, "cancelled": false }),
                    );
                }
            }
        }
    });

    Ok(serde_json::json!({ "accepted": true, "mode": mode }))
}

/// 移动端降级：无磁盘扫描语义
#[cfg(mobile)]
#[tauri::command]
pub fn scan_volume(_path: String) -> Result<serde_json::Value, String> {
    Err("磁盘空间分析仅桌面端支持".to_string())
}

/// 取消当前扫描
#[cfg(desktop)]
#[tauri::command]
pub fn cancel_scan() -> Result<(), String> {
    disk_scanner::request_cancel();
    Ok(())
}

#[cfg(mobile)]
#[tauri::command]
pub fn cancel_scan() -> Result<(), String> {
    Err("磁盘空间分析仅桌面端支持".to_string())
}

/// 查询扫描状态（轮询兜底：事件丢失时前端可拉取）
#[cfg(desktop)]
#[tauri::command]
pub fn get_scan_status() -> Result<serde_json::Value, String> {
    let m = disk_scanner::status_snapshot();
    Ok(serde_json::json!({
        "phase": m.phase,
        "mode": m.mode,
        "volume": m.volume,
        "scanned": m.scanned,
        "total": m.total,
        "error": m.error,
    }))
}

#[cfg(mobile)]
#[tauri::command]
pub fn get_scan_status() -> Result<serde_json::Value, String> {
    Err("磁盘空间分析仅桌面端支持".to_string())
}

/// 取某目录的直接子项（含聚合大小，按大小降序）；frn=5 为根
#[cfg(desktop)]
#[tauri::command]
pub fn get_children(frn: u64) -> Result<Vec<disk_scanner::DiskNodeDto>, String> {
    disk_scanner::with_index(|idx| idx.get_children(frn))
        .ok_or_else(|| "磁盘索引尚未就绪，请先完成扫描".to_string())?
        .ok_or_else(|| format!("未找到 frn={frn} 对应的目录"))
}

#[cfg(mobile)]
#[tauri::command]
pub fn get_children(_frn: u64) -> Result<Vec<disk_scanner::DiskNodeDto>, String> {
    Err("磁盘空间分析仅桌面端支持".to_string())
}

/// 取节点的完整路径（AI 解释面板展示与请求用）
#[cfg(desktop)]
#[tauri::command]
pub fn get_node_path(frn: u64) -> Result<String, String> {
    disk_scanner::with_index(|idx| idx.path_of(frn))
        .ok_or_else(|| "磁盘索引尚未就绪，请先完成扫描".to_string())?
        .ok_or_else(|| format!("frn={frn} 无法回溯出有效路径（可能存在损坏的父子关系）"))
}

#[cfg(mobile)]
#[tauri::command]
pub fn get_node_path(_frn: u64) -> Result<String, String> {
    Err("磁盘空间分析仅桌面端支持".to_string())
}

// ==================== 磁盘探测（AI 客户端工具） ====================
//
// 这些命令由后端通过 SSE 下发调用请求后，前端直接 invoke 执行。
// 参数只有 frn（不含路径），天然限制在用户已扫描的节点树内。

/// AI 工具：列目录（最多 40 条，带 frn 供继续下钻）
#[cfg(desktop)]
#[tauri::command]
pub fn disk_list_dir(frn: u64) -> Result<disk_probe::ToolDirList, String> {
    let nodes = disk_scanner::with_index(|idx| idx.get_children(frn))
        .ok_or_else(|| "磁盘索引尚未就绪，请先完成扫描".to_string())?
        .ok_or_else(|| format!("节点不存在：frn={frn}"))?;
    Ok(disk_probe::ToolDirList::from_children(
        nodes,
        disk_probe::MAX_LIST_ENTRIES,
    ))
}

#[cfg(mobile)]
#[tauri::command]
pub fn disk_list_dir(_frn: u64) -> Result<disk_probe::ToolDirList, String> {
    Err("磁盘空间分析仅桌面端支持".to_string())
}

/// AI 工具：目录内容指纹（扩展名分布 / 类别体积 / 可执行文件 / 引擎结构）
///
/// 全部基于已完成的扫描索引聚合，不额外读盘；结论中的 contentType 是确定性
/// 规则算出来的，模型只能据此命名，不能只凭文件夹名断言"这是一个游戏"。
///
/// 必须 async + spawn_blocking：聚合最多遍历 20 万节点，同步命令跑主线程会卡 UI
#[cfg(desktop)]
#[tauri::command]
pub async fn disk_profile_dir(frn: u64) -> Result<disk_profile::DirProfile, String> {
    let path = disk_probe::node_abs_path(frn)?;
    if disk_probe::is_sensitive_path(std::path::Path::new(&path)) {
        return Err("该目录属于系统保护区域，拒绝读取".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        disk_scanner::with_index(|idx| disk_profile::profile_dir(idx, frn))
            .ok_or_else(|| "磁盘索引尚未就绪，请先完成扫描".to_string())?
            .ok_or_else(|| format!("节点不存在：frn={frn}"))
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()))
}

#[cfg(mobile)]
#[tauri::command]
pub fn disk_profile_dir(_frn: u64) -> Result<disk_profile::DirProfile, String> {
    Err("磁盘空间分析仅桌面端支持".to_string())
}

/// AI 工具：在目录浅层查找平台/引擎特征文件（只读文件名，不读内容）
///
/// 必须 async + spawn_blocking：特征扫描是真实的磁盘 IO（受 3 秒时间上限保护），
/// 同步命令跑主线程最坏会卡 UI 数秒
#[cfg(desktop)]
#[tauri::command]
pub async fn disk_find_signatures(
    frn: u64,
    depth: Option<u32>,
) -> Result<disk_probe::SignatureScanResult, String> {
    let path = disk_probe::node_abs_path(frn)?;
    let p = std::path::Path::new(&path);
    if disk_probe::is_sensitive_path(p) {
        return Err("该目录属于系统保护区域，拒绝读取".to_string());
    }
    if !p.is_dir() {
        return Err("目标不是目录，无法做特征扫描".to_string());
    }
    let depth = depth.unwrap_or(2);
    tauri::async_runtime::spawn_blocking(move || {
        Ok(disk_probe::scan_signatures(std::path::Path::new(&path), depth))
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()))
}

#[cfg(mobile)]
#[tauri::command]
pub fn disk_find_signatures(
    _frn: u64,
    _depth: Option<u32>,
) -> Result<disk_probe::SignatureScanResult, String> {
    Err("磁盘空间分析仅桌面端支持".to_string())
}

/// AI 工具：读取可执行文件的版本资源（产品名 / 发行商 / 版本号）
#[cfg(desktop)]
#[tauri::command]
pub fn disk_read_version(frn: u64) -> Result<disk_probe::FileVersionInfo, String> {
    let path = disk_probe::node_abs_path(frn)?;
    let p = std::path::Path::new(&path);
    if disk_probe::is_sensitive_path(p) {
        return Err("该路径属于系统保护区域，拒绝读取".to_string());
    }
    let info = disk_probe::read_file_version(p);
    if info.product_name.is_none() && info.file_description.is_none() && info.company_name.is_none()
    {
        return Err("该文件没有可读的版本资源".to_string());
    }
    Ok(info)
}

#[cfg(mobile)]
#[tauri::command]
pub fn disk_read_version(_frn: u64) -> Result<disk_probe::FileVersionInfo, String> {
    Err("磁盘空间分析仅桌面端支持".to_string())
}

/// AI 降级路径：一次性返回目录摘要 + 特征文件 + 主 exe 版本
///
/// 工具循环不可用（模型不支持 function calling）时，前端可直接用这一条命令
/// 取齐全部证据，再交给模型做一次纯文本判断。
///
/// 必须 async + spawn_blocking：版本资源读取与特征扫描都是磁盘 IO，
/// 同步命令跑主线程最坏会卡 UI 数十秒
#[cfg(desktop)]
#[tauri::command]
pub async fn disk_probe_bundle(frn: u64) -> Result<disk_probe::ProbeBundle, String> {
    let path_str = disk_probe::node_abs_path(frn)?;
    let path = std::path::Path::new(&path_str);
    if disk_probe::is_sensitive_path(path) {
        return Err("该目录属于系统保护区域，拒绝读取".to_string());
    }

    let nodes = disk_scanner::with_index(|idx| idx.get_children(frn))
        .ok_or_else(|| "磁盘索引尚未就绪，请先完成扫描".to_string())?
        .ok_or_else(|| format!("节点不存在：frn={frn}"))?;

    // 主 exe 用完整子项列表挑选（不受 40 条展示上限影响）；此处只定 frn，
    // 版本资源读取挪进阻塞线程池
    let main_exe_frn = nodes
        .iter()
        .filter(|n| !n.is_dir && n.name.to_lowercase().ends_with(".exe"))
        .max_by_key(|n| n.size)
        .map(|n| n.frn);

    tauri::async_runtime::spawn_blocking(move || {
        let main_exe = main_exe_frn.and_then(|exe_frn| {
            let exe_path = disk_probe::node_abs_path(exe_frn).ok()?;
            let info = disk_probe::read_file_version(std::path::Path::new(&exe_path));
            if info.product_name.is_none() && info.company_name.is_none() {
                None
            } else {
                Some(info)
            }
        });
        let signatures = disk_probe::scan_signatures(std::path::Path::new(&path_str), 2);
        let list = disk_probe::ToolDirList::from_children(nodes, disk_probe::MAX_LIST_ENTRIES);
        Ok(disk_probe::ProbeBundle {
            entries: list.entries,
            total: list.total,
            signatures,
            main_exe,
        })
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()))
}

#[cfg(mobile)]
#[tauri::command]
pub fn disk_probe_bundle(_frn: u64) -> Result<disk_probe::ProbeBundle, String> {
    Err("磁盘空间分析仅桌面端支持".to_string())
}

/// 打开磁盘空间分析独立窗口（单例：已存在则激活前置）
///
/// 页面路由：#/disk?windowMode=standalone（前端 hash 路由解析）
///
/// 必须是 async：同步命令运行在主线程，而 build() 创建 webview 需要主线程事件循环，
/// 同步执行会形成自锁，表现为点击按钮后整个应用卡死
#[cfg(desktop)]
#[tauri::command]
pub async fn open_disk_analyzer_window(app: AppHandle) -> Result<String, String> {
    let label = "disk-analyzer";

    if let Some(existing) = app.get_webview_window(label) {
        existing.set_focus().map_err(|e| e.to_string())?;
        existing.unminimize().ok();
        return Ok(label.to_string());
    }

    let window = WebviewWindowBuilder::new(
        &app,
        label,
        WebviewUrl::App("#/disk?windowMode=standalone".into()),
    )
    .title("磁盘空间分析 - 以太忆核")
    .inner_size(1280.0, 860.0)
    .min_inner_size(900.0, 640.0)
    .center()
    .resizable(true)
    .decorations(false)
    .build()
    .map_err(|e| e.to_string())?;

    // 与主窗口一致：隐藏系统装饰，使用 decorum 自定义标题栏
    window.create_overlay_titlebar().unwrap();

    Ok(label.to_string())
}

#[cfg(mobile)]
#[tauri::command]
pub fn open_disk_analyzer_window(_app: AppHandle) -> Result<String, String> {
    Err("磁盘空间分析仅桌面端支持".to_string())
}
