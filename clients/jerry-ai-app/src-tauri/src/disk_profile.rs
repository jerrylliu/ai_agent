//! 目录「内容指纹」与确定性分类
//!
//! 为什么需要它：
//!   文件夹名可以是任何东西（用户自建的 "使命召唤ol" 里可能全是视频），
//!   只靠名字让 LLM 判断身份必然产生误报。本模块基于**已有的扫描索引**，
//!   统计目录内真实的内容构成（扩展名分布 / 类别体积 / 可执行文件 / 引擎结构），
//!   先给出一个确定性的 `contentType`，LLM 只负责在事实之上命名。
//!
//! 边界：只读索引，不访问文件系统、不读文件内容，因此无额外 IO 成本。

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};

use serde::Serialize;

use crate::disk_scanner::DiskIndex;

/// 单次指纹聚合最多访问的节点数（超大目录按预算采样，避免卡住 UI）
pub const MAX_PROFILE_ENTRIES: usize = 200_000;
/// 扩展名分布最多返回多少项
const MAX_TOP_EXTENSIONS: usize = 10;
/// 可执行文件最多返回多少个（按大小降序）
const MAX_EXECUTABLES: usize = 10;
/// 特征标记最多返回多少条
const MAX_MARKERS: usize = 12;
/// 判定依据最多返回多少条
const MAX_BASIS: usize = 6;

/// 内容类型：由内容事实决定，不依赖文件夹名
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ContentType {
    /// 可执行文件 + 游戏引擎/平台特征
    Game,
    /// 可执行文件但无游戏特征（普通软件、工具、也可能是无特征的绿色版游戏）
    Software,
    /// 视频/音频/图片为主，几乎没有可执行文件
    Media,
    /// 文档为主
    Documents,
    /// 多种内容混合，无法归类
    Mixed,
    /// 空目录（没有任何文件）
    Empty,
}

/// 扩展名统计项
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionStat {
    pub ext: String,
    pub count: u64,
    pub bytes: u64,
}

/// 可执行文件条目（带 frn，模型可继续调用 disk_read_version）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExeEntry {
    pub frn: u64,
    pub name: String,
    pub size_bytes: u64,
}

/// 按内容类别的体积汇总（字节）
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryBytes {
    pub video: u64,
    pub audio: u64,
    pub image: u64,
    pub archive: u64,
    pub executable: u64,
    pub library: u64,
    pub code: u64,
    pub document: u64,
    pub config: u64,
    pub other: u64,
}

/// 目录内容指纹 + 确定性分类结论
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirProfile {
    pub frn: u64,
    pub name: String,
    pub total_bytes: u64,
    pub file_count: u64,
    pub dir_count: u64,
    /// 是否因预算上限而采样
    pub sampled: bool,
    pub scanned_entries: u64,
    pub content_type: ContentType,
    /// high / medium / low
    pub confidence: String,
    /// 判定依据（给模型和用户看的可读事实）
    pub basis: Vec<String>,
    pub top_extensions: Vec<ExtensionStat>,
    pub category_bytes: CategoryBytes,
    pub executables: Vec<ExeEntry>,
    pub exe_count: u64,
    pub library_count: u64,
    /// 引擎 / 平台结构特征（如 Unity 的 *_Data、Unreal 的 Content/Paks）
    pub markers: Vec<String>,
    /// 媒体（视频+音频+图片）体积占比
    pub media_ratio: f64,
}

// ==================== 类别判定 ====================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Category {
    Video,
    Audio,
    Image,
    Archive,
    Executable,
    Library,
    Code,
    Document,
    Config,
    Other,
}

const VIDEO_EXTS: &[&str] = &[
    "mp4", "mkv", "avi", "mov", "wmv", "flv", "webm", "m4v", "mpg", "mpeg", "ts", "rmvb",
    "rm", "3gp", "m2ts", "vob",
];
const AUDIO_EXTS: &[&str] = &[
    "mp3", "flac", "wav", "aac", "m4a", "ogg", "wma", "ape", "opus",
];
const IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "png", "gif", "bmp", "webp", "tif", "tiff", "heic", "psd", "raw", "cr2",
    "nef", "svg",
];
const ARCHIVE_EXTS: &[&str] = &[
    "zip", "rar", "7z", "tar", "gz", "bz2", "xz", "iso", "cab", "zst",
];
const LIBRARY_EXTS: &[&str] = &["dll", "sys", "so", "dylib", "ocx", "lib", "pdb"];
const CODE_EXTS: &[&str] = &[
    "js", "ts", "jsx", "tsx", "py", "java", "c", "cc", "cpp", "h", "hpp", "cs", "go", "rs",
    "lua", "sh", "ps1", "bat", "cmd", "sql", "vue", "html", "css", "scss",
];
const DOCUMENT_EXTS: &[&str] = &[
    "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "csv", "rtf", "odt",
    "ods", "epub", "mobi",
];
const CONFIG_EXTS: &[&str] = &[
    "ini", "cfg", "conf", "json", "xml", "yaml", "yml", "toml", "log", "dat", "db", "registry",
];

fn category_of(ext: &str) -> Category {
    if VIDEO_EXTS.contains(&ext) {
        Category::Video
    } else if AUDIO_EXTS.contains(&ext) {
        Category::Audio
    } else if IMAGE_EXTS.contains(&ext) {
        Category::Image
    } else if ARCHIVE_EXTS.contains(&ext) {
        Category::Archive
    } else if ext == "exe" || ext == "msi" {
        Category::Executable
    } else if LIBRARY_EXTS.contains(&ext) {
        Category::Library
    } else if CODE_EXTS.contains(&ext) {
        Category::Code
    } else if DOCUMENT_EXTS.contains(&ext) {
        Category::Document
    } else if CONFIG_EXTS.contains(&ext) {
        Category::Config
    } else {
        Category::Other
    }
}

/// 取小写扩展名；无扩展名返回空串
fn extension_of(name: &str) -> String {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() && ext.len() <= 12 => {
            ext.to_ascii_lowercase()
        }
        _ => String::new(),
    }
}

/// 由文件/目录名识别引擎或平台特征（只认确定的模式，避免误报）
fn marker_of(name: &str, is_dir: bool) -> Option<String> {
    let lower = name.to_ascii_lowercase();
    if is_dir {
        if lower.ends_with("_data") {
            return Some(format!("Unity 数据目录（{name}）"));
        }
        return match lower.as_str() {
            "engine" => Some("Unreal/通用引擎目录（Engine/）".to_string()),
            "binaries" => Some("Unreal 二进制目录（Binaries/）".to_string()),
            "paks" => Some("Unreal 资源包目录（Paks/）".to_string()),
            "platform" => Some("Source 引擎目录（platform/）".to_string()),
            "steamapps" => Some("Steam 库目录（steamapps/）".to_string()),
            _ => None,
        };
    }
    match lower.as_str() {
        "unityplayer.dll" => Some("Unity 运行时（UnityPlayer.dll）".to_string()),
        "globalgamemanagers" => Some("Unity 资源索引（globalgamemanagers）".to_string()),
        "steam_api64.dll" | "steam_api.dll" => Some("Steamworks SDK（steam_api*.dll）".to_string()),
        "steam_appid.txt" => Some("Steam AppID 文件（steam_appid.txt）".to_string()),
        "eossdk-win64-shipping.dll" => Some("Epic Online Services SDK".to_string()),
        "galaxy.dll" => Some("GOG Galaxy SDK".to_string()),
        "uplay_r1_loader64.dll" => Some("Ubisoft Connect SDK".to_string()),
        _ => {
            if lower.starts_with("appmanifest_") && lower.ends_with(".acf") {
                Some(format!("Steam 应用清单（{name}）"))
            } else if lower.ends_with(".pak") {
                Some("资源包文件（*.pak）".to_string())
            } else if lower.starts_with("ue4prereqsetup") || lower.starts_with("ue5prereqsetup") {
                Some(format!("Unreal 运行库安装包（{name}）"))
            } else {
                None
            }
        }
    }
}

// ==================== 指纹聚合 ====================

/// 堆内包装：只按 size_bytes 参与 Ord，让小顶堆（Reverse）按文件大小维护 TopK。
/// 不能直接对 ExeEntry derive Ord——字段顺序（frn 在前）会让堆顶变成"最小 frn"
/// 而非"最小体积"，TopK 语义就错了
#[derive(Debug, Clone)]
struct ExeBySize(ExeEntry);

impl PartialEq for ExeBySize {
    fn eq(&self, other: &Self) -> bool {
        self.0.size_bytes == other.0.size_bytes
    }
}
impl Eq for ExeBySize {}
impl PartialOrd for ExeBySize {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for ExeBySize {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.0.size_bytes.cmp(&other.0.size_bytes)
    }
}

/// 聚合过程中的可变状态
#[derive(Default)]
struct Accumulator {
    file_count: u64,
    dir_count: u64,
    total_bytes: u64,
    category: CategoryBytes,
    /// 扩展名 → 统计。HashMap 计数：旧实现的 Vec 线性查找是 O(n²)，
    /// 海量小扩展名的目录会明显拖慢聚合
    extensions: HashMap<String, ExtensionStat>,
    /// 容量 MAX_EXECUTABLES 的小顶堆（按大小）：在线维护 TopK，
    /// 替代旧实现"无界 push 后整体排序再截断"的 O(n·log n) 内存/时间开销
    executables: BinaryHeap<Reverse<ExeBySize>>,
    exe_count: u64,
    library_count: u64,
    markers: Vec<String>,
    scanned_entries: u64,
    sampled: bool,
}

impl Accumulator {
    fn add_extension(&mut self, ext: &str, bytes: u64) {
        let item = self
            .extensions
            .entry(ext.to_string())
            .or_insert_with(|| ExtensionStat {
                ext: ext.to_string(),
                count: 0,
                bytes: 0,
            });
        item.count += 1;
        item.bytes += bytes;
    }

    fn add_executable(&mut self, entry: ExeEntry) {
        // exe_count 统计全部命中数（不受 TopK 截断影响，语义与旧实现一致）
        self.exe_count += 1;
        if self.executables.len() < MAX_EXECUTABLES {
            self.executables.push(Reverse(ExeBySize(entry)));
        } else if entry.size_bytes > self.executables.peek().map_or(0, |r| r.0.0.size_bytes) {
            // 堆满且新元素更大：替换堆顶（当前最小者），PeekMut drop 时自动下沉
            if let Some(mut top) = self.executables.peek_mut() {
                *top = Reverse(ExeBySize(entry));
            }
        }
    }

    fn add_bytes(&mut self, category: Category, bytes: u64) {
        match category {
            Category::Video => self.category.video += bytes,
            Category::Audio => self.category.audio += bytes,
            Category::Image => self.category.image += bytes,
            Category::Archive => self.category.archive += bytes,
            Category::Executable => self.category.executable += bytes,
            Category::Library => self.category.library += bytes,
            Category::Code => self.category.code += bytes,
            Category::Document => self.category.document += bytes,
            Category::Config => self.category.config += bytes,
            Category::Other => self.category.other += bytes,
        }
    }

    fn add_marker(&mut self, marker: String) {
        if self.markers.len() < MAX_MARKERS && !self.markers.contains(&marker) {
            self.markers.push(marker);
        }
    }
}

/// 计算目录内容指纹与确定性分类。
///
/// - 只读索引；超大数据量按 `MAX_PROFILE_ENTRIES` 预算采样
/// - 返回 `None` 表示 frn 不存在
pub fn profile_dir(index: &DiskIndex, frn: u64) -> Option<DirProfile> {
    profile_with_budget(index, frn, MAX_PROFILE_ENTRIES)
}

fn profile_with_budget(index: &DiskIndex, frn: u64, budget: usize) -> Option<DirProfile> {
    let start = *index.frn_to_idx.get(&frn)?;
    let start_rec = index.records.get(start as usize)?;
    let mut acc = Accumulator::default();

    if start_rec.is_dir {
        // 显式栈深度优先：避免递归过深，也不用 VecDeque
        let mut stack: Vec<u64> = vec![frn];
        while let Some(dir_frn) = stack.pop() {
            let Some(children) = index.children_map.get(&dir_frn) else {
                continue;
            };
            for &idx in children {
                if acc.scanned_entries as usize >= budget {
                    acc.sampled = true;
                    break;
                }
                let Some(rec) = index.records.get(idx as usize) else {
                    continue;
                };
                acc.scanned_entries += 1;
                if let Some(marker) = marker_of(&rec.name, rec.is_dir) {
                    acc.add_marker(marker);
                }
                if rec.is_dir {
                    acc.dir_count += 1;
                    stack.push(rec.frn);
                } else {
                    acc.file_count += 1;
                    acc.total_bytes += rec.size;
                    let ext = extension_of(&rec.name);
                    let category = category_of(&ext);
                    acc.add_extension(if ext.is_empty() { "(无扩展名)" } else { &ext }, rec.size);
                    acc.add_bytes(category, rec.size);
                    if category == Category::Executable {
                        acc.add_executable(ExeEntry {
                            frn: rec.frn,
                            name: rec.name.clone(),
                            size_bytes: rec.size,
                        });
                    }
                    if category == Category::Library {
                        acc.library_count += 1;
                    }
                }
            }
            if acc.sampled {
                break;
            }
        }
        // 只有一个文件时也要算目录自身
        acc.dir_count += 1;
    } else {
        // 文件节点：按单文件生成指纹
        acc.scanned_entries = 1;
        acc.file_count = 1;
        acc.total_bytes = start_rec.size;
        let ext = extension_of(&start_rec.name);
        let category = category_of(&ext);
        acc.add_extension(if ext.is_empty() { "(无扩展名)" } else { &ext }, start_rec.size);
        acc.add_bytes(category, start_rec.size);
        if category == Category::Executable {
            acc.add_executable(ExeEntry {
                frn: start_rec.frn,
                name: start_rec.name.clone(),
                size_bytes: start_rec.size,
            });
        }
        if category == Category::Library {
            acc.library_count = 1;
        }
    }

    Some(build_profile(frn, &start_rec.name, acc))
}

/// 应用确定性分类规则，生成最终指纹
fn build_profile(frn: u64, name: &str, mut acc: Accumulator) -> DirProfile {
    // 小顶堆 → 按大小降序的 Vec（堆内最多 MAX_EXECUTABLES 个元素，排序开销可忽略）
    let mut executables: Vec<ExeEntry> = std::mem::take(&mut acc.executables)
        .into_iter()
        .map(|r| r.0.0)
        .collect();
    executables.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));
    // HashMap 计数 → 按 bytes 降序取 TopK
    let mut extensions: Vec<ExtensionStat> = acc.extensions.into_values().collect();
    extensions.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| b.count.cmp(&a.count)));
    extensions.truncate(MAX_TOP_EXTENSIONS);

    let total = acc.total_bytes;
    let ratio = |bytes: u64| -> f64 {
        if total == 0 {
            0.0
        } else {
            bytes as f64 / total as f64
        }
    };
    let media_bytes = acc.category.video + acc.category.audio + acc.category.image;
    let media_ratio = ratio(media_bytes);
    let exe_ratio = ratio(acc.category.executable);
    let doc_ratio = ratio(acc.category.document + acc.category.image);
    // 游戏特征：引擎/平台结构标记（不包含"资源包 *.pak"这种弱信号）
    let has_game_marker = acc.markers.iter().any(|m| {
        m.contains("Unity")
            || m.contains("Unreal")
            || m.contains("Steam")
            || m.contains("Source")
            || m.contains("Epic")
            || m.contains("GOG")
            || m.contains("Ubisoft")
    });

    let mut basis: Vec<String> = Vec::new();
    let (content_type, confidence) = if total == 0 && acc.exe_count == 0 {
        basis.push("目录内没有文件".to_string());
        (ContentType::Empty, "high")
    } else if media_ratio >= 0.7 && exe_ratio < 0.05 {
        basis.push(format!(
            "视频/音频/图片合计占 {:.0}%",
            media_ratio * 100.0
        ));
        basis.push(format!(
            "共 {} 个媒体文件，可执行文件 {} 个",
            acc.file_count, acc.exe_count
        ));
        if acc.exe_count == 0 {
            basis.push("未发现任何可执行文件（.exe）".to_string());
        }
        if !has_game_marker {
            basis.push("未发现 Unity/Unreal/Source 等引擎目录特征".to_string());
        }
        (ContentType::Media, if media_ratio >= 0.85 { "high" } else { "medium" })
    } else if acc.exe_count > 0 && has_game_marker {
        let biggest = executables
            .first()
            .map(|e| format!("最大可执行文件：{}（{}）", e.name, human_size(e.size_bytes)))
            .unwrap_or_default();
        if !biggest.is_empty() {
            basis.push(biggest);
        }
        basis.push(format!("发现 {} 项游戏引擎/平台特征", acc.markers.len()));
        (ContentType::Game, "high")
    } else if acc.exe_count > 0 {
        basis.push(format!(
            "发现 {} 个可执行文件（最大 {}）",
            acc.exe_count,
            executables
                .first()
                .map(|e| format!("{}，{}", e.name, human_size(e.size_bytes)))
                .unwrap_or_else(|| "未知".to_string())
        ));
        basis.push("未发现游戏引擎/平台特征，需读取版本资源进一步确认".to_string());
        (ContentType::Software, "medium")
    } else if doc_ratio >= 0.6 {
        basis.push(format!("文档/图片合计占 {:.0}%", doc_ratio * 100.0));
        basis.push("未发现可执行文件".to_string());
        (ContentType::Documents, "medium")
    } else {
        basis.push("内容类别分散，没有明显主导类型".to_string());
        basis.push(format!(
            "共 {} 个文件，可执行文件 {} 个",
            acc.file_count, acc.exe_count
        ));
        (ContentType::Mixed, "low")
    };

    if let Some(top) = extensions.first() {
        if top.bytes > 0 && basis.len() < MAX_BASIS {
            basis.push(format!(
                "占比最大的类型：{}（{} 个，{}）",
                top.ext,
                top.count,
                human_size(top.bytes)
            ));
        }
    }
    basis.truncate(MAX_BASIS);

    DirProfile {
        frn,
        name: name.to_string(),
        total_bytes: acc.total_bytes,
        file_count: acc.file_count,
        dir_count: acc.dir_count,
        sampled: acc.sampled,
        scanned_entries: acc.scanned_entries,
        content_type,
        confidence: confidence.to_string(),
        basis,
        top_extensions: extensions,
        category_bytes: acc.category,
        executables,
        exe_count: acc.exe_count,
        library_count: acc.library_count,
        markers: acc.markers,
        media_ratio,
    }
}

fn human_size(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

// ==================== 测试 ====================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::disk_scanner::FileRecord;

    fn file(frn: u64, parent: u64, name: &str, size: u64) -> FileRecord {
        FileRecord {
            frn,
            parent_frn: parent,
            name: name.to_string(),
            size,
            is_dir: false,
        }
    }

    fn dir(frn: u64, parent: u64, name: &str) -> FileRecord {
        FileRecord {
            frn,
            parent_frn: parent,
            name: name.to_string(),
            size: 0,
            is_dir: true,
        }
    }

    fn index_of(records: Vec<FileRecord>) -> DiskIndex {
        DiskIndex::build(records, 5)
    }

    #[test]
    fn 视频目录判为媒体而不是游戏() {
        let mut records = vec![dir(10, 5, "使命召唤ol")];
        for i in 0..20 {
            records.push(file(100 + i, 10, &format!("录像{i}.mp4"), 50 * 1024 * 1024));
        }
        let idx = index_of(records);

        let p = profile_dir(&idx, 10).expect("应能生成指纹");
        assert_eq!(p.content_type, ContentType::Media);
        assert_eq!(p.confidence, "high");
        assert_eq!(p.exe_count, 0);
        assert!(p.media_ratio > 0.99);
        assert!(p.basis.iter().any(|b| b.contains("未发现任何可执行文件")));
        // 名称只作为 label，不参与分类
        assert_eq!(p.name, "使命召唤ol");
    }

    #[test]
    fn 引擎特征目录判为游戏() {
        let idx = index_of(vec![
            dir(10, 5, "SomeGame"),
            dir(11, 10, "Binaries"),
            dir(12, 10, "Content"),
            dir(13, 12, "Paks"),
            file(14, 11, "Game-Win64-Shipping.exe", 80 * 1024 * 1024),
            file(15, 10, "steam_api64.dll", 2 * 1024 * 1024),
            file(16, 13, "pakchunk0.pak", 4 * 1024 * 1024 * 1024),
        ]);

        let p = profile_dir(&idx, 10).expect("应能生成指纹");
        assert_eq!(p.content_type, ContentType::Game);
        assert_eq!(p.confidence, "high");
        assert_eq!(p.exe_count, 1);
        assert!(!p.markers.is_empty());
        assert_eq!(p.executables[0].name, "Game-Win64-Shipping.exe");
        // 可执行文件的 frn 必须回传，供模型继续读版本资源
        assert_eq!(p.executables[0].frn, 14);
    }

    #[test]
    fn 只有可执行文件无特征判为软件() {
        let idx = index_of(vec![
            dir(10, 5, "SomeTool"),
            file(11, 10, "tool.exe", 10 * 1024 * 1024),
            file(12, 10, "readme.txt", 1024),
        ]);

        let p = profile_dir(&idx, 10).expect("应能生成指纹");
        assert_eq!(p.content_type, ContentType::Software);
        assert_eq!(p.confidence, "medium");
        assert!(p.basis.iter().any(|b| b.contains("版本资源")));
    }

    #[test]
    fn 文档目录判为文档() {
        let idx = index_of(vec![
            dir(10, 5, "资料"),
            file(11, 10, "a.pdf", 3 * 1024 * 1024),
            file(12, 10, "b.docx", 2 * 1024 * 1024),
            file(13, 10, "c.xlsx", 1024 * 1024),
        ]);

        let p = profile_dir(&idx, 10).expect("应能生成指纹");
        assert_eq!(p.content_type, ContentType::Documents);
    }

    #[test]
    fn 空目录返回_empty() {
        let idx = index_of(vec![dir(10, 5, "空目录")]);
        let p = profile_dir(&idx, 10).expect("应能生成指纹");
        assert_eq!(p.content_type, ContentType::Empty);
        assert_eq!(p.file_count, 0);
    }

    #[test]
    fn 超出预算时标记采样() {
        let mut records = vec![dir(10, 5, "大目录")];
        for i in 0..10 {
            records.push(file(100 + i, 10, &format!("f{i}.mp4"), 1024));
        }
        let idx = index_of(records);

        let p = profile_with_budget(&idx, 10, 3).expect("应能生成指纹");
        assert!(p.sampled);
        assert_eq!(p.scanned_entries, 3);
        assert_eq!(p.file_count, 3);
    }

    #[test]
    fn 不存在的_frn_返回_none() {
        let idx = index_of(vec![dir(10, 5, "A")]);
        assert!(profile_dir(&idx, 999).is_none());
    }
}
