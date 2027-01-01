use std::sync::LazyLock;

use anyhow::{Context, Result};
use wasmi::{
    AsContextMut, Caller, Config, Engine, Error, Func, Instance, Linker, Memory, Module, Store,
    StoreLimits, StoreLimitsBuilder, TypedFunc,
};

use crate::host::*;
use crate::{Terminal, TerminalRuntime};

static MODULE: LazyLock<Result<Module, Error>> = LazyLock::new(|| {
    let mut config = Config::default();
    config.wasm_simd(true);
    Module::new(
        &Engine::new(&config),
        include_bytes!("../assets/ghostty-vt.wasm"),
    )
});

struct Host {
    limits: StoreLimits,
    replies: Replies,
}
bind_guest!();

pub struct WasmiRuntime;

impl TerminalRuntime for WasmiRuntime {
    fn spawn_vt(&self, cols: u16, rows: u16) -> Result<Box<dyn Terminal>> {
        let module = MODULE.as_ref().map_err(|e| anyhow::anyhow!("{e:#}"))?;
        let mut store = Store::new(
            module.engine(),
            Host {
                limits: StoreLimitsBuilder::new().memory_size(MEMORY_LIMIT).build(),
                replies: Replies::default(),
            },
        );
        store.limiter(|host| &mut host.limits);
        let mut linker = Linker::new(module.engine());
        linker.func_wrap(
            "env",
            "log",
            |caller: Caller<'_, Host>, ptr: i32, len: i32| {
                let memory = caller
                    .get_export("memory")
                    .and_then(|e| e.into_memory())
                    .ok_or_else(|| Error::new("missing Ghostty memory"))?;
                log(memory.data(&caller), ptr, len).map_err(Error::new)
            },
        )?;
        let instance = linker
            .instantiate(&mut store, module)?
            .ensure_no_start(&mut store)?;
        let memory = instance
            .get_memory(&store, "memory")
            .context("Ghostty memory")?;
        let callback = Func::wrap(
            &mut store,
            move |mut caller: Caller<'_, Host>, _: i32, _: i32, ptr: i32, len: i32| {
                let (data, host) = memory.data_and_store_mut(caller.as_context_mut());
                host.replies.accept(data, ptr, len).map_err(Error::new)
            },
        );
        let table = instance
            .get_table(&store, "__indirect_function_table")
            .context("Ghostty callback table")?;
        let index = table.grow(&mut store, 1, callback.into())?;
        spawn(Bindings::new(store, instance, memory)?, index, cols, rows)
    }
}
