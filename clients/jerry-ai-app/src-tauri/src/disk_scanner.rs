//! disk_scanner — 磁盘空间扫描引擎
//!
//! 扫描实现：原生批量枚举（Windows 用 `GetFileInformationByHandleEx` 一次系统调用
//! 取回整批目录条目，大小由操作系统给出，无需管理员权限，与资源管理器同口径；
//! 非 Windows 平台退回 std::fs 遍历）。自研 NTFS 结构直解方案因碎片卷上会静默
//! 漏数而废弃（需要时查 git 历史）。
//!
//! 内存索引设计：Rust 侧持有全量扁平索引（几十万条 ≈ 100MB），前端按需
//! `get_children(frn)` 拉取某一层的直接子项——避免全量 JSON（50MB+）撑爆 WebView。
//!
//! frn 约定：root 占位 5（对齐 NTFS 卷根记录号的习惯值），其余动态分配。

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use serde::Serialize;

// ==================== 常量 ====================

/// 扫描根的 frn 占位（parent 指向自身，作为聚合与路径回溯的终点）
pub const ROOT_FRN: u64 = 5;
/// 首个动态分配 frn（root 占 5，避免冲突从 6 起）
const FS_FALLBACK_FIRST_FREE_FRN: u64 = 6;
/// 进度计数推送批次（每处理这么多条记录通知一次）
const PROGRESS_BATCH: u64 = 32768;

// ==================== 数据结构 ====================

/// 扁平文件记录（MFT 记录或 fs 遍历产物）
///
/// 同时 derive Serialize/Deserialize：深度扫描（管理员提权）时索引在提权
/// 子进程与普通权限主进程之间以 JSON 文件交接（见 disk_elevate.rs）
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct FileRecord {
    /// MFT 记录号 / 兼容模式分配号（树节点 key）
    pub frn: u64,
    /// 父目录 frn（根目录自身 parent 指向自己）
    pub parent_frn: u64,
    /// 文件/目录名
    pub name: String,
    /// 文件自身大小（字节）；目录恒 0，聚合后看 `aggregated_sizes`
    pub size: u64,
    pub is_dir: bool,
}

/// 全量磁盘索引（扫描完成后常驻内存，直到下次扫描覆盖）
pub struct DiskIndex {
    /// 扁平记录数组（末位是根目录占位记录）
    pub records: Vec<FileRecord>,
    /// frn → records 下标
    pub frn_to_idx: HashMap<u64, u32>,
    /// 父 frn → 直接子项 records 下标列表
    pub children_map: HashMap<u64, Vec<u32>>,
    /// 聚合后大小（目录 = 子树全部文件之和；文件 = 自身大小），与 records 等长
    pub aggregated_sizes: Vec<u64>,
    /// 兼容模式下扫描失败（权限不足等）的目录 frn 集合；MFT 模式恒为空
    pub inaccessible: std::collections::HashSet<u64>,
    /// 统计信息
    pub total_files: u64,
    pub total_dirs: u64,
}

impl DiskIndex {
    /// 从扁平记录构建索引：建 frn 映射与 children 拓扑，并聚合目录大小。
    /// 根目录占位记录由本函数追加（前端 get_children(ROOT_FRN) 需要能命中根）。
    ///
    /// `pub(crate)`：内容指纹模块（disk_profile）需要用它构造测试索引。
    pub(crate) fn build(mut records: Vec<FileRecord>, root_frn: u64) -> DiskIndex {
        // 根占位记录先入索引，才能判断"孤儿"（parent 不存在）
        let _root_idx = records.len() as u32;
        records.push(FileRecord {
            frn: root_frn,
            parent_frn: root_frn,
            name: String::new(),
            size: 0,
            is_dir: true,
        });
        let mut frn_to_idx: HashMap<u64, u32> = HashMap::with_capacity(records.len());
        for (i, rec) in records.iter().enumerate() {
            frn_to_idx.insert(rec.frn, i as u32);
        }
        // 孤儿记录（parent 指向不存在/被过滤的记录）挂到根，避免丢失空间统计
        for rec in records.iter_mut() {
            if !frn_to_idx.contains_key(&rec.parent_frn) {
                rec.parent_frn = root_frn;
            }
        }
        let mut children_map: HashMap<u64, Vec<u32>> = HashMap::with_capacity(records.len());
        for (i, rec) in records.iter().enumerate() {
            // 自引用（root 占位）不进任何 children 列表
            if rec.frn != rec.parent_frn {
                children_map.entry(rec.parent_frn).or_default().push(i as u32);
            }
        }

        let mut index = DiskIndex {
            total_files: 0,
            total_dirs: 0,
            aggregated_sizes: Vec::new(),
            inaccessible: std::collections::HashSet::new(),
            records,
            frn_to_idx,
            children_map,
        };
        for rec in &index.records {
            if rec.is_dir {
                index.total_dirs += 1;
            } else {
                index.total_files += 1;
            }
        }
        index.aggregate_sizes();
        index
    }

    /// 无权限读取的目录数量（这些目录的占用无法统计，解释"合计 < 已用空间"）
    pub fn inaccessible_count(&self) -> usize {
        self.inaccessible.len()
    }

    /// 自底向上聚合目录大小。
    ///
    /// 采用「子先父后」的拓扑顺序：先沿 parent 链计算每个节点距根的深度，再按
    /// 深度从深到浅把子节点的聚合值上交父节点。相比旧的"每个文件沿链上溯 + 深度
    /// 上限 64"方案，真实深树（如 node_modules 嵌套几百层）不会再被截断而静默
    /// 算错；损坏数据中的 parent 环由 visited 标记检出，环内节点不向上聚合
    /// （等效剪枝，不会死循环，也不污染树内正常节点的统计）。
    fn aggregate_sizes(&mut self) {
        let n = self.records.len();
        let mut agg = vec![0u64; n];
        for (i, rec) in self.records.iter().enumerate() {
            if !rec.is_dir {
                agg[i] = rec.size; // 文件节点的聚合值 = 自身大小；目录只接收子树上交
            }
        }

        // 逐节点计算距根深度：无法到达根（断链/环）的节点保持 u32::MAX。
        // 每条链走完后整链一次性定深，重复走链的代价摊薄为 O(n)
        let mut depth = vec![u32::MAX; n];
        // walk_mark 记录节点是否在"当前这次链走"上：O(1) 检环，
        // 比逐条 contains 遍历快，且不受链长影响
        let mut walk_mark = vec![0u32; n];
        let mut walk_id: u32 = 0;
        for start in 0..n {
            if depth[start] != u32::MAX {
                continue; // 之前的链走已为此节点定深
            }
            walk_id += 1;
            let mut chain: Vec<usize> = Vec::new();
            let mut cur = start;
            // 链终端深度：Some = 已知基准（链可全部定深），None = 链无根（环/断链）
            let terminal: Option<u32> = loop {
                walk_mark[cur] = walk_id;
                chain.push(cur);
                let rec = &self.records[cur];
                // 根（parent 指向自身）：深度恒 0，链上各节点深度 = 距根步数
                if rec.frn == rec.parent_frn {
                    depth[cur] = 0;
                    chain.pop(); // 根不参与待定深链
                    break Some(0);
                }
                let Some(&pidx) = self.frn_to_idx.get(&rec.parent_frn) else {
                    chain.pop(); // parent 不在索引：cur 自身同样无法定深
                    break None;
                };
                let p = pidx as usize;
                if depth[p] != u32::MAX {
                    break Some(depth[p]); // cur 留在链中（深度 = 基准 + 1）
                }
                if walk_mark[p] == walk_id {
                    // parent 已在本链上 → 环：链上节点都到不了根
                    break None;
                }
                cur = p;
            };
            if let Some(base) = terminal {
                let len = chain.len() as u32;
                for (k, &node) in chain.iter().enumerate() {
                    depth[node] = base + (len - k as u32);
                }
            }
            // terminal 为 None：chain 节点保持 u32::MAX，聚合时不上传
        }

        // 按深度从深到浅上交聚合值：处理深度 d 的节点时其全部子孙（深度更深）
        // 已上交完毕，agg[i] 已是完整子树和；子先父后天然支持任意深度的树
        let mut order: Vec<u32> = (0..n as u32).collect();
        order.sort_by_key(|&i| std::cmp::Reverse(depth[i as usize]));
        for &i in &order {
            let d = depth[i as usize];
            if d == u32::MAX || d == 0 {
                // 环/断链节点不上传（其子树统计留在直接父级）；深度 0 是聚合终点
                continue;
            }
            let rec = &self.records[i as usize];
            if let Some(&pidx) = self.frn_to_idx.get(&rec.parent_frn) {
                agg[pidx as usize] += agg[i as usize];
            }
        }
        self.aggregated_sizes = agg;
    }

    /// 取某目录的直接子项（含聚合大小），按大小降序
    pub fn get_children(&self, frn: u64) -> Option<Vec<DiskNodeDto>> {
        // 仅当 frn 不存在时返回 None；空目录必须返回空列表，
        // 否则 commands 层会误报"未找到目录"，前端还会残留上一层的子项
        if !self.frn_to_idx.contains_key(&frn) {
            return None;
        }
        let empty: Vec<u32> = Vec::new();
        let children = self.children_map.get(&frn).unwrap_or(&empty);
        let mut nodes: Vec<DiskNodeDto> = children
            .iter()
            .filter_map(|&idx| {
                let rec = self.records.get(idx as usize)?;
                Some(DiskNodeDto {
                    frn: rec.frn,
                    name: rec.name.clone(),
                    size: self.aggregated_sizes[idx as usize],
                    is_dir: rec.is_dir,
                    access_error: self.inaccessible.contains(&rec.frn),
                })
            })
            .collect();
        nodes.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.name.cmp(&b.name)));
        Some(nodes)
    }

    /// 取单个节点信息（AI 解释时需要路径上下文）
    pub fn get_node(&self, frn: u64) -> Option<&FileRecord> {
        let idx = self.frn_to_idx.get(&frn)?;
        self.records.get(*idx as usize)
    }

    /// 构建某节点的完整路径（沿 parent 链上溯，用于 AI 解释与面包屑）
    /// 出现 parent 环时返回 None（调用方据此报"父子关系损坏"，而非拼出错误路径）
    pub fn path_of(&self, frn: u64) -> Option<String> {
        let mut parts: Vec<String> = Vec::new();
        // visited 检环替代旧的深度上限：真实深树（几百层嵌套）必须能完整回溯，
        // 而损坏数据的环则显式失败而不是拼出错误路径
        let mut visited: std::collections::HashSet<u64> = std::collections::HashSet::new();
        let mut cur = frn;
        loop {
            if !visited.insert(cur) {
                return None; // parent 链回到已访问节点：父子关系损坏
            }
            let rec = self.get_node(cur)?;
            if rec.frn == ROOT_FRN {
                break; // 根目录不参与路径拼接
            }
            parts.push(rec.name.clone());
            cur = rec.parent_frn;
        }
        parts.reverse();
        Some(parts.join("/"))
    }
}

// ==================== 索引 JSON 交接（深度扫描提权子进程 ↔ 主进程） ====================

/// 把索引的扁平记录序列化为 JSON（提权子进程 → 主进程的数据交接格式）。
///
/// 约定：**不含根占位记录**——`DiskIndex::build` 会自行追加根记录，
/// 序列化带上根会让 `index_from_json` 重建时出现重复根（一个孤儿、一个真根）。
/// 重建时的根 frn 恒为 `ROOT_FRN`，与扫描实现（native/fs）保持一致。
pub fn records_to_json(index: &DiskIndex) -> String {
    // 根占位记录的唯一特征是自引用（parent 指向自身），见 build 与 children_map 的约定
    let without_root: Vec<&FileRecord> =
        index.records.iter().filter(|r| r.frn != r.parent_frn).collect();
    serde_json::to_string(&without_root).unwrap_or_else(|_| "[]".to_string())
}

/// 从 JSON 重建索引（`records_to_json` 的逆操作）。
/// 记录内容经 serde 类型约束保证结构正确；大小聚合与拓扑由 `DiskIndex::build` 完成。
pub fn index_from_json(json: &str) -> Result<DiskIndex, String> {
    let records: Vec<FileRecord> =
        serde_json::from_str(json).map_err(|e| format!("扫描索引 JSON 解析失败: {e}"))?;
    Ok(DiskIndex::build(records, ROOT_FRN))
}

/// get_children 返回的节点 DTO
#[derive(Debug, Serialize)]
pub struct DiskNodeDto {
    pub frn: u64,
    pub name: String,
    pub size: u64,
    // 前端契约是 camelCase（DiskNode.isDir），serde 默认会输出 is_dir 导致目录无法下钻
    #[serde(rename = "isDir")]
    pub is_dir: bool,
    /// true = 该目录在兼容模式下无法读取（权限不足），大小可能偏小
    #[serde(rename = "accessError")]
    pub access_error: bool,
}



// ==================== 扫描实现 ====================

/// 进度回调签名：scanned（已处理条目数）、total（预估总条目数）
/// 加 Sync 约束：原生枚举为多线程并行，进度回调会被多个工作线程同时调用
pub type ProgressFn<'a> = &'a (dyn Fn(u64, u64) + Sync);

// ==================== 扫描错误类型 ====================

/// 扫描失败类型：把「用户取消 / 扫描根不可达」建模为不同变体，
/// 上层据此区分 UI 状态（Idle / Error）与文案，不再用魔法字符串做相等比较。
/// 子目录级的读取失败不进这里——它们走 inaccessible 集合，扫描仍可继续
#[derive(Debug, Clone)]
pub enum ScanError {
    /// 用户主动取消（前端回到初始选择态）
    Cancelled,
    /// 扫描根本身不可达（盘符不存在 / 路径无效 / 根目录无法枚举）。
    /// 与「子目录权限不足」（inaccessible 语义，扫描仍可继续产出部分结果）是
    /// 不同的错误：根不可达意味着整个扫描无法进行，必须显式失败，
    /// 而不是静默产出 totalFiles=0 的"成功"空扫描
    RootUnreachable(String),
}

impl ScanError {
    /// 是否用户主动取消（决定 ScanMeta 回到 Idle 还是 Error）
    pub fn is_cancelled(&self) -> bool {
        matches!(self, ScanError::Cancelled)
    }

    /// 可读错误信息（写入 ScanMeta.error 与 disk-scan-error payload）
    pub fn message(&self) -> String {
        match self {
            ScanError::Cancelled => "扫描已取消".to_string(),
            ScanError::RootUnreachable(m) => m.clone(),
        }
    }
}

// ==================== 扫描根校验 ====================

/// 校验扫描根可枚举：盘符不存在、路径无效或根目录无读取权限时直接失败。
///
/// 为什么在扫描启动前校验：worker 对打不开的目录统一走 inaccessible（子目录
/// 权限不足）语义——扫描根同样打不开时会静默产出 totalFiles=0 的"成功"空扫描，
/// 前端误以为盘是空的。根不可达必须显式报错，与子目录权限不足区分开。
///
/// 校验方式：Windows 试开目录句柄并读一批条目（空目录返回 ERROR_NO_MORE_FILES
/// 属正常）；其他平台读首个目录项。
pub fn validate_scan_root(root: &Path) -> Result<(), ScanError> {
    #[cfg(windows)]
    {
        native::validate_root(root)
    }
    #[cfg(not(windows))]
    {
        match std::fs::read_dir(root) {
            Err(e) => Err(ScanError::RootUnreachable(format!(
                "无法访问扫描根 {}（{e}）：盘符不存在、路径无效或无访问权限",
                root.display()
            ))),
            Ok(mut rd) => {
                // 读首个条目验证枚举权限；空目录 next() 返回 None 属正常
                if let Some(entry) = rd.next() {
                    if let Err(e) = entry {
                        return Err(ScanError::RootUnreachable(format!(
                            "扫描根 {} 无法枚举（{e}）",
                            root.display()
                        )));
                    }
                }
                Ok(())
            }
        }
    }
}

// ==================== 原生批量枚举（Windows） ====================

/// 当前进程是否以管理员身份运行
/// （用于 UI 说明"SysVol/System Volume Information 等系统区域需要提权才能统计"）
#[cfg(windows)]
pub fn is_elevated() -> bool {
    #[link(name = "shell32")]
    extern "system" {
        fn IsUserAnAdmin() -> i32;
    }
    unsafe { IsUserAnAdmin() != 0 }
}

#[cfg(not(windows))]
pub fn is_elevated() -> bool {
    false
}

/// 原生枚举扫描：Windows 下用 `GetFileInformationByHandleEx(FileIdBothDirectoryInfo)`
/// 一次系统调用取回整批目录条目（名字 / 大小 / 属性），大小直接来自操作系统，
/// 不需要解析任何 NTFS 二进制结构，因此不会出现"结构解析偏差 → 系统性漏数"。
///
/// 特性：
/// - 无需管理员权限（与资源管理器同口径）
/// - 大小取磁盘占用（AllocationSize），与"磁盘还剩多少空间"直接对应
/// - 硬链接按 FileId 去重，同一物理文件只计一次（否则总账会超过磁盘容量）
/// - 不跟随 junction / 符号链接，避免重复计数
/// - 非 Windows 平台自动退回 std::fs 遍历
pub fn scan_volume_native(
    root: &Path,
    cancelled: &AtomicBool,
    progress: ProgressFn<'_>,
) -> Result<DiskIndex, ScanError> {
    #[cfg(windows)]
    {
        native::scan(root, cancelled, progress)
    }
    #[cfg(not(windows))]
    {
        scan_dir_fallback(root, cancelled, progress)
    }
}

#[cfg(windows)]
mod native {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;
    use std::sync::atomic::{AtomicU64, AtomicUsize};
    use std::sync::Condvar;

    const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;
    const GENERIC_READ: u32 = 0x8000_0000;
    const FILE_SHARE_ALL: u32 = 0x0000_0007;
    const OPEN_EXISTING: u32 = 3;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    /// FILE_INFO_BY_HANDLE_CLASS::FileIdBothDirectoryInfo
    const FILE_ID_BOTH_DIR_INFO_CLASS: i32 = 10;
    const ERROR_NO_MORE_FILES: u32 = 18;
    const ATTR_DIRECTORY: u32 = 0x10;
    const ATTR_REPARSE_POINT: u32 = 0x400;
    /// FILE_ID_BOTH_DIR_INFO 固定头部长度（FileName 起始偏移，Windows SDK 定义）
    const NAME_OFFSET: usize = 104;
    /// 单批读取缓冲：64KB 约容纳上百条目录项
    const BATCH_BUF: usize = 64 * 1024;

    #[allow(non_snake_case)]
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileW(
            lpFileName: *const u16,
            dwDesiredAccess: u32,
            dwShareMode: u32,
            lpSecurityAttributes: *mut c_void,
            dwCreationDisposition: u32,
            dwFlagsAndAttributes: u32,
            hTemplateFile: *mut c_void,
        ) -> *mut c_void;
        fn GetFileInformationByHandleEx(
            hFile: *mut c_void,
            fileInformationClass: i32,
            lpFileInformation: *mut c_void,
            dwBufferSize: u32,
        ) -> i32;
        fn CloseHandle(hObject: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }

    /// 目录句柄 RAII 包装，作用域结束自动关闭
    pub(super) struct DirHandle(pub(super) *mut c_void);

    impl Drop for DirHandle {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    /// 打开目录（FILE_FLAG_BACKUP_SEMANTICS 才能打开目录句柄）
    /// 路径统一加 `\\?\` 前缀以支持超过 260 字符的长路径
    pub(super) fn open_dir(path: &Path) -> Option<DirHandle> {
        let mut wide: Vec<u16> = Vec::new();
        if !path.to_string_lossy().starts_with(r"\\?\") {
            wide.extend(r"\\?\".encode_utf16());
        }
        wide.extend(path.as_os_str().encode_wide());
        wide.push(0);
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ,
                FILE_SHARE_ALL,
                null_mut(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                null_mut(),
            )
        };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(DirHandle(handle))
        }
    }

    pub(super) struct RawEntry {
        pub(super) name: String,
        pub(super) is_dir: bool,
        /// 逻辑大小（EndOfFile，资源管理器"大小"列；仅诊断测试使用，生产走 alloc）
        #[cfg_attr(not(test), allow(dead_code))]
        pub(super) size: u64,
        /// 磁盘占用（AllocationSize，资源管理器"占用空间"列；压缩/稀疏文件小于逻辑大小）
        pub(super) alloc: u64,
        /// 文件唯一标识（NTFS 上为 MFT 记录号），用于识别硬链接重复计数
        pub(super) file_id: u64,
        pub(super) is_reparse: bool,
    }

    /// 读取一批目录条目到缓冲（正常返回 true；false 时用 GetLastError 判断原因）
    /// 仅诊断测试使用（生产路径在 worker 内直接调 GetFileInformationByHandleEx）
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn read_batch(handle: &DirHandle, buf: &mut [u8]) -> bool {
        unsafe {
            GetFileInformationByHandleEx(
                handle.0,
                FILE_ID_BOTH_DIR_INFO_CLASS,
                buf.as_mut_ptr() as *mut c_void,
                buf.len() as u32,
            ) != 0
        }
    }

    /// 解析一批 FILE_ID_BOTH_DIR_INFO（变长链：NextEntryOffset 串起各条目）
    pub(super) unsafe fn parse_batch(buf: &[u8]) -> Vec<RawEntry> {
        let mut out = Vec::new();
        let mut off = 0usize;
        while off + NAME_OFFSET <= buf.len() {
            let next = u32::from_ne_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]) as usize;
            let eof = i64::from_ne_bytes([
                buf[off + 40],
                buf[off + 41],
                buf[off + 42],
                buf[off + 43],
                buf[off + 44],
                buf[off + 45],
                buf[off + 46],
                buf[off + 47],
            ]);
            // 磁盘占用：AllocationSize 在偏移 48（压缩/稀疏文件小于逻辑大小）
            let alloc = i64::from_ne_bytes([
                buf[off + 48],
                buf[off + 49],
                buf[off + 50],
                buf[off + 51],
                buf[off + 52],
                buf[off + 53],
                buf[off + 54],
                buf[off + 55],
            ]);
            let attrs = u32::from_ne_bytes([
                buf[off + 56],
                buf[off + 57],
                buf[off + 58],
                buf[off + 59],
            ]);
            // FileId 在偏移 96（EaSize@64 + ShortNameLength@68 + ShortName[12]@70，
            // 8 字节对齐后 FileId 落在 96；NTFS 上低 48 位 = MFT 记录号，硬链接共享同一 FileId）
            let file_id = i64::from_ne_bytes([
                buf[off + 96],
                buf[off + 97],
                buf[off + 98],
                buf[off + 99],
                buf[off + 100],
                buf[off + 101],
                buf[off + 102],
                buf[off + 103],
            ]) as u64;
            let name_len = u32::from_ne_bytes([
                buf[off + 60],
                buf[off + 61],
                buf[off + 62],
                buf[off + 63],
            ]) as usize;
            let name_start = off + NAME_OFFSET;
            let name_end = name_start + name_len;
            if name_end > buf.len() {
                break;
            }
            let units: Vec<u16> = buf[name_start..name_end]
                .chunks_exact(2)
                .map(|c| u16::from_ne_bytes([c[0], c[1]]))
                .collect();
            let name = String::from_utf16_lossy(&units);
            // 跳过 . 与 ..（系统会返回，不跳会导致重复计数与栈循环）
            if name != "." && name != ".." {
                let is_dir = attrs & ATTR_DIRECTORY != 0;
                out.push(RawEntry {
                    name,
                    is_dir,
                    size: if is_dir { 0 } else { eof.max(0) as u64 },
                    alloc: if is_dir { 0 } else { alloc.max(0) as u64 },
                    file_id,
                    is_reparse: attrs & ATTR_REPARSE_POINT != 0,
                });
            }
            if next == 0 {
                break;
            }
            match off.checked_add(next) {
                Some(v) if v > off => off = v,
                _ => break,
            }
        }
        out
    }

    /// 多线程共享状态：目录枚举以 IO 等待为主，并行可显著缩短全盘扫描耗时
    struct Shared {
        queue: Mutex<Vec<(std::path::PathBuf, u64)>>,
        /// 与 queue 配对的条件变量：worker 在「队列空但仍有任务处理中」时挂起，
        /// 替代 yield_now 忙等空转烧 CPU
        task_cv: Condvar,
        /// 未完成目录任务数（队列中 + 处理中）；归零代表整棵树遍历结束
        pending: AtomicUsize,
        next_frn: AtomicU64,
        scanned: AtomicU64,
        /// 已计入大小的 FileId 集合（硬链接去重；约 100 万文件 ≈ 30MB 内存）
        file_ids: Mutex<std::collections::HashSet<u64>>,
    }

    /// 完成/放弃一个目录任务的统一收尾：pending 归零时唤醒所有等待者。
    /// 等待者阻塞在 task_cv 上无法自己发现归零，必须由归零的最后一个任务通知
    fn finish_task(shared: &Shared) {
        if shared.pending.fetch_sub(1, Ordering::SeqCst) == 1 {
            shared.task_cv.notify_all();
        }
    }

    /// 校验扫描根可枚举（详见 `validate_scan_root`）：
    /// 试开目录句柄 + 试读一批条目，把"盘符不存在/根无权限"显式暴露给上层
    pub(super) fn validate_root(root: &Path) -> Result<(), ScanError> {
        let Some(handle) = open_dir(root) else {
            return Err(ScanError::RootUnreachable(format!(
                "无法访问扫描根 {}：盘符不存在、路径无效或无访问权限",
                root.display()
            )));
        };
        let mut buf = vec![0u8; BATCH_BUF];
        if !read_batch(&handle, &mut buf) {
            let err = unsafe { GetLastError() };
            if err != ERROR_NO_MORE_FILES {
                return Err(ScanError::RootUnreachable(format!(
                    "扫描根 {} 无法枚举（Win32 错误码 {err}）",
                    root.display()
                )));
            }
        }
        Ok(())
    }

    /// 锁中毒时继续使用内部数据（扫描中途个别线程 panic 也应尽量返回已收集结果）
    fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
        match m.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// 工作线程：循环领取目录任务并枚举其直接子项
    fn worker(
        shared: &Shared,
        cancelled: &AtomicBool,
        progress: ProgressFn<'_>,
        records: &mut Vec<FileRecord>,
        inaccessible: &mut std::collections::HashSet<u64>,
    ) {
        let mut buf = vec![0u8; BATCH_BUF];
        loop {
            if cancelled.load(Ordering::Relaxed) {
                return;
            }
            let task = {
                let mut q = lock(&shared.queue);
                loop {
                    if let Some(t) = q.pop() {
                        break Some(t);
                    }
                    if shared.pending.load(Ordering::SeqCst) == 0 {
                        break None; // 队列空且无任务处理中：整棵树遍历结束
                    }
                    // 队列空但仍有目录在处理：挂起等待新任务或 pending 归零通知，
                    // 避免 yield_now 忙等；虚假唤醒由循环条件兜住
                    q = shared.task_cv.wait(q).unwrap_or_else(|p| p.into_inner());
                }
            };
            let Some((dir, dir_frn)) = task else {
                return;
            };
            let Some(handle) = open_dir(&dir) else {
                // 目录打不开（权限不足 / 已被删除）：标记为不完整，UI 显示红虚线。
                // 注意这是"子目录级"失败，与扫描根不可达（RootUnreachable）语义不同
                inaccessible.insert(dir_frn);
                finish_task(shared);
                continue;
            };
            loop {
                let ok = unsafe {
                    GetFileInformationByHandleEx(
                        handle.0,
                        FILE_ID_BOTH_DIR_INFO_CLASS,
                        buf.as_mut_ptr() as *mut c_void,
                        BATCH_BUF as u32,
                    )
                };
                if ok == 0 {
                    // ERROR_NO_MORE_FILES 为正常结束；其他错误说明读中断，标记不完整
                    if unsafe { GetLastError() } != ERROR_NO_MORE_FILES {
                        inaccessible.insert(dir_frn);
                    }
                    break;
                }
                let entries = unsafe { parse_batch(&buf) };
                if entries.is_empty() {
                    break;
                }
                for e in entries {
                    let n = shared.scanned.fetch_add(1, Ordering::Relaxed);
                    if n.is_multiple_of(PROGRESS_BATCH) {
                        // 批次节奏同时检查取消：单目录几十万条目时若只在整个目录
                        // 枚举完才响应（旧实现只在目录任务粒度检查），取消延迟不可接受
                        if cancelled.load(Ordering::Relaxed) {
                            // 当前目录任务被放弃，按完成收尾再退出（pending 归零
                            // 时唤醒仍在挂起等待的 worker，避免它们永远等不到通知）
                            finish_task(shared);
                            return;
                        }
                        // 原生枚举无法预知总条目数：total=0 让前端显示不确定态进度条
                        progress(n, 0);
                    }
                    let frn = shared.next_frn.fetch_add(1, Ordering::Relaxed);
                    if e.is_dir {
                        records.push(FileRecord {
                            frn,
                            parent_frn: dir_frn,
                            name: e.name.clone(),
                            size: 0,
                            is_dir: true,
                        });
                        // reparse point（junction / 符号链接）不递归，避免重复计数与死循环
                        if !e.is_reparse {
                            shared.pending.fetch_add(1, Ordering::SeqCst);
                            let mut q = lock(&shared.queue);
                            q.push((dir.join(&e.name), frn));
                            drop(q);
                            // 新任务入队：可能有 worker 正挂在空队列上等待
                            shared.task_cv.notify_one();
                        }
                    } else {
                        // 硬链接去重：同一物理文件（FileId 相同）只在首次出现的目录计一次大小，
                        // 其余路径上的副本显示 0 B。不去重的话，系统盘的 WinSxS↔System32 硬链接
                        // 会让文件总账超过磁盘物理容量（实测 C:\Windows 虚增 8.75 GB）。
                        // file_id=0 时无法可靠识别（exFAT 等非 NTFS），跳过去重防止误杀
                        let mut ids = lock(&shared.file_ids);
                        let is_dup = e.file_id != 0 && !ids.insert(e.file_id);
                        drop(ids);
                        records.push(FileRecord {
                            frn,
                            parent_frn: dir_frn,
                            name: e.name,
                            // 统一口径 = 磁盘占用（AllocationSize）：与"磁盘还剩多少空间"直接对应，
                            // 压缩/稀疏文件不再按逻辑大小虚高
                            size: if is_dup { 0 } else { e.alloc },
                            is_dir: false,
                        });
                    }
                }
            }
            finish_task(shared);
        }
    }

    pub(super) fn scan(
        root: &Path,
        cancelled: &AtomicBool,
        progress: ProgressFn<'_>,
    ) -> Result<DiskIndex, ScanError> {
        let shared = Shared {
            queue: Mutex::new(vec![(root.to_path_buf(), ROOT_FRN)]),
            task_cv: Condvar::new(),
            pending: AtomicUsize::new(1),
            next_frn: AtomicU64::new(FS_FALLBACK_FIRST_FREE_FRN),
            scanned: AtomicU64::new(0),
            file_ids: Mutex::new(std::collections::HashSet::new()),
        };
        // 目录枚举是 IO 密集型：适度并行（上限 8，避免机械盘寻道抖动反而变慢）
        let worker_count = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 8);

        let mut records: Vec<FileRecord> = Vec::new();
        let mut inaccessible: std::collections::HashSet<u64> = std::collections::HashSet::new();
        std::thread::scope(|scope| {
            let mut handles = Vec::with_capacity(worker_count);
            for _ in 0..worker_count {
                handles.push(scope.spawn(|| {
                    let mut local_records: Vec<FileRecord> = Vec::new();
                    let mut local_inaccessible: std::collections::HashSet<u64> =
                        std::collections::HashSet::new();
                    worker(
                        &shared,
                        cancelled,
                        progress,
                        &mut local_records,
                        &mut local_inaccessible,
                    );
                    (local_records, local_inaccessible)
                }));
            }
            for handle in handles {
                if let Ok((r, i)) = handle.join() {
                    records.extend(r);
                    inaccessible.extend(i);
                }
            }
        });

        if cancelled.load(Ordering::Relaxed) {
            return Err(ScanError::Cancelled);
        }
        let mut index = DiskIndex::build(records, ROOT_FRN);
        index.inaccessible = inaccessible;
        Ok(index)
    }
}

/// fs 兼容扫描：std::fs 栈式迭代遍历目录树，构建与原生模式同构的索引。
/// - frn 动态分配（root=5，其余从 6 起）
/// - 跳过符号链接/重解析点，防止死循环与重复计数
/// - 权限不足的目录记入 inaccessible，get_children 时带 accessError 标注
#[cfg(not(windows))]
pub fn scan_dir_fallback(
    root: &Path,
    cancelled: &AtomicBool,
    progress: ProgressFn<'_>,
) -> Result<DiskIndex, ScanError> {
    let mut records: Vec<FileRecord> = Vec::new();
    let mut next_frn: u64 = FS_FALLBACK_FIRST_FREE_FRN;
    let mut inaccessible: std::collections::HashSet<u64> = std::collections::HashSet::new();
    // 栈元素：(目录路径, 该目录 frn)。root 占位 frn=5
    let mut stack: Vec<(std::path::PathBuf, u64)> = vec![(root.to_path_buf(), ROOT_FRN)];
    let mut scanned: u64 = 0;
    // 跨目录累计的批次计数：内层条目循环与外层目录循环共用同一取消节奏
    let mut batch: u64 = 0;

    while let Some((dir, dir_frn)) = stack.pop() {
        scanned += 1;
        if scanned.is_multiple_of(PROGRESS_BATCH) {
            if cancelled.load(Ordering::Relaxed) {
                return Err(ScanError::Cancelled);
            }
            // fs 模式无法预知总条目数：传 total=0 让前端显示不确定态进度，
            // 若传 scanned 会让百分比恒为 99%
            progress(scanned, 0);
        }
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => {
                inaccessible.insert(dir_frn);
                continue;
            }
        };
        for entry in entries.flatten() {
            batch += 1;
            // 内层条目循环同样按批次检查取消，避免单目录条目过多时响应延迟
            if batch.is_multiple_of(PROGRESS_BATCH) && cancelled.load(Ordering::Relaxed) {
                return Err(ScanError::Cancelled);
            }
            let Ok(file_type) = entry.file_type() else { continue };
            if file_type.is_symlink() {
                continue;
            }
            let frn = next_frn;
            next_frn += 1;
            if file_type.is_dir() {
                records.push(FileRecord {
                    frn,
                    parent_frn: dir_frn,
                    name: entry.file_name().to_string_lossy().to_string(),
                    size: 0,
                    is_dir: true,
                });
                stack.push((entry.path(), frn));
            } else {
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                records.push(FileRecord {
                    frn,
                    parent_frn: dir_frn,
                    name: entry.file_name().to_string_lossy().to_string(),
                    size,
                    is_dir: false,
                });
            }
        }
    }

    let mut index = DiskIndex::build(records, ROOT_FRN);
    index.inaccessible = inaccessible;
    Ok(index)
}

// ==================== 全局会话状态 ====================

/// 扫描会话阶段
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ScanPhase {
    Idle,
    Scanning,
    Ready,
    Error,
}

/// 扫描模式
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ScanMode {
    /// 原生批量枚举（Windows 系统 API，正确性由系统保证）
    Native,
    /// 深度扫描：提权子进程执行原生枚举（管理员权限下系统保护目录可统计），
    /// 索引经 JSON 文件交接回主进程（见 disk_elevate.rs）
    Elevated,
}

/// 状态快照结构（供 get_scan_status 命令序列化为 JSON）
#[derive(Debug, Clone, Serialize)]
pub struct ScanMeta {
    pub phase: ScanPhase,
    pub mode: ScanMode,
    pub volume: String,
    pub scanned: u64,
    pub total: u64,
    pub error: Option<String>,
    /// 扫描会话代次（自增）：过期扫描线程的进度/结果一律丢弃，
    /// 防止异常/卡死的旧线程覆写新一代会话（不参与对外序列化，契约不变）
    #[serde(skip)]
    pub generation: u64,
    /// 当前会话的专属取消标志：每代独立创建，避免旧扫描线程复活后
    /// 与新一代共享同一标志造成误取消（旧实现的 store(false) 复位有此竞态）
    #[serde(skip)]
    pub cancel: Option<Arc<AtomicBool>>,
}

static META: OnceLock<Mutex<ScanMeta>> = OnceLock::new();
static INDEX: RwLock<Option<DiskIndex>> = RwLock::new(None);
/// 扫描会话代次计数器：从 1 起（0 留给初始 Idle 状态）
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

fn meta() -> &'static Mutex<ScanMeta> {
    META.get_or_init(|| {
        Mutex::new(ScanMeta {
            phase: ScanPhase::Idle,
            mode: ScanMode::Native,
            volume: String::new(),
            scanned: 0,
            total: 0,
            error: None,
            generation: 0,
            cancel: None,
        })
    })
}

/// 一次扫描会话的令牌：generation 用于过期提交防护，cancel 为本代专属标志
pub struct ScanSession {
    pub generation: u64,
    pub cancel: Arc<AtomicBool>,
}

/// 尝试开始新扫描：已有任务在跑时返回 None（避免两个线程并发写同一份索引与取消标志）。
/// 检查与置位在同一把 META 锁内完成，避免 TOCTOU。
pub fn try_begin_scan(volume: &str, mode: ScanMode) -> Option<ScanSession> {
    let mut m = meta().lock().unwrap();
    if matches!(m.phase, ScanPhase::Scanning) {
        return None;
    }
    // 每代发放自增代次 + 专属取消标志：不复用全局标志的 store(false) 复位模式，
    // 否则卡死的旧扫描线程会把新会话的取消位误置/误读
    let session = ScanSession {
        generation: NEXT_GENERATION.fetch_add(1, Ordering::SeqCst),
        cancel: Arc::new(AtomicBool::new(false)),
    };
    m.generation = session.generation;
    m.phase = ScanPhase::Scanning;
    m.mode = mode;
    m.volume = volume.to_string();
    m.scanned = 0;
    m.total = 0;
    m.error = None;
    m.cancel = Some(session.cancel.clone());
    drop(m);
    *INDEX.write().unwrap() = None;
    Some(session)
}

/// 取消当前扫描（命令层调用；扫描线程持本代专属标志，每批检查一次）
pub fn request_cancel() {
    let m = meta().lock().unwrap();
    if let Some(flag) = &m.cancel {
        flag.store(true, Ordering::Relaxed);
    }
}

/// 更新进度（扫描线程回调）；返回 false 表示调用线程已是过期代次，
/// 其进度既不写入状态，调用方也不应再对外广播
pub fn update_progress(generation: u64, scanned: u64, total: u64) -> bool {
    let mut m = meta().lock().unwrap();
    if m.generation != generation {
        return false;
    }
    m.scanned = scanned;
    m.total = total;
    true
}

/// 标记扫描完成；仅在代次匹配当前会话时提交索引与状态（返回是否已提交）。
/// 过期代次的提交一律丢弃——异常/卡死的旧扫描线程不允许覆写新一代会话。
pub fn finish_scan(generation: u64, index: DiskIndex, mode: ScanMode) -> bool {
    let mut m = meta().lock().unwrap();
    if m.generation != generation {
        return false;
    }
    *INDEX.write().unwrap() = Some(index);
    m.phase = ScanPhase::Ready;
    m.mode = mode;
    true
}

/// 标记扫描失败；用户主动取消时回到 Idle（前端回到初始选择态）。
/// 同样按代次防护：返回 false 表示结果来自过期扫描线程，调用方不应再发事件。
pub fn fail_scan(generation: u64, message: String, cancelled: bool) -> bool {
    let mut m = meta().lock().unwrap();
    if m.generation != generation {
        return false;
    }
    m.phase = if cancelled { ScanPhase::Idle } else { ScanPhase::Error };
    m.error = Some(message);
    true
}

/// 状态快照（供 get_scan_status 命令）
pub fn status_snapshot() -> ScanMeta {
    meta().lock().unwrap().clone()
}

/// 只读访问当前索引（get_children / 路径查询共用）
pub fn with_index<R>(f: impl FnOnce(&DiskIndex) -> R) -> Option<R> {
    let guard = INDEX.read().unwrap();
    guard.as_ref().map(f)
}

// ==================== 单元测试 ====================

#[cfg(test)]
mod tests {
    use super::*;

    /// 诊断：对比三种统计口径（解释"总计 > 磁盘容量"现象）。
    /// 手动执行：cargo test --lib 诊断_统计口径对比 -- --ignored --nocapture
    #[test]
    #[ignore = "需要真实磁盘环境，手动运行"]
    fn 诊断_统计口径对比() {
        use std::collections::HashSet;
        let root = Path::new("C:\\Windows");
        if !root.exists() {
            eprintln!("C:\\Windows 不存在，跳过");
            return;
        }
        let mut stack = vec![root.to_path_buf()];
        let mut logical: u64 = 0;
        let mut alloc: u64 = 0;
        let mut uniq_alloc: u64 = 0;
        let mut seen: HashSet<u64> = HashSet::new();
        let mut files = 0u64;
        let mut dup_links = 0u64;
        let mut dup_bytes: u64 = 0;
        let mut dirs = 0u64;
        let mut buf = vec![0u8; 64 * 1024];
        while let Some(dir) = stack.pop() {
            let Some(handle) = super::native::open_dir(&dir) else {
                continue;
            };
            loop {
                if !super::native::read_batch(&handle, &mut buf) {
                    break;
                }
                let entries = unsafe { super::native::parse_batch(&buf) };
                if entries.is_empty() {
                    break;
                }
                for e in entries {
                    if e.is_dir {
                        dirs += 1;
                        if !e.is_reparse {
                            stack.push(dir.join(&e.name));
                        }
                    } else {
                        files += 1;
                        logical += e.size;
                        alloc += e.alloc;
                        if seen.insert(e.file_id) {
                            uniq_alloc += e.alloc;
                        } else {
                            dup_links += 1;
                            dup_bytes += e.alloc;
                        }
                    }
                }
            }
        }
        let gb = |b: u64| b as f64 / 1024.0 / 1024.0 / 1024.0;
        eprintln!(
            "[诊断] C:\\Windows：文件 {files}，目录 {dirs}\n  ①逻辑大小合计   = {:.2} GB（资源管理器\"大小\"，压缩/稀疏文件虚高）\n  ②磁盘占用合计   = {:.2} GB（资源管理器\"占用空间\"，硬链接重复计）\n  ③去重后磁盘占用 = {:.2} GB（按 FileId 去重，硬链接 {dup_links} 个，多算 {dup_bytes} 字节 ≈ {:.2} GB）",
            gb(logical),
            gb(alloc),
            gb(uniq_alloc),
            gb(dup_bytes)
        );
        assert!(files > 100_000, "文件数异常：{files}");
    }

    /// 真实磁盘冒烟测试：全盘扫描后总计必须 ≤ 磁盘物理容量。
    /// 硬链接去重 + AllocationSize 口径的回归保护（旧逻辑会虚增到超过容量）。
    /// 手动执行：cargo test --lib 扫全盘_总计不超磁盘容量 -- --ignored --nocapture
    #[test]
    #[ignore = "需要真实磁盘环境，手动运行"]
    fn 扫全盘_总计不超磁盘容量() {
        let root = Path::new("C:\\");
        if !root.exists() {
            eprintln!("C:\\ 不存在，跳过");
            return;
        }
        let cancel = AtomicBool::new(false);
        let progress = |_s: u64, _t: u64| {};
        let started = std::time::Instant::now();
        let index = scan_volume_native(root, &cancel, &progress).expect("扫描失败");
        let total: u64 = index
            .records
            .iter()
            .filter(|r| !r.is_dir)
            .map(|r| r.size)
            .sum();
        // 卷总容量（GetDiskFreeSpaceEx 的 total bytes）
        let capacity = volume_capacity(Path::new("C:\\"));
        let gb = |b: u64| b as f64 / 1024.0 / 1024.0 / 1024.0;
        eprintln!(
            "[全盘] 耗时 {:?}，文件 {}，目录 {}，合计 {:.2} GB，磁盘容量 {:.2} GB",
            started.elapsed(),
            index.total_files,
            index.total_dirs,
            gb(total),
            gb(capacity)
        );
        assert!(
            total as f64 <= capacity as f64 * 1.02,
            "总计 {:.2} GB 超过磁盘容量 {:.2} GB",
            gb(total),
            gb(capacity)
        );
        eprintln!("[全盘] 剩余空间 = {:.2} GB", gb(capacity - total));
        // 顶层分布：定位"文件合计 < 已用空间"的差额来源（无权限目录 / 系统保留区）
        if let Some(top) = index.get_children(ROOT_FRN) {
            for n in top.iter().take(25) {
                eprintln!(
                    "  {:<40} {:>10.2} GB{}",
                    n.name,
                    gb(n.size),
                    if n.access_error { "  [无法完全读取]" } else { "" }
                );
            }
        }
        eprintln!("[全盘] 无法读取的目录数 = {}", index.inaccessible.len());
    }

    /// 读取卷总容量（字节）
    #[cfg(windows)]
    fn volume_capacity(path: &Path) -> u64 {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        extern "system" {
            fn GetDiskFreeSpaceExW(
                dir: *const u16,
                free_to_caller: *mut u64,
                total: *mut u64,
                free: *mut u64,
            ) -> i32;
        }
        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        wide.push(0);
        let (mut a, mut total, mut free) = (0u64, 0u64, 0u64);
        unsafe {
            GetDiskFreeSpaceExW(wide.as_ptr(), &mut a, &mut total, &mut free);
        }
        total
    }

    #[cfg(not(windows))]
    fn volume_capacity(_path: &Path) -> u64 {
        u64::MAX
    }

    /// 真实磁盘冒烟测试：普通权限扫 C:\Users，与资源管理器口径对比。
    /// 手动执行：cargo test --lib 扫_users_与资源管理器一致 -- --ignored --nocapture
    #[test]
    #[ignore = "需要真实磁盘环境，手动运行"]
    fn 扫_users_与资源管理器一致() {
        let root = Path::new("C:\\Users");
        if !root.exists() {
            eprintln!("C:\\Users 不存在，跳过");
            return;
        }
        let cancel = AtomicBool::new(false);
        let progress = |scanned: u64, _total: u64| {
            if scanned.is_multiple_of(100_000) {
                eprintln!("[test] scanned={scanned}");
            }
        };
        let started = std::time::Instant::now();
        let index = scan_volume_native(root, &cancel, &progress).expect("扫描失败");
        let file_bytes: u64 = index
            .records
            .iter()
            .filter(|r| !r.is_dir)
            .map(|r| r.size)
            .sum();
        eprintln!(
            "[test] 耗时 {:?}，文件 {}，目录 {}，合计 {:.2} GB",
            started.elapsed(),
            index.total_files,
            index.total_dirs,
            file_bytes as f64 / 1024.0 / 1024.0 / 1024.0
        );
        // 资源管理器实测基准：35.1GB / 257171 文件 / 53234 文件夹
        assert!(
            file_bytes > 30 * 1024 * 1024 * 1024,
            "大小明显偏小：{file_bytes}"
        );
        assert!(
            index.total_files > 200_000,
            "文件数偏少：{}",
            index.total_files
        );
    }

    fn build_test_index() -> DiskIndex {
        // 树：root(5) - dirA(10) - f1(20, 100B), dirB(11) - f2(21, 200B)；root 直挂 f3(22, 400B)
        DiskIndex::build(
            vec![
                FileRecord { frn: 10, parent_frn: 5, name: "A".into(), size: 0, is_dir: true },
                FileRecord { frn: 20, parent_frn: 10, name: "f1".into(), size: 100, is_dir: false },
                FileRecord { frn: 11, parent_frn: 10, name: "B".into(), size: 0, is_dir: true },
                FileRecord { frn: 21, parent_frn: 11, name: "f2".into(), size: 200, is_dir: false },
                FileRecord { frn: 22, parent_frn: 5, name: "f3".into(), size: 400, is_dir: false },
            ],
            ROOT_FRN,
        )
    }

    #[test]
    fn 聚合目录大小正确() {
        let idx = build_test_index();
        let get = |frn: u64| {
            let i = idx.frn_to_idx[&frn] as usize;
            idx.aggregated_sizes[i]
        };
        assert_eq!(get(20), 100); // 文件 = 自身
        assert_eq!(get(11), 200); // dirB = f2
        assert_eq!(get(10), 300); // dirA = f1 + dirB
        assert_eq!(get(5), 700); // root = 全部
        assert_eq!(idx.total_files, 3);
        assert_eq!(idx.total_dirs, 3); // dirA + dirB + root
    }

    #[test]
    fn get_children_按大小降序() {
        let idx = build_test_index();
        let children = idx.get_children(5).unwrap();
        assert_eq!(children[0].name, "f3"); // 400B 最大
        assert_eq!(children[0].frn, 22);
        assert_eq!(children.len(), 2); // dirA + f3
    }

    #[test]
    fn 路径拼接正确() {
        let idx = build_test_index();
        assert_eq!(idx.path_of(21).unwrap(), "A/B/f2");
        assert_eq!(idx.path_of(22).unwrap(), "f3");
        assert_eq!(idx.path_of(5).unwrap(), ""); // 根路径为空
    }

    #[test]
    fn 孤儿节点挂根不崩溃() {
        // parent_frn=999 不存在：聚合在找不到祖先处自然终止
        let idx = DiskIndex::build(
            vec![FileRecord { frn: 30, parent_frn: 999, name: "orphan".into(), size: 50, is_dir: false }],
            ROOT_FRN,
        );
        assert_eq!(idx.get_children(ROOT_FRN).unwrap()[0].size, 50);
    }

    #[test]
    fn parent_环不死循环() {
        // 损坏数据：10↔11 互为 parent，环由 visited 标记检出（拓扑聚合的环剪枝兜底）
        let idx = DiskIndex::build(
            vec![
                FileRecord { frn: 10, parent_frn: 11, name: "x".into(), size: 0, is_dir: true },
                FileRecord { frn: 11, parent_frn: 10, name: "y".into(), size: 0, is_dir: true },
                FileRecord { frn: 12, parent_frn: 11, name: "f".into(), size: 7, is_dir: false },
            ],
            ROOT_FRN,
        );
        let get = |frn: u64| {
            let i = idx.frn_to_idx[&frn] as usize;
            idx.aggregated_sizes[i]
        };
        assert_eq!(get(12), 7);
        // 环内节点聚合值收敛（不上传也不 panic）
        let _ = get(11);
    }

    #[test]
    fn 超深树聚合不截断() {
        // 200 层嵌套链（旧实现的 MAX_AGGREGATE_DEPTH=64 会把深层聚合截断算错）：
        // root(5) ← d199 ← d198 ← ... ← d0，f 挂在 d0
        let mut records = Vec::new();
        records.push(FileRecord {
            frn: 100,
            parent_frn: 5,
            name: "d199".into(),
            size: 0,
            is_dir: true,
        });
        for depth in (0..199usize).rev() {
            records.push(FileRecord {
                frn: 200 + depth as u64,
                parent_frn: if depth == 198 { 100 } else { 200 + depth as u64 + 1 },
                name: format!("d{depth}"),
                size: 0,
                is_dir: true,
            });
        }
        records.push(FileRecord {
            frn: 400,
            parent_frn: 200,
            name: "f".into(),
            size: 42,
            is_dir: false,
        });
        let idx = DiskIndex::build(records, ROOT_FRN);
        let get = |frn: u64| idx.aggregated_sizes[idx.frn_to_idx[&frn] as usize];
        // 整条链上每一级都必须拿到完整子树和（250 是中间层验证值）
        assert_eq!(get(400), 42);
        assert_eq!(get(250), 42);
        assert_eq!(get(5), 42);
    }

    #[test]
    fn path_of_环返回_none() {
        // 损坏数据：10↔11 互为 parent，path_of 必须显式失败而不是拼出错误路径
        let idx = DiskIndex::build(
            vec![
                FileRecord { frn: 10, parent_frn: 11, name: "x".into(), size: 0, is_dir: true },
                FileRecord { frn: 11, parent_frn: 10, name: "y".into(), size: 0, is_dir: true },
            ],
            ROOT_FRN,
        );
        assert!(idx.path_of(10).is_none());
        assert!(idx.path_of(11).is_none());
    }

    #[test]
    fn 空目录返回空列表而非_none() {
        let idx = DiskIndex::build(
            vec![FileRecord { frn: 30, parent_frn: 5, name: "empty".into(), size: 0, is_dir: true }],
            ROOT_FRN,
        );
        // 目录存在但没有子项：必须是 Some(vec![])，否则命令层会误报"目录不存在"
        assert_eq!(idx.get_children(30).unwrap().len(), 0);
        // 真正不存在的 frn 才返回 None
        assert!(idx.get_children(999).is_none());
    }

    #[test]
    fn dto_序列化字段名为前端契约() {
        let dto = DiskNodeDto {
            frn: 1,
            name: "a".into(),
            size: 2,
            is_dir: true,
            access_error: false,
        };
        let v = serde_json::to_value(&dto).unwrap();
        assert_eq!(v["isDir"], true);
        assert_eq!(v["accessError"], false);
        assert!(v.get("is_dir").is_none());
    }
}
