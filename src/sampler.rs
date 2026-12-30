//! Cross-platform process & whole-machine resource sampler.
//!
//! Incorporates mature design patterns from Ray-lea/Argus:
//! - Process identity keyed by `(pid, start_time)` so PID reuse never corrupts delta rates.
//! - Native OS scheduling priority read/write (`GetPriorityClass`/`SetPriorityClass` on Windows,
//!   `getpriority`/`setpriority` on Unix) + raising own priority at startup (`HIGH_PRIORITY_CLASS` / nice).
//! - 3-tier deterministic process-tree claiming (`conversation` > `service` > `plugin` > `kernel`),
//!   with deduplicated PID union aggregation.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use sysinfo::{Networks, Pid, ProcessRefreshKind, ProcessesToUpdate, System, ThreadKind, UpdateKind};

use crate::proto::*;

pub fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Clone)]
pub struct GroupSpec {
    pub key: String,
    pub root_pid: i32,
    pub member_pids: Vec<i32>,
    pub tier: u8,
}

#[derive(Clone)]
pub struct ProcRecord {
    pub pid: i32,
    pub ppid: i32,
    pub name: String,
    pub start_secs: u64,
    pub cpu_percent: f64,
    pub cpu_ok: bool,
    pub memory_bytes: u64,
    pub disk_bps: f64,
    pub disk_ok: bool,
    pub cmd_line: String,
}

#[derive(Clone)]
pub struct GroupSample {
    pub pids: Vec<i32>,
    pub usage: ResourceUsage,
}

#[derive(Clone)]
pub struct SampleResult {
    pub at_unix_ms: i64,
    pub processes: HashMap<i32, ProcRecord>,
    pub groups: HashMap<String, GroupSample>,
    pub self_pids: Vec<i32>,
    pub system: SystemSample,
    pub total_memory: u64,
    pub logical_cpus: u32,
}

impl SampleResult {
    pub fn aggregate(&self, pids: &[i32]) -> ResourceUsage {
        if pids.is_empty() {
            return ResourceUsage {
                cpu_percent: Some(Reading::ok(0.0)),
                memory_bytes: Some(Reading::ok(0.0)),
                gpu_percent: Some(Reading::missing("no-gpu-counter")),
                process_count: 0,
                disk_bytes_per_second: Some(Reading::missing("unsupported")),
                network_bytes_per_second: Some(Reading::missing("unsupported")),
            };
        }
        let mut cpu = 0.0;
        let mut cpu_ok = true;
        let mut mem = 0.0;
        let mut disk = 0.0;
        let mut disk_ok = !cfg!(windows);
        let mut count = 0u32;

        for &pid in pids {
            if let Some(p) = self.processes.get(&pid) {
                count += 1;
                mem += p.memory_bytes as f64;
                if p.cpu_ok {
                    cpu += p.cpu_percent;
                } else {
                    cpu_ok = false;
                }
                if disk_ok {
                    if p.disk_ok {
                        disk += p.disk_bps;
                    } else {
                        disk_ok = false;
                    }
                }
            }
        }

        ResourceUsage {
            cpu_percent: Some(if cpu_ok {
                Reading::ok(cpu.min(100.0))
            } else {
                Reading::missing("warming-up")
            }),
            memory_bytes: Some(Reading::ok(mem)),
            gpu_percent: Some(Reading::missing("no-gpu-counter")),
            process_count: count,
            disk_bytes_per_second: Some(if disk_ok {
                Reading::ok(disk)
            } else {
                Reading::missing("unsupported")
            }),
            network_bytes_per_second: Some(Reading::missing("unsupported")),
        }
    }

    pub fn union(&self, keys: &[String]) -> ResourceUsage {
        let mut seen = HashSet::new();
        let mut pids = Vec::new();
        for k in keys {
            if let Some(g) = self.groups.get(k) {
                for &pid in &g.pids {
                    if seen.insert(pid) {
                        pids.push(pid);
                    }
                }
            }
        }
        self.aggregate(&pids)
    }
}

struct SamplerState {
    sys: System,
    networks: Networks,
    last_sample: Option<Instant>,
    seen_identities: HashSet<(i32, u64)>,
}

pub struct Sampler {
    state: Mutex<SamplerState>,
}

impl Sampler {
    pub fn new() -> Self {
        let mut sys = System::new();
        sys.refresh_memory();
        sys.refresh_cpu_usage();
        let networks = Networks::new_with_refreshed_list();
        Self {
            state: Mutex::new(SamplerState {
                sys,
                networks,
                last_sample: None,
                seen_identities: HashSet::new(),
            }),
        }
    }

    pub fn total_memory(&self) -> u64 {
        let st = self.state.lock().unwrap();
        st.sys.total_memory()
    }

    pub fn logical_cpus(&self) -> u32 {
        std::thread::available_parallelism()
            .map(|n| n.get() as u32)
            .unwrap_or(1)
    }

    pub fn sample(
        &self,
        groups: &[GroupSpec],
        self_roots: &[i32],
        with_cmd: bool,
    ) -> SampleResult {
        let mut st = self.state.lock().unwrap();
        let now_inst = Instant::now();
        let dt_secs = st
            .last_sample
            .map(|prev| now_inst.duration_since(prev).as_secs_f64())
            .unwrap_or(0.0);
        let has_baseline = dt_secs > 0.05;

        let proc_refresh = ProcessRefreshKind::nothing()
            .with_cpu()
            .with_memory()
            .with_disk_usage()
            .with_cmd(if with_cmd {
                UpdateKind::OnlyIfNotSet
            } else {
                UpdateKind::Never
            });
        st.sys
            .refresh_processes_specifics(ProcessesToUpdate::All, true, proc_refresh);
        st.sys.refresh_memory();
        st.sys.refresh_cpu_usage();
        st.networks.refresh(true);
        st.last_sample = Some(now_inst);

        let logical_cpus = st.sys.cpus().len().max(1) as f64;
        let total_memory = st.sys.total_memory();
        let used_memory = st.sys.used_memory();
        let sys_cpu = st.sys.global_cpu_usage() as f64;

        let mut net_rx_bytes = 0u64;
        let mut net_tx_bytes = 0u64;
        for (_iface, data) in st.networks.iter() {
            net_rx_bytes = net_rx_bytes.saturating_add(data.received());
            net_tx_bytes = net_tx_bytes.saturating_add(data.transmitted());
        }

        let mut processes = HashMap::new();
        let mut children: HashMap<i32, Vec<i32>> = HashMap::new();
        let mut next_identities = HashSet::new();
        let mut total_disk_read = 0u64;
        let mut total_disk_write = 0u64;

        for (&pid_obj, proc_obj) in st.sys.processes() {
            // Linux also lists /proc/<pid>/task entries. The process already
            // accounts for its threads' CPU and I/O, and they share its RSS.
            if proc_obj.thread_kind() == Some(ThreadKind::Userland) {
                continue;
            }
            let pid = pid_obj.as_u32() as i32;
            let ppid = proc_obj.parent().map(|p| p.as_u32() as i32).unwrap_or(0);
            let start_secs = proc_obj.start_time();
            let id = (pid, start_secs);
            next_identities.insert(id);
            let known = has_baseline && st.seen_identities.contains(&id);

            let disk = proc_obj.disk_usage();
            total_disk_read = total_disk_read.saturating_add(disk.read_bytes);
            total_disk_write = total_disk_write.saturating_add(disk.written_bytes);

            // Normalize CPU% to 0..100 of whole machine (matching Task Manager & Argus)
            let cpu_pct = (proc_obj.cpu_usage() as f64) / logical_cpus;
            let disk_bps = if known && dt_secs > 0.0 {
                ((disk.read_bytes + disk.written_bytes) as f64) / dt_secs
            } else {
                0.0
            };
            let cmd_line = if with_cmd {
                proc_obj
                    .cmd()
                    .iter()
                    .map(|s| s.to_string_lossy())
                    .collect::<Vec<_>>()
                    .join(" ")
            } else {
                String::new()
            };

            children.entry(ppid).or_default().push(pid);
            processes.insert(
                pid,
                ProcRecord {
                    pid,
                    ppid,
                    name: proc_obj.name().to_string_lossy().to_string(),
                    start_secs,
                    cpu_percent: cpu_pct.clamp(0.0, 100.0),
                    cpu_ok: known,
                    memory_bytes: proc_obj.memory(),
                    disk_bps,
                    disk_ok: known && !cfg!(windows),
                    cmd_line,
                },
            );
        }
        st.seen_identities = next_identities;

        // Claim processes in tier order (0 -> 1 -> 2), then kernel self_roots
        let mut claimed = HashSet::new();
        let mut ordered_groups: Vec<&GroupSpec> = groups.iter().collect();
        ordered_groups.sort_by_key(|g| g.tier);

        let mut group_pids_map: HashMap<String, Vec<i32>> = HashMap::new();
        for g in ordered_groups {
            let mut seeds = Vec::new();
            if g.root_pid > 0 {
                seeds.push(g.root_pid);
            }
            for &m in &g.member_pids {
                if m > 0 {
                    seeds.push(m);
                }
            }
            let pids = claim_tree(&seeds, &processes, &children, &mut claimed);
            group_pids_map.insert(g.key.clone(), pids);
        }

        let self_pids = claim_tree(self_roots, &processes, &children, &mut claimed);
        let at_unix_ms = now_unix_ms();

        let system = SystemSample {
            at_unix_ms,
            cpu_percent: Some(if has_baseline {
                Reading::ok(sys_cpu.clamp(0.0, 100.0))
            } else {
                Reading::missing("warming-up")
            }),
            memory_used_bytes: Some(Reading::ok(used_memory as f64)),
            gpu_percent: Some(Reading::missing("no-gpu-counter")),
            disk_read_bytes_per_second: Some(if has_baseline && dt_secs > 0.0 {
                Reading::ok((total_disk_read as f64) / dt_secs)
            } else {
                Reading::missing("warming-up")
            }),
            disk_write_bytes_per_second: Some(if has_baseline && dt_secs > 0.0 {
                Reading::ok((total_disk_write as f64) / dt_secs)
            } else {
                Reading::missing("warming-up")
            }),
            network_receive_bytes_per_second: Some(if has_baseline && dt_secs > 0.0 {
                Reading::ok((net_rx_bytes as f64) / dt_secs)
            } else {
                Reading::missing("warming-up")
            }),
            network_send_bytes_per_second: Some(if has_baseline && dt_secs > 0.0 {
                Reading::ok((net_tx_bytes as f64) / dt_secs)
            } else {
                Reading::missing("warming-up")
            }),
        };

        let mut res = SampleResult {
            at_unix_ms,
            processes,
            groups: HashMap::new(),
            self_pids,
            system,
            total_memory,
            logical_cpus: logical_cpus as u32,
        };
        for (k, pids) in group_pids_map {
            let usage = res.aggregate(&pids);
            res.groups.insert(k, GroupSample { pids, usage });
        }
        res
    }
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn worker_threads_do_not_count_as_processes() {
    let pid = std::process::id() as i32;
    std::thread::spawn(move || {
        let tid = std::fs::read_link("/proc/thread-self").unwrap();
        let tid: i32 = tid.file_name().unwrap().to_str().unwrap().parse().unwrap();
        let sample = Sampler::new().sample(&[], &[pid], false);
        assert!(sample.self_pids.contains(&pid));
        assert!(!sample.processes.contains_key(&tid));
    })
    .join()
    .unwrap();
}

fn claim_tree(
    seeds: &[i32],
    processes: &HashMap<i32, ProcRecord>,
    children: &HashMap<i32, Vec<i32>>,
    claimed: &mut HashSet<i32>,
) -> Vec<i32> {
    let mut out = Vec::new();
    let mut q = VecDeque::new();
    for &s in seeds {
        if s > 0 && processes.contains_key(&s) && claimed.insert(s) {
            q.push_back(s);
            out.push(s);
        }
    }
    while let Some(cur) = q.pop_front() {
        if let Some(kids) = children.get(&cur) {
            for &kid in kids {
                if processes.contains_key(&kid) && claimed.insert(kid) {
                    q.push_back(kid);
                    out.push(kid);
                }
            }
        }
    }
    out.sort_unstable();
    out
}

pub fn get_parent_pid() -> i32 {
    let mut sys = System::new();
    let me = Pid::from_u32(std::process::id());
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[me]),
        false,
        ProcessRefreshKind::nothing(),
    );
    sys.process(me)
        .and_then(|p| p.parent())
        .map(|p| p.as_u32() as i32)
        .unwrap_or(0)
}

// --- Native OS Priority Control (Argus-inspired Windows Win32 + POSIX nice) ---

#[cfg(windows)]
mod os_prio {
    use super::*;

    type Handle = *mut core::ffi::c_void;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const PROCESS_SET_INFORMATION: u32 = 0x0200;

    const IDLE_PRIORITY_CLASS: u32 = 0x0000_0040;
    const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
    const NORMAL_PRIORITY_CLASS: u32 = 0x0000_0020;
    const ABOVE_NORMAL_PRIORITY_CLASS: u32 = 0x0000_8000;
    const HIGH_PRIORITY_CLASS: u32 = 0x0000_0080;
    const REALTIME_PRIORITY_CLASS: u32 = 0x0000_0100;

    extern "system" {
        fn GetCurrentProcess() -> Handle;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn CloseHandle(h: Handle) -> i32;
        fn GetPriorityClass(h: Handle) -> u32;
        fn SetPriorityClass(h: Handle, class: u32) -> i32;
    }

    pub fn raise_own_priority() -> (String, String) {
        unsafe {
            let h = GetCurrentProcess();
            if SetPriorityClass(h, HIGH_PRIORITY_CLASS) != 0 {
                return ("HIGH_PRIORITY_CLASS".to_string(), String::new());
            }
            let cur = GetPriorityClass(h);
            (class_name(cur).to_string(), "SetPriorityClass failed".to_string())
        }
    }

    fn class_name(c: u32) -> &'static str {
        match c {
            IDLE_PRIORITY_CLASS => "IDLE_PRIORITY_CLASS",
            BELOW_NORMAL_PRIORITY_CLASS => "BELOW_NORMAL_PRIORITY_CLASS",
            NORMAL_PRIORITY_CLASS => "NORMAL_PRIORITY_CLASS",
            ABOVE_NORMAL_PRIORITY_CLASS => "ABOVE_NORMAL_PRIORITY_CLASS",
            HIGH_PRIORITY_CLASS => "HIGH_PRIORITY_CLASS",
            REALTIME_PRIORITY_CLASS => "REALTIME_PRIORITY_CLASS",
            _ => "UNKNOWN",
        }
    }

    pub fn get_priority(pid: i32) -> Result<i32, String> {
        if pid <= 0 {
            return Err("invalid pid".to_string());
        }
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
            if h.is_null() {
                return Err(format!("OpenProcess({pid}) failed"));
            }
            let c = GetPriorityClass(h);
            CloseHandle(h);
            match c {
                IDLE_PRIORITY_CLASS => Ok(PRIO_IDLE),
                BELOW_NORMAL_PRIORITY_CLASS => Ok(PRIO_BELOW_NORMAL),
                NORMAL_PRIORITY_CLASS => Ok(PRIO_NORMAL),
                ABOVE_NORMAL_PRIORITY_CLASS => Ok(PRIO_ABOVE_NORMAL),
                HIGH_PRIORITY_CLASS => Ok(PRIO_HIGH),
                REALTIME_PRIORITY_CLASS => Ok(PRIO_REALTIME),
                _ => Err("GetPriorityClass returned 0".to_string()),
            }
        }
    }

    pub fn set_priority(pid: i32, prio: i32) -> Result<(), String> {
        let class = match prio {
            PRIO_NORMAL => NORMAL_PRIORITY_CLASS,
            PRIO_BELOW_NORMAL => BELOW_NORMAL_PRIORITY_CLASS,
            PRIO_IDLE => IDLE_PRIORITY_CLASS,
            _ => return Err("unsupported priority".to_string()),
        };
        unsafe {
            let h = OpenProcess(PROCESS_SET_INFORMATION, 0, pid as u32);
            if h.is_null() {
                return Err(format!("OpenProcess({pid}) access denied"));
            }
            let ok = SetPriorityClass(h, class) != 0;
            CloseHandle(h);
            if ok {
                Ok(())
            } else {
                Err(format!("SetPriorityClass({pid}) failed"))
            }
        }
    }
}

#[cfg(unix)]
mod os_prio {
    use super::*;

    pub fn raise_own_priority() -> (String, String) {
        unsafe {
            let rc = libc::setpriority(libc::PRIO_PROCESS, 0, -5);
            let cur = libc::getpriority(libc::PRIO_PROCESS, 0);
            if rc == 0 {
                (format!("nice {cur}"), String::new())
            } else {
                (
                    format!("nice {cur}"),
                    "non-root POSIX process cannot raise nice priority".to_string(),
                )
            }
        }
    }

    pub fn get_priority(pid: i32) -> Result<i32, String> {
        if pid <= 0 {
            return Err("invalid pid".to_string());
        }
        unsafe {
            let n = libc::getpriority(libc::PRIO_PROCESS, pid as libc::id_t);
            let p = if n >= 15 {
                PRIO_IDLE
            } else if n >= 5 {
                PRIO_BELOW_NORMAL
            } else if n <= -15 {
                PRIO_REALTIME
            } else if n <= -10 {
                PRIO_HIGH
            } else if n < 0 {
                PRIO_ABOVE_NORMAL
            } else {
                PRIO_NORMAL
            };
            Ok(p)
        }
    }

    pub fn set_priority(pid: i32, prio: i32) -> Result<(), String> {
        let nice = match prio {
            PRIO_NORMAL => 0,
            PRIO_BELOW_NORMAL => 10,
            PRIO_IDLE => 19,
            _ => return Err("unsupported priority".to_string()),
        };
        unsafe {
            if libc::setpriority(libc::PRIO_PROCESS, pid as libc::id_t, nice) == 0 {
                Ok(())
            } else {
                Err(format!("setpriority({pid}, {nice}) failed"))
            }
        }
    }
}

pub use os_prio::{get_priority, raise_own_priority, set_priority};
