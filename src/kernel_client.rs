use std::time::Duration;

use prost::Message;

use crate::http_server::PluginEnv;
use crate::proto::*;

#[derive(Clone)]
pub struct KernelClient {
    env: PluginEnv,
    agent: ureq::Agent,
}

impl KernelClient {
    pub fn new(env: PluginEnv) -> Self {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(3))
            .timeout_read(Duration::from_secs(15))
            .timeout_write(Duration::from_secs(5))
            .build();
        Self { env, agent }
    }

    pub fn configured(&self) -> bool {
        !self.env.kernel_url.is_empty() && !self.env.internal_token.is_empty()
    }

    fn call_proto<Req: Message, Resp: Message + Default>(
        &self,
        path: &str,
        capability: Option<&str>,
        req: &Req,
        timeout: Duration,
    ) -> Result<Resp, String> {
        if !self.configured() {
            return Err("no kernel".to_string());
        }
        let url = format!("{}{}", self.env.kernel_url, path);
        let mut body = Vec::with_capacity(req.encoded_len());
        let _ = req.encode(&mut body);
        let mut builder = self
            .agent
            .post(&url)
            .timeout(timeout)
            .set("Content-Type", "application/proto")
            .set("X-Vantaloom-Internal-Token", &self.env.internal_token)
            .set("X-Vantaloom-Caller-Plugin", &self.env.plugin_id);
        if let Some(cap) = capability {
            builder = builder.set("X-Vantaloom-Capability", cap);
        }
        let resp = builder.send_bytes(&body).map_err(|e| match e {
            ureq::Error::Status(code, r) => {
                let txt = r.into_string().unwrap_or_default();
                format!("HTTP {code}: {}", txt.trim())
            }
            ureq::Error::Transport(t) => format!("transport error: {t}"),
        })?;
        let mut out = Vec::new();
        resp.into_reader()
            .read_to_end(&mut out)
            .map_err(|e| format!("read response: {e}"))?;
        Resp::decode(out.as_slice()).map_err(|e| format!("decode proto: {e}"))
    }

    pub fn list_plugins(&self) -> Result<Vec<PluginStateSummary>, String> {
        #[derive(Clone, PartialEq, Message)]
        struct Empty {}
        let r: ListPluginsResponse = self.call_proto(
            "/vantaloom.kernel.v1.KernelTransportService/ListPlugins",
            None,
            &Empty {},
            Duration::from_secs(3),
        )?;
        Ok(r.plugins)
    }

    pub fn list_plugin_processes(&self) -> Result<ListPluginProcessesResponse, String> {
        #[derive(Clone, PartialEq, Message)]
        struct Empty {}
        self.call_proto(
            "/vantaloom.kernel.v1.KernelProcessService/ListPluginProcesses",
            None,
            &Empty {},
            Duration::from_secs(3),
        )
    }

    pub fn list_owned_processes(&self, capability: &str) -> Result<ListOwnedProcessesResponse, String> {
        #[derive(Clone, PartialEq, Message)]
        struct Empty {}
        self.call_proto(
            "/vantaloom.resources.v1.ProcessOwnerService/ListOwnedProcesses",
            Some(capability),
            &Empty {},
            Duration::from_secs(3),
        )
    }

    pub fn end_owned_group(&self, capability: &str, group_id: &str) -> Result<DetailResp, String> {
        self.call_proto(
            "/vantaloom.resources.v1.ProcessOwnerService/EndOwnedProcessGroup",
            Some(capability),
            &GroupIdReq { group_id: group_id.to_string() },
            Duration::from_secs(10),
        )
    }

    pub fn release_owned_memory(&self, capability: &str, group_id: &str) -> Result<DetailResp, String> {
        self.call_proto(
            "/vantaloom.resources.v1.ProcessOwnerService/ReleaseOwnedMemory",
            Some(capability),
            &GroupIdReq { group_id: group_id.to_string() },
            Duration::from_secs(10),
        )
    }

    pub fn end_plugin_process(&self, plugin_id: &str) -> Result<PluginActionResp, String> {
        self.call_proto(
            "/vantaloom.kernel.v1.KernelProcessService/EndPluginProcess",
            None,
            &PluginIdReq { plugin_id: plugin_id.to_string() },
            Duration::from_secs(10),
        )
    }

    pub fn sleep_plugin_process(&self, plugin_id: &str) -> Result<PluginActionResp, String> {
        self.call_proto(
            "/vantaloom.kernel.v1.KernelProcessService/SleepPluginProcess",
            None,
            &PluginIdReq { plugin_id: plugin_id.to_string() },
            Duration::from_secs(10),
        )
    }

    pub fn restart_plugin_process(&self, plugin_id: &str) -> Result<PluginActionResp, String> {
        self.call_proto(
            "/vantaloom.kernel.v1.KernelProcessService/RestartPluginProcess",
            None,
            &PluginIdReq { plugin_id: plugin_id.to_string() },
            Duration::from_secs(120),
        )
    }

    pub fn sleep_idle_plugins(&self) -> Result<SleepIdlePluginProcessesResponse, String> {
        #[derive(Clone, PartialEq, Message)]
        struct Empty {}
        self.call_proto(
            "/vantaloom.kernel.v1.KernelProcessService/SleepIdlePluginProcesses",
            None,
            &Empty {},
            Duration::from_secs(10),
        )
    }

    pub fn get_plugin_runtimes(&self) -> Result<GetPluginRuntimesResponse, String> {
        #[derive(Clone, PartialEq, Message)]
        struct Empty {}
        self.call_proto(
            "/vantaloom.kernel.v1.KernelProcessService/GetPluginRuntimes",
            None,
            &Empty {},
            Duration::from_secs(10),
        )
    }

    pub fn release_plugin_memory(&self, plugin_ids: Vec<String>) -> Result<ReleasePluginMemoryResponse, String> {
        self.call_proto(
            "/vantaloom.kernel.v1.KernelProcessService/ReleasePluginMemory",
            None,
            &ReleasePluginMemoryRequest { plugin_ids },
            Duration::from_secs(10),
        )
    }

    pub fn get_plugin_gc_settings(&self) -> Result<GetPluginGcSettingsResponse, String> {
        #[derive(Clone, PartialEq, Message)]
        struct Empty {}
        self.call_proto(
            "/vantaloom.kernel.v1.KernelProcessService/GetPluginGcSettings",
            None,
            &Empty {},
            Duration::from_secs(10),
        )
    }

    pub fn update_plugin_gc_settings(&self, settings: Option<GcSettings>) -> Result<UpdatePluginGcSettingsResponse, String> {
        self.call_proto(
            "/vantaloom.kernel.v1.KernelProcessService/UpdatePluginGcSettings",
            None,
            &UpdatePluginGcSettingsRequest { settings },
            Duration::from_secs(10),
        )
    }

    pub fn post_lease(&self, lease_id: &str, op: &str, reason: &str) {
        if !self.configured() {
            return;
        }
        let url = format!("{}/internal/kernel/lease", self.env.kernel_url);
        let payload = serde_json::json!({
            "pluginId": self.env.plugin_id,
            "leaseId": lease_id,
            "op": op,
            "reason": reason,
            // It only wants to stay, no work is lost when an update stops it.
            "resident": true,
        });
        let _ = self
            .agent
            .post(&url)
            .timeout(Duration::from_secs(2))
            .set("Content-Type", "application/json")
            .set("X-Vantaloom-Internal-Token", &self.env.internal_token)
            .set("X-Vantaloom-Caller-Plugin", &self.env.plugin_id)
            .send_json(payload);
    }

    pub fn publish_topic(&self, topic: &str, payload: &WatchdogAlerts) {
        if !self.configured() {
            return;
        }
        let url = format!("{}/internal/kernel/publish-topic", self.env.kernel_url);
        let body = serde_json::json!({
            "topic": topic,
            "ownerPlugin": self.env.plugin_id,
            "contentType": "application/json",
            "payloadJson": payload,
        });
        let _ = self
            .agent
            .post(&url)
            .timeout(Duration::from_secs(2))
            .set("Content-Type", "application/json")
            .set("X-Vantaloom-Internal-Token", &self.env.internal_token)
            .set("X-Vantaloom-Caller-Plugin", &self.env.plugin_id)
            .send_json(body);
    }
}
