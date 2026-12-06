use crate::{
    process_monitor::{self, ProcessMonitorActor},
    pty::PtySupervisor,
    sqlite_maint::SqliteMaintActor,
    wg_edge::WgEdgeActor,
    workspace::WorkspaceActor,
};
use anyhow::Result;
use piying::{
    Actor,
    actor::{ActorId, ActorRef, Spawn, WeakActorRef},
    error::{ActorStopReason, PanicError},
    mailbox,
    message::{Context, Message},
};
use std::{
    collections::{HashMap, VecDeque},
    convert::Infallible,
    ops::ControlFlow,
    time::Duration,
};
use tokio::time::Instant;

#[derive(Clone, Copy, Debug)]
pub struct RestartPolicy {
    pub max_restarts: usize,
    pub window: Duration,
}

impl Default for RestartPolicy {
    fn default() -> Self {
        Self {
            max_restarts: 3,
            window: Duration::from_secs(10),
        }
    }
}

#[derive(Clone, Debug)]
pub struct NativeActors {
    pub pty: ActorRef<PtySupervisor>,
    pub wg_edge: ActorRef<WgEdgeActor>,
    pub process_monitor: Option<ActorRef<ProcessMonitorActor>>,
    pub workspace: ActorRef<WorkspaceActor>,
    pub sqlite: ActorRef<SqliteMaintActor>,
}

impl NativeActors {
    pub fn names(&self) -> Vec<&'static str> {
        let mut names = vec![
            "PtySupervisor",
            "WgEdgeActor",
            "WorkspaceActor",
            "SqliteMaintActor",
        ];
        if self.process_monitor.is_some() {
            names.push("ProcessMonitorActor");
        }
        names
    }

    fn kind(&self, id: ActorId) -> Option<Child> {
        if id == self.pty.id() {
            Some(Child::Pty)
        } else if id == self.wg_edge.id() {
            Some(Child::Edge)
        } else if self
            .process_monitor
            .as_ref()
            .is_some_and(|actor| actor.id() == id)
        {
            Some(Child::Process)
        } else if id == self.workspace.id() {
            Some(Child::Workspace)
        } else if id == self.sqlite.id() {
            Some(Child::Sqlite)
        } else {
            None
        }
    }

    fn kill_auxiliary(&self) {
        self.wg_edge.kill();
        if let Some(actor) = &self.process_monitor {
            actor.kill();
        }
        self.workspace.kill();
        self.sqlite.kill();
    }

    async fn wait(&self) {
        tokio::join!(
            self.pty.wait_for_shutdown(),
            self.wg_edge.wait_for_shutdown(),
            async {
                if let Some(actor) = &self.process_monitor {
                    actor.wait_for_shutdown().await;
                }
            },
            self.workspace.wait_for_shutdown(),
            self.sqlite.wait_for_shutdown()
        );
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
enum Child {
    Pty,
    Edge,
    Process,
    Workspace,
    Sqlite,
}

pub struct RootSupervisor {
    policy: RestartPolicy,
    actors: NativeActors,
    restarts: HashMap<Child, VecDeque<Instant>>,
}

impl RootSupervisor {
    pub fn start(policy: RestartPolicy) -> ActorRef<Self> {
        Self::spawn_with_mailbox(policy, mailbox::bounded(32))
    }
}

async fn child<A: Actor<Args = A> + Default>(root: &ActorRef<RootSupervisor>) -> ActorRef<A> {
    A::spawn_link_with_mailbox(root, A::default(), mailbox::bounded(32)).await
}

impl Actor for RootSupervisor {
    type Args = RestartPolicy;
    type Error = Infallible;

    async fn on_start(policy: Self::Args, root: ActorRef<Self>) -> Result<Self, Self::Error> {
        let actors = NativeActors {
            pty: child(&root).await,
            wg_edge: child(&root).await,
            process_monitor: if process_monitor::disabled() {
                None
            } else {
                Some(child(&root).await)
            },
            workspace: child(&root).await,
            sqlite: child(&root).await,
        };
        Ok(Self {
            policy,
            actors,
            restarts: HashMap::new(),
        })
    }

    async fn on_panic(
        &mut self,
        _: WeakActorRef<Self>,
        err: PanicError,
    ) -> Result<ControlFlow<ActorStopReason>, Self::Error> {
        Ok(ControlFlow::Break(ActorStopReason::Panicked(err)))
    }

    async fn on_link_died(
        &mut self,
        root: WeakActorRef<Self>,
        id: ActorId,
        reason: ActorStopReason,
    ) -> Result<ControlFlow<ActorStopReason>, Self::Error> {
        if matches!(reason, ActorStopReason::Normal) {
            return Ok(ControlFlow::Continue(()));
        }
        let Some(kind) = self.actors.kind(id) else {
            return Ok(ControlFlow::Continue(()));
        };
        let now = Instant::now();
        let times = self.restarts.entry(kind).or_default();
        while times
            .front()
            .is_some_and(|at| now.duration_since(*at) >= self.policy.window)
        {
            times.pop_front();
        }
        if times.len() >= self.policy.max_restarts {
            return Ok(ControlFlow::Break(ActorStopReason::LinkDied {
                id,
                reason: Box::new(reason),
            }));
        }
        times.push_back(now);
        let Some(root) = root.upgrade() else {
            return Ok(ControlFlow::Break(ActorStopReason::Normal));
        };
        match kind {
            Child::Pty => self.actors.pty = child(&root).await,
            Child::Edge => self.actors.wg_edge = child(&root).await,
            Child::Process => self.actors.process_monitor = Some(child(&root).await),
            Child::Workspace => self.actors.workspace = child(&root).await,
            Child::Sqlite => self.actors.sqlite = child(&root).await,
        }
        Ok(ControlFlow::Continue(()))
    }

    async fn on_stop(
        &mut self,
        _: WeakActorRef<Self>,
        _: ActorStopReason,
    ) -> Result<(), Self::Error> {
        self.actors.kill_auxiliary();
        let _ = self.actors.pty.stop_gracefully().await;
        self.actors.wait().await;
        Ok(())
    }
}

impl Drop for RootSupervisor {
    fn drop(&mut self) {
        self.actors.pty.kill();
        self.actors.kill_auxiliary();
    }
}

pub struct GetActors;

impl Message<GetActors> for RootSupervisor {
    type Reply = Result<NativeActors>;
    async fn handle(&mut self, _: GetActors, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        Ok(self.actors.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn restarts_only_failed_child_then_escalates_at_budget() {
        tokio::time::timeout(Duration::from_secs(5), async {
            let root = RootSupervisor::start(RestartPolicy {
                max_restarts: 1,
                window: Duration::from_secs(30),
            });
            let before = root.ask(GetActors).await.unwrap();
            before.workspace.kill();
            before.workspace.wait_for_shutdown().await;
            let after = root.ask(GetActors).await.unwrap();
            assert_ne!(before.workspace.id(), after.workspace.id());
            assert_eq!(before.pty.id(), after.pty.id());
            assert_eq!(before.wg_edge.id(), after.wg_edge.id());
            assert_eq!(before.sqlite.id(), after.sqlite.id());
            after.workspace.kill();
            root.wait_for_shutdown().await;
            assert!(!after.pty.is_alive());
            assert!(!after.wg_edge.is_alive());
            assert!(!after.sqlite.is_alive());
        })
        .await
        .unwrap();
    }
}
