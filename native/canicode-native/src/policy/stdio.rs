use super::*;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, path::PathBuf, process::Stdio as Pipe};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, process::Command};

const LIMIT: usize = 1 << 20;

// Only host-approved executables. A separate process is not a permission sandbox.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovedPlugin {
    pub executable: PathBuf,
    pub sha256: String,
    pub argv: Vec<String>,
    pub contract: SchemaVersion,
    pub methods: Vec<HookMethod>,
}

pub struct Stdio {
    pub approved: ApprovedPlugin,
    pub snapshots: BTreeMap<String, Value>,
}

fn unavailable<T>(_: T) -> HookError { error("POLICY_UNAVAILABLE") }

impl Stdio {
    async fn call<T: DeserializeOwned>(&self, ctx: &HookContext, method: HookMethod, params: impl Serialize) -> Result<T, HookError> {
        let plugin = &self.approved;
        if !plugin.methods.contains(&method) || !plugin.executable.is_absolute() ||
            format!("{:x}", Sha256::digest(fs::read(&plugin.executable).map_err(unavailable)?)) != plugin.sha256 {
            return Err(error("POLICY_UNAVAILABLE"));
        }
        let mut frame = serde_json::to_vec(&RpcRequest { jsonrpc: RpcVersion::V2, id: ctx.hook_call_id.clone(), method, params }).map_err(unavailable)?;
        if frame.len() >= LIMIT { return Err(error("POLICY_LIMIT")); }
        frame.push(b'\n');
        let dir = tempfile::tempdir().map_err(unavailable)?;
        let mut manifest = BTreeMap::new();
        for (i, key) in [&ctx.capability_snapshot_ref, &ctx.permission_snapshot_ref, &ctx.state_snapshot_ref].into_iter().enumerate() {
            let data = self.snapshots.get(key).ok_or_else(|| error("STALE_SNAPSHOT"))?;
            let bytes = serde_json::to_vec(data).map_err(unavailable)?;
            if bytes.len() > LIMIT || key != &format!("{:x}", Sha256::digest(&bytes)) { return Err(error("STALE_SNAPSHOT")); }
            let path = format!("{i}.json");
            fs::write(dir.path().join(&path), bytes).map_err(unavailable)?;
            manifest.insert(key, json!({"path":path,"sha256":key}));
        }
        fs::write(dir.path().join("manifest.json"), serde_json::to_vec(&manifest).map_err(unavailable)?).map_err(unavailable)?;
        for entry in fs::read_dir(dir.path()).map_err(unavailable)? {
            let path = entry.map_err(unavailable)?.path();
            let mut permissions = fs::metadata(&path).map_err(unavailable)?.permissions();
            permissions.set_readonly(true);
            fs::set_permissions(path, permissions).map_err(unavailable)?;
        }
        // One call per process. EOF on stdin ends the generation; require exactly one reply and clean exit.
        let mut child = Command::new(&plugin.executable).args(&plugin.argv).env_clear()
            .env("CANICODE_SNAPSHOT_MANIFEST", "manifest.json").current_dir(dir.path())
            .stdin(Pipe::piped()).stdout(Pipe::piped()).stderr(Pipe::piped()).kill_on_drop(true).spawn().map_err(unavailable)?;
        let mut stdin = child.stdin.take().ok_or_else(|| unavailable(()))?;
        let mut stdout = child.stdout.take().ok_or_else(|| unavailable(()))?.take(LIMIT as u64 + 1);
        let mut stderr = child.stderr.take().ok_or_else(|| unavailable(()))?.take(8193);
        let mut reply = Vec::new();
        let mut diagnostic = Vec::new();
        let (_, _, _, status) = tokio::try_join!(async move { stdin.write_all(&frame).await },
            stdout.read_to_end(&mut reply), stderr.read_to_end(&mut diagnostic), child.wait()).map_err(unavailable)?;
        if !status.success() || diagnostic.len() > 8192 || reply.len() > LIMIT || reply.last() != Some(&b'\n')
            || reply[..reply.len()-1].contains(&b'\n') {
            return Err(error("POLICY_UNAVAILABLE"));
        }
        let response: RpcSuccess<T> = serde_json::from_slice(&reply).map_err(unavailable)?;
        if response.id != ctx.hook_call_id { return Err(error("POLICY_UNAVAILABLE")); }
        Ok(response.result)
    }
}

impl PolicyHook for Stdio {
    fn before_delegate_task<'a>(&'a self, ctx: &'a HookContext, req: &'a DelegateRequest) -> HookFuture<'a, HookDecision<DelegateRequest>> {
        Box::pin(self.call(ctx, HookMethod::BeforeDelegateTask, json!({"ctx":ctx,"req":req})))
    }
    fn on_turn_completed<'a>(&'a self, ctx: &'a HookContext, turn: &'a WorkerResult) -> HookFuture<'a, ()> {
        Box::pin(self.call(ctx, HookMethod::OnTurnCompleted, json!({"ctx":ctx,"turn":turn})))
    }
    fn on_verification_result<'a>(&'a self, ctx: &'a HookContext, verification: &'a VerificationResult) -> HookFuture<'a, Vec<FollowUpAction>> {
        Box::pin(self.call(ctx, HookMethod::OnVerificationResult, json!({"ctx":ctx,"verification":verification})))
    }
    fn before_thread_settle<'a>(&'a self, ctx: &'a HookContext, thread: &'a ThreadSnapshot) -> HookFuture<'a, SettleDecision> {
        Box::pin(self.call(ctx, HookMethod::BeforeThreadSettle, json!({"ctx":ctx,"thread":thread})))
    }
}
