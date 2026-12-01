//! disk_elevate — 深度扫描：管理员提权子进程方案
//!
//! 同一个 exe 按启动参数分流成两个角色（入口在 lib.rs::run 最开头）：
//!
//! 1. **子进程（headless，无窗口）**：`--disk-elevated-scan <volume> --out <dir>`
//!    管理员权限下跑原生枚举（`scan_volume_native`），进度/结果以 JSON 文件
//!    写入交接目录后退出。提权后 `System Volume Information` 等系统保护目录
//!    的句柄可以打开，红虚线块（inaccessible）显著减少——这是"深度"的全部收益。
//!
//! 2. **主进程（普通权限）**：`start_elevated_scan` 命令用 runas 拉起子进程
//!    （触发 UAC），轮询交接目录驱动主进程的扫描会话状态机
//!    （try_begin_scan / update_progress / finish_scan），并复用同名
//!    `disk-scan-progress/done/error` 事件——前端监听零改动。
//!
//! 为什么用临时文件交接而不是管道/共享内存：索引本来就是扁平 `Vec<FileRecord>`，
//! JSON 序列化是零转换成本的一条路；几十万条 ≈ 30-60MB 的一次性读写完全可以接受，
//! 换来的好处是子进程崩溃时主进程能凭"文件缺失"可靠判定失败。

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::Emitter;

use crate::disk_scanner::{self, ScanError, ScanMode};

// ==================== 参数约定 ====================

/// 子进程 CLI 标志（主进程拉起自身时携带）
pub const ELEVATED_FLAG: &str = "--disk-elevated-scan";
/// 输出目录参数
pub const OUT_FLAG: &str = "--out";

/// 校验盘符参数格式：`C:` 或 `C`（大小写不限）。
/// 子进程来自 UAC 提权启动，参数必须严格白名单，杜绝任何注入形态。
pub fn is_valid_volume(volume: &str) -> bool {
    let v = volume.trim();
    let b = v.as_bytes();
    b.len() <= 2
        && !b.is_empty()
        && b[0].is_ascii_alphabetic()
        && (b.len() == 1 || b[1] == b':')
}

/// 解析本进程启动参数，判断是否应作为提权扫描子进程运行。
/// 返回 `(volume, out_dir)`；未命中返回 None（正常启动主应用）。
pub fn parse_elevated_args<I: Iterator<Item = String>>(args: I) -> Option<(String, PathBuf)> {
    let args: Vec<String> = args.collect();
    let flag_pos = args.iter().position(|a| a == ELEVATED_FLAG)?;
    let volume = args.get(flag_pos + 1)?;
    let out_pos = args.iter().position(|a| a == OUT_FLAG)?;
    let out = args.get(out_pos + 1)?;
    if !is_valid_volume(volume) || out.trim().is_empty() {
        return None;
    }
    Some((volume.trim().to_uppercase(), PathBuf::from(out)))
}

// ==================== 原子写文件 ====================

/// 原子写：先写临时文件再 rename，避免读方（主进程轮询）读到半截 JSON
fn write_atomic(path: &Path, content: &str) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    f.write_all(content.as_bytes()).map_err(|e| e.to_string())?;
    drop(f);
    // Windows 上 rename 目标已存在会失败，先删旧文件
    let _ = std::fs::remove_file(path);
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

// ==================== 子进程：headless 扫描 ====================

/// lib.rs::run 入口调用：命中提权扫描参数则以子进程身份执行（不进 Tauri Builder），
/// 执行完毕（无论成败，结果都已写入交接目录）后直接退出进程。
/// 返回 true 表示本进程已按子进程处理完毕。
pub fn run_headless_scan_if_requested() -> bool {
    let Some((volume, out_dir)) = parse_elevated_args(std::env::args().skip(1)) else {
        return false;
    };
    let result = child_run_scan(&volume, &out_dir);
    if let Err(e) = result {
        // 兜底：任何未预期错误都要落 done.json，主进程才能给出明确失败而非超时
        let _ = write_atomic(
            &out_dir.join("done.json"),
            &serde_json::json!({ "cancelled": false, "error": e }).to_string(),
        );
    }
    std::process::exit(0);
}

/// 子进程主体：提权执行扫描并把结果写入交接目录
fn child_run_scan(volume: &str, out_dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(out_dir).map_err(|e| format!("创建交接目录失败: {e}"))?;

    // 盘符 → 扫描根（与主进程 resolve_scan_target 同口径）
    let drive = volume.as_bytes()[0] as char;
    let fs_root = format!(r"{drive}:\");
    let root = Path::new(&fs_root);

    // 取消监视：主进程轮询发现用户点取消后写 cancel.flag，这里转换为本代 AtomicBool
    let cancelled = Arc::new(AtomicBool::new(false));
    let cancel_path = out_dir.join("cancel.flag");
    let watcher_cancelled = cancelled.clone();
    let watcher = std::thread::spawn(move || {
        while !watcher_cancelled.load(Ordering::Relaxed) {
            if cancel_path.exists() {
                watcher_cancelled.store(true, Ordering::Relaxed);
                return;
            }
            std::thread::sleep(Duration::from_millis(300));
        }
    });

    // 进度回调：多工作线程并发调用，用互斥锁串行化原子写（小 JSON，开销可忽略）
    let progress_path = out_dir.join("progress.json");
    let progress_lock = Mutex::new(());
    let progress = |scanned: u64, total: u64| {
        let _guard = progress_lock.lock().unwrap();
        let _ = write_atomic(
            &progress_path,
            &serde_json::json!({ "scanned": scanned, "total": total }).to_string(),
        );
    };

    // 启动前校验扫描根（与主进程 scan_volume 同语义：根不可达必须显式失败）
    let scan_result = disk_scanner::validate_scan_root(root).and_then(|()| {
        disk_scanner::scan_volume_native(root, &cancelled, &progress)
    });

    let done = match scan_result {
        Ok(index) => {
            let records_json = disk_scanner::records_to_json(&index);
            write_atomic(&out_dir.join("records.json"), &records_json)?;
            serde_json::json!({
                "cancelled": false,
                "error": serde_json::Value::Null,
                "totalFiles": index.total_files,
                "totalDirs": index.total_dirs,
                "inaccessibleDirs": index.inaccessible_count(),
            })
        }
        Err(ScanError::Cancelled) => {
            serde_json::json!({ "cancelled": true, "error": serde_json::Value::Null })
        }
        Err(ScanError::RootUnreachable(m)) => {
            serde_json::json!({ "cancelled": false, "error": m })
        }
    };
    write_atomic(&out_dir.join("done.json"), &done.to_string())?;
    let _ = watcher.join();
    Ok(())
}

// ==================== 主进程：提权启动 + 轮询 ====================

/// 主进程命令：拉起提权子进程并轮询交接目录驱动扫描状态机。
#[cfg(desktop)]
#[tauri::command]
pub fn start_elevated_scan(
    app: tauri::AppHandle,
    volume: String,
) -> Result<serde_json::Value, String> {
    if !is_valid_volume(&volume) {
        return Err(format!("无效的盘符参数: {volume}"));
    }
    let Some(session) = disk_scanner::try_begin_scan(&volume, ScanMode::Elevated) else {
        return Err("已有扫描任务正在进行，请先取消或等待完成".to_string());
    };
    let generation = session.generation;

    // 交接目录：按代次隔离，先清掉同名残留（上次异常退出可能遗留）
    let dir = std::env::temp_dir().join(format!("jerry-disk-elevated-{generation}"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建交接目录失败: {e}"))?;

    let exe = std::env::current_exe().map_err(|e| format!("无法定位自身程序: {e}"))?;
    let display_volume = volume.trim().to_string();

    // 启动线程：runas 触发 UAC → 阻塞等子进程退出。启动失败（用户拒绝 UAC 等）
    // 记录到 child_error，由轮询线程统一判定收尾
    let child_exited = Arc::new(AtomicBool::new(false));
    let child_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    {
        let child_exited = child_exited.clone();
        let child_error = child_error.clone();
        let dir = dir.clone();
        let volume = volume.clone();
        std::thread::spawn(move || {
            let result = runas::Command::new(&exe)
                .arg(ELEVATED_FLAG)
                .arg(&volume)
                .arg(OUT_FLAG)
                .arg(&dir)
                .status();
            if let Err(e) = result {
                // 用户在 UAC 弹窗点"否"或提权启动失败都走这里
                *child_error.lock().unwrap() = Some(format!("已取消管理员授权（{e}）"));
            }
            child_exited.store(true, Ordering::Relaxed);
        });
    }

    // 轮询线程：500ms 一拍，进度/取消/结果全部经交接文件中转
    let app_handle = app.clone();
    let poller_dir = dir.clone();
    std::thread::spawn(move || {
        poll_elevated_scan(
            app_handle,
            generation,
            display_volume,
            poller_dir,
            session.cancel.clone(),
            child_exited,
            child_error,
        );
    });

    Ok(serde_json::json!({ "accepted": true, "mode": ScanMode::Elevated }))
}

/// 移动端降级：无提权扫描语义（generate_handler 在安卓构建也需符号存在）
#[cfg(mobile)]
#[tauri::command]
pub fn start_elevated_scan(_volume: String) -> Result<serde_json::Value, String> {
    Err("磁盘空间分析仅桌面端支持".to_string())
}

/// 轮询主体（独立函数便于测试状态流转逻辑；事件经 app_handle 发往磁盘分析窗口）
#[cfg(desktop)]
fn poll_elevated_scan(
    app: tauri::AppHandle,
    generation: u64,
    volume: String,
    dir: PathBuf,
    cancel_flag: Arc<AtomicBool>,
    child_exited: Arc<AtomicBool>,
    child_error: Arc<Mutex<Option<String>>>,
) {
    let progress_path = dir.join("progress.json");
    let done_path = dir.join("done.json");
    let cancel_req_path = dir.join("cancel.flag");
    let mut cancel_requested = false;
    // 60 秒无进度视为子进程卡死：置取消标记让它自行退出
    let mut last_progress = Instant::now();
    let mut stall_reported = false;
    // 取消请求发出后的硬期限：子进程若无视 cancel.flag 挂死，轮询线程不能陪它
    // 无限等待——否则 disk_scanner 会话永远停在 Scanning，之后所有扫描（含普通）
    // 都会被 try_begin_scan 拒绝，整个磁盘功能死锁到重启应用。
    let mut cancel_deadline: Option<Instant> = None;

    loop {
        std::thread::sleep(Duration::from_millis(500));

        // 用户点取消 → 转发取消请求给子进程，并起算硬期限
        if !cancel_requested && cancel_flag.load(Ordering::Relaxed) {
            cancel_requested = true;
            cancel_deadline = Some(Instant::now() + Duration::from_secs(30));
            let _ = std::fs::write(&cancel_req_path, b"cancel");
        }

        // 进度中转（update_progress 内部做代次防护，过期代次不 emit）
        if let Ok(text) = std::fs::read_to_string(&progress_path) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                let scanned = v["scanned"].as_u64().unwrap_or(0);
                let total = v["total"].as_u64().unwrap_or(0);
                if disk_scanner::update_progress(generation, scanned, total) {
                    last_progress = Instant::now();
                    let _ = app.emit_to(
                        "disk-analyzer",
                        "disk-scan-progress",
                        serde_json::json!({ "scanned": scanned, "total": total }),
                    );
                }
            }
        }

        // 卡死守卫：长时间无进度且子进程未退出 → 请求取消（起算硬期限），
        // 收尾走独立错误文案：这不是用户主动取消，按"已取消"发事件会误导用户
        if !stall_reported
            && cancel_deadline.is_none()
            && !child_exited.load(Ordering::Relaxed)
            && last_progress.elapsed() > Duration::from_secs(60)
        {
            stall_reported = true;
            cancel_requested = true;
            cancel_deadline = Some(Instant::now() + Duration::from_secs(30));
            let _ = std::fs::write(&cancel_req_path, b"cancel");
        }

        // 硬期限：取消已发出但子进程既没退出也没写 done.json → 强制收尾。
        // fail_scan 的代次防护保证若已被新一代扫描顶替则静默丢弃，不会误伤
        if let Some(deadline) = cancel_deadline {
            if Instant::now() >= deadline {
                let msg = if stall_reported {
                    "深度扫描子进程无响应，已终止（可重新发起扫描）".to_string()
                } else {
                    "取消超时：深度扫描子进程无响应，已终止".to_string()
                };
                finish_error(&app, generation, msg, false);
                break;
            }
        }

        // 子进程结果
        if let Ok(text) = std::fs::read_to_string(&done_path) {
            let v: serde_json::Value = match serde_json::from_str(&text) {
                Ok(v) => v,
                Err(e) => {
                    finish_error(&app, generation, format!("深度扫描结果解析失败: {e}"), false);
                    break;
                }
            };
            if v["cancelled"].as_bool() == Some(true) {
                let _ = disk_scanner::fail_scan(generation, "扫描已取消".to_string(), true);
                let _ = app.emit_to(
                    "disk-analyzer",
                    "disk-scan-error",
                    serde_json::json!({ "message": "扫描已取消", "cancelled": true }),
                );
            } else if let Some(err) = v["error"].as_str() {
                finish_error(&app, generation, err.to_string(), false);
            } else {
                // 读回扁平索引 → 重建聚合拓扑 → 提交主进程（代次防护在 finish_scan 内）
                match std::fs::read_to_string(dir.join("records.json"))
                    .map_err(|e| format!("读取扫描索引失败: {e}"))
                    .and_then(|s| disk_scanner::index_from_json(&s))
                {
                    Ok(index) => {
                        let payload = serde_json::json!({
                            "mode": ScanMode::Elevated,
                            "volume": volume,
                            "totalFiles": index.total_files,
                            "totalDirs": index.total_dirs,
                            "inaccessibleDirs": index.inaccessible_count(),
                            // 提权子进程内执行，恒为 true（前端据此解释"系统目录已可统计"）
                            "isElevated": true,
                            "degradedReason": serde_json::Value::Null,
                        });
                        if disk_scanner::finish_scan(generation, index, ScanMode::Elevated) {
                            let _ = app.emit_to("disk-analyzer", "disk-scan-done", payload);
                        }
                    }
                    Err(e) => finish_error(&app, generation, e, false),
                }
            }
            break;
        }

        // 子进程已退出但没有 done.json：启动失败（UAC 拒绝）或异常崩溃
        if child_exited.load(Ordering::Relaxed) {
            let msg = child_error.lock().unwrap().clone()
                .unwrap_or_else(|| "深度扫描子进程异常退出".to_string());
            finish_error(&app, generation, msg, false);
            break;
        }
    }

    // 收尾清理交接目录（可能仍在被子进程写，失败忽略）
    let _ = std::fs::remove_dir_all(&dir);
}

/// 统一失败收尾：置 Error 态并发事件（代次不匹配时静默丢弃）
#[cfg(desktop)]
fn finish_error(app: &tauri::AppHandle, generation: u64, message: String, cancelled: bool) {
    if disk_scanner::fail_scan(generation, message.clone(), cancelled) {
        let _ = app.emit_to(
            "disk-analyzer",
            "disk-scan-error",
            serde_json::json!({ "message": message, "cancelled": cancelled }),
        );
    }
}

// ==================== 测试 ====================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::disk_scanner::{DiskIndex, FileRecord, ROOT_FRN};

    #[test]
    fn test_volume_validation() {
        assert!(is_valid_volume("C:"));
        assert!(is_valid_volume("c"));
        assert!(is_valid_volume("D:"));
        // 非法/注入形态一律拒绝
        assert!(!is_valid_volume(""));
        assert!(!is_valid_volume("C:\\"));
        assert!(!is_valid_volume("C: & del /q"));
        assert!(!is_valid_volume("--out"));
        assert!(!is_valid_volume("1:"));
        assert!(!is_valid_volume("CC:"));
    }

    #[test]
    fn test_parse_elevated_args() {
        // 正常参数
        let parsed = parse_elevated_args(
            ["prog", ELEVATED_FLAG, "C:", OUT_FLAG, "C:\\temp\\x"]
                .into_iter()
                .map(String::from),
        );
        assert_eq!(
            parsed,
            Some(("C:".to_string(), PathBuf::from("C:\\temp\\x")))
        );

        // 未命中：正常启动主应用
        assert_eq!(parse_elevated_args(["prog"].into_iter().map(String::from)), None);

        // 盘符注入形态拒绝
        assert_eq!(
            parse_elevated_args(
                ["prog", ELEVATED_FLAG, "C: & del", OUT_FLAG, "x"].into_iter().map(String::from)
            ),
            None
        );
    }

    /// 构造小索引：根下 a(dir, 含子文件 30) 与 b(file, 70)
    fn build_small_index() -> DiskIndex {
        let records = vec![
            FileRecord {
                frn: 10,
                parent_frn: ROOT_FRN,
                name: "a".into(),
                size: 0,
                is_dir: true,
            },
            FileRecord {
                frn: 11,
                parent_frn: 10,
                name: "inner.txt".into(),
                size: 30,
                is_dir: false,
            },
            FileRecord {
                frn: 12,
                parent_frn: ROOT_FRN,
                name: "b.bin".into(),
                size: 70,
                is_dir: false,
            },
        ];
        DiskIndex::build(records, ROOT_FRN)
    }

    #[test]
    fn test_records_roundtrip() {
        let index = build_small_index();

        let json = disk_scanner::records_to_json(&index);
        // JSON 不含根占位记录（只有 3 条业务记录）
        let arr = serde_json::from_str::<serde_json::Value>(&json)
            .unwrap()
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(arr.len(), 3);
        assert!(arr.iter().all(|r| r["frn"].as_u64() != Some(ROOT_FRN)));

        let rebuilt = disk_scanner::index_from_json(&json).expect("重建失败");
        // 统计与聚合一致
        assert_eq!(rebuilt.total_files, index.total_files);
        assert_eq!(rebuilt.total_dirs, index.total_dirs);
        assert_eq!(
            rebuilt.aggregated_sizes,
            index.aggregated_sizes
        );
        // 拓扑一致：根的直接子项按 frn 命中
        let children = rebuilt.get_children(ROOT_FRN).unwrap();
        assert_eq!(children.len(), 2);
        // 路径回溯一致
        assert_eq!(
            rebuilt.path_of(11).unwrap(),
            index.path_of(11).unwrap()
        );
    }

    #[test]
    fn test_index_from_json_rejects_garbage() {
        assert!(disk_scanner::index_from_json("not json").is_err());
        assert!(disk_scanner::index_from_json(r#"[{"frn": "x"}]"#).is_err());
    }
}
