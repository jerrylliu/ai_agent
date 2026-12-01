//! 磁盘节点探测（客户端工具的执行体）
//!
//! 为 AI 工具调用提供"读铭牌"能力：
//!   - `read_file_version`：读 PE 的 VS_VERSIONINFO（产品名/发行商/版本号）
//!   - `scan_signatures`：在目录浅层查找平台/引擎特征文件名
//!   - `node_abs_path`：frn → 绝对路径（仅内部使用，不返回给模型）
//!
//! 安全边界：全流程只读，不读取任何文件内容，只提取版本资源字段与文件名。

use std::ffi::c_void;
#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::disk_scanner;

/// 单次特征扫描最多检查的条目数（避免在巨型目录里空转）
const MAX_SIG_ENTRIES: usize = 5000;
/// 单次特征扫描最多返回的命中数（控制塞给模型的上下文体积）
const MAX_SIG_HITS: usize = 20;
/// 单次列目录最多返回的条目数（同上）
pub const MAX_LIST_ENTRIES: usize = 40;
/// 特征扫描最长耗时
const SIG_TIME_LIMIT: Duration = Duration::from_secs(3);
/// 单字段最大字符数
const MAX_FIELD_CHARS: usize = 120;
/// FILE_ATTRIBUTE_REPARSE_POINT：junction / 符号链接，遍历时跳过避免成环
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

// ==================== 数据结构 ====================

/// 可执行文件的版本资源（缺失字段为 None，不做任何推测）
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileVersionInfo {
    pub file_name: String,
    pub product_name: Option<String>,
    pub file_description: Option<String>,
    pub company_name: Option<String>,
    pub file_version: Option<String>,
}

/// 特征文件命中项
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureHit {
    /// 特征类型（steam_appmanifest / steam_sdk / unity_player / unreal_pak ...）
    pub kind: String,
    pub file_name: String,
}

/// 特征扫描结果
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureScanResult {
    pub hits: Vec<SignatureHit>,
    /// 推断出的引擎（unity / unreal），无法判断时为 None
    pub engine: Option<String>,
    /// 实际检查过的条目数（诊断用）
    pub scanned: u32,
    /// 是否因上限被截断
    pub truncated: bool,
}

/// 工具：目录列表项（保留 frn，模型才能继续下钻）
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDirEntry {
    pub frn: u64,
    pub name: String,
    pub size_bytes: u64,
    pub is_dir: bool,
}

/// 工具：列目录结果（体积受限，避免撑爆模型上下文）
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDirList {
    pub entries: Vec<ToolDirEntry>,
    /// 截断前的完整条目数
    pub total: u32,
    pub truncated: bool,
}

impl ToolDirList {
    /// 按大小降序取前 `limit` 条（`DiskIndex::get_children` 已排序）
    pub fn from_children(nodes: Vec<disk_scanner::DiskNodeDto>, limit: usize) -> Self {
        let total = nodes.len() as u32;
        let truncated = nodes.len() > limit;
        let entries = nodes
            .into_iter()
            .take(limit)
            .map(|n| ToolDirEntry {
                frn: n.frn,
                name: n.name,
                size_bytes: n.size,
                is_dir: n.is_dir,
            })
            .collect();
        Self {
            entries,
            total,
            truncated,
        }
    }
}

/// 工具：一次性探测包（工具循环不可用时的降级路径）
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeBundle {
    pub entries: Vec<ToolDirEntry>,
    pub total: u32,
    pub signatures: SignatureScanResult,
    /// 目录内最大的 .exe 的版本信息
    pub main_exe: Option<FileVersionInfo>,
}

// ==================== Win32 FFI（version.dll，仅 Windows） ====================

#[cfg(windows)]
type Bool = i32;
#[cfg(windows)]
type Dword = u32;

#[cfg(windows)]
#[allow(non_snake_case)]
#[link(name = "version")]
extern "system" {
    fn GetFileVersionInfoSizeW(lptstrFilename: *const u16, lpdwHandle: *mut Dword) -> Dword;
    fn GetFileVersionInfoW(
        lptstrFilename: *const u16,
        dwHandle: Dword,
        dwLen: Dword,
        lpData: *mut u8,
    ) -> Bool;
    fn VerQueryValueW(
        pBlock: *const c_void,
        lpSubBlock: *const u16,
        lplpBuffer: *mut *mut c_void,
        puLen: *mut Dword,
    ) -> Bool;
}

// ==================== 工具函数 ====================

/// 字段截断，避免超长字符串撑爆模型上下文
fn clamp(s: &str) -> String {
    let t = s.trim();
    if t.chars().count() <= MAX_FIELD_CHARS {
        return t.to_string();
    }
    let mut out: String = t.chars().take(MAX_FIELD_CHARS).collect();
    out.push('…');
    out
}

/// 转成 `\\?\` 扩展长度路径，规避 MAX_PATH(260) 限制；UNC 路径用 `\\?\UNC\`
#[cfg(windows)]
fn extended_wide(path: &Path) -> Vec<u16> {
    let raw = path.to_string_lossy();
    let extended = if raw.starts_with(r"\\") {
        format!(r"\\?\UNC\{}", raw.trim_start_matches('\\'))
    } else {
        format!(r"\\?\{raw}")
    };
    std::ffi::OsStr::new(&extended)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

/// 敏感路径判断：即使 frn 合法，这些位置也拒绝做特征遍历
pub fn is_sensitive_path(path: &Path) -> bool {
    let s = path.to_string_lossy().to_lowercase().replace('/', "\\");
    const BLOCKED: [&str; 4] = [
        "\\windows\\system32\\config",
        "\\windows\\system32\\drivers\\etc",
        "\\windows\\ntds",
        "\\system volume information",
    ];
    BLOCKED.iter().any(|b| s.contains(b))
}

/// frn → 绝对路径（扫描根 + 相对路径）。
///
/// 注意：`DiskIndex::path_of` 返回的是**相对于扫描根**的路径，
/// 扫描根可能是盘符（`C:`）也可能是用户选择的目录（`D:\Games`），
/// 因此必须再拼上 `ScanMeta.volume` 才是真实绝对路径。
pub fn node_abs_path(frn: u64) -> Result<String, String> {
    let rel = disk_scanner::with_index(|idx| idx.path_of(frn))
        .ok_or_else(|| "磁盘索引尚未就绪，请先完成扫描".to_string())?
        .ok_or_else(|| format!("frn={frn} 无法回溯出有效路径（父子关系可能已损坏）"))?;
    let volume = disk_scanner::status_snapshot().volume;
    let root = volume.trim().trim_end_matches(['\\', '/']);
    if root.is_empty() {
        return Err("扫描根路径缺失，请重新扫描".to_string());
    }
    if rel.is_empty() {
        // 根节点本身：盘符补上反斜杠（C: → C:\）
        return Ok(if root.ends_with(':') {
            format!("{root}\\")
        } else {
            root.to_string()
        });
    }
    Ok(format!("{root}\\{}", rel.replace('/', "\\")))
}

// ==================== 版本资源解析 ====================

/// 查询版本资源块中的子块，返回原始字节切片（生命周期绑定到 block）
#[cfg(windows)]
#[allow(non_snake_case)]
fn query_raw<'a>(block: &'a [u8], sub: &str) -> Option<&'a [u8]> {
    let sub_w: Vec<u16> = sub.encode_utf16().chain(std::iter::once(0)).collect();
    let mut ptr: *mut c_void = std::ptr::null_mut();
    let mut len: Dword = 0;
    let ok = unsafe {
        VerQueryValueW(
            block.as_ptr() as *const c_void,
            sub_w.as_ptr(),
            &mut ptr,
            &mut len,
        )
    };
    if ok == 0 || ptr.is_null() || len == 0 {
        return None;
    }
    // VerQueryValue 返回的指针始终指向 pBlock 内部，长度由 API 保证
    Some(unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) })
}

/// 读取一个字符串字段（UTF-16LE，可能带结尾 NUL）
#[cfg(windows)]
fn query_string(block: &[u8], sub: &str) -> Option<String> {
    let raw = query_raw(block, sub)?;
    let mut units: Vec<u16> = raw
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    while matches!(units.last(), Some(0)) {
        units.pop();
    }
    if units.is_empty() {
        return None;
    }
    let s = String::from_utf16_lossy(&units);
    let t = s.trim();
    if t.is_empty() {
        None
    } else {
        Some(clamp(t))
    }
}

/// 解析 `\VarFileInfo\Translation`：每 4 字节一组 (language, code_page)
#[cfg(windows)]
fn translations(block: &[u8]) -> Vec<(u16, u16)> {
    let Some(raw) = query_raw(block, r"\VarFileInfo\Translation") else {
        return Vec::new();
    };
    raw.chunks_exact(4)
        .map(|c| {
            (
                u16::from_le_bytes([c[0], c[1]]),
                u16::from_le_bytes([c[2], c[3]]),
            )
        })
        .collect()
}

/// 读 PE 版本资源。
///
/// 文件不存在、不是 PE、或没有版本资源时返回的 `FileVersionInfo` 仅含文件名，
/// 其余字段为 None —— 调用方据此标注"未能确认"，**不得推测填充**。
#[cfg(windows)]
pub fn read_file_version(path: &Path) -> FileVersionInfo {
    let info = FileVersionInfo {
        file_name: clamp(&path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default()),
        ..Default::default()
    };
    if !path.is_file() {
        return info;
    }

    let wide = extended_wide(path);
    let mut handle: Dword = 0;
    let size = unsafe { GetFileVersionInfoSizeW(wide.as_ptr(), &mut handle) };
    if size == 0 {
        return info;
    }
    let mut buf = vec![0u8; size as usize];
    let ok = unsafe { GetFileVersionInfoW(wide.as_ptr(), 0, size, buf.as_mut_ptr()) };
    if ok == 0 {
        return info;
    }

    // 逐个语言块尝试，取第一个能读出 ProductName 的（系统语言通常排在首位）
    let mut fallback: Option<FileVersionInfo> = None;
    for (lang, cp) in translations(&buf) {
        let prefix = format!(r"\StringFileInfo\{lang:04x}{cp:04x}");
        let current = FileVersionInfo {
            file_name: info.file_name.clone(),
            product_name: query_string(&buf, &format!("{prefix}\\ProductName")),
            file_description: query_string(&buf, &format!("{prefix}\\FileDescription")),
            company_name: query_string(&buf, &format!("{prefix}\\CompanyName")),
            file_version: query_string(&buf, &format!("{prefix}\\FileVersion")),
        };
        if fallback.is_none() {
            fallback = Some(current.clone());
        }
        if current.product_name.is_some() {
            return current;
        }
    }
    fallback.unwrap_or(info)
}

/// 非 Windows 平台：没有 PE 版本资源可读，返回仅含文件名的空结果
#[cfg(not(windows))]
pub fn read_file_version(path: &Path) -> FileVersionInfo {
    FileVersionInfo {
        file_name: clamp(
            &path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default(),
        ),
        ..Default::default()
    }
}

// ==================== 特征文件扫描 ====================

/// 文件名 → 特征类型；`is_dir` 用于识别引擎目录 / 反作弊目录
fn classify(name_lower: &str, is_dir: bool) -> Option<&'static str> {
    if is_dir {
        return match name_lower {
            "easyanticheat" => Some("eac"),
            "battleye" => Some("battleye"),
            "engine" => Some("unreal_engine"),
            _ if name_lower.ends_with("_data") => Some("unity_data"),
            _ => None,
        };
    }
    if name_lower == "steam_appid.txt" {
        return Some("steam_appid");
    }
    // appmanifest_<appid>.acf：文件名自带 Steam AppID
    if name_lower.starts_with("appmanifest_") && name_lower.ends_with(".acf") {
        return Some("steam_appmanifest");
    }
    match name_lower {
        "steam_api64.dll" | "steam_api.dll" => Some("steam_sdk"),
        "unityplayer.dll" => Some("unity_player"),
        "microsoftgame.config" | "appxmanifest.xml" => Some("xbox"),
        _ if name_lower.ends_with(".uproject") => Some("unreal_project"),
        _ if name_lower.ends_with(".pak") => Some("unreal_pak"),
        _ => None,
    }
}

/// 在目录浅层扫描特征文件。
///
/// - `depth` 会被钳制到 1..=2（再深就变成全盘遍历，成本不可控）
/// - 跳过 junction / 符号链接，避免成环
/// - 受条目数、命中数、耗时三重上限保护
pub fn scan_signatures(root: &Path, depth: u32) -> SignatureScanResult {
    let max_depth = depth.clamp(1, 2);
    let started = Instant::now();
    let mut stack: Vec<(PathBuf, u32)> = vec![(root.to_path_buf(), 0)];
    let mut hits: Vec<SignatureHit> = Vec::new();
    let mut scanned: usize = 0;
    let mut truncated = false;

    'outer: while let Some((dir, level)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if scanned >= MAX_SIG_ENTRIES || started.elapsed() > SIG_TIME_LIMIT {
                truncated = true;
                break 'outer;
            }
            scanned += 1;

            let Ok(meta) = entry.metadata() else {
                continue;
            };
            // junction / 符号链接不跟随
            #[cfg(windows)]
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                continue;
            }
            let is_dir = meta.is_dir();
            let name = entry.file_name().to_string_lossy().to_string();
            let lower = name.to_lowercase();

            if let Some(kind) = classify(&lower, is_dir) {
                if hits.len() >= MAX_SIG_HITS {
                    truncated = true;
                } else {
                    hits.push(SignatureHit {
                        kind: kind.to_string(),
                        file_name: clamp(&name),
                    });
                }
            }

            if is_dir && level + 1 < max_depth {
                stack.push((entry.path(), level + 1));
            }
        }
    }

    let engine = if hits.iter().any(|h| h.kind.starts_with("unity")) {
        Some("unity".to_string())
    } else if hits.iter().any(|h| h.kind.starts_with("unreal")) {
        Some("unreal".to_string())
    } else {
        None
    };

    SignatureScanResult {
        hits,
        engine,
        scanned: scanned as u32,
        truncated,
    }
}

// ==================== 单元测试 ====================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 特征分类_覆盖主要分支() {
        assert_eq!(classify("steam_appid.txt", false), Some("steam_appid"));
        assert_eq!(
            classify("appmanifest_271590.acf", false),
            Some("steam_appmanifest")
        );
        assert_eq!(classify("steam_api64.dll", false), Some("steam_sdk"));
        assert_eq!(classify("unityplayer.dll", false), Some("unity_player"));
        assert_eq!(classify("gta5_data", true), Some("unity_data"));
        assert_eq!(classify("engine", true), Some("unreal_engine"));
        assert_eq!(classify("easytier", true), None);
        assert_eq!(classify("readme.txt", false), None);
    }

    #[test]
    fn 扩展路径_添加前缀() {
        let wide = extended_wide(Path::new(r"C:\Windows\notepad.exe"));
        let s = String::from_utf16_lossy(&wide[..wide.len() - 1]);
        assert_eq!(s, r"\\?\C:\Windows\notepad.exe");

        let unc = extended_wide(Path::new(r"\\server\share\a.exe"));
        let s2 = String::from_utf16_lossy(&unc[..unc.len() - 1]);
        assert_eq!(s2, r"\\?\UNC\server\share\a.exe");
    }

    #[test]
    fn 敏感路径_命中系统配置目录() {
        assert!(is_sensitive_path(Path::new(
            r"C:\Windows\System32\config\SYSTEM"
        )));
        assert!(is_sensitive_path(Path::new(
            r"C:\System Volume Information\foo"
        )));
        assert!(!is_sensitive_path(Path::new(r"D:\Games\GTA5")));
    }

    /// 用系统自带 notepad.exe 验证版本资源解析链路（无该文件时跳过）
    #[test]
    fn 读取版本资源_系统记事本() {
        let path = Path::new(r"C:\Windows\System32\notepad.exe");
        if !path.is_file() {
            eprintln!("跳过：当前系统缺少 notepad.exe");
            return;
        }
        let info = read_file_version(path);
        assert_eq!(info.file_name.to_lowercase(), "notepad.exe");
        let company = info.company_name.unwrap_or_default();
        assert!(
            company.to_lowercase().contains("microsoft"),
            "CompanyName 应包含 Microsoft，实际={company:?}"
        );
        assert!(
            info.product_name.is_some() || info.file_description.is_some(),
            "应至少解析出 ProductName 或 FileDescription"
        );
    }

    /// 非 PE 文件不应 panic，且不返回伪造字段
    #[test]
    fn 读取版本资源_非可执行文件() {
        let path = Path::new(r"C:\Windows\win.ini");
        if !path.is_file() {
            eprintln!("跳过：当前系统缺少 win.ini");
            return;
        }
        let info = read_file_version(path);
        assert!(info.product_name.is_none());
        assert!(info.company_name.is_none());
    }

    #[test]
    fn 字段截断_超长内容() {
        let long = "游".repeat(MAX_FIELD_CHARS + 20);
        let out = clamp(&long);
        assert_eq!(out.chars().count(), MAX_FIELD_CHARS + 1); // 含省略号
        assert_eq!(clamp("  abc  "), "abc");
    }
}
