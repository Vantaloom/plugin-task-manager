mod http_server;
mod kernel_client;
mod proto;
mod sampler;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::http_server::*;
use crate::kernel_client::KernelClient;
use crate::proto::*;
use crate::sampler::*;

const PLUGIN_ID: &str = "builtin.task-manager";
const WATCHDOG_PREFIX: &str = "/vantaloom.resources.v1.ResourceWatchdogService/";
const TASKMGR_PREFIX: &str = "/vantaloom.resources.v1.TaskManagerService/";
const ALERTS_TOPIC: &str = "task-manager.watchdog-alerts";
const OWNER_CAP_PREFIX: &str = "resources.processes.";

const VANTALOOM_KEY: &str = "vantaloom";
const USER_TERMINALS_KEY: &str = "terminals";
const KERNEL_KEY: &str = "kernel";
const KERNEL_PLUGIN_ID: &str = "kernel";

const TIER_CONVERSATION: u8 = 0;
const TIER_SERVICE: u8 = 1;
const TIER_PLUGIN: u8 = 2;

const FRESH_FOR_MS: i64 = 750;
const PERF_POINTS: usize = 60;
const INSIGHT_MINUTES: i64 = 60;
const INSIGHT_MAX_ROWS: usize = 512;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    cpu_percent: f64,
    memory_value: f64,
    memory_unit: String, // "mb" | "percent"
    gpu_percent: f64,
    sustain_seconds: u32,
    clear_ratio_percent: f64,
    clear_seconds: u32,
    sample_interval_seconds: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            cpu_percent: 50.0,
            memory_value: 25.0,
            memory_unit: "percent".to_string(),
            gpu_percent: 80.0,
            sustain_seconds: 30,
            clear_ratio_percent: 85.0,
            clear_seconds: 15,
            sample_interval_seconds: 5,
        }
    }
}

impl Settings {
    fn validate(&self) -> Result<(), String> {
        if !self.cpu_percent.is_finite() || self.cpu_percent < 0.0 || self.cpu_percent > 100.0 {
            return Err(format!("CPU threshold {}: 0-100", self.cpu_percent));
        }
        if !self.gpu_percent.is_finite() || self.gpu_percent < 0.0 || self.gpu_percent > 100.0 {
            return Err(format!("GPU threshold {}: 0-100", self.gpu_percent));
        }
        if self.memory_unit != "mb" && self.memory_unit != "percent" {
            return Err(format!("memory unit {:?}: mb or percent", self.memory_unit));
        }
        if !self.memory_value.is_finite() || self.memory_value < 0.0 {
            return Err("memory threshold: not negative".to_string());
        }
        if self.memory_unit == "percent" && self.memory_value > 100.0 {
            return Err("memory threshold %: 0-100".to_string());
        }
        if self.memory_unit == "mb" && self.memory_value > (16 * 1024 * 1024) as f64 {
            return Err("memory threshold MB too large".to_string());
        }
        if self.sustain_seconds > 3600 || self.clear_seconds > 3600 {
            return Err("sustain/clear seconds: 0-3600".to_string());
        }
        if !self.clear_ratio_percent.is_finite()
            || self.clear_ratio_percent < 50.0
            || self.clear_ratio_percent > 100.0
        {
            return Err("clear ratio %: 50-100".to_string());
        }
        if self.sample_interval_seconds < 2 || self.sample_interval_seconds > 60 {
            return Err("sample interval s: 2-60".to_string());
        }
        Ok(())
    }

    fn to_proto(&self) -> WatchdogSettingsProto {
        WatchdogSettingsProto {
            cpu_percent: self.cpu_percent,
            memory_value: self.memory_value,
            memory_unit: if self.memory_unit == "mb" {
                MEM_UNIT_MB
            } else {
                MEM_UNIT_PERCENT
            },
            gpu_percent: self.gpu_percent,
            sustain_seconds: self.sustain_seconds,
            clear_ratio_percent: self.clear_ratio_percent,
            clear_seconds: self.clear_seconds,
            sample_interval_seconds: self.sample_interval_seconds,
        }
    }

    fn from_proto(p: &WatchdogSettingsProto) -> Result<Self, String> {
        let unit = match p.memory_unit {
            MEM_UNIT_MB => "mb",
            MEM_UNIT_PERCENT => "percent",
            _ => return Err("memory unit not given".to_string()),
        };
        let s = Self {
            cpu_percent: p.cpu_percent,
            memory_value: p.memory_value,
            memory_unit: unit.to_string(),
            gpu_percent: p.gpu_percent,
            sustain_seconds: p.sustain_seconds,
            clear_ratio_percent: p.clear_ratio_percent,
            clear_seconds: p.clear_seconds,
            sample_interval_seconds: p.sample_interval_seconds,
        };
        s.validate()?;
        Ok(s)
    }

    fn thresholds(&self, total_memory: u64) -> Thresholds {
        let mem = if self.memory_unit == "mb" {
            self.memory_value * 1024.0 * 1024.0
        } else if total_memory > 0 {
            (self.memory_value / 100.0) * (total_memory as f64)
        } else {
            0.0
        };
        Thresholds {
            cpu: self.cpu_percent,
            memory: mem,
            gpu: self.gpu_percent,
            sustain_ms: (self.sustain_seconds as i64) * 1000,
            clear_ms: (self.clear_seconds as i64) * 1000,
            clear_ratio: self.clear_ratio_percent / 100.0,
        }
    }
}

#[derive(Clone, Copy)]
struct Thresholds {
    cpu: f64,
    memory: f64,
    gpu: f64,
    sustain_ms: i64,
    clear_ms: i64,
    clear_ratio: f64,
}

#[derive(Clone)]
struct OwnedGroup {
    key: String,
    plugin: String,
    capability: String,
    group: OwnedProcessGroup,
}

impl OwnedGroup {
    fn tier(&self) -> u8 {
        match self.group.kind {
            GROUP_KIND_SERVICE | GROUP_KIND_BROWSER | GROUP_KIND_MCP_SERVER => TIER_SERVICE,
            _ => TIER_CONVERSATION,
        }
    }
}

#[derive(Clone)]
struct Snapshot {
    at_unix_ms: i64,
    groups: Vec<OwnedGroup>,
    plugins: Vec<PluginProcess>,
    kernel_pid: i32,
    result: SampleResult,
    problems: Vec<String>,
}

#[derive(Clone, Default)]
struct Peak {
    cpu: Reading,
    memory: Reading,
    gpu: Reading,
}

impl Peak {
    fn merge_with(&self, u: &ResourceUsage) -> Self {
        Self {
            cpu: higher_reading(&self.cpu, u.cpu_percent.as_ref()),
            memory: higher_reading(&self.memory, u.memory_bytes.as_ref()),
            gpu: higher_reading(&self.gpu, u.gpu_percent.as_ref()),
        }
    }

    fn to_usage(&self, cur: &ResourceUsage) -> ResourceUsage {
        let pick = |pk: &Reading, now: Option<&Reading>| {
            if pk.available {
                Some(pk.clone())
            } else {
                Some(Reading::missing(
                    now.map(|r| r.reason.as_str()).unwrap_or(""),
                ))
            }
        };
        ResourceUsage {
            cpu_percent: pick(&self.cpu, cur.cpu_percent.as_ref()),
            memory_bytes: pick(&self.memory, cur.memory_bytes.as_ref()),
            gpu_percent: pick(&self.gpu, cur.gpu_percent.as_ref()),
            process_count: cur.process_count,
            disk_bytes_per_second: cur.disk_bytes_per_second.clone(),
            network_bytes_per_second: cur.network_bytes_per_second.clone(),
        }
    }
}

fn higher_reading(prev: &Reading, cur: Option<&Reading>) -> Reading {
    let Some(c) = cur else { return prev.clone() };
    if !c.available || (prev.available && prev.value >= c.value) {
        prev.clone()
    } else {
        c.clone()
    }
}

#[derive(Default)]
struct AlertState {
    above_since_ms: i64,
    alerting: bool,
    since_ms: i64,
    below_since_ms: i64,
    value: f64,
}

impl AlertState {
    fn step(&mut self, at_ms: i64, r: Option<&Reading>, limit: f64, th: Thresholds) {
        let ok = r.map(|x| x.available).unwrap_or(false);
        let val = r.map(|x| x.value).unwrap_or(0.0);
        if !self.alerting {
            if ok && val >= limit {
                if self.above_since_ms == 0 {
                    self.above_since_ms = at_ms;
                }
                self.value = val;
                if at_ms - self.above_since_ms >= th.sustain_ms {
                    self.alerting = true;
                    self.since_ms = self.above_since_ms;
                    self.below_since_ms = 0;
                }
                return;
            }
            self.above_since_ms = 0;
            return;
        }
        if ok {
            self.value = val;
        }
        if ok && val >= limit * th.clear_ratio {
            self.below_since_ms = 0;
            return;
        }
        if self.below_since_ms == 0 {
            self.below_since_ms = at_ms;
        }
        if at_ms - self.below_since_ms >= th.clear_ms {
            *self = Self::default();
        }
    }
}

#[derive(Clone, Default)]
struct MetricTotals {
    weighted: f64,
    seconds: f64,
    peak: f64,
    seen_peak: bool,
    high: f64,
}

impl MetricTotals {
    fn add(&mut self, r: Option<&Reading>, dt: f64, threshold: f64) {
        let Some(rd) = r else { return };
        if !rd.available {
            return;
        }
        if !self.seen_peak || rd.value > self.peak {
            self.peak = rd.value;
            self.seen_peak = true;
        }
        self.weighted += rd.value * dt;
        self.seconds += dt;
        if threshold > 0.0 && rd.value >= threshold {
            self.high += dt;
        }
    }

    fn merge(&mut self, o: &MetricTotals) {
        self.weighted += o.weighted;
        self.seconds += o.seconds;
        self.high += o.high;
        if o.seen_peak && (!self.seen_peak || o.peak > self.peak) {
            self.peak = o.peak;
            self.seen_peak = true;
        }
    }
}

#[derive(Clone)]
struct MinuteBucket {
    minute: i64,
    observed: f64,
    cpu: MetricTotals,
    memory: MetricTotals,
    gpu: MetricTotals,
}

struct InsightRow {
    kind: i32,
    label: String,
    conversation: String,
    plugin: String,
    background: bool,
    last_seen_ms: i64,
    buckets: Vec<MinuteBucket>,
}

struct ServiceState {
    settings: Settings,
    last: Option<Snapshot>,
    peaks: HashMap<String, Peak>,
    perf: Vec<SystemSample>,
    perf_total_mem: u64,
    insight: HashMap<String, InsightRow>,
    wd_states: HashMap<(String, i32), AlertState>,
    alerts: WatchdogAlerts,
    alert_sig: String,
}

struct TaskManagerApp {
    env: PluginEnv,
    kernel: KernelClient,
    sampler: Sampler,
    kernel_pid: i32,
    sched_prio: String,
    sched_prio_note: String,
    state: Mutex<ServiceState>,
}

impl TaskManagerApp {
    fn new(env: PluginEnv) -> Self {
        let (sched_prio, sched_prio_note) = raise_own_priority();
        let kernel_pid = get_parent_pid();
        let settings = load_or_migrate_settings(&env.data_dir);
        let node_id = env.node_id.clone();
        Self {
            kernel: KernelClient::new(env.clone()),
            env,
            sampler: Sampler::new(),
            kernel_pid,
            sched_prio,
            sched_prio_note,
            state: Mutex::new(ServiceState {
                settings,
                last: None,
                peaks: HashMap::new(),
                perf: Vec::new(),
                perf_total_mem: 0,
                insight: HashMap::new(),
                wd_states: HashMap::new(),
                alerts: WatchdogAlerts {
                    node_id,
                    alerts: Vec::new(),
                    updated_at_unix_ms: 0,
                },
                alert_sig: String::new(),
            }),
        }
    }

    fn collect_pass(&self, force: bool, with_cmd: bool) -> Snapshot {
        let mut problems = Vec::new();
        let mut owners = Vec::new();
        if self.kernel.configured() {
            match self.kernel.list_plugins() {
                Ok(list) => {
                    for p in list {
                        if !p.enabled
                            || !p.superseded_by.is_empty()
                            || p.runtime_state == PLUGIN_STATE_CIRCUIT_OPEN
                        {
                            continue;
                        }
                        if !force && p.runtime_state != PLUGIN_STATE_ACTIVE {
                            continue;
                        }
                        for cap in p.provides {
                            if cap.starts_with(OWNER_CAP_PREFIX) {
                                owners.push((cap, p.plugin_id.clone()));
                            }
                        }
                    }
                    owners.sort_by(|a, b| a.0.cmp(&b.0));
                }
                Err(e) => problems.push(format!("kernel: {e}")),
            }
        }

        let mut groups = Vec::new();
        let mut specs = Vec::new();
        for (cap, pid_str) in owners {
            match self.kernel.list_owned_processes(&cap) {
                Ok(res) => {
                    for pr in res.problems {
                        problems.push(format!("{pid_str}: {pr}"));
                    }
                    for g in res.groups {
                        if g.root_pid <= 0 {
                            continue;
                        }
                        let key = format!("{pid_str}/{}", g.id);
                        let og = OwnedGroup {
                            key: key.clone(),
                            plugin: pid_str.clone(),
                            capability: cap.clone(),
                            group: g.clone(),
                        };
                        specs.push(GroupSpec {
                            key,
                            root_pid: g.root_pid,
                            member_pids: g.member_pids,
                            tier: og.tier(),
                        });
                        groups.push(og);
                    }
                }
                Err(e) => problems.push(format!("{pid_str}: {e}")),
            }
        }

        let mut plugins = Vec::new();
        let mut effective_kernel_pid = self.kernel_pid;
        if self.kernel.configured() {
            match self.kernel.list_plugin_processes() {
                Ok(res) => {
                    if res.kernel_pid > 0 {
                        effective_kernel_pid = res.kernel_pid;
                    }
                    for p in &res.plugins {
                        if p.pid > 0 {
                            specs.push(GroupSpec {
                                key: format!("plugin:{}", p.plugin_id),
                                root_pid: p.pid,
                                member_pids: Vec::new(),
                                tier: TIER_PLUGIN,
                            });
                        }
                    }
                    plugins = res.plugins;
                }
                Err(e) => problems.push(format!("kernel: {e}")),
            }
        }

        let self_roots = if effective_kernel_pid > 0 {
            vec![effective_kernel_pid]
        } else {
            Vec::new()
        };
        let result = self.sampler.sample(&specs, &self_roots, with_cmd);
        let snap = Snapshot {
            at_unix_ms: result.at_unix_ms,
            groups,
            plugins,
            kernel_pid: effective_kernel_pid,
            result,
            problems,
        };

        let mut publish_payload: Option<WatchdogAlerts> = None;
        {
            let mut st = self.state.lock().unwrap();
            let prev_at = st.last.as_ref().map(|s| s.at_unix_ms).unwrap_or(0);
            update_peaks(&mut st.peaks, &snap);
            let th = st.settings.thresholds(snap.result.total_memory);
            let rows = build_rows(&snap);

            // Perf history
            st.perf.push(snap.result.system.clone());
            if snap.result.total_memory > 0 {
                st.perf_total_mem = snap.result.total_memory;
            }
            if st.perf.len() > PERF_POINTS {
                let over = st.perf.len() - PERF_POINTS;
                st.perf.drain(0..over);
            }

            // Insight
            observe_insight(&mut st.insight, snap.at_unix_ms, prev_at, &rows, th);

            // Watchdog
            let alerts_list = evaluate_watchdog(&mut st.wd_states, &snap, &self.env.node_id, th);
            let sig = alert_signature(&alerts_list);
            if sig != st.alert_sig {
                st.alert_sig = sig;
                st.alerts = WatchdogAlerts {
                    node_id: self.env.node_id.clone(),
                    alerts: alerts_list,
                    updated_at_unix_ms: snap.at_unix_ms,
                };
                publish_payload = Some(st.alerts.clone());
            }
            st.last = Some(snap.clone());
        }

        if let Some(payload) = publish_payload {
            self.kernel.publish_topic(ALERTS_TOPIC, &payload);
        }
        snap
    }

    fn latest_or_collect(&self, with_cmd: bool) -> Snapshot {
        if !with_cmd {
            let st = self.state.lock().unwrap();
            if let Some(ref last) = st.last {
                if now_unix_ms() - last.at_unix_ms < FRESH_FOR_MS {
                    return last.clone();
                }
            }
        }
        self.collect_pass(true, with_cmd)
    }

    fn handle(&self, req: &RawRequest) -> RawResponse {
        let res = if let Some(m) = req.path.strip_prefix(WATCHDOG_PREFIX) {
            match m {
                "GetConversationUsage" => decode_req::<GetConversationUsageRequest>(req)
                    .and_then(|r| self.get_conversation_usage(r))
                    .map(|m| encode_resp(req.codec, &m)),
                "GetWatchdogAlerts" => Ok(encode_resp(req.codec, &self.get_watchdog_alerts())),
                "GetWatchdogSettings" => Ok(encode_resp(req.codec, &self.get_watchdog_settings())),
                "UpdateWatchdogSettings" => decode_req::<UpdateWatchdogSettingsRequest>(req)
                    .and_then(|r| self.update_watchdog_settings(r))
                    .map(|m| encode_resp(req.codec, &m)),
                _ => Err(ConnectError::not_found(format!("unknown method: {m}"))),
            }
        } else if let Some(m) = req.path.strip_prefix(TASKMGR_PREFIX) {
            match m {
                "GetTaskSnapshot" => decode_req::<GetTaskSnapshotRequest>(req)
                    .map(|r| encode_resp(req.codec, &self.get_task_snapshot(r))),
                "GetSystemPerformance" => Ok(encode_resp(req.codec, &self.get_system_performance())),
                "ListTaskPlugins" => self.list_task_plugins().map(|m| encode_resp(req.codec, &m)),
                "EndTask" => decode_req::<EndTaskRequest>(req)
                    .and_then(|r| self.end_task(r))
                    .map(|m| encode_resp(req.codec, &m)),
                "ReleaseMemory" => decode_req::<ReleaseMemoryRequest>(req)
                    .and_then(|r| self.release_memory(r))
                    .map(|m| encode_resp(req.codec, &m)),
                "SetTaskPriority" => decode_req::<SetTaskPriorityRequest>(req)
                    .and_then(|r| self.set_task_priority(r))
                    .map(|m| encode_resp(req.codec, &m)),
                "SleepPlugin" => decode_req::<SleepPluginRequest>(req)
                    .and_then(|r| self.sleep_plugin(r))
                    .map(|m| encode_resp(req.codec, &m)),
                "RestartPlugin" => decode_req::<RestartPluginRequest>(req)
                    .and_then(|r| self.restart_plugin(r))
                    .map(|m| encode_resp(req.codec, &m)),
                "SleepIdlePlugins" => self.sleep_idle_plugins().map(|m| encode_resp(req.codec, &m)),
                "UpdateGcSettings" => decode_req::<UpdateGcSettingsRequest>(req)
                    .and_then(|r| self.update_gc_settings(r))
                    .map(|m| encode_resp(req.codec, &m)),
                "GetInsight" => decode_req::<GetInsightRequest>(req)
                    .and_then(|r| self.get_insight(r))
                    .map(|m| encode_resp(req.codec, &m)),
                _ => Err(ConnectError::not_found(format!("unknown method: {m}"))),
            }
        } else {
            Err(ConnectError::not_found(format!("unknown route: {}", req.path)))
        };
        match res {
            Ok(r) => r,
            Err(e) => e.into_response(),
        }
    }

    fn get_conversation_usage(&self, req: GetConversationUsageRequest) -> Result<GetConversationUsageResponse, ConnectError> {
        let conv = req.conversation_id.trim().to_string();
        if conv.is_empty() {
            return Err(ConnectError::invalid_argument("conversation id required"));
        }
        let snap = self.latest_or_collect(false);
        let peaks = self.state.lock().unwrap().peaks.clone();
        let mut mine: Vec<&OwnedGroup> = snap
            .groups
            .iter()
            .filter(|g| {
                g.group.conversation_id == conv
                    && g.tier() == TIER_CONVERSATION
                    && snap
                        .result
                        .groups
                        .get(&g.key)
                        .map(|gs| gs.usage.process_count > 0)
                        .unwrap_or(false)
            })
            .collect();
        mine.sort_by(|a, b| kind_order(a.group.kind).cmp(&kind_order(b.group.kind)).then(a.key.cmp(&b.key)));

        let mut keys = Vec::new();
        let mut group_usages = Vec::new();
        for g in mine {
            keys.push(g.key.clone());
            let u = snap.result.groups[&g.key].usage.clone();
            let pk = peaks.get(&g.key).cloned().unwrap_or_default().to_usage(&u);
            group_usages.push(GroupUsage {
                group: Some(g.group.clone()),
                usage: Some(u),
                peak: Some(pk),
            });
        }
        let (running, total, peak) = if !keys.is_empty() {
            let tot = snap.result.union(&keys);
            let pk = peaks
                .get(&format!("conversation:{conv}"))
                .cloned()
                .unwrap_or_default()
                .to_usage(&tot);
            (tot.process_count > 0, Some(tot), Some(pk))
        } else {
            (false, None, None)
        };

        Ok(GetConversationUsageResponse {
            node_id: self.env.node_id.clone(),
            conversation_id: conv,
            running,
            total,
            peak,
            groups: group_usages,
            vantaloom: Some(vantaloom_usage(&snap)),
            sampled_at_unix_ms: snap.at_unix_ms,
            problems: snap.problems,
        })
    }

    fn get_watchdog_alerts(&self) -> GetWatchdogAlertsResponse {
        let alerts = self.state.lock().unwrap().alerts.clone();
        GetWatchdogAlertsResponse { alerts: Some(alerts) }
    }

    fn get_watchdog_settings(&self) -> GetWatchdogSettingsResponse {
        let cur = self.state.lock().unwrap().settings.clone();
        GetWatchdogSettingsResponse {
            settings: Some(cur.to_proto()),
            defaults: Some(Settings::default().to_proto()),
            total_memory_bytes: self.sampler.total_memory(),
            scheduling_priority: self.sched_prio.clone(),
            scheduling_priority_note: self.sched_prio_note.clone(),
        }
    }

    fn update_watchdog_settings(&self, req: UpdateWatchdogSettingsRequest) -> Result<UpdateWatchdogSettingsResponse, ConnectError> {
        let Some(proto_s) = req.settings else {
            return Err(ConnectError::invalid_argument("no settings"));
        };
        let next = Settings::from_proto(&proto_s).map_err(ConnectError::invalid_argument)?;
        save_settings(&self.env.data_dir, &next).map_err(ConnectError::internal)?;
        self.state.lock().unwrap().settings = next.clone();
        Ok(UpdateWatchdogSettingsResponse {
            settings: Some(next.to_proto()),
        })
    }

    fn get_task_snapshot(&self, req: GetTaskSnapshotRequest) -> GetTaskSnapshotResponse {
        let snap = self.latest_or_collect(req.with_processes && req.with_command_lines);
        let rows = build_rows(&snap);
        let mut processes = Vec::new();
        if req.with_processes {
            for r in leaf_rows(&rows) {
                for &pid in &r.pids {
                    if let Some(p) = snap.result.processes.get(&pid) {
                        let prio = get_priority(pid).unwrap_or(PRIO_UNSPECIFIED);
                        let (cmd, cmd_prob) = if req.with_command_lines {
                            if p.cmd_line.is_empty() {
                                (String::new(), "unavailable".to_string())
                            } else {
                                (p.cmd_line.clone(), String::new())
                            }
                        } else {
                            (String::new(), String::new())
                        };
                        processes.push(ProcessInfo {
                            pid,
                            parent_pid: p.ppid,
                            name: p.name.clone(),
                            command_line: cmd,
                            command_line_problem: cmd_prob,
                            started_at_unix_ms: (p.start_secs as i64) * 1000,
                            row_key: r.key.clone(),
                            usage: Some(snap.result.aggregate(&[pid])),
                            priority: prio,
                        });
                    }
                }
            }
            processes.sort_by_key(|p| p.pid);
        }

        GetTaskSnapshotResponse {
            node_id: self.env.node_id.clone(),
            sampled_at_unix_ms: snap.at_unix_ms,
            rows,
            processes,
            problems: snap.problems,
            total_memory_bytes: snap.result.total_memory,
            logical_cpus: snap.result.logical_cpus,
        }
    }

    fn get_system_performance(&self) -> GetSystemPerformanceResponse {
        let _ = self.latest_or_collect(false);
        let st = self.state.lock().unwrap();
        let total = if st.perf_total_mem > 0 {
            st.perf_total_mem
        } else {
            self.sampler.total_memory()
        };
        GetSystemPerformanceResponse {
            node_id: self.env.node_id.clone(),
            samples: st.perf.clone(),
            total_memory_bytes: total,
            logical_cpus: self.sampler.logical_cpus(),
        }
    }

    fn list_task_plugins(&self) -> Result<ListTaskPluginsResponse, ConnectError> {
        if !self.kernel.configured() {
            return Err(ConnectError::unavailable("no kernel"));
        }
        let snap = self.latest_or_collect(false);
        let gc_res = self.kernel.get_plugin_gc_settings().map_err(ConnectError::unavailable)?;
        let rt_res = self.kernel.get_plugin_runtimes().map_err(ConnectError::unavailable)?;
        let mut runtimes: HashMap<String, PluginRuntime> = HashMap::new();
        for r in rt_res.runtimes {
            runtimes.insert(r.plugin_id.clone(), r);
        }
        let kernel_runtime = runtimes.get(KERNEL_PLUGIN_ID).and_then(|r| r.stats.clone());
        let mut plugins = Vec::new();
        for p in snap.plugins {
            if !p.has_backend {
                continue;
            }
            let rk = format!("plugin:{}", p.plugin_id);
            let usage = if p.pid > 0 {
                snap.result.groups.get(&rk).map(|g| g.usage.clone())
            } else {
                None
            };
            let (rt_stats, rt_err) = runtimes
                .get(&p.plugin_id)
                .map(|r| (r.stats.clone(), r.error.clone()))
                .unwrap_or((None, String::new()));
            let gc = gc_view(gc_res.settings.as_ref(), gc_res.defaults.as_ref(), &p.plugin_id);
            plugins.push(TaskPlugin {
                process: Some(p),
                usage,
                runtime: rt_stats,
                runtime_error: rt_err,
                gc: Some(gc),
                row_key: rk,
            });
        }
        plugins.sort_by(|a, b| {
            a.process.as_ref().map(|p| p.plugin_id.as_str()).unwrap_or("")
                .cmp(b.process.as_ref().map(|p| p.plugin_id.as_str()).unwrap_or(""))
        });
        let kernel_gc = gc_view(gc_res.settings.as_ref(), gc_res.defaults.as_ref(), KERNEL_PLUGIN_ID);
        Ok(ListTaskPluginsResponse {
            node_id: self.env.node_id.clone(),
            plugins,
            kernel_gc: Some(kernel_gc),
            kernel_runtime,
            gc_settings: gc_res.settings,
            gc_defaults: gc_res.defaults,
        })
    }

    fn end_task(&self, req: EndTaskRequest) -> Result<EndTaskResponse, ConnectError> {
        let key = req.row_key.trim().to_string();
        if key.is_empty() {
            return Err(ConnectError::invalid_argument("row key required"));
        }
        let snap = self.latest_or_collect(false);
        let rows = build_rows(&snap);
        let Some(row) = rows.iter().find(|r| r.key == key) else {
            return Err(ConnectError::not_found(format!("no row {key:?} in the latest pass")));
        };
        let mem_before = row.usage.as_ref().and_then(|u| u.memory_bytes.clone());
        if row.kind == ROW_KIND_KERNEL {
            return Err(ConnectError::failed_precondition("kernel: the kernel cannot be ended"));
        }
        if row.actions.contains(&ACTION_STOP_SESSION) {
            return Err(ConnectError::failed_precondition("stop-session: an agent is stopped through its session"));
        }
        if !row.actions.contains(&ACTION_END_TASK) {
            return Err(ConnectError::failed_precondition("not-endable row"));
        }
        if row.kind == ROW_KIND_PLUGIN {
            let id = row.plugin_id.clone();
            if id == self.env.plugin_id {
                let k = self.kernel.clone();
                thread::spawn(move || {
                    thread::sleep(Duration::from_millis(200));
                    let _ = k.end_plugin_process(&id);
                });
                return Ok(EndTaskResponse {
                    row_key: key,
                    detail: "the task manager ends itself after answering".to_string(),
                    memory_before: mem_before,
                });
            }
            let res = self.kernel.end_plugin_process(&id).map_err(ConnectError::unavailable)?;
            return Ok(EndTaskResponse {
                row_key: key,
                detail: format!("plugin {id} ended (pid {})", res.stopped_pid),
                memory_before: mem_before,
            });
        }
        let Some(g) = snap.groups.iter().find(|g| g.key == key) else {
            return Err(ConnectError::not_found(format!("no owner for {key:?}")));
        };
        let res = self
            .kernel
            .end_owned_group(&g.capability, &g.group.id)
            .map_err(ConnectError::unavailable)?;
        Ok(EndTaskResponse {
            row_key: key,
            detail: res.detail,
            memory_before: mem_before,
        })
    }

    fn release_memory(&self, req: ReleaseMemoryRequest) -> Result<ReleaseMemoryResponse, ConnectError> {
        let before = self.collect_pass(true, false);
        let before_rows = build_rows(&before);
        let all = req.row_keys.is_empty() || req.row_keys.iter().any(|k| k == VANTALOOM_KEY);
        let mut targets: Vec<&TaskRow> = Vec::new();
        if all {
            for r in leaf_rows(&before_rows) {
                if r.actions.contains(&ACTION_RELEASE_MEMORY) {
                    targets.push(r);
                }
            }
        } else {
            for k in &req.row_keys {
                let Some(r) = before_rows.iter().find(|r| &r.key == k) else {
                    return Err(ConnectError::not_found(format!("no row {k:?} in the latest pass")));
                };
                if !r.actions.contains(&ACTION_RELEASE_MEMORY) {
                    return Err(ConnectError::failed_precondition("row has no memory release"));
                }
                targets.push(r);
            }
        }

        let mut results: HashMap<String, MemoryRelease> = HashMap::new();
        let mut go_ids = Vec::new();
        let mut go_row = HashMap::new();
        for r in &targets {
            results.insert(
                r.key.clone(),
                MemoryRelease {
                    row_key: r.key.clone(),
                    label: r.label.clone(),
                    kind: r.kind,
                    before: r.usage.as_ref().and_then(|u| u.memory_bytes.clone()),
                    after: None,
                    go_before: None,
                    go_after: None,
                    error: String::new(),
                },
            );
            if r.kind == ROW_KIND_KERNEL {
                go_ids.push(KERNEL_PLUGIN_ID.to_string());
                go_row.insert(KERNEL_PLUGIN_ID.to_string(), r.key.clone());
            } else if r.kind == ROW_KIND_PLUGIN {
                go_ids.push(r.plugin_id.clone());
                go_row.insert(r.plugin_id.clone(), r.key.clone());
            }
        }

        if !go_ids.is_empty() {
            match self.kernel.release_plugin_memory(go_ids.clone()) {
                Ok(res) => {
                    for pr in res.results {
                        if let Some(rk) = go_row.get(&pr.plugin_id) {
                            if let Some(m) = results.get_mut(rk) {
                                m.go_before = pr.before;
                                m.go_after = pr.after;
                                m.error = pr.error;
                            }
                        }
                    }
                }
                Err(e) => {
                    for id in &go_ids {
                        if let Some(rk) = go_row.get(id) {
                            if let Some(m) = results.get_mut(rk) {
                                m.error = e.clone();
                            }
                        }
                    }
                }
            }
        }

        for r in &targets {
            if r.kind == ROW_KIND_BROWSER {
                if let Some(g) = before.groups.iter().find(|g| g.key == r.key) {
                    if let Err(e) = self.kernel.release_owned_memory(&g.capability, &g.group.id) {
                        if let Some(m) = results.get_mut(&r.key) {
                            m.error = e;
                        }
                    }
                }
            }
        }

        thread::sleep(Duration::from_millis(300));
        let after = self.collect_pass(true, false);
        let after_rows = build_rows(&after);
        let mut out_results = Vec::new();
        let mut tb = Reading::ok(0.0);
        let mut ta = Reading::ok(0.0);
        for r in &targets {
            if let Some(mut m) = results.remove(&r.key) {
                m.after = after_rows
                    .iter()
                    .find(|ar| ar.key == r.key)
                    .and_then(|ar| ar.usage.as_ref().and_then(|u| u.memory_bytes.clone()))
                    .or_else(|| Some(Reading::ok(0.0)));
                add_reading(&mut tb, m.before.as_ref());
                add_reading(&mut ta, m.after.as_ref());
                out_results.push(m);
            }
        }
        Ok(ReleaseMemoryResponse {
            results: out_results,
            total_before: Some(tb),
            total_after: Some(ta),
        })
    }

    fn set_task_priority(&self, req: SetTaskPriorityRequest) -> Result<SetTaskPriorityResponse, ConnectError> {
        if !matches!(req.priority, PRIO_NORMAL | PRIO_BELOW_NORMAL | PRIO_IDLE) {
            return Err(ConnectError::invalid_argument("priority: normal, below normal or idle"));
        }
        let key = req.row_key.trim().to_string();
        if key.is_empty() {
            return Err(ConnectError::invalid_argument("row key required"));
        }
        let snap = self.latest_or_collect(false);
        let rows = build_rows(&snap);
        let Some(row) = rows.iter().find(|r| r.key == key) else {
            return Err(ConnectError::not_found(format!("no row {key:?} in the latest pass")));
        };
        if !row.actions.contains(&ACTION_SET_PRIORITY) {
            return Err(ConnectError::failed_precondition("row keeps its priority"));
        }
        let mut changed = 0u32;
        let mut problems = Vec::new();
        for &pid in &row.pids {
            match set_priority(pid, req.priority) {
                Ok(()) => changed += 1,
                Err(e) => problems.push(e),
            }
        }
        if changed == 0 {
            return Err(ConnectError::failed_precondition(format!(
                "no process changed: {}",
                problems.join("; ")
            )));
        }
        let actual = get_priority(row.root_pid).unwrap_or(PRIO_UNSPECIFIED);
        Ok(SetTaskPriorityResponse {
            row_key: key,
            changed,
            problems,
            actual,
        })
    }

    fn sleep_plugin(&self, req: SleepPluginRequest) -> Result<SleepPluginResponse, ConnectError> {
        let id = req.plugin_id.trim().to_string();
        if id.is_empty() {
            return Err(ConnectError::invalid_argument("plugin id required"));
        }
        if id == self.env.plugin_id {
            return Err(ConnectError::failed_precondition(
                "the task manager holds a lease while it watches: it does not go to sleep",
            ));
        }
        let snap = self.latest_or_collect(false);
        let mem_before = snap
            .result
            .groups
            .get(&format!("plugin:{id}"))
            .and_then(|g| g.usage.memory_bytes.clone())
            .or_else(|| Some(Reading::ok(0.0)));
        let res = self.kernel.sleep_plugin_process(&id).map_err(ConnectError::unavailable)?;
        Ok(SleepPluginResponse {
            plugin: res.plugin,
            memory_before: mem_before,
        })
    }

    fn restart_plugin(&self, req: RestartPluginRequest) -> Result<RestartPluginResponse, ConnectError> {
        let id = req.plugin_id.trim().to_string();
        if id.is_empty() {
            return Err(ConnectError::invalid_argument("plugin id required"));
        }
        if id == self.env.plugin_id {
            let k = self.kernel.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(200));
                let _ = k.restart_plugin_process(&id);
            });
            return Ok(RestartPluginResponse { plugin: None });
        }
        let res = self.kernel.restart_plugin_process(&id).map_err(ConnectError::unavailable)?;
        Ok(RestartPluginResponse { plugin: res.plugin })
    }

    fn sleep_idle_plugins(&self) -> Result<SleepIdlePluginsResponse, ConnectError> {
        let before = self.collect_pass(true, false);
        let res = self.kernel.sleep_idle_plugins().map_err(ConnectError::unavailable)?;
        let mut sum = Reading::ok(0.0);
        for id in &res.plugin_ids {
            let r = before
                .result
                .groups
                .get(&format!("plugin:{id}"))
                .and_then(|g| g.usage.memory_bytes.as_ref());
            add_reading(&mut sum, r);
        }
        Ok(SleepIdlePluginsResponse {
            plugin_ids: res.plugin_ids,
            memory_before: Some(sum),
        })
    }

    fn update_gc_settings(&self, req: UpdateGcSettingsRequest) -> Result<UpdateGcSettingsResponse, ConnectError> {
        let res = self
            .kernel
            .update_plugin_gc_settings(req.settings)
            .map_err(ConnectError::unavailable)?;
        Ok(UpdateGcSettingsResponse {
            settings: res.settings,
            applied: res.applied,
        })
    }

    fn get_insight(&self, req: GetInsightRequest) -> Result<GetInsightResponse, ConnectError> {
        let minutes = match req.window_minutes {
            0 => 15,
            5 | 15 | 60 => req.window_minutes,
            other => {
                return Err(ConnectError::invalid_argument(format!(
                    "window {other} min: 5, 15 or 60"
                )))
            }
        };
        let metric = if req.metric == METRIC_UNSPECIFIED {
            METRIC_CPU
        } else {
            req.metric
        };
        let limit = if req.limit == 0 || req.limit > 100 {
            20
        } else {
            req.limit as usize
        };

        let st = self.state.lock().unwrap();
        let th = st.settings.thresholds(self.sampler.total_memory());
        let threshold = match metric {
            METRIC_MEMORY => th.memory,
            METRIC_GPU => th.gpu,
            _ => th.cpu,
        };
        let since_min = (now_unix_ms() / 1000 - (minutes as i64) * 60) / 60;
        let mut entries = Vec::new();
        for (key, ir) in &st.insight {
            let mut tot = MetricTotals::default();
            let mut observed = 0.0;
            for b in &ir.buckets {
                if b.minute < since_min {
                    continue;
                }
                observed += b.observed;
                match metric {
                    METRIC_MEMORY => tot.merge(&b.memory),
                    METRIC_GPU => tot.merge(&b.gpu),
                    _ => tot.merge(&b.cpu),
                }
            }
            if !tot.seen_peak {
                continue;
            }
            let avg = if tot.seconds > 0.0 {
                tot.weighted / tot.seconds
            } else {
                tot.peak
            };
            entries.push(InsightEntry {
                row_key: key.clone(),
                kind: ir.kind,
                label: ir.label.clone(),
                conversation_id: ir.conversation.clone(),
                plugin_id: ir.plugin.clone(),
                background: ir.background,
                average: avg,
                peak: tot.peak,
                high_seconds: (tot.high + 0.5) as u32,
                observed_seconds: (observed + 0.5) as u32,
                last_seen_unix_ms: ir.last_seen_ms,
            });
        }
        entries.sort_by(|a, b| {
            b.average
                .partial_cmp(&a.average)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.row_key.cmp(&b.row_key))
        });
        entries.truncate(limit);

        Ok(GetInsightResponse {
            node_id: self.env.node_id.clone(),
            window_minutes: minutes,
            metric,
            entries,
            threshold,
        })
    }
}

fn add_reading(sum: &mut Reading, r: Option<&Reading>) {
    if !sum.available {
        return;
    }
    match r {
        Some(rd) if rd.available => sum.value += rd.value,
        Some(rd) => *sum = Reading::missing(rd.reason.clone()),
        None => {}
    }
}

fn gc_view(settings: Option<&GcSettings>, defaults: Option<&GcTuning>, id: &str) -> GcView {
    let mut v = GcView {
        gc_percent: defaults.and_then(|d| d.gc_percent).unwrap_or(100),
        memory_limit_bytes: defaults.and_then(|d| d.memory_limit_bytes).unwrap_or(0),
        gc_percent_overridden: false,
        memory_limit_overridden: false,
    };
    let mut apply = |t: Option<&GcTuning>| {
        if let Some(t) = t {
            if let Some(g) = t.gc_percent {
                v.gc_percent = g;
                v.gc_percent_overridden = true;
            }
            if let Some(m) = t.memory_limit_bytes {
                v.memory_limit_bytes = m;
                v.memory_limit_overridden = true;
            }
        }
    };
    if let Some(s) = settings {
        apply(s.global.as_ref());
        apply(s.overrides.get(id));
    }
    v
}

fn group_row_kind(k: i32) -> i32 {
    match k {
        GROUP_KIND_AGENT => ROW_KIND_AGENT,
        GROUP_KIND_COMMAND => ROW_KIND_COMMAND,
        GROUP_KIND_TERMINAL => ROW_KIND_TERMINAL,
        GROUP_KIND_BROWSER => ROW_KIND_BROWSER,
        GROUP_KIND_MCP_SERVER => ROW_KIND_MCP_SERVER,
        _ => ROW_KIND_SERVICE,
    }
}

fn kind_order(k: i32) -> u8 {
    match k {
        GROUP_KIND_AGENT => 0,
        GROUP_KIND_COMMAND => 1,
        _ => 2,
    }
}

fn actions_for(kind: i32) -> Vec<i32> {
    match kind {
        ROW_KIND_CONVERSATION => vec![ACTION_STOP_SESSION],
        ROW_KIND_AGENT => vec![ACTION_STOP_SESSION, ACTION_SET_PRIORITY],
        ROW_KIND_COMMAND | ROW_KIND_TERMINAL => vec![ACTION_END_TASK, ACTION_SET_PRIORITY],
        ROW_KIND_VANTALOOM | ROW_KIND_KERNEL => vec![ACTION_RELEASE_MEMORY],
        ROW_KIND_PLUGIN => vec![
            ACTION_END_TASK,
            ACTION_RELEASE_MEMORY,
            ACTION_SET_PRIORITY,
            ACTION_SLEEP_PLUGIN,
            ACTION_RESTART_PLUGIN,
            ACTION_TUNE_GC,
        ],
        ROW_KIND_BROWSER => vec![ACTION_RELEASE_MEMORY, ACTION_SET_PRIORITY],
        ROW_KIND_SERVICE | ROW_KIND_MCP_SERVER => vec![ACTION_SET_PRIORITY],
        _ => Vec::new(),
    }
}

fn vantaloom_usage(snap: &Snapshot) -> ResourceUsage {
    let mut seen: HashSet<i32> = snap.result.self_pids.iter().copied().collect();
    let mut pids = snap.result.self_pids.clone();
    for g in &snap.groups {
        if g.tier() == TIER_SERVICE {
            if let Some(gs) = snap.result.groups.get(&g.key) {
                for &p in &gs.pids {
                    if seen.insert(p) {
                        pids.push(p);
                    }
                }
            }
        }
    }
    for pl in &snap.plugins {
        if pl.pid > 0 {
            if let Some(gs) = snap.result.groups.get(&format!("plugin:{}", pl.plugin_id)) {
                for &p in &gs.pids {
                    if seen.insert(p) {
                        pids.push(p);
                    }
                }
            }
        }
    }
    snap.result.aggregate(&pids)
}

fn build_rows(snap: &Snapshot) -> Vec<TaskRow> {
    let mut by_conv: HashMap<String, Vec<&OwnedGroup>> = HashMap::new();
    let mut user_terminals: Vec<&OwnedGroup> = Vec::new();
    let mut services: Vec<&OwnedGroup> = Vec::new();

    for g in &snap.groups {
        let count = snap
            .result
            .groups
            .get(&g.key)
            .map(|gs| gs.usage.process_count)
            .unwrap_or(0);
        if count == 0 {
            continue;
        }
        if g.tier() == TIER_SERVICE {
            services.push(g);
        } else if !g.group.conversation_id.is_empty() {
            by_conv.entry(g.group.conversation_id.clone()).or_default().push(g);
        } else {
            user_terminals.push(g);
        }
    }

    let make_group_row = |g: &OwnedGroup, header: &str| -> TaskRow {
        let kind = group_row_kind(g.group.kind);
        let gs = &snap.result.groups[&g.key];
        TaskRow {
            key: g.key.clone(),
            kind,
            label: g.group.label.clone(),
            group_key: header.to_string(),
            conversation_id: g.group.conversation_id.clone(),
            plugin_id: g.plugin.clone(),
            background: g.group.background,
            root_pid: g.group.root_pid,
            pids: gs.pids.clone(),
            usage: Some(gs.usage.clone()),
            actions: actions_for(kind),
            plugin_state: 0,
        }
    };

    let mut out = Vec::new();
    let mut conv_ids: Vec<String> = by_conv.keys().cloned().collect();
    conv_ids.sort();
    for c in conv_ids {
        let mut gs = by_conv.remove(&c).unwrap();
        gs.sort_by(|a, b| kind_order(a.group.kind).cmp(&kind_order(b.group.kind)).then(a.key.cmp(&b.key)));
        let keys: Vec<String> = gs.iter().map(|g| g.key.clone()).collect();
        let has_agent = gs.iter().any(|g| g.group.kind == GROUP_KIND_AGENT);
        let hdr_key = format!("conversation:{c}");
        out.push(TaskRow {
            key: hdr_key.clone(),
            kind: ROW_KIND_CONVERSATION,
            conversation_id: c,
            usage: Some(snap.result.union(&keys)),
            actions: if has_agent { actions_for(ROW_KIND_CONVERSATION) } else { Vec::new() },
            ..Default::default()
        });
        for g in gs {
            out.push(make_group_row(g, &hdr_key));
        }
    }

    if !user_terminals.is_empty() {
        user_terminals.sort_by(|a, b| kind_order(a.group.kind).cmp(&kind_order(b.group.kind)).then(a.key.cmp(&b.key)));
        let keys: Vec<String> = user_terminals.iter().map(|g| g.key.clone()).collect();
        out.push(TaskRow {
            key: USER_TERMINALS_KEY.to_string(),
            kind: ROW_KIND_USER_TERMINALS,
            usage: Some(snap.result.union(&keys)),
            ..Default::default()
        });
        for g in user_terminals {
            out.push(make_group_row(g, USER_TERMINALS_KEY));
        }
    }

    out.push(TaskRow {
        key: VANTALOOM_KEY.to_string(),
        kind: ROW_KIND_VANTALOOM,
        usage: Some(vantaloom_usage(snap)),
        actions: actions_for(ROW_KIND_VANTALOOM),
        ..Default::default()
    });

    let kernel_label = snap
        .result
        .processes
        .get(&snap.kernel_pid)
        .map(|p| p.name.clone())
        .unwrap_or_default();
    out.push(TaskRow {
        key: KERNEL_KEY.to_string(),
        kind: ROW_KIND_KERNEL,
        label: kernel_label,
        group_key: VANTALOOM_KEY.to_string(),
        root_pid: snap.kernel_pid,
        pids: snap.result.self_pids.clone(),
        usage: Some(snap.result.aggregate(&snap.result.self_pids)),
        actions: actions_for(ROW_KIND_KERNEL),
        ..Default::default()
    });

    let mut plugins = snap.plugins.clone();
    plugins.sort_by(|a, b| a.plugin_id.cmp(&b.plugin_id));
    for p in plugins {
        if p.pid <= 0 {
            continue;
        }
        let rk = format!("plugin:{}", p.plugin_id);
        let (pids, usage) = snap
            .result
            .groups
            .get(&rk)
            .map(|gs| (gs.pids.clone(), Some(gs.usage.clone())))
            .unwrap_or((Vec::new(), None));
        let label = if p.name.is_empty() { p.plugin_id.clone() } else { p.name.clone() };
        out.push(TaskRow {
            key: rk,
            kind: ROW_KIND_PLUGIN,
            label,
            group_key: VANTALOOM_KEY.to_string(),
            plugin_id: p.plugin_id,
            root_pid: p.pid,
            pids,
            usage,
            actions: actions_for(ROW_KIND_PLUGIN),
            plugin_state: p.runtime_state,
            ..Default::default()
        });
    }

    services.sort_by(|a, b| a.key.cmp(&b.key));
    for g in services {
        out.push(make_group_row(g, VANTALOOM_KEY));
    }
    out
}

fn leaf_rows(rows: &[TaskRow]) -> Vec<&TaskRow> {
    rows.iter()
        .filter(|r| !matches!(r.kind, ROW_KIND_CONVERSATION | ROW_KIND_USER_TERMINALS | ROW_KIND_VANTALOOM))
        .collect()
}

fn update_peaks(peaks: &mut HashMap<String, Peak>, snap: &Snapshot) {
    let mut next = HashMap::new();
    let mut by_conv: HashMap<String, Vec<String>> = HashMap::new();
    for g in &snap.groups {
        if let Some(gs) = snap.result.groups.get(&g.key) {
            if gs.usage.process_count == 0 {
                continue;
            }
            let prev = peaks.get(&g.key).cloned().unwrap_or_default();
            next.insert(g.key.clone(), prev.merge_with(&gs.usage));
            if !g.group.conversation_id.is_empty() {
                by_conv.entry(g.group.conversation_id.clone()).or_default().push(g.key.clone());
            }
        }
    }
    for (conv, keys) in by_conv {
        let k = format!("conversation:{conv}");
        let prev = peaks.get(&k).cloned().unwrap_or_default();
        next.insert(k, prev.merge_with(&snap.result.union(&keys)));
    }
    *peaks = next;
}

fn observe_insight(
    store: &mut HashMap<String, InsightRow>,
    at_ms: i64,
    prev_ms: i64,
    rows: &[TaskRow],
    th: Thresholds,
) {
    let dt = if prev_ms > 0 && at_ms > prev_ms {
        ((at_ms - prev_ms) as f64 / 1000.0).min(60.0)
    } else {
        0.0
    };
    let minute = (at_ms / 1000) / 60;
    for r in leaf_rows(rows) {
        let ir = store.entry(r.key.clone()).or_insert_with(|| InsightRow {
            kind: r.kind,
            label: r.label.clone(),
            conversation: r.conversation_id.clone(),
            plugin: r.plugin_id.clone(),
            background: r.background,
            last_seen_ms: at_ms,
            buckets: Vec::new(),
        });
        ir.kind = r.kind;
        ir.label = r.label.clone();
        ir.conversation = r.conversation_id.clone();
        ir.plugin = r.plugin_id.clone();
        ir.background = r.background;
        ir.last_seen_ms = at_ms;
        if ir.buckets.last().map(|b| b.minute) != Some(minute) {
            ir.buckets.push(MinuteBucket {
                minute,
                observed: 0.0,
                cpu: MetricTotals::default(),
                memory: MetricTotals::default(),
                gpu: MetricTotals::default(),
            });
        }
        let b = ir.buckets.last_mut().unwrap();
        b.observed += dt;
        if let Some(ref u) = r.usage {
            b.cpu.add(u.cpu_percent.as_ref(), dt, th.cpu);
            b.memory.add(u.memory_bytes.as_ref(), dt, th.memory);
            b.gpu.add(u.gpu_percent.as_ref(), dt, th.gpu);
        }
    }
    let oldest = minute - INSIGHT_MINUTES + 1;
    store.retain(|_, ir| {
        ir.buckets.retain(|b| b.minute >= oldest);
        !ir.buckets.is_empty()
    });
    if store.len() > INSIGHT_MAX_ROWS {
        let mut keys: Vec<(String, i64)> = store.iter().map(|(k, v)| (k.clone(), v.last_seen_ms)).collect();
        keys.sort_by_key(|(_, ts)| *ts);
        let over = store.len() - INSIGHT_MAX_ROWS;
        for (k, _) in keys.into_iter().take(over) {
            store.remove(&k);
        }
    }
}

fn evaluate_watchdog(
    states: &mut HashMap<(String, i32), AlertState>,
    snap: &Snapshot,
    node_id: &str,
    th: Thresholds,
) -> Vec<WatchdogAlert> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for g in &snap.groups {
        if g.group.conversation_id.is_empty() || g.tier() != TIER_CONVERSATION {
            continue;
        }
        let Some(gs) = snap.result.groups.get(&g.key) else { continue };
        if gs.usage.process_count == 0 {
            continue;
        }
        for (metric, r, limit) in [
            (METRIC_CPU, gs.usage.cpu_percent.as_ref(), th.cpu),
            (METRIC_MEMORY, gs.usage.memory_bytes.as_ref(), th.memory),
            (METRIC_GPU, gs.usage.gpu_percent.as_ref(), th.gpu),
        ] {
            if limit <= 0.0 {
                continue;
            }
            let k = (g.key.clone(), metric);
            seen.insert(k.clone());
            let st = states.entry(k).or_default();
            st.step(snap.at_unix_ms, r, limit, th);
            if st.alerting {
                out.push(WatchdogAlert {
                    conversation_id: g.group.conversation_id.clone(),
                    node_id: node_id.to_string(),
                    group_id: g.key.clone(),
                    kind: g.group.kind,
                    label: g.group.label.clone(),
                    background: g.group.background,
                    metric,
                    value: st.value,
                    threshold: limit,
                    since_unix_ms: st.since_ms,
                });
            }
        }
    }
    states.retain(|k, _| seen.contains(k));
    out.sort_by(|a, b| {
        a.conversation_id
            .cmp(&b.conversation_id)
            .then(a.group_id.cmp(&b.group_id))
            .then(a.metric.cmp(&b.metric))
    });
    out
}

fn alert_signature(list: &[WatchdogAlert]) -> String {
    let mut s = String::new();
    for a in list {
        let v = if a.metric == METRIC_MEMORY {
            a.value / (1024.0 * 1024.0)
        } else {
            a.value
        };
        s.push_str(&format!("{}|{}|{}|{:.0};", a.conversation_id, a.group_id, a.metric, v));
    }
    s
}

fn settings_path(data_dir: &str) -> PathBuf {
    Path::new(data_dir).join("task-manager").join("watchdog.json")
}

fn load_or_migrate_settings(data_dir: &str) -> Settings {
    if data_dir.trim().is_empty() {
        return Settings::default();
    }
    let new_path = settings_path(data_dir);
    let old_dir = Path::new(data_dir).join("resource-watchdog");
    let old_path = old_dir.join("settings.json");
    if old_path.exists() && !new_path.exists() {
        if let Some(p) = new_path.parent() {
            let _ = fs::create_dir_all(p);
        }
        if fs::rename(&old_path, &new_path).is_ok() {
            let _ = fs::remove_dir(&old_dir);
        }
    }
    fs::read_to_string(&new_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Settings>(&s).ok())
        .filter(|s| s.validate().is_ok())
        .unwrap_or_default()
}

fn save_settings(data_dir: &str, s: &Settings) -> Result<(), String> {
    if data_dir.trim().is_empty() {
        return Ok(());
    }
    let path = settings_path(data_dir);
    if let Some(p) = path.parent() {
        fs::create_dir_all(p).map_err(|e| e.to_string())?;
    }
    let raw = serde_json::to_vec_pretty(s).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, raw).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

fn main() {
    let env = Arc::new(PluginEnv::from_process(PLUGIN_ID));
    let app = Arc::new(TaskManagerApp::new((*env).clone()));

    // Acquire and renew kernel lease so task-manager stays resident
    let lease_kernel = app.kernel.clone();
    let lease_id = format!("{}-{}", env.plugin_id, now_unix_ms());
    lease_kernel.post_lease(&lease_id, "acquire", "task manager watchdog");
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(30));
        lease_kernel.post_lease(&lease_id, "renew", "task manager watchdog");
    });

    // Background watchdog sampling loop
    let loop_app = Arc::clone(&app);
    thread::spawn(move || loop {
        let began = std::time::Instant::now();
        let _ = loop_app.collect_pass(false, false);
        let took = began.elapsed();
        let interval_secs = loop_app.state.lock().unwrap().settings.sample_interval_seconds.max(2) as u64;
        let mut wait = Duration::from_secs(interval_secs);
        if took > Duration::from_millis(200) {
            wait = wait.max(took * 20);
        }
        thread::sleep(wait);
    });

    if let Err(e) = serve_loopback(env, move |req| app.handle(req)) {
        eprintln!("[task-manager] fatal: {e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use prost::Message;

    #[test]
    fn watchdog_hysteresis_and_settings() {
        let s = Settings::default();
        assert!(s.validate().is_ok());
        let th = s.thresholds(16 * 1024 * 1024 * 1024);
        assert_eq!(th.cpu, 50.0);
        assert_eq!(th.memory, 4.0 * 1024.0 * 1024.0 * 1024.0);

        let mut st = AlertState::default();
        let high = Reading::ok(80.0);
        let mid = Reading::ok(45.0); // between 42.5 (85%) and 50.0
        let low = Reading::ok(20.0);

        st.step(1000, Some(&high), 50.0, th);
        assert!(!st.alerting);
        st.step(31_000, Some(&high), 50.0, th);
        assert!(st.alerting);
        // Hysteresis keeps alert when reading is in deadband
        st.step(40_000, Some(&mid), 50.0, th);
        assert!(st.alerting);
        // Drops below clear ratio for 15s -> clears
        st.step(41_000, Some(&low), 50.0, th);
        assert!(st.alerting);
        st.step(56_000, Some(&low), 50.0, th);
        assert!(!st.alerting);
    }

    #[test]
    fn snapshot_and_proto_roundtrip() {
        let env = PluginEnv {
            plugin_id: PLUGIN_ID.to_string(),
            node_id: "local".to_string(),
            data_dir: String::new(),
            kernel_url: String::new(),
            internal_token: String::new(),
        };
        let app = TaskManagerApp::new(env);
        let req = RawRequest {
            path: format!("{TASKMGR_PREFIX}GetTaskSnapshot"),
            codec: WireCodec::Proto,
            body: GetTaskSnapshotRequest {
                with_processes: true,
                with_command_lines: true,
                target: None,
            }
            .encode_to_vec(),
        };
        let resp = app.handle(&req);
        assert_eq!(resp.status, 200);
        let dec = GetTaskSnapshotResponse::decode(resp.body.as_slice()).unwrap();
        assert_eq!(dec.node_id, "local");
        assert!(dec.total_memory_bytes > 0);
        assert!(dec.logical_cpus > 0);
        assert!(dec.rows.iter().any(|r| r.key == VANTALOOM_KEY));

        let perf_req = RawRequest {
            path: format!("{TASKMGR_PREFIX}GetSystemPerformance"),
            codec: WireCodec::Json,
            body: b"{}".to_vec(),
        };
        let perf_resp = app.handle(&perf_req);
        assert_eq!(perf_resp.status, 200);
        let v: serde_json::Value = serde_json::from_slice(&perf_resp.body).unwrap();
        assert_eq!(v["nodeId"], "local");
    }
}
