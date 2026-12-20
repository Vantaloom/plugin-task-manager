use std::collections::HashMap;

use prost::Message;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

fn is_zero_i32(v: &i32) -> bool { *v == 0 }
fn is_zero_u32(v: &u32) -> bool { *v == 0 }
fn is_zero_i64(v: &i64) -> bool { *v == 0 }
fn is_zero_u64(v: &u64) -> bool { *v == 0 }
fn is_zero_f64(v: &f64) -> bool { *v == 0.0 }
fn is_false(v: &bool) -> bool { !*v }

mod serde_i64 {
    use super::*;
    pub fn serialize<S: Serializer>(v: &i64, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&v.to_string())
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum V { I(i64), S(String) }
        match Option::<V>::deserialize(d)? {
            None => Ok(0),
            Some(V::I(i)) => Ok(i),
            Some(V::S(s)) => Ok(s.parse().unwrap_or(0)),
        }
    }
}

mod serde_opt_i64 {
    use super::*;
    pub fn serialize<S: Serializer>(v: &Option<i64>, s: S) -> Result<S::Ok, S::Error> {
        match v {
            Some(n) => s.serialize_str(&n.to_string()),
            None => s.serialize_none(),
        }
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum V { I(i64), S(String) }
        match Option::<V>::deserialize(d)? {
            None => Ok(None),
            Some(V::I(i)) => Ok(Some(i)),
            Some(V::S(s)) => Ok(s.parse().ok()),
        }
    }
}

mod serde_u64 {
    use super::*;
    pub fn serialize<S: Serializer>(v: &u64, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&v.to_string())
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum V { U(u64), S(String) }
        match Option::<V>::deserialize(d)? {
            None => Ok(0),
            Some(V::U(u)) => Ok(u),
            Some(V::S(s)) => Ok(s.parse().unwrap_or(0)),
        }
    }
}

macro_rules! proto_enum_serde {
    ($mod_name:ident, $($val:expr => $name:expr),+ $(,)?) => {
        mod $mod_name {
            use super::*;
            pub fn serialize<S: Serializer>(v: &i32, s: S) -> Result<S::Ok, S::Error> {
                match *v {
                    $($val => s.serialize_str($name),)+
                    other => s.serialize_i32(other),
                }
            }
            pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<i32, D::Error> {
                #[derive(Deserialize)]
                #[serde(untagged)]
                enum V { I(i32), S(String) }
                match Option::<V>::deserialize(d)? {
                    None => Ok(0),
                    Some(V::I(i)) => Ok(i),
                    Some(V::S(st)) => match st.as_str() {
                        $($name => Ok($val),)+
                        _ => Ok(st.parse().unwrap_or(0)),
                    },
                }
            }
        }
    };
}

macro_rules! proto_enum_vec_serde {
    ($mod_name:ident, $($val:expr => $name:expr),+ $(,)?) => {
        mod $mod_name {
            use super::*;
            use serde::ser::SerializeSeq;
            pub fn serialize<S: Serializer>(v: &Vec<i32>, s: S) -> Result<S::Ok, S::Error> {
                let mut seq = s.serialize_seq(Some(v.len()))?;
                for &item in v {
                    match item {
                        $($val => seq.serialize_element($name)?,)+
                        other => seq.serialize_element(&other)?,
                    }
                }
                seq.end()
            }
            pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<i32>, D::Error> {
                #[derive(Deserialize)]
                #[serde(untagged)]
                enum V { I(i32), S(String) }
                let items = Option::<Vec<V>>::deserialize(d)?.unwrap_or_default();
                Ok(items.into_iter().map(|it| match it {
                    V::I(i) => i,
                    V::S(st) => match st.as_str() {
                        $($name => $val,)+
                        _ => st.parse().unwrap_or(0),
                    }
                }).collect())
            }
        }
    };
}

// Enum constants
pub const PLUGIN_STATE_ACTIVE: i32 = 4;
pub const PLUGIN_STATE_CIRCUIT_OPEN: i32 = 6;

pub const GROUP_KIND_AGENT: i32 = 1;
pub const GROUP_KIND_COMMAND: i32 = 2;
pub const GROUP_KIND_TERMINAL: i32 = 3;
pub const GROUP_KIND_SERVICE: i32 = 4;
pub const GROUP_KIND_BROWSER: i32 = 5;
pub const GROUP_KIND_MCP_SERVER: i32 = 6;

pub const ROW_KIND_CONVERSATION: i32 = 1;
pub const ROW_KIND_AGENT: i32 = 2;
pub const ROW_KIND_COMMAND: i32 = 3;
pub const ROW_KIND_TERMINAL: i32 = 4;
pub const ROW_KIND_USER_TERMINALS: i32 = 5;
pub const ROW_KIND_VANTALOOM: i32 = 6;
pub const ROW_KIND_KERNEL: i32 = 7;
pub const ROW_KIND_PLUGIN: i32 = 8;
pub const ROW_KIND_SERVICE: i32 = 9;
pub const ROW_KIND_BROWSER: i32 = 10;
pub const ROW_KIND_MCP_SERVER: i32 = 11;

pub const ACTION_END_TASK: i32 = 1;
pub const ACTION_STOP_SESSION: i32 = 2;
pub const ACTION_RELEASE_MEMORY: i32 = 3;
pub const ACTION_SET_PRIORITY: i32 = 4;
pub const ACTION_SLEEP_PLUGIN: i32 = 5;
pub const ACTION_RESTART_PLUGIN: i32 = 6;
pub const ACTION_TUNE_GC: i32 = 7;

pub const PRIO_UNSPECIFIED: i32 = 0;
pub const PRIO_NORMAL: i32 = 1;
pub const PRIO_BELOW_NORMAL: i32 = 2;
pub const PRIO_IDLE: i32 = 3;
pub const PRIO_ABOVE_NORMAL: i32 = 4;
pub const PRIO_HIGH: i32 = 5;
pub const PRIO_REALTIME: i32 = 6;

pub const METRIC_UNSPECIFIED: i32 = 0;
pub const METRIC_CPU: i32 = 1;
pub const METRIC_MEMORY: i32 = 2;
pub const METRIC_GPU: i32 = 3;

pub const MEM_UNIT_MB: i32 = 1;
pub const MEM_UNIT_PERCENT: i32 = 2;

proto_enum_serde!(
    serde_plugin_category,
    0 => "PLUGIN_CATEGORY_UNSPECIFIED",
    1 => "PLUGIN_CATEGORY_CORE",
    2 => "PLUGIN_CATEGORY_BUILTIN",
    3 => "PLUGIN_CATEGORY_MARKET",
);

proto_enum_serde!(
    serde_plugin_state,
    0 => "PLUGIN_RUNTIME_STATE_UNSPECIFIED",
    1 => "PLUGIN_RUNTIME_STATE_DISABLED",
    2 => "PLUGIN_RUNTIME_STATE_SLEEPING",
    3 => "PLUGIN_RUNTIME_STATE_STARTING",
    4 => "PLUGIN_RUNTIME_STATE_ACTIVE",
    5 => "PLUGIN_RUNTIME_STATE_SUPERSEDED",
    6 => "PLUGIN_RUNTIME_STATE_CIRCUIT_OPEN",
);

proto_enum_serde!(
    serde_group_kind,
    0 => "PROCESS_GROUP_KIND_UNSPECIFIED",
    1 => "PROCESS_GROUP_KIND_AGENT",
    2 => "PROCESS_GROUP_KIND_COMMAND",
    3 => "PROCESS_GROUP_KIND_TERMINAL",
    4 => "PROCESS_GROUP_KIND_SERVICE",
    5 => "PROCESS_GROUP_KIND_BROWSER",
    6 => "PROCESS_GROUP_KIND_MCP_SERVER",
);

proto_enum_serde!(
    serde_row_kind,
    0 => "TASK_ROW_KIND_UNSPECIFIED",
    1 => "TASK_ROW_KIND_CONVERSATION",
    2 => "TASK_ROW_KIND_AGENT",
    3 => "TASK_ROW_KIND_COMMAND",
    4 => "TASK_ROW_KIND_TERMINAL",
    5 => "TASK_ROW_KIND_USER_TERMINALS",
    6 => "TASK_ROW_KIND_VANTALOOM",
    7 => "TASK_ROW_KIND_KERNEL",
    8 => "TASK_ROW_KIND_PLUGIN",
    9 => "TASK_ROW_KIND_SERVICE",
    10 => "TASK_ROW_KIND_BROWSER",
    11 => "TASK_ROW_KIND_MCP_SERVER",
);

proto_enum_vec_serde!(
    serde_task_actions,
    0 => "TASK_ACTION_UNSPECIFIED",
    1 => "TASK_ACTION_END_TASK",
    2 => "TASK_ACTION_STOP_SESSION",
    3 => "TASK_ACTION_RELEASE_MEMORY",
    4 => "TASK_ACTION_SET_PRIORITY",
    5 => "TASK_ACTION_SLEEP_PLUGIN",
    6 => "TASK_ACTION_RESTART_PLUGIN",
    7 => "TASK_ACTION_TUNE_GC",
);

proto_enum_serde!(
    serde_priority,
    0 => "PROCESS_PRIORITY_UNSPECIFIED",
    1 => "PROCESS_PRIORITY_NORMAL",
    2 => "PROCESS_PRIORITY_BELOW_NORMAL",
    3 => "PROCESS_PRIORITY_IDLE",
    4 => "PROCESS_PRIORITY_ABOVE_NORMAL",
    5 => "PROCESS_PRIORITY_HIGH",
    6 => "PROCESS_PRIORITY_REALTIME",
);

proto_enum_serde!(
    serde_metric,
    0 => "RESOURCE_METRIC_UNSPECIFIED",
    1 => "RESOURCE_METRIC_CPU",
    2 => "RESOURCE_METRIC_MEMORY",
    3 => "RESOURCE_METRIC_GPU",
);

proto_enum_serde!(
    serde_mem_unit,
    0 => "MEMORY_THRESHOLD_UNIT_UNSPECIFIED",
    1 => "MEMORY_THRESHOLD_UNIT_MEGABYTES",
    2 => "MEMORY_THRESHOLD_UNIT_PERCENT_OF_TOTAL",
);

// --- common ---
#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NodeTarget {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub node_id: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CommandMeta {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub command_id: String,
    #[prost(uint64, tag = "2")]
    #[serde(skip_serializing_if = "is_zero_u64", with = "serde_u64")]
    pub expected_revision: u64,
    #[prost(message, optional, tag = "3")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<NodeTarget>,
}

// --- runtime.v1 ---
#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GoRuntimeStats {
    #[prost(int32, tag = "1")]
    #[serde(skip_serializing_if = "is_zero_i32")]
    pub pid: i32,
    #[prost(int32, tag = "2")]
    #[serde(skip_serializing_if = "is_zero_i32")]
    pub gc_percent: i32,
    #[prost(int64, tag = "3")]
    #[serde(skip_serializing_if = "is_zero_i64", with = "serde_i64")]
    pub memory_limit_bytes: i64,
    #[prost(uint64, tag = "4")]
    #[serde(skip_serializing_if = "is_zero_u64", with = "serde_u64")]
    pub heap_alloc_bytes: u64,
    #[prost(uint64, tag = "5")]
    #[serde(skip_serializing_if = "is_zero_u64", with = "serde_u64")]
    pub heap_inuse_bytes: u64,
    #[prost(uint64, tag = "6")]
    #[serde(skip_serializing_if = "is_zero_u64", with = "serde_u64")]
    pub heap_idle_bytes: u64,
    #[prost(uint64, tag = "7")]
    #[serde(skip_serializing_if = "is_zero_u64", with = "serde_u64")]
    pub heap_released_bytes: u64,
    #[prost(uint64, tag = "8")]
    #[serde(skip_serializing_if = "is_zero_u64", with = "serde_u64")]
    pub sys_bytes: u64,
    #[prost(uint64, tag = "9")]
    #[serde(skip_serializing_if = "is_zero_u64", with = "serde_u64")]
    pub next_gc_bytes: u64,
    #[prost(uint32, tag = "10")]
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub num_gc: u32,
    #[prost(uint64, tag = "11")]
    #[serde(skip_serializing_if = "is_zero_u64", with = "serde_u64")]
    pub last_gc_pause_ns: u64,
    #[prost(int64, tag = "12")]
    #[serde(skip_serializing_if = "is_zero_i64", with = "serde_i64")]
    pub last_gc_unix_ms: i64,
    #[prost(uint32, tag = "13")]
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub goroutines: u32,
}

// --- kernel.v1 ---
#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginStateSummary {
    #[prost(string, tag = "1")]
    pub plugin_id: String,
    #[prost(string, tag = "2")]
    pub version: String,
    #[prost(int32, tag = "3")]
    #[serde(with = "serde_plugin_category")]
    pub category: i32,
    #[prost(bool, tag = "4")]
    pub locked: bool,
    #[prost(bool, tag = "5")]
    pub enabled: bool,
    #[prost(int32, tag = "6")]
    #[serde(with = "serde_plugin_state")]
    pub runtime_state: i32,
    #[prost(string, repeated, tag = "7")]
    pub provides: Vec<String>,
    #[prost(string, tag = "8")]
    pub superseded_by: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListPluginsResponse {
    #[prost(message, repeated, tag = "2")]
    pub plugins: Vec<PluginStateSummary>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginProcess {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub plugin_id: String,
    #[prost(string, tag = "2")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub name: String,
    #[prost(int32, tag = "3")]
    #[serde(skip_serializing_if = "is_zero_i32", with = "serde_plugin_category")]
    pub category: i32,
    #[prost(bool, tag = "4")]
    #[serde(skip_serializing_if = "is_false")]
    pub locked: bool,
    #[prost(bool, tag = "5")]
    #[serde(skip_serializing_if = "is_false")]
    pub enabled: bool,
    #[prost(int32, tag = "6")]
    #[serde(skip_serializing_if = "is_zero_i32", with = "serde_plugin_state")]
    pub runtime_state: i32,
    #[prost(bool, tag = "7")]
    #[serde(skip_serializing_if = "is_false")]
    pub has_backend: bool,
    #[prost(int32, tag = "8")]
    #[serde(skip_serializing_if = "is_zero_i32")]
    pub pid: i32,
    #[prost(int64, tag = "9")]
    #[serde(skip_serializing_if = "is_zero_i64", with = "serde_i64")]
    pub woke_at_unix_ms: i64,
    #[prost(int64, tag = "10")]
    #[serde(skip_serializing_if = "is_zero_i64", with = "serde_i64")]
    pub last_used_at_unix_ms: i64,
    #[prost(int64, tag = "11")]
    #[serde(skip_serializing_if = "is_zero_i64", with = "serde_i64")]
    pub in_flight: i64,
    #[prost(string, repeated, tag = "12")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub lease_reasons: Vec<String>,
    #[prost(uint32, tag = "13")]
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub recent_crashes: u32,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListPluginProcessesResponse {
    #[prost(int32, tag = "1")]
    pub kernel_pid: i32,
    #[prost(int64, tag = "2")]
    #[serde(with = "serde_i64")]
    pub kernel_started_at_unix_ms: i64,
    #[prost(message, repeated, tag = "3")]
    pub plugins: Vec<PluginProcess>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginIdReq {
    #[prost(string, tag = "1")]
    pub plugin_id: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginActionResp {
    #[prost(message, optional, tag = "1")]
    pub plugin: Option<PluginProcess>,
    #[prost(int32, tag = "2")]
    pub stopped_pid: i32,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SleepIdlePluginProcessesResponse {
    #[prost(string, repeated, tag = "1")]
    pub plugin_ids: Vec<String>,
    #[prost(int32, repeated, tag = "2")]
    pub stopped_pids: Vec<i32>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginRuntime {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub plugin_id: String,
    #[prost(message, optional, tag = "2")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stats: Option<GoRuntimeStats>,
    #[prost(string, tag = "3")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub error: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GetPluginRuntimesResponse {
    #[prost(message, repeated, tag = "1")]
    pub runtimes: Vec<PluginRuntime>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginMemoryRelease {
    #[prost(string, tag = "1")]
    pub plugin_id: String,
    #[prost(message, optional, tag = "2")]
    pub before: Option<GoRuntimeStats>,
    #[prost(message, optional, tag = "3")]
    pub after: Option<GoRuntimeStats>,
    #[prost(string, tag = "4")]
    pub error: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReleasePluginMemoryRequest {
    #[prost(string, repeated, tag = "1")]
    pub plugin_ids: Vec<String>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReleasePluginMemoryResponse {
    #[prost(message, repeated, tag = "1")]
    pub results: Vec<PluginMemoryRelease>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GcTuning {
    #[prost(int32, optional, tag = "1")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gc_percent: Option<i32>,
    #[prost(int64, optional, tag = "2")]
    #[serde(skip_serializing_if = "Option::is_none", with = "serde_opt_i64")]
    pub memory_limit_bytes: Option<i64>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GcSettings {
    #[prost(message, optional, tag = "1")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub global: Option<GcTuning>,
    #[prost(map = "string, message", tag = "2")]
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub overrides: HashMap<String, GcTuning>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GetPluginGcSettingsResponse {
    #[prost(message, optional, tag = "1")]
    pub settings: Option<GcSettings>,
    #[prost(message, optional, tag = "2")]
    pub defaults: Option<GcTuning>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdatePluginGcSettingsRequest {
    #[prost(message, optional, tag = "1")]
    pub settings: Option<GcSettings>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdatePluginGcSettingsResponse {
    #[prost(message, optional, tag = "1")]
    pub settings: Option<GcSettings>,
    #[prost(message, repeated, tag = "2")]
    pub applied: Vec<PluginRuntime>,
}

// --- resources.v1 ---
#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OwnedProcessGroup {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub id: String,
    #[prost(string, tag = "2")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub conversation_id: String,
    #[prost(int32, tag = "3")]
    #[serde(skip_serializing_if = "is_zero_i32", with = "serde_group_kind")]
    pub kind: i32,
    #[prost(string, tag = "4")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub label: String,
    #[prost(int32, tag = "5")]
    #[serde(skip_serializing_if = "is_zero_i32")]
    pub root_pid: i32,
    #[prost(int32, repeated, tag = "6")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub member_pids: Vec<i32>,
    #[prost(bool, tag = "7")]
    #[serde(skip_serializing_if = "is_false")]
    pub background: bool,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListOwnedProcessesResponse {
    #[prost(message, repeated, tag = "1")]
    pub groups: Vec<OwnedProcessGroup>,
    #[prost(string, repeated, tag = "2")]
    pub problems: Vec<String>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GroupIdReq {
    #[prost(string, tag = "1")]
    pub group_id: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DetailResp {
    #[prost(string, tag = "1")]
    pub detail: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Reading {
    #[prost(bool, tag = "1")]
    #[serde(skip_serializing_if = "is_false")]
    pub available: bool,
    #[prost(double, tag = "2")]
    #[serde(skip_serializing_if = "is_zero_f64")]
    pub value: f64,
    #[prost(string, tag = "3")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reason: String,
}

impl Reading {
    pub fn ok(value: f64) -> Self {
        Self { available: true, value, reason: String::new() }
    }
    pub fn missing(reason: impl Into<String>) -> Self {
        Self { available: false, value: 0.0, reason: reason.into() }
    }
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ResourceUsage {
    #[prost(message, optional, tag = "1")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_percent: Option<Reading>,
    #[prost(message, optional, tag = "2")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_bytes: Option<Reading>,
    #[prost(message, optional, tag = "3")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gpu_percent: Option<Reading>,
    #[prost(uint32, tag = "4")]
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub process_count: u32,
    #[prost(message, optional, tag = "5")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_bytes_per_second: Option<Reading>,
    #[prost(message, optional, tag = "6")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub network_bytes_per_second: Option<Reading>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GroupUsage {
    #[prost(message, optional, tag = "1")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<OwnedProcessGroup>,
    #[prost(message, optional, tag = "2")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<ResourceUsage>,
    #[prost(message, optional, tag = "3")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peak: Option<ResourceUsage>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GetConversationUsageRequest {
    #[prost(message, optional, tag = "1")]
    pub target: Option<NodeTarget>,
    #[prost(string, tag = "2")]
    pub conversation_id: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GetConversationUsageResponse {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub node_id: String,
    #[prost(string, tag = "2")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub conversation_id: String,
    #[prost(bool, tag = "3")]
    #[serde(skip_serializing_if = "is_false")]
    pub running: bool,
    #[prost(message, optional, tag = "4")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<ResourceUsage>,
    #[prost(message, optional, tag = "5")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peak: Option<ResourceUsage>,
    #[prost(message, repeated, tag = "6")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<GroupUsage>,
    #[prost(message, optional, tag = "7")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vantaloom: Option<ResourceUsage>,
    #[prost(int64, tag = "8")]
    #[serde(skip_serializing_if = "is_zero_i64", with = "serde_i64")]
    pub sampled_at_unix_ms: i64,
    #[prost(string, repeated, tag = "9")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub problems: Vec<String>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WatchdogAlert {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub conversation_id: String,
    #[prost(string, tag = "2")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub node_id: String,
    #[prost(string, tag = "3")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub group_id: String,
    #[prost(int32, tag = "4")]
    #[serde(skip_serializing_if = "is_zero_i32", with = "serde_group_kind")]
    pub kind: i32,
    #[prost(string, tag = "5")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub label: String,
    #[prost(bool, tag = "6")]
    #[serde(skip_serializing_if = "is_false")]
    pub background: bool,
    #[prost(int32, tag = "7")]
    #[serde(skip_serializing_if = "is_zero_i32", with = "serde_metric")]
    pub metric: i32,
    #[prost(double, tag = "8")]
    #[serde(skip_serializing_if = "is_zero_f64")]
    pub value: f64,
    #[prost(double, tag = "9")]
    #[serde(skip_serializing_if = "is_zero_f64")]
    pub threshold: f64,
    #[prost(int64, tag = "10")]
    #[serde(skip_serializing_if = "is_zero_i64", with = "serde_i64")]
    pub since_unix_ms: i64,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WatchdogAlerts {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub node_id: String,
    #[prost(message, repeated, tag = "2")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub alerts: Vec<WatchdogAlert>,
    #[prost(int64, tag = "3")]
    #[serde(skip_serializing_if = "is_zero_i64", with = "serde_i64")]
    pub updated_at_unix_ms: i64,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WatchdogSettingsProto {
    #[prost(double, tag = "1")]
    #[serde(skip_serializing_if = "is_zero_f64")]
    pub cpu_percent: f64,
    #[prost(double, tag = "2")]
    #[serde(skip_serializing_if = "is_zero_f64")]
    pub memory_value: f64,
    #[prost(int32, tag = "3")]
    #[serde(skip_serializing_if = "is_zero_i32", with = "serde_mem_unit")]
    pub memory_unit: i32,
    #[prost(double, tag = "4")]
    #[serde(skip_serializing_if = "is_zero_f64")]
    pub gpu_percent: f64,
    #[prost(uint32, tag = "5")]
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub sustain_seconds: u32,
    #[prost(double, tag = "6")]
    #[serde(skip_serializing_if = "is_zero_f64")]
    pub clear_ratio_percent: f64,
    #[prost(uint32, tag = "7")]
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub clear_seconds: u32,
    #[prost(uint32, tag = "8")]
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub sample_interval_seconds: u32,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GetWatchdogAlertsResponse {
    #[prost(message, optional, tag = "1")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alerts: Option<WatchdogAlerts>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GetWatchdogSettingsResponse {
    #[prost(message, optional, tag = "1")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<WatchdogSettingsProto>,
    #[prost(message, optional, tag = "2")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub defaults: Option<WatchdogSettingsProto>,
    #[prost(uint64, tag = "3")]
    #[serde(skip_serializing_if = "is_zero_u64", with = "serde_u64")]
    pub total_memory_bytes: u64,
    #[prost(string, tag = "4")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub scheduling_priority: String,
    #[prost(string, tag = "5")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub scheduling_priority_note: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateWatchdogSettingsRequest {
    #[prost(message, optional, tag = "1")]
    pub meta: Option<CommandMeta>,
    #[prost(message, optional, tag = "2")]
    pub settings: Option<WatchdogSettingsProto>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateWatchdogSettingsResponse {
    #[prost(message, optional, tag = "1")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<WatchdogSettingsProto>,
}

// --- TaskManagerService ---
#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskRow {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub key: String,
    #[prost(int32, tag = "2")]
    #[serde(skip_serializing_if = "is_zero_i32", with = "serde_row_kind")]
    pub kind: i32,
    #[prost(string, tag = "3")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub label: String,
    #[prost(string, tag = "4")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub group_key: String,
    #[prost(string, tag = "5")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub conversation_id: String,
    #[prost(string, tag = "6")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub plugin_id: String,
    #[prost(bool, tag = "7")]
    #[serde(skip_serializing_if = "is_false")]
    pub background: bool,
    #[prost(int32, tag = "8")]
    #[serde(skip_serializing_if = "is_zero_i32")]
    pub root_pid: i32,
    #[prost(int32, repeated, tag = "9")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub pids: Vec<i32>,
    #[prost(message, optional, tag = "10")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<ResourceUsage>,
    #[prost(int32, repeated, tag = "11")]
    #[serde(skip_serializing_if = "Vec::is_empty", with = "serde_task_actions")]
    pub actions: Vec<i32>,
    #[prost(int32, tag = "12")]
    #[serde(skip_serializing_if = "is_zero_i32", with = "serde_plugin_state")]
    pub plugin_state: i32,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProcessInfo {
    #[prost(int32, tag = "1")]
    #[serde(skip_serializing_if = "is_zero_i32")]
    pub pid: i32,
    #[prost(int32, tag = "2")]
    #[serde(skip_serializing_if = "is_zero_i32")]
    pub parent_pid: i32,
    #[prost(string, tag = "3")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub name: String,
    #[prost(string, tag = "4")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub command_line: String,
    #[prost(string, tag = "5")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub command_line_problem: String,
    #[prost(int64, tag = "6")]
    #[serde(skip_serializing_if = "is_zero_i64", with = "serde_i64")]
    pub started_at_unix_ms: i64,
    #[prost(string, tag = "7")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub row_key: String,
    #[prost(message, optional, tag = "8")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<ResourceUsage>,
    #[prost(int32, tag = "9")]
    #[serde(skip_serializing_if = "is_zero_i32", with = "serde_priority")]
    pub priority: i32,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GetTaskSnapshotRequest {
    #[prost(bool, tag = "1")]
    pub with_processes: bool,
    #[prost(bool, tag = "2")]
    pub with_command_lines: bool,
    #[prost(message, optional, tag = "3")]
    pub target: Option<NodeTarget>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GetTaskSnapshotResponse {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub node_id: String,
    #[prost(int64, tag = "2")]
    #[serde(skip_serializing_if = "is_zero_i64", with = "serde_i64")]
    pub sampled_at_unix_ms: i64,
    #[prost(message, repeated, tag = "3")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub rows: Vec<TaskRow>,
    #[prost(message, repeated, tag = "4")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub processes: Vec<ProcessInfo>,
    #[prost(string, repeated, tag = "5")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub problems: Vec<String>,
    #[prost(uint64, tag = "6")]
    #[serde(skip_serializing_if = "is_zero_u64", with = "serde_u64")]
    pub total_memory_bytes: u64,
    #[prost(uint32, tag = "7")]
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub logical_cpus: u32,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SystemSample {
    #[prost(int64, tag = "1")]
    #[serde(skip_serializing_if = "is_zero_i64", with = "serde_i64")]
    pub at_unix_ms: i64,
    #[prost(message, optional, tag = "2")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_percent: Option<Reading>,
    #[prost(message, optional, tag = "3")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_used_bytes: Option<Reading>,
    #[prost(message, optional, tag = "4")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gpu_percent: Option<Reading>,
    #[prost(message, optional, tag = "5")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_read_bytes_per_second: Option<Reading>,
    #[prost(message, optional, tag = "6")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_write_bytes_per_second: Option<Reading>,
    #[prost(message, optional, tag = "7")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub network_receive_bytes_per_second: Option<Reading>,
    #[prost(message, optional, tag = "8")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub network_send_bytes_per_second: Option<Reading>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GetSystemPerformanceResponse {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub node_id: String,
    #[prost(message, repeated, tag = "2")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub samples: Vec<SystemSample>,
    #[prost(uint64, tag = "3")]
    #[serde(skip_serializing_if = "is_zero_u64", with = "serde_u64")]
    pub total_memory_bytes: u64,
    #[prost(uint32, tag = "4")]
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub logical_cpus: u32,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GcView {
    #[prost(int32, tag = "1")]
    #[serde(skip_serializing_if = "is_zero_i32")]
    pub gc_percent: i32,
    #[prost(int64, tag = "2")]
    #[serde(skip_serializing_if = "is_zero_i64", with = "serde_i64")]
    pub memory_limit_bytes: i64,
    #[prost(bool, tag = "3")]
    #[serde(skip_serializing_if = "is_false")]
    pub gc_percent_overridden: bool,
    #[prost(bool, tag = "4")]
    #[serde(skip_serializing_if = "is_false")]
    pub memory_limit_overridden: bool,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskPlugin {
    #[prost(message, optional, tag = "1")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process: Option<PluginProcess>,
    #[prost(message, optional, tag = "2")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<ResourceUsage>,
    #[prost(message, optional, tag = "3")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<GoRuntimeStats>,
    #[prost(string, tag = "4")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub runtime_error: String,
    #[prost(message, optional, tag = "5")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gc: Option<GcView>,
    #[prost(string, tag = "6")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub row_key: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListTaskPluginsResponse {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub node_id: String,
    #[prost(message, repeated, tag = "2")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub plugins: Vec<TaskPlugin>,
    #[prost(message, optional, tag = "3")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kernel_gc: Option<GcView>,
    #[prost(message, optional, tag = "4")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kernel_runtime: Option<GoRuntimeStats>,
    #[prost(message, optional, tag = "5")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gc_settings: Option<GcSettings>,
    #[prost(message, optional, tag = "6")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gc_defaults: Option<GcTuning>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EndTaskRequest {
    #[prost(message, optional, tag = "1")]
    pub meta: Option<CommandMeta>,
    #[prost(string, tag = "2")]
    pub row_key: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EndTaskResponse {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub row_key: String,
    #[prost(string, tag = "2")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub detail: String,
    #[prost(message, optional, tag = "3")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_before: Option<Reading>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MemoryRelease {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub row_key: String,
    #[prost(string, tag = "2")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub label: String,
    #[prost(int32, tag = "3")]
    #[serde(skip_serializing_if = "is_zero_i32", with = "serde_row_kind")]
    pub kind: i32,
    #[prost(message, optional, tag = "4")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<Reading>,
    #[prost(message, optional, tag = "5")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<Reading>,
    #[prost(message, optional, tag = "6")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub go_before: Option<GoRuntimeStats>,
    #[prost(message, optional, tag = "7")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub go_after: Option<GoRuntimeStats>,
    #[prost(string, tag = "8")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub error: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReleaseMemoryRequest {
    #[prost(message, optional, tag = "1")]
    pub meta: Option<CommandMeta>,
    #[prost(string, repeated, tag = "2")]
    pub row_keys: Vec<String>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReleaseMemoryResponse {
    #[prost(message, repeated, tag = "1")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub results: Vec<MemoryRelease>,
    #[prost(message, optional, tag = "2")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_before: Option<Reading>,
    #[prost(message, optional, tag = "3")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_after: Option<Reading>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SetTaskPriorityRequest {
    #[prost(message, optional, tag = "1")]
    pub meta: Option<CommandMeta>,
    #[prost(string, tag = "2")]
    pub row_key: String,
    #[prost(int32, tag = "3")]
    #[serde(with = "serde_priority")]
    pub priority: i32,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SetTaskPriorityResponse {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub row_key: String,
    #[prost(uint32, tag = "2")]
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub changed: u32,
    #[prost(string, repeated, tag = "3")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub problems: Vec<String>,
    #[prost(int32, tag = "4")]
    #[serde(skip_serializing_if = "is_zero_i32", with = "serde_priority")]
    pub actual: i32,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SleepPluginRequest {
    #[prost(message, optional, tag = "1")]
    pub meta: Option<CommandMeta>,
    #[prost(string, tag = "2")]
    pub plugin_id: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SleepPluginResponse {
    #[prost(message, optional, tag = "1")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin: Option<PluginProcess>,
    #[prost(message, optional, tag = "2")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_before: Option<Reading>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RestartPluginRequest {
    #[prost(message, optional, tag = "1")]
    pub meta: Option<CommandMeta>,
    #[prost(string, tag = "2")]
    pub plugin_id: String,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RestartPluginResponse {
    #[prost(message, optional, tag = "1")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin: Option<PluginProcess>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SleepIdlePluginsResponse {
    #[prost(string, repeated, tag = "1")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub plugin_ids: Vec<String>,
    #[prost(message, optional, tag = "2")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_before: Option<Reading>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateGcSettingsRequest {
    #[prost(message, optional, tag = "1")]
    pub meta: Option<CommandMeta>,
    #[prost(message, optional, tag = "2")]
    pub settings: Option<GcSettings>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateGcSettingsResponse {
    #[prost(message, optional, tag = "1")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<GcSettings>,
    #[prost(message, repeated, tag = "2")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub applied: Vec<PluginRuntime>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GetInsightRequest {
    #[prost(uint32, tag = "1")]
    pub window_minutes: u32,
    #[prost(int32, tag = "2")]
    #[serde(with = "serde_metric")]
    pub metric: i32,
    #[prost(uint32, tag = "3")]
    pub limit: u32,
    #[prost(message, optional, tag = "4")]
    pub target: Option<NodeTarget>,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InsightEntry {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub row_key: String,
    #[prost(int32, tag = "2")]
    #[serde(skip_serializing_if = "is_zero_i32", with = "serde_row_kind")]
    pub kind: i32,
    #[prost(string, tag = "3")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub label: String,
    #[prost(string, tag = "4")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub conversation_id: String,
    #[prost(string, tag = "5")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub plugin_id: String,
    #[prost(bool, tag = "6")]
    #[serde(skip_serializing_if = "is_false")]
    pub background: bool,
    #[prost(double, tag = "7")]
    #[serde(skip_serializing_if = "is_zero_f64")]
    pub average: f64,
    #[prost(double, tag = "8")]
    #[serde(skip_serializing_if = "is_zero_f64")]
    pub peak: f64,
    #[prost(uint32, tag = "9")]
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub high_seconds: u32,
    #[prost(uint32, tag = "10")]
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub observed_seconds: u32,
    #[prost(int64, tag = "11")]
    #[serde(skip_serializing_if = "is_zero_i64", with = "serde_i64")]
    pub last_seen_unix_ms: i64,
}

#[derive(Clone, PartialEq, Message, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GetInsightResponse {
    #[prost(string, tag = "1")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub node_id: String,
    #[prost(uint32, tag = "2")]
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub window_minutes: u32,
    #[prost(int32, tag = "3")]
    #[serde(skip_serializing_if = "is_zero_i32", with = "serde_metric")]
    pub metric: i32,
    #[prost(message, repeated, tag = "4")]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub entries: Vec<InsightEntry>,
    #[prost(double, tag = "5")]
    #[serde(skip_serializing_if = "is_zero_f64")]
    pub threshold: f64,
}
