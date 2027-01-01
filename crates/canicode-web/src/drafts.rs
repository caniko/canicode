use std::collections::BTreeSet;

use canicode_protocol::composer_draft::{
    COMPOSER_DRAFT_SYNC_BATCH_LIMIT, ComposerDraftsStreamEvent, SyncedComposerDraftAttachment,
    SyncedComposerDraftDeleteReason, SyncedComposerDraftKey as Key, SyncedComposerDraftKind as Kind,
    SyncedComposerDraftPayload as Payload, SyncedComposerDraftRecord as Record,
    SyncedExistingThreadDraftTarget, SyncedNewThreadDraftTarget,
};
use canicode_protocol::environment::ThreadEnvMode;
use canicode_protocol::primitives::{EnvironmentId, IsoDateTime, OptionalNullable, ProjectId, ThreadId, TrimmedNonEmptyString};
use serde_json::{Value, json};
use t3_client::draft_sync::{
    ComposerDraftSyncEngine, EnvironmentComposerDraftsState, LocalDraftEdit, LocalDraftTombstone,
    apply_stream_event,
};

use crate::{indexeddb_cache::IndexedDbCacheStore, rpc::{self, Receiver}};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    Project(String),
    Thread(String),
}

impl Target {
    fn key(&self, env: &EnvironmentId) -> Result<Key, &'static str> {
        match self {
            Self::Project(p) => Key::new_thread(&format!("web-project-{p}")),
            Self::Thread(id) => Key::existing_thread(env, &ThreadId::new(id)?),
        }
    }

    fn empty(&self, env: &EnvironmentId) -> Result<Payload, &'static str> {
        let mut payload = Payload {
            kind: Kind::Thread,
            thread_target: None,
            new_target: None,
            prompt: String::new(),
            attachments: vec![],
            context: None,
            model_selection: OptionalNullable::Absent,
            model_selection_explicit: None,
            runtime_mode: OptionalNullable::Absent,
            interaction_mode: OptionalNullable::Absent,
            fresh_context: None,
            extra: Default::default(),
        };
        match self {
            Self::Thread(id) => payload.thread_target = Some(SyncedExistingThreadDraftTarget {
                environment_id: env.clone(),
                thread_id: ThreadId::new(id)?,
            }),
            Self::Project(project) => {
                payload.kind = Kind::New;
                payload.new_target = Some(SyncedNewThreadDraftTarget {
                    draft_id: TrimmedNonEmptyString::new(format!("web-project-{project}"))?,
                    environment_id: env.clone(),
                    project_id: ProjectId::new(project)?,
                    thread_id: ThreadId::new(rpc::id())?,
                    created_at: IsoDateTime::new(String::from(js_sys::Date::new_0().to_iso_string()))?,
                    env_mode: ThreadEnvMode::Local,
                    branch: None,
                    worktree_path: None,
                    start_from_origin: false,
                    logical_project_key: None,
                    repository_key: None,
                    environment_selection: None,
                    load_balanced_environment_id: OptionalNullable::Absent,
                    workspace_explicit: None,
                    checkout_pull_request: None,
                    pull_request_reference: None,
                    worktree_repositories: None,
                    extra: Default::default(),
                });
            }
        }
        Ok(payload)
    }
}

pub enum Input {
    Select(Target),
    Edit(Target, String, Vec<Value>),
    Sent(Target),
    Remote(Value),
    Ack(u64, Result<Value, String>),
}

pub enum Output {
    Restore(Target, String, Vec<Value>),
    Saved(Target),
    Sync(u64, Value),
    Error(String),
}

fn now() -> u64 { js_sys::Date::now() as u64 }

fn client_origin() -> String {
    const KEY: &str = "canicode_web_draft_origin_v1";
    if let Ok(Some(storage)) = crate::app::window().local_storage() {
        if let Ok(Some(origin)) = storage.get_item(KEY) && !origin.trim().is_empty() {
            return origin;
        }
        let origin = rpc::id();
        let _ = storage.set_item(KEY, &origin);
        return origin;
    }
    rpc::id()
}

struct Actor {
    engine: ComposerDraftSyncEngine,
    env: EnvironmentId,
    operable: BTreeSet<EnvironmentId>,
    live: EnvironmentComposerDraftsState,
    active: Option<(Target, Key)>,
    sent: Vec<Record>,
    serial: u64,
    restore: bool,
    dirty: bool,
}

impl Actor {
    fn apply(&mut self, input: Input) -> Result<(), String> {
        let updates = match input {
            Input::Select(target) => {
                let key = target.key(&self.env)?;
                self.active = Some((target, key));
                self.restore = true;
                return Ok(());
            }
            Input::Edit(target, prompt, files) => {
                let key = target.key(&self.env)?;
                let mut payload = match self.engine.get_record(&self.env, &key).and_then(|r| r.payload.as_ref()) {
                    Some(p) => p.clone(),
                    None => target.empty(&self.env)?,
                };
                payload.prompt = prompt;
                payload.attachments = files.into_iter().map(|file| {
                    let f: SyncedComposerDraftAttachment = serde_json::from_value(file).map_err(|e| e.to_string())?;
                    if f.environment_id != self.env { return Err("Attachment belongs to another environment".to_owned()) }
                    Ok(f)
                }).collect::<Result<_, String>>()?;
                let thread_id = match target {
                    Target::Thread(id) => ThreadId::new(id)?,
                    Target::Project(_) => payload.new_target.as_ref().ok_or("Missing draft project")?.thread_id.clone(),
                };
                self.engine.record_local_edit(LocalDraftEdit {
                    draft_key: key, kind: payload.kind, environment_id: self.env.clone(),
                    thread_id, payload, now_ms: now(),
                });
                self.dirty = true;
                return Ok(());
            }
            Input::Sent(target) => {
                let key = target.key(&self.env)?;
                if let Some(record) = self.engine.get_record(&self.env, &key) {
                    // Queue the tombstone behind any in-flight edit. The engine
                    // otherwise returns an immediate send and clears its dirty bit.
                    self.engine.record_local_tombstone(LocalDraftTombstone {
                        draft_key: key, kind: record.kind, environment_id: self.env.clone(),
                        thread_id: record.thread_id.clone(), reason: SyncedComposerDraftDeleteReason::Executed,
                        promoted_to: None, now_ms: now(),
                    }, &BTreeSet::new());
                    self.dirty = true;
                }
                return Ok(());
            }
            Input::Remote(value) => {
                let mut event: ComposerDraftsStreamEvent = serde_json::from_value(value).map_err(|e| e.to_string())?;
                let (ComposerDraftsStreamEvent::Snapshot{records} | ComposerDraftsStreamEvent::Delta{records}) = &mut event;
                records.retain(|r| r.is_scoped_to_environment(&self.env));
                self.live = apply_stream_event(&self.live, event);
                self.engine.apply_environment_state(&self.env, &self.live.records, &self.operable, now())
            }
            Input::Ack(serial, reply) => {
                if self.sent.is_empty() || self.serial != serial { return Err("Unexpected draft acknowledgement".into()) }
                let sent = std::mem::take(&mut self.sent);
                let records: Vec<Record> = match reply.and_then(|mut v| serde_json::from_value(v["records"].take()).map_err(|e| e.to_string())) {
                    Ok(records) => records,
                    Err(error) => {
                        self.engine.requeue_outbound(&self.env, &sent);
                        return Err(error);
                    }
                };
                self.engine.acknowledge_sync_result(&self.env, &sent, &records, now())
            }
        };
        self.dirty = true;
        if let Some(records)=updates.outbound_by_env.get(&self.env){
            self.engine.requeue_outbound(&self.env,records);
        }
        if let Some((_, key)) = &self.active {
            self.restore |= updates.remote_updates.iter().any(|r| &r.draft_key == key);
        }
        Ok(())
    }

    fn restore(&self) -> Result<Option<Output>, String> {
        let Some((target, key)) = &self.active else { return Ok(None) };
        let payload = self.engine.get_record(&self.env, key).and_then(|r| r.payload.as_ref());
        let (prompt, files) = match payload {
            None => (String::new(), Vec::new()),
            Some(p) => (p.prompt.clone(), p.attachments.iter().map(serde_json::to_value)
                .collect::<Result<_, _>>().map_err(|e| e.to_string())?),
        };
        Ok(Some(Output::Restore(target.clone(), prompt, files)))
    }

    fn sync(&mut self) -> Option<Output> {
        if !self.sent.is_empty() || !self.live.initialized { return None }
        let mut batch = self.engine.take_pending_outbound(&self.operable).remove(&self.env)?;
        if batch.len() > COMPOSER_DRAFT_SYNC_BATCH_LIMIT {
            self.engine.requeue_outbound(&self.env, &batch[COMPOSER_DRAFT_SYNC_BATCH_LIMIT..]);
            batch.truncate(COMPOSER_DRAFT_SYNC_BATCH_LIMIT);
        }
        self.serial += 1;
        self.sent = batch;
        Some(Output::Sync(self.serial, json!({"records":self.sent})))
    }
}

pub async fn run(env: EnvironmentId, operable: bool, mut input: Receiver<Input>, mut emit: impl FnMut(Output)) {
    let store = IndexedDbCacheStore::default();
    let mut engine = match ComposerDraftSyncEngine::new(client_origin()) {
        Ok(engine) => engine,
        Err(error) => return emit(Output::Error(error.into())),
    };
    if let Err(error) = engine.hydrate_from_cache(&env, &store, now()).await {
        emit(Output::Error(error.to_string()));
    }
    let mut actor = Actor {
        engine, operable: operable.then(|| env.clone()).into_iter().collect(), env,
        live: Default::default(), active: None, sent: vec![], serial: 0, restore: false, dirty: false,
    };
    while let Some(first) = input.recv().await {
        let mut next = Some(first);
        let mut sync = true;
        // Drain edits that arrived during storage I/O before restoring the selected target.
        loop {
            while let Some(event) = next.take().or_else(|| input.try_recv()) {
                if let Err(error) = actor.apply(event) {
                    sync = false;
                    emit(Output::Error(error));
                }
            }
            if actor.dirty {
                match actor.engine.persist_to_cache(&actor.env, &store, now()).await {
                    Ok(()) => actor.dirty = false,
                    Err(error) => emit(Output::Error(error.to_string())),
                }
            }
            next = input.try_recv();
            if next.is_none() { break }
        }
        if std::mem::take(&mut actor.restore) {
            match actor.restore() {
                Ok(Some(output)) => emit(output),
                Ok(None) => (),
                Err(error) => emit(Output::Error(error)),
            }
        }
        if !actor.dirty && let Some((target, _)) = &actor.active { emit(Output::Saved(target.clone())) }
        if sync && let Some(output) = actor.sync() { emit(output) }
    }
}
