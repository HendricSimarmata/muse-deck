//! Process-tree resident memory, for the Clean up button's honest
//! before/after numbers. Counts this process plus every descendant
//! (webview browser/renderer/GPU processes and the tunnel sidecar),
//! because that is the footprint the user sees in Task Manager.
//! Returns None where the platform query fails; the UI then says the
//! number is unavailable instead of inventing one.

use std::collections::HashMap;

/// Sum RSS of the tree rooted at `root_pid` from a pid -> (ppid, rss)
/// table. Pure so it is unit-testable on every platform.
fn tree_rss(table: &HashMap<u32, (u32, u64)>, root_pid: u32) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![root_pid];
    let mut seen = std::collections::HashSet::new();
    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        if let Some((_, rss)) = table.get(&pid) {
            total += rss;
        }
        for (child, (ppid, _)) in table {
            if *ppid == pid {
                stack.push(*child);
            }
        }
    }
    total
}

#[cfg(target_os = "linux")]
fn process_table() -> Option<HashMap<u32, (u32, u64)>> {
    let page = 4096u64;
    let mut table = HashMap::new();
    for entry in std::fs::read_dir("/proc").ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name();
        let Some(pid) = name.to_str().and_then(|n| n.parse::<u32>().ok()) else {
            continue;
        };
        let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        // comm may contain spaces/parens; fields after the last ')'
        // are state, ppid, ... rss is field 24 overall.
        let Some(rest) = stat.rsplit_once(')').map(|(_, rest)| rest) else {
            continue;
        };
        let fields: Vec<&str> = rest.split_whitespace().collect();
        let (Some(ppid), Some(rss_pages)) = (
            fields.get(1).and_then(|v| v.parse::<u32>().ok()),
            fields.get(21).and_then(|v| v.parse::<i64>().ok()),
        ) else {
            continue;
        };
        table.insert(pid, (ppid, rss_pages.max(0) as u64 * page));
    }
    Some(table)
}

#[cfg(target_os = "macos")]
fn process_table() -> Option<HashMap<u32, (u32, u64)>> {
    let output = std::process::Command::new("ps")
        .args(["-axo", "pid=,ppid=,rss="])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let mut table = HashMap::new();
    for line in text.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() != 3 {
            continue;
        }
        if let (Ok(pid), Ok(ppid), Ok(rss_kb)) = (
            parts[0].parse::<u32>(),
            parts[1].parse::<u32>(),
            parts[2].parse::<u64>(),
        ) {
            table.insert(pid, (ppid, rss_kb * 1024));
        }
    }
    Some(table)
}

#[cfg(target_os = "windows")]
fn process_table() -> Option<HashMap<u32, (u32, u64)>> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    let mut table = HashMap::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot.is_null() || snapshot == -1isize as _ {
            return None;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                let pid = entry.th32ProcessID;
                let ppid = entry.th32ParentProcessID;
                let mut rss = 0u64;
                let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                if !handle.is_null() {
                    let mut counters: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
                    counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
                    if GetProcessMemoryInfo(handle, &mut counters, counters.cb) != 0 {
                        rss = counters.WorkingSetSize as u64;
                    }
                    CloseHandle(handle);
                }
                table.insert(pid, (ppid, rss));
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
    }
    Some(table)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn process_table() -> Option<HashMap<u32, (u32, u64)>> {
    None
}

/// Resident bytes of this process and all descendants, if measurable.
pub fn process_tree_rss_bytes() -> Option<u64> {
    let table = process_table()?;
    Some(tree_rss(&table, std::process::id()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tree_sums_descendants_only() {
        let table = HashMap::from([(1, (0, 100)), (2, (1, 50)), (3, (2, 25)), (4, (99, 1000))]);
        assert_eq!(tree_rss(&table, 1), 175);
        assert_eq!(tree_rss(&table, 4), 1000);
    }

    #[test]
    fn own_tree_is_measurable_and_nonzero() {
        if let Some(bytes) = process_tree_rss_bytes() {
            assert!(bytes > 0);
        }
    }
}
