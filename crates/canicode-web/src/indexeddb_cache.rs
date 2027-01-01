use std::collections::BTreeMap;
use std::cell::RefCell;

use futures_channel::oneshot;
use js_sys::{Array, Object, Reflect, Uint8Array};
use t3_client::cache_store::{CacheEntry, CacheError, CacheScope, CacheStore, CacheWriteOp};
use t3_client::transport::{PlatformFuture, boxed_platform_future};
use wasm_bindgen::JsCast;
use wasm_bindgen::JsValue;
use wasm_bindgen::closure::Closure;
use web_sys::{
    Event, IdbDatabase, IdbObjectStore, IdbOpenDbRequest, IdbRequest, IdbTransaction,
    IdbTransactionMode,
};

const DB_NAME: &str = "canicode_web_cache_v1";
const DB_VERSION: u32 = 5;
const STORE_NAME: &str = "entries";

#[derive(Clone, Debug)]
struct QueuedWrite {
    seq: u64,
    op: CacheWriteOp,
}

#[derive(Default, Debug)]
struct PendingQueue {
    next_seq: u64,
    ops: Vec<QueuedWrite>,
}

/// Browser IndexedDB implementation of [`CacheStore`].
#[derive(Clone, Debug)]
pub struct IndexedDbCacheStore {
    db_name: String,
    pending: std::rc::Rc<RefCell<PendingQueue>>,
}

impl Default for IndexedDbCacheStore {
    fn default() -> Self {
        Self::new(DB_NAME)
    }
}

impl IndexedDbCacheStore {
    pub fn new(db_name: impl Into<String>) -> Self {
        Self {
            db_name: db_name.into(),
            pending: std::rc::Rc::new(RefCell::new(PendingQueue::default())),
        }
    }

    async fn open_db(&self) -> Result<IdbDatabase, CacheError> {
        let window = web_sys::window()
            .ok_or_else(|| CacheError::Backend("missing browser Window".to_owned()))?;
        let factory = window
            .indexed_db()
            .map_err(|e| CacheError::Backend(format!("indexedDB access failed: {e:?}")))?
            .ok_or_else(|| CacheError::Backend("browser indexedDB unavailable".to_owned()))?;
        let open_req: IdbOpenDbRequest = factory
            .open_with_u32(&self.db_name, DB_VERSION)
            .map_err(|e| CacheError::Backend(format!("indexedDB.open failed: {e:?}")))?;

        let onupgrade = Closure::<dyn FnMut(Event)>::new(move |event: Event| {
            if let Some(target) = event.target()
                && let Ok(req) = target.dyn_into::<IdbOpenDbRequest>()
                && let Ok(result) = req.result()
                && let Ok(db) = result.dyn_into::<IdbDatabase>()
                && !db.object_store_names().contains(STORE_NAME)
            {
                let _ = db.create_object_store(STORE_NAME);
            }
        });
        open_req.set_onupgradeneeded(Some(onupgrade.as_ref().unchecked_ref()));

        let db_val = await_idb_request(open_req.unchecked_ref()).await?;
        open_req.set_onupgradeneeded(None);
        drop(onupgrade);

        db_val
            .dyn_into::<IdbDatabase>()
            .map_err(|e| CacheError::Backend(format!("open result not IdbDatabase: {e:?}")))
    }
}

fn composite_key(scope: &CacheScope, key: &str) -> String {
    let ns = scope.storage_namespace();
    format!("{}:{ns}:{key}", ns.len())
}

fn scope_prefix(scope: &CacheScope) -> String {
    let ns = scope.storage_namespace();
    format!("{}:{ns}:", ns.len())
}

fn encode_entry_js(scope: &CacheScope, key: &str, value: &[u8], updated_at_ms: u64) -> Result<JsValue, CacheError> {
    let obj = Object::new();
    let set = |k: &str, v: JsValue| {
        Reflect::set(&obj, &JsValue::from_str(k), &v)
            .map_err(|e| CacheError::Serialization(format!("failed to set {k}: {e:?}")))
    };
    set("scope", JsValue::from_str(&scope.storage_namespace()))?;
    set("key", JsValue::from_str(key))?;
    set("value", Uint8Array::from(value).into())?;
    set("updatedAtMs", JsValue::from_f64(updated_at_ms as f64))?;
    Ok(obj.into())
}

fn decode_entry_js(val: &JsValue, expected_scope: &str) -> Option<CacheEntry> {
    if !val.is_object() {
        return None;
    }
    let scope = Reflect::get(val, &JsValue::from_str("scope"))
        .ok()?
        .as_string()?;
    if scope != expected_scope {
        return None;
    }
    let key = Reflect::get(val, &JsValue::from_str("key"))
        .ok()?
        .as_string()?;
    let bytes_val = Reflect::get(val, &JsValue::from_str("value")).ok()?;
    let value = Uint8Array::new(&bytes_val).to_vec();
    let updated_at_ms = Reflect::get(val, &JsValue::from_str("updatedAtMs"))
        .ok()?
        .as_f64()
        .unwrap_or(0.0) as u64;
    Some(CacheEntry {
        key,
        value,
        updated_at_ms,
    })
}

async fn await_idb_request(req: &IdbRequest) -> Result<JsValue, CacheError> {
    let (tx, rx) = oneshot::channel::<Result<JsValue, CacheError>>();
    let tx = std::rc::Rc::new(RefCell::new(Some(tx)));

    let tx_ok = tx.clone();
    let req_ok = req.clone();
    let onsuccess = Closure::<dyn FnMut()>::new(move || {
        if let Some(sender) = tx_ok.borrow_mut().take() {
            let res = req_ok
                .result()
                .map_err(|e| CacheError::Backend(format!("IDBRequest.result failed: {e:?}")));
            let _ = sender.send(res);
        }
    });
    req.set_onsuccess(Some(onsuccess.as_ref().unchecked_ref()));

    let tx_err = tx;
    let req_err = req.clone();
    let onerror = Closure::<dyn FnMut()>::new(move || {
        if let Some(sender) = tx_err.borrow_mut().take() {
            let err = req_err
                .error()
                .ok()
                .flatten()
                .map(|e| e.message())
                .unwrap_or_else(|| "IndexedDB request error".to_owned());
            let _ = sender.send(Err(CacheError::Backend(err)));
        }
    });
    req.set_onerror(Some(onerror.as_ref().unchecked_ref()));

    let result = rx
        .await
        .map_err(|_| CacheError::Backend("IndexedDB request channel dropped".to_owned()))?;
    req.set_onsuccess(None);
    req.set_onerror(None);
    result
}

async fn clear_scope_in_store(store: &IdbObjectStore, scope: &CacheScope) -> Result<(), CacheError> {
    let keys_req = store
        .get_all_keys()
        .map_err(|e| CacheError::Backend(format!("get_all_keys failed: {e:?}")))?;
    let keys_val = await_idb_request(&keys_req).await?;
    let prefix = scope_prefix(scope);
    let arr = Array::from(&keys_val);
    for i in 0..arr.length() {
        let key_val = arr.get(i);
        if let Some(k) = key_val.as_string()
            && k.starts_with(&prefix)
        {
            let del_req = store
                .delete(&key_val)
                .map_err(|e| CacheError::Backend(format!("delete failed: {e:?}")))?;
            let _ = await_idb_request(&del_req).await?;
        }
    }
    Ok(())
}

struct IdbTransactionWatcher {
    tx: IdbTransaction,
    rx_done: Option<oneshot::Receiver<Result<(), CacheError>>>,
    _oncomplete: Closure<dyn FnMut()>,
    _onerror: Closure<dyn FnMut()>,
    _onabort: Closure<dyn FnMut()>,
}

impl IdbTransactionWatcher {
    /// Attaches transaction completion/error/abort handlers immediately after creation so
    /// fast commits or aborts cannot race listener registration.
    fn attach(tx: IdbTransaction) -> Self {
        let (tx_done, rx_done) = oneshot::channel::<Result<(), CacheError>>();
        let tx_done = std::rc::Rc::new(RefCell::new(Some(tx_done)));

        let ok_sender = tx_done.clone();
        let oncomplete = Closure::<dyn FnMut()>::new(move || {
            if let Some(sender) = ok_sender.borrow_mut().take() {
                let _ = sender.send(Ok(()));
            }
        });
        tx.set_oncomplete(Some(oncomplete.as_ref().unchecked_ref()));

        let err_sender = tx_done.clone();
        let onerror = Closure::<dyn FnMut()>::new(move || {
            if let Some(sender) = err_sender.borrow_mut().take() {
                let _ = sender.send(Err(CacheError::Backend(
                    "IndexedDB transaction error".to_owned(),
                )));
            }
        });
        tx.set_onerror(Some(onerror.as_ref().unchecked_ref()));

        let abort_sender = tx_done;
        let onabort = Closure::<dyn FnMut()>::new(move || {
            if let Some(sender) = abort_sender.borrow_mut().take() {
                let _ = sender.send(Err(CacheError::Backend(
                    "IndexedDB transaction aborted".to_owned(),
                )));
            }
        });
        tx.set_onabort(Some(onabort.as_ref().unchecked_ref()));

        Self {
            tx,
            rx_done: Some(rx_done),
            _oncomplete: oncomplete,
            _onerror: onerror,
            _onabort: onabort,
        }
    }

    async fn wait(mut self) -> Result<(), CacheError> {
        let Some(rx_done) = self.rx_done.take() else {
            return Err(CacheError::Backend(
                "IndexedDB transaction watcher already consumed".to_owned(),
            ));
        };
        rx_done
            .await
            .map_err(|_| CacheError::Backend("IndexedDB transaction channel dropped".to_owned()))?
    }
}

impl Drop for IdbTransactionWatcher {
    fn drop(&mut self) {
        self.tx.set_oncomplete(None);
        self.tx.set_onerror(None);
        self.tx.set_onabort(None);
    }
}

impl CacheStore for IndexedDbCacheStore {
    fn load_scope<'a>(
        &'a self,
        scope: &'a CacheScope,
    ) -> PlatformFuture<'a, Result<Vec<CacheEntry>, CacheError>> {
        boxed_platform_future(async move {
            let db = self.open_db().await?;
            let read_res: Result<JsValue, CacheError> = async {
                let tx = db
                    .transaction_with_str_and_mode(STORE_NAME, IdbTransactionMode::Readonly)
                    .map_err(|e| CacheError::Backend(format!("readonly tx failed: {e:?}")))?;
                let store = tx
                    .object_store(STORE_NAME)
                    .map_err(|e| CacheError::Backend(format!("object_store failed: {e:?}")))?;
                let all_req = store
                    .get_all()
                    .map_err(|e| CacheError::Backend(format!("get_all failed: {e:?}")))?;
                await_idb_request(&all_req).await
            }
            .await;
            db.close();
            let all_val = read_res?;
            let expected_scope = scope.storage_namespace();
            let arr = Array::from(&all_val);
            let mut entries = BTreeMap::new();
            for i in 0..arr.length() {
                if let Some(entry) = decode_entry_js(&arr.get(i), &expected_scope) {
                    entries.insert(entry.key.clone(), entry);
                }
            }
            for queued in &self.pending.borrow().ops {
                match &queued.op {
                    CacheWriteOp::Put {
                        scope: op_scope,
                        key,
                        value,
                        updated_at_ms,
                    } if op_scope == scope => {
                        entries.insert(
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
                        entries.remove(key);
                    }
                    CacheWriteOp::ClearScope { scope: op_scope } if op_scope == scope => {
                        entries.clear();
                    }
                    _ => {}
                }
            }
            Ok(entries.into_values().collect())
        })
    }

    fn enqueue_write<'a>(
        &'a self,
        op: CacheWriteOp,
    ) -> PlatformFuture<'a, Result<(), CacheError>> {
        boxed_platform_future(async move {
            let mut pending = self.pending.borrow_mut();
            pending.next_seq = pending.next_seq.saturating_add(1);
            let seq = pending.next_seq;
            pending.ops.push(QueuedWrite { seq, op });
            Ok(())
        })
    }

    fn flush<'a>(&'a self) -> PlatformFuture<'a, Result<(), CacheError>> {
        boxed_platform_future(async move {
            let batch: Vec<QueuedWrite> = self.pending.borrow().ops.clone();
            let Some(max_seq) = batch.last().map(|queued| queued.seq) else {
                return Ok(());
            };
            let db = self.open_db().await?;
            let tx_res: Result<(), CacheError> = async {
                let tx = db
                    .transaction_with_str_and_mode(STORE_NAME, IdbTransactionMode::Readwrite)
                    .map_err(|e| CacheError::Backend(format!("readwrite tx failed: {e:?}")))?;
                let watcher = IdbTransactionWatcher::attach(tx.clone());
                let store = tx
                    .object_store(STORE_NAME)
                    .map_err(|e| CacheError::Backend(format!("object_store failed: {e:?}")))?;

                for queued in &batch {
                    match &queued.op {
                        CacheWriteOp::Put {
                            scope,
                            key,
                            value,
                            updated_at_ms,
                        } => {
                            let js_val = encode_entry_js(scope, key, value, *updated_at_ms)?;
                            let js_key = JsValue::from_str(&composite_key(scope, key));
                            let req = store
                                .put_with_key(&js_val, &js_key)
                                .map_err(|e| CacheError::Backend(format!("put failed: {e:?}")))?;
                            let _ = await_idb_request(&req).await?;
                        }
                        CacheWriteOp::Delete { scope, key } => {
                            let js_key = JsValue::from_str(&composite_key(scope, key));
                            let req = store
                                .delete(&js_key)
                                .map_err(|e| CacheError::Backend(format!("delete failed: {e:?}")))?;
                            let _ = await_idb_request(&req).await?;
                        }
                        CacheWriteOp::ClearScope { scope } => {
                            clear_scope_in_store(&store, scope).await?;
                        }
                    }
                }
                watcher.wait().await
            }
            .await;
            db.close();
            if tx_res.is_ok() {
                self.pending
                    .borrow_mut()
                    .ops
                    .retain(|queued| queued.seq > max_seq);
            }
            tx_res
        })
    }
}
