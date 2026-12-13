//! agent-launcher —— 单文件 EXE 的壳。
//!
//! Electron 不能从内存里跑，所谓「单文件」只能是把完整发布目录附加到本 exe 尾部，
//! 首次运行时释放到 `%LOCALAPPDATA%\AGENT-Client\single\<id>\`，之后复用缓存直接启动。
//!
//! 载荷格式（由 scripts/build-single-exe.mjs 写入）：
//!   [文件项]* + 页脚
//!   文件项: "ASFILE01"(8B) + pathLen(u32 LE) + dataLen(u64 LE) + path + data
//!   页脚:   "AGENTSINGLE1"(12B) + payloadOffset(u64 LE) + payloadLen(u64 LE) + version(u32 LE)
//!
//! 无第三方依赖，纯 std。

#![windows_subsystem = "windows"]

use std::env;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{self, Command};

const FOOTER_MAGIC: &[u8; 12] = b"AGENTSINGLE1";
const FILE_MAGIC: &[u8; 8] = b"ASFILE01";
const FOOTER_LEN: usize = 12 + 8 + 8 + 4;
const FORMAT_VERSION: u32 = 1;
const APP_EXE: &str = "AGENT-Client.exe";

fn fail(message: &str) -> ! {
    // 无控制台窗口，把原因写到缓存目录旁边的日志，便于排障
    let dir = cache_root();
    let _ = fs::create_dir_all(&dir);
    let _ = fs::write(dir.join("launcher-error.log"), message.as_bytes());
    process::exit(1);
}

fn cache_root() -> PathBuf {
    let base = env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| env::temp_dir());
    base.join("AGENT-Client").join("single")
}

fn read_footer(path: &Path) -> (u64, u64) {
    let mut file = match File::open(path) {
        Ok(value) => value,
        Err(error) => fail(&format!("打开自身失败：{error}")),
    };
    let len = match file.metadata() {
        Ok(meta) => meta.len(),
        Err(error) => fail(&format!("读取自身元数据失败：{error}")),
    };
    if len < FOOTER_LEN as u64 {
        fail("自身文件过小，没有载荷页脚");
    }
    if file.seek(SeekFrom::End(-(FOOTER_LEN as i64))).is_err() {
        fail("定位页脚失败");
    }
    let mut footer = [0u8; FOOTER_LEN];
    if file.read_exact(&mut footer).is_err() {
        fail("读取页脚失败");
    }
    if &footer[0..12] != FOOTER_MAGIC {
        fail("载荷页脚不匹配（这不是合法的 AGENT 单文件 EXE）");
    }
    let offset = u64::from_le_bytes(footer[12..20].try_into().unwrap());
    let size = u64::from_le_bytes(footer[20..28].try_into().unwrap());
    let version = u32::from_le_bytes(footer[28..32].try_into().unwrap());
    if version != FORMAT_VERSION {
        fail(&format!("载荷格式版本 {version} 不受支持（需要 {FORMAT_VERSION}）"));
    }
    (offset, size)
}

fn fnv(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// 路径安全校验：禁止 `..`、绝对路径、盘符与保留设备名，否则载荷可写穿缓存目录。
fn safe_relative(raw: &str) -> Option<PathBuf> {
    if raw.is_empty() || raw.contains('\0') {
        return None;
    }
    let normalized = raw.replace('\\', "/");
    let mut result = PathBuf::new();
    for part in normalized.split('/') {
        match part {
            "" | "." => continue,
            ".." => return None,
            name if name.contains(':') => return None,
            name => result.push(name),
        }
    }
    for component in result.components() {
        if !matches!(component, Component::Normal(_)) {
            return None;
        }
    }
    if result.as_os_str().is_empty() {
        None
    } else {
        Some(result)
    }
}

fn extract(self_path: &Path, offset: u64, size: u64) -> PathBuf {
    let mut file = match File::open(self_path) {
        Ok(value) => value,
        Err(error) => fail(&format!("打开载荷失败：{error}")),
    };
    if file.seek(SeekFrom::Start(offset)).is_err() {
        fail("定位载荷失败");
    }
    let mut data = vec![0u8; size as usize];
    if file.read_exact(&mut data).is_err() {
        fail("读取载荷失败");
    }

    let id = format!("{:016x}-{:016x}", fnv(&data[..data.len().min(65536)]), data.len() as u64);
    let dir = cache_root().join(id);
    let marker = dir.join(format!(".extracted-v{FORMAT_VERSION}"));
    if marker.exists() && dir.join(APP_EXE).exists() {
        return dir; // 缓存命中，不重复解压
    }

    let _ = fs::remove_dir_all(&dir); // 只删自己这一份缓存，不碰别处
    if let Err(error) = fs::create_dir_all(&dir) {
        fail(&format!("创建缓存目录失败：{error}"));
    }

    let mut cursor = 0usize;
    let mut count = 0usize;
    while cursor + 20 <= data.len() {
        if &data[cursor..cursor + 8] != FILE_MAGIC {
            fail(&format!("载荷项损坏 @{cursor}"));
        }
        cursor += 8;
        let path_len = u32::from_le_bytes(data[cursor..cursor + 4].try_into().unwrap()) as usize;
        cursor += 4;
        let data_len = u64::from_le_bytes(data[cursor..cursor + 8].try_into().unwrap()) as usize;
        cursor += 8;
        if cursor + path_len + data_len > data.len() {
            fail("载荷项越界");
        }
        let raw = match std::str::from_utf8(&data[cursor..cursor + path_len]) {
            Ok(value) => value.to_string(),
            Err(_) => fail("载荷路径不是合法 UTF-8"),
        };
        cursor += path_len;
        let relative = match safe_relative(&raw) {
            Some(value) => value,
            None => fail(&format!("载荷包含非法路径：{raw}")),
        };
        let target = dir.join(relative);
        if let Some(parent) = target.parent() {
            if let Err(error) = fs::create_dir_all(parent) {
                fail(&format!("创建目录失败：{} ({error})", parent.display()));
            }
        }
        match File::create(&target).and_then(|mut out| out.write_all(&data[cursor..cursor + data_len])) {
            Ok(()) => {}
            Err(error) => fail(&format!("写文件失败：{} ({error})", target.display())),
        }
        cursor += data_len;
        count += 1;
    }
    if cursor != data.len() {
        fail("载荷尾部有多余字节");
    }
    if let Err(error) = fs::write(&marker, format!("files={count}\n").as_bytes()) {
        fail(&format!("写缓存标记失败：{error}"));
    }
    dir
}

fn main() {
    let self_path = match env::current_exe() {
        Ok(value) => value,
        Err(error) => fail(&format!("取自身路径失败：{error}")),
    };
    let (offset, size) = read_footer(&self_path);
    if size == 0 {
        fail("载荷为空");
    }
    let dir = extract(&self_path, offset, size);
    let exe = dir.join(APP_EXE);
    if !exe.exists() {
        fail(&format!("释放后找不到 {APP_EXE}"));
    }

    let mut command = Command::new(&exe);
    command.current_dir(&dir);
    // 启动器自己的参数原样转发（例如 --remote-debugging-port / --smoke）
    for arg in env::args().skip(1) {
        command.arg(arg);
    }
    match command.status() {
        Ok(status) => process::exit(status.code().unwrap_or(0)),
        Err(error) => fail(&format!("启动应用失败：{error}")),
    }
}
