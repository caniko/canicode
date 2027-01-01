use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::sync::Mutex;

use canicode_protocol::environment::ScopedThreadRef;
use canicode_protocol::primitives::EnvironmentId;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::transport::{PlatformFuture, PlatformSendSync, boxed_platform_future};

/// Logical storage partition owned by a client cache backend (SQLite on desktop, IndexedDB on web,
/// Room/SQLite on Android).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum CacheScope {
    Environment(EnvironmentId),
    Thread(ScopedThreadRef),
    ComposerDrafts(EnvironmentId),
    Custom(String),
}

impl CacheScope {
    /// Returns an injective, length-prefixed namespace key so distinct scopes never collide even
    /// when identifiers contain `:` or `::`.
    pub fn storage_namespace(&self) -> String {
        match self {
            Self::Environment(env) => format!("env:{}:{}", env.as_str().len(), env.as_str()),
            Self::Thread(r) => format!(
                "thread:{}:{}:{}:{}",
                r.environment_id.as_str().len(),
                r.environment_id.as_str(),
                r.thread_id.as_str().len(),
                r.thread_id.as_str()
            ),
            Self::ComposerDrafts(env) => format!("drafts:{}:{}", env.as_str().len(), env.as_str()),
            Self::Custom(name) => format!("custom:{}:{}", name.len(), name),
        }
    }
}

impl PartialOrd for CacheScope {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for CacheScope {
    fn cmp(&self, other: &Self) -> Ordering {
        fn key(scope: &CacheScope) -> (u8, &str, &str) {
            match scope {
                CacheScope::Environment(env) => (0, env.as_str(), ""),
                CacheScope::Thread(r) => (1, r.environment_id.as_str(), r.thread_id.as_str()),
                CacheScope::ComposerDrafts(env) => (2, env.as_str(), ""),
                CacheScope::Custom(name) => (3, name.as_str(), ""),
            }
        }
        key(self).cmp(&key(other))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CacheEntry {
    pub key: String,
    pub value: Vec<u8>,
    pub updated_at_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum CacheWriteOp {
    Put {
        scope: CacheScope,
        key: String,
        value: Vec<u8>,
        updated_at_ms: u64,
    },
    Delete {
        scope: CacheScope,
        key: String,
    },
    ClearScope {
        scope: CacheScope,
    },
}

#[derive(Debug, Error)]
pub enum CacheError {
    #[error("cache backend error: {0}")]
    Backend(String),
    #[error("cache serialization error: {0}")]
    Serialization(String),
    #[error("cache lock poisoned")]
    LockPoisoned,
}

/// One-way client storage boundary (`t3-client` never imports host SQLite or IndexedDB directly).
pub trait CacheStore: PlatformSendSync {
    fn load_scope<'a>(
        &'a self,
        scope: &'a CacheScope,
    ) -> PlatformFuture<'a, Result<Vec<CacheEntry>, CacheError>>;

    fn enqueue_write<'a>(
        &'a self,
        op: CacheWriteOp,
    ) -> PlatformFuture<'a, Result<(), CacheError>>;

    fn flush<'a>(&'a self) -> PlatformFuture<'a, Result<(), CacheError>>;
}

#[derive(Default)]
struct MemoryCacheInner {
    committed: BTreeMap<CacheScope, BTreeMap<String, CacheEntry>>,
    pending: Vec<CacheWriteOp>,
}

/// Deterministic in-memory [`CacheStore`] reference implementation for tests and ephemeral clients.
#[derive(Default)]
pub struct MemoryCacheStore {
    inner: Mutex<MemoryCacheInner>,
}

impl MemoryCacheStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn pending_count(&self) -> Result<usize, CacheError> {
        let guard = self.inner.lock().map_err(|_| CacheError::LockPoisoned)?;
        Ok(guard.pending.len())
    }
}

fn apply_op(
    store: &mut BTreeMap<CacheScope, BTreeMap<String, CacheEntry>>,
    op: CacheWriteOp,
) {
    match op {
        CacheWriteOp::Put {
            scope,
            key,
            value,
            updated_at_ms,
        } => {
            store.entry(scope).or_default().insert(
                key.clone(),
                CacheEntry {
                    key,
                    value,
                    updated_at_ms,
                },
            );
        }
        CacheWriteOp::Delete { scope, key } => {
            if let Some(entries) = store.get_mut(&scope) {
                entries.remove(&key);
            }
        }
        CacheWriteOp::ClearScope { scope } => {
            store.remove(&scope);
        }
    }
}

impl CacheStore for MemoryCacheStore {
    fn load_scope<'a>(
        &'a self,
        scope: &'a CacheScope,
    ) -> PlatformFuture<'a, Result<Vec<CacheEntry>, CacheError>> {
        boxed_platform_future(async move {
            let guard = self.inner.lock().map_err(|_| CacheError::LockPoisoned)?;
            // Reflect committed entries plus any staged writes in enqueue order for read-your-writes.
            let mut snapshot = guard
                .committed
                .get(scope)
                .cloned()
                .unwrap_or_default();
            for op in &guard.pending {
                match op {
                    CacheWriteOp::Put {
                        scope: op_scope,
                        key,
                        value,
                        updated_at_ms,
                    } if op_scope == scope => {
                        snapshot.insert(
                            key.clone(),
                            CacheEntry {
                                key: key.clone(),
                                value: value.clone(),
                                updated_at_ms: *updated_at_ms,
                            },
                        );
                    }
                    CacheWriteOp::Delete {
                        scope: op_scope,
                        key,
                    } if op_scope == scope => {
                        snapshot.remove(key);
                    }
                    CacheWriteOp::ClearScope { scope: op_scope } if op_scope == scope => {
                        snapshot.clear();
                    }
                    _ => {}
                }
            }
            Ok(snapshot.into_values().collect())
        })
    }

    fn enqueue_write<'a>(
        &'a self,
        op: CacheWriteOp,
    ) -> PlatformFuture<'a, Result<(), CacheError>> {
        boxed_platform_future(async move {
            let mut guard = self.inner.lock().map_err(|_| CacheError::LockPoisoned)?;
            guard.pending.push(op);
            Ok(())
        })
    }

    fn flush<'a>(&'a self) -> PlatformFuture<'a, Result<(), CacheError>> {
        boxed_platform_future(async move {
            let mut guard = self.inner.lock().map_err(|_| CacheError::LockPoisoned)?;
            let ops = std::mem::take(&mut guard.pending);
            for op in ops {
                apply_op(&mut guard.committed, op);
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::{Context, Poll, Waker};

    fn poll_ready<F: Future>(future: F) -> F::Output {
        let mut cx = Context::from_waker(Waker::noop());
        let mut pinned = std::pin::pin!(future);
        match pinned.as_mut().poll(&mut cx) {
            Poll::Ready(out) => out,
            Poll::Pending => panic!("MemoryCacheStore futures must resolve immediately"),
        }
    }

    #[test]
    fn memory_cache_stages_and_flushes_scoped_entries() {
        let store = MemoryCacheStore::new();
        let scope = CacheScope::ComposerDrafts(EnvironmentId::new("env-1").expect("env"));
        poll_ready(store.enqueue_write(CacheWriteOp::Put {
            scope: scope.clone(),
            key: "new:draft-1".to_owned(),
            value: b"hello".to_vec(),
            updated_at_ms: 100,
        }))
        .expect("enqueue put");
        assert_eq!(store.pending_count().expect("pending"), 1);

        let visible = poll_ready(store.load_scope(&scope)).expect("load staged");
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].value, b"hello");

        poll_ready(store.flush()).expect("flush");
        assert_eq!(store.pending_count().expect("flushed"), 0);

        poll_ready(store.enqueue_write(CacheWriteOp::Delete {
            scope: scope.clone(),
            key: "new:draft-1".to_owned(),
        }))
        .expect("enqueue delete");
        poll_ready(store.flush()).expect("flush delete");
        assert!(poll_ready(store.load_scope(&scope)).expect("empty").is_empty());
    }

    #[test]
    fn storage_namespaces_are_collision_free_with_delimiters() {
        let t1 = CacheScope::Thread(ScopedThreadRef {
            environment_id: EnvironmentId::new("a:b").expect("env"),
            thread_id: canicode_protocol::primitives::ThreadId::new("c").expect("thread"),
        });
        let t2 = CacheScope::Thread(ScopedThreadRef {
            environment_id: EnvironmentId::new("a").expect("env"),
            thread_id: canicode_protocol::primitives::ThreadId::new("b:c").expect("thread"),
        });
        assert_ne!(t1.storage_namespace(), t2.storage_namespace());

        let c1 = CacheScope::Custom("a".to_owned());
        let c2 = CacheScope::Custom("a::b".to_owned());
        assert_ne!(c1.storage_namespace(), c2.storage_namespace());
        let ns1 = c1.storage_namespace();
        let ns2 = c2.storage_namespace();
        assert!(!format!("{}:{ns2}:k", ns2.len()).starts_with(&format!("{}:{ns1}:", ns1.len())));
    }
}
