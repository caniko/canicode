use anyhow::Result;

/// The runtime may share a module, but never a terminal's memory or reply queue.
pub trait TerminalRuntime {
    fn spawn_vt(&self, cols: u16, rows: u16) -> Result<Box<dyn Terminal>>;
}

pub trait Terminal {
    fn write(&mut self, bytes: &[u8]) -> Result<()>;
    fn reset_and_write(&mut self, history: &[u8]) -> Result<()>;
    fn take_replies(&mut self) -> Vec<Vec<u8>>;
    fn resize(&mut self, cols: u16, rows: u16) -> Result<()>;
    fn snapshot(&mut self) -> Result<Snapshot>;
    fn hyperlink_at(&mut self, col: u16, row: u16) -> Result<Option<String>>;
    fn encode_key(&mut self, key: Key<'_>) -> Result<Vec<u8>>;
    fn encode_paste(&mut self, text: &str) -> Result<Vec<u8>>;
    fn encode_mouse(&mut self, mouse: Mouse) -> Result<Vec<u8>>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(i32)]
pub enum KeyAction {
    Release,
    Press,
    Repeat,
}

#[derive(Debug, Clone, Copy)]
pub struct Key<'a> {
    pub action: KeyAction,
    pub key: u32,
    pub mods: u16,
    pub consumed_mods: u16,
    pub composing: bool,
    pub unshifted_codepoint: u32,
    pub text: &'a str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(i32)]
pub enum MouseAction {
    Press,
    Release,
    Motion,
}

#[derive(Debug, Clone, Copy)]
pub struct Mouse {
    pub action: MouseAction,
    pub button: Option<u16>,
    pub mods: u16,
    pub x: f32,
    pub y: f32,
    pub screen_width: u32,
    pub screen_height: u32,
    pub cell_width: u32,
    pub cell_height: u32,
    /// Top, right, bottom, left in pixels.
    pub padding: [u32; 4],
    pub any_button_pressed: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Snapshot {
    pub cursor: Option<(u16, u16)>,
    pub rows: Vec<std::sync::Arc<[Cell]>>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Cell {
    pub text: String,
    pub foreground: [u8; 3],
    pub background: [u8; 3],
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub strikethrough: bool,
    pub overline: bool,
    pub invisible: bool,
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
pub use host::WasmtimeRuntime;
#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
pub use WasmtimeRuntime as NativeRuntime;

#[cfg(all(not(target_family = "wasm"), any(target_os = "android", feature = "wasmi-backend")))]
mod wasmi_backend;
#[cfg(all(not(target_family = "wasm"), any(target_os = "android", feature = "wasmi-backend")))]
pub use wasmi_backend::WasmiRuntime;
#[cfg(target_os = "android")]
pub use WasmiRuntime as NativeRuntime;

#[cfg(all(not(target_family = "wasm"), any(
    target_os = "linux", target_os = "macos", target_os = "windows",
    target_os = "android", feature = "wasmi-backend"
)))]
mod host {
    use super::*;
    use anyhow::{Context, ensure};
    use std::sync::Arc;

    pub(super) const MEMORY_LIMIT: usize = 256 << 20;

    #[derive(Default)]
    pub(super) struct Replies {
        queue: Vec<Vec<u8>>,
        replay: bool,
    }

    fn bytes(memory: &[u8], ptr: i32, len: i32) -> Option<&[u8]> {
        memory
            .get(usize::try_from(ptr).ok()?..)?
            .get(..usize::try_from(len).ok()?)
    }

    pub(super) fn log(memory: &[u8], ptr: i32, len: i32) -> Result<(), &'static str> {
        let message = bytes(memory, ptr, len).ok_or("invalid Ghostty log range")?;
        tracing::debug!(target: "ghostty", "{}", String::from_utf8_lossy(message));
        Ok(())
    }

    impl Replies {
        pub(super) fn accept(&mut self, memory: &[u8], ptr: i32, len: i32) -> Result<(), &'static str> {
            let reply = bytes(memory, ptr, len).ok_or("invalid Ghostty PTY range")?;
            if !self.replay && !reply.is_empty() {
                self.queue.push(reply.to_vec());
            }
            Ok(())
        }
    }

    // Both engines expose TypedFunc. Resolve each export once, not once per cell.
    macro_rules! bindings {
        ($($name:ident: $params:ty => $result:ty,)+) => {
            pub(super) trait Guest: 'static {
                fn memory(&self) -> &[u8];
                fn memory_mut(&mut self) -> &mut [u8];
                fn replies(&mut self) -> &mut Replies;
                $(fn $name(&mut self, args: $params) -> Result<$result>;)+
            }

            macro_rules! bind_guest {
                () => {
                    struct Bindings {
                        store: Store<Host>,
                        memory: Memory,
                        $($name: TypedFunc<$params, $result>,)+
                    }

                    impl Bindings {
                        fn new(
                            mut store: Store<Host>,
                            instance: Instance,
                            memory: Memory,
                        ) -> Result<Self> {
                            Ok(Self {
                                $($name: instance.get_typed_func(
                                    &mut store,
                                    concat!("ghostty_", stringify!($name)),
                                )?,)+
                                memory,
                                store,
                            })
                        }
                    }

                    impl Guest for Bindings {
                        fn memory(&self) -> &[u8] { self.memory.data(&self.store) }
                        fn memory_mut(&mut self) -> &mut [u8] { self.memory.data_mut(&mut self.store) }
                        fn replies(&mut self) -> &mut Replies { &mut self.store.data_mut().replies }
                        $(fn $name(&mut self, args: $params) -> Result<$result> {
                            Ok(self.$name.call(&mut self.store, args)?)
                        })+
                    }
                };
            }
            pub(super) use bind_guest;
        };
    }

    pub(super) type Pair = (i32, i32);
    pub(super) type Triple = (i32, i32, i32);
    pub(super) type Five = (i32, i32, i32, i32, i32);
    bindings! {
        wasm_alloc_u8_array: i32 => i32,
        wasm_free_u8_array: Pair => (),
        terminal_new: Triple => i32,
        terminal_set: Triple => i32,
        terminal_resize: Five => i32,
        terminal_reset: i32 => (),
        terminal_vt_write: Triple => (),
        terminal_mode_get: Triple => i32,
        terminal_grid_ref: Triple => i32,
        grid_ref_hyperlink_uri: (i32, i32, i32, i32) => i32,
        render_state_new: Pair => i32,
        render_state_update: Pair => i32,
        render_state_get: Triple => i32,
        render_state_set: Triple => i32,
        render_state_row_iterator_new: Pair => i32,
        render_state_row_iterator_next: i32 => i32,
        render_state_row_get: Triple => i32,
        render_state_row_set: Triple => i32,
        render_state_row_cells_new: Pair => i32,
        render_state_row_cells_next: i32 => i32,
        render_state_row_cells_get: Triple => i32,
        render_state_row_cells_get_multi: Five => i32,
        key_encoder_new: Pair => i32,
        key_encoder_setopt_from_terminal: Pair => (),
        key_encoder_encode: Five => i32,
        key_event_new: Pair => i32,
        key_event_set_action: Pair => (),
        key_event_set_key: Pair => (),
        key_event_set_mods: Pair => (),
        key_event_set_consumed_mods: Pair => (),
        key_event_set_composing: Pair => (),
        key_event_set_unshifted_codepoint: Pair => (),
        key_event_set_utf8: Triple => (),
        paste_encode: (i32, i32, i32, i32, i32, i32) => i32,
        mouse_encoder_new: Pair => i32,
        mouse_encoder_setopt_from_terminal: Pair => (),
        mouse_encoder_setopt: Triple => (),
        mouse_encoder_encode: Five => i32,
        mouse_event_new: Pair => i32,
        mouse_event_set_action: Pair => (),
        mouse_event_set_button: Pair => (),
        mouse_event_clear_button: i32 => (),
        mouse_event_set_mods: Pair => (),
        mouse_event_set_position: Pair => (),
    }

    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    pub use desktop::WasmtimeRuntime;

    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    mod desktop {
        use super::*;
        use std::sync::LazyLock;
        use wasmtime::{
            AsContextMut, Caller, Engine, Func, Instance, Linker, Memory, Module, Store,
            StoreLimits, StoreLimitsBuilder, TypedFunc,
        };

        static MODULE: LazyLock<wasmtime::Result<Module>> = LazyLock::new(|| {
            Module::from_binary(&Engine::default(), include_bytes!("../assets/ghostty-vt.wasm"))
        });

        struct Host {
            limits: StoreLimits,
            replies: Replies,
        }
        super::bind_guest!();

        pub struct WasmtimeRuntime;

        impl TerminalRuntime for WasmtimeRuntime {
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
                    |mut caller: Caller<'_, Host>, ptr: i32, len: i32| {
                        let memory = caller
                            .get_export("memory")
                            .and_then(|e| e.into_memory())
                            .ok_or_else(|| wasmtime::Error::msg("missing Ghostty memory"))?;
                        log(memory.data(&caller), ptr, len).map_err(wasmtime::Error::msg)
                    },
                )?;
                let instance = linker.instantiate(&mut store, module)?;
                let memory = instance
                    .get_memory(&mut store, "memory")
                    .context("Ghostty memory")?;
                let callback = Func::wrap(
                    &mut store,
                    move |mut caller: Caller<'_, Host>, _: i32, _: i32, ptr: i32, len: i32| {
                        let (data, host) = memory.data_and_store_mut(caller.as_context_mut());
                        host.replies.accept(data, ptr, len).map_err(wasmtime::Error::msg)
                    },
                );
                let table = instance
                    .get_table(&mut store, "__indirect_function_table")
                    .context("Ghostty callback table")?;
                let index = table.grow(&mut store, 1, callback.into())?;
                spawn(Bindings::new(store, instance, memory)?, index, cols, rows)
            }
        }
    }

    fn success(status: i32) -> Result<()> {
        ensure!(status == 0, "Ghostty returned status {status}");
        Ok(())
    }

    fn put(g: &mut impl Guest, ptr: i32, data: &[u8]) -> Result<()> {
        g.memory_mut().get_mut(usize::try_from(ptr)?..)
            .and_then(|tail| tail.get_mut(..data.len()))
            .context("Ghostty memory write")?.copy_from_slice(data);
        Ok(())
    }

    fn read<const N: usize>(g: &impl Guest, ptr: i32) -> Result<[u8; N]> {
        Ok(bytes(g.memory(), ptr, i32::try_from(N)?)
            .context("Ghostty memory read")?.try_into()?)
    }

    fn alloc(g: &mut impl Guest, len: i32) -> Result<i32> {
        let ptr = g.wasm_alloc_u8_array(len)?;
        ensure!(ptr > 0 && bytes(g.memory(), ptr, len).is_some(), "Ghostty allocation failed");
        Ok(ptr)
    }

    #[derive(Default)]
    struct Buffer {
        ptr: i32,
        capacity: i32,
    }

    impl Buffer {
        fn reserve(&mut self, g: &mut impl Guest, len: i32) -> Result<i32> {
            if len > self.capacity {
                let capacity = len.max(self.capacity.saturating_mul(2));
                let ptr = alloc(g, capacity)?;
                if self.capacity > 0 {
                    g.wasm_free_u8_array((self.ptr, self.capacity))?;
                }
                *self = Self { ptr, capacity };
            }
            Ok(self.ptr)
        }
    }

    struct Vt<G> {
        g: G,
        terminal: i32,
        render: i32,
        row_slot: i32,
        cell_slot: i32,
        key_encoder: i32,
        key_event: i32,
        mouse_encoder: i32,
        mouse_event: i32,
        scratch: i32,
        style: i32,
        query: i32,
        input: Buffer,
        output: Buffer,
        rows: Vec<Arc<[Cell]>>,
    }

    pub(super) fn spawn<G: Guest>(
        mut g: G,
        index: u64,
        cols: u16,
        rows: u16,
    ) -> Result<Box<dyn Terminal>> {
        // All pointers belong to one store and live until that store is dropped.
        let scratch = alloc(&mut g, 64)?;
        let row_slot = alloc(&mut g, 4)?;
        let cell_slot = alloc(&mut g, 4)?;
        let style = alloc(&mut g, 72)?;
        let query = alloc(&mut g, 48)?;
        let options = scratch + 8;
        put(&mut g, options, &cols.max(1).to_le_bytes())?;
        put(&mut g, options + 2, &rows.max(1).to_le_bytes())?;
        put(&mut g, options + 4, &10_000_u32.to_le_bytes())?;
        success(g.terminal_new((0, scratch, options))?)?;
        let terminal = i32::from_le_bytes(read(&g, scratch)?);
        success(g.terminal_set((terminal, 0, 1))?)?;
        success(g.terminal_set((terminal, 1, i32::try_from(index)?))?)?;
        for (option, rgb) in [(11, [245; 3]), (12, [0; 3]), (13, [180, 203, 255])] {
            put(&mut g, scratch, &rgb)?;
            success(g.terminal_set((terminal, option, scratch))?)?;
        }
        success(g.render_state_row_iterator_new((0, row_slot))?)?;
        success(g.render_state_row_cells_new((0, cell_slot))?)?;
        // One get_multi per cell: style, grapheme length, optional background and foreground.
        for (offset, key, dest) in [
            (0, 2_i32, style),
            (4, 3, query + 32),
            (8, 5, query + 36),
            (12, 6, query + 40),
        ] {
            put(&mut g, query + offset, &key.to_le_bytes())?;
            put(&mut g, query + 16 + offset, &dest.to_le_bytes())?;
        }
        let mut handle = |new: fn(&mut G, Pair) -> Result<i32>| -> Result<i32> {
            success(new(&mut g, (0, scratch))?)?;
            Ok(i32::from_le_bytes(read(&g, scratch)?))
        };
        let mut vt = Vt {
            terminal,
            scratch,
            row_slot,
            cell_slot,
            style,
            query,
            render: handle(Guest::render_state_new)?,
            key_encoder: handle(Guest::key_encoder_new)?,
            key_event: handle(Guest::key_event_new)?,
            mouse_encoder: handle(Guest::mouse_encoder_new)?,
            mouse_event: handle(Guest::mouse_event_new)?,
            input: Buffer::default(),
            output: Buffer::default(),
            rows: Vec::new(),
            g,
        };
        vt.default_blink()?;
        vt.resize(cols, rows)?;
        Ok(Box::new(vt))
    }

    impl<G: Guest> Vt<G> {
        fn default_blink(&mut self) -> Result<()> {
            put(&mut self.g, self.scratch, &[1])?;
            success(self.g.terminal_set((self.terminal, 23, self.scratch))?)
        }

        fn input(&mut self, bytes: &[u8]) -> Result<Pair> {
            if bytes.is_empty() {
                return Ok((0, 0));
            }
            let len = i32::try_from(bytes.len())?;
            let ptr = self.input.reserve(&mut self.g, len)?;
            put(&mut self.g, ptr, bytes)?;
            Ok((ptr, len))
        }

        fn encode(&mut self, encode: impl Fn(&mut G, i32, i32, i32) -> Result<i32>) -> Result<Vec<u8>> {
            let written = self.scratch + 60;
            let mut status = encode(&mut self.g, self.output.ptr, self.output.capacity, written)?;
            if status == -3 {
                let size = i32::from_le_bytes(read(&self.g, written)?);
                let ptr = self.output.reserve(&mut self.g, size)?;
                status = encode(&mut self.g, ptr, self.output.capacity, written)?;
            }
            success(status)?;
            let len = i32::from_le_bytes(read(&self.g, written)?);
            ensure!((0..=self.output.capacity).contains(&len), "invalid Ghostty output length");
            Ok(bytes(self.g.memory(), self.output.ptr, len).context("Ghostty output")?.to_vec())
        }

        fn render_get<const N: usize>(&mut self, key: i32) -> Result<[u8; N]> {
            success(self.g.render_state_get((self.render, key, self.scratch))?)?;
            read(&self.g, self.scratch)
        }

        fn cell(&mut self, cells: i32, fg: [u8; 3], bg: [u8; 3]) -> Result<Cell> {
            let q = self.query;
            put(&mut self.g, self.style, &72_u32.to_le_bytes())?;
            let status = self.g.render_state_row_cells_get_multi((cells, 4, q, q + 16, q + 44))?;
            let count = u32::from_le_bytes(read(&self.g, q + 44)?);
            ensure!((2..=4).contains(&count), "Ghostty cell query failed: {status}");
            let mut background = if count >= 3 { read(&self.g, q + 36)? } else { bg };
            // get_multi stops at the first missing color. A cell can have just a foreground.
            let mut foreground = if count == 4 {
                read(&self.g, q + 40)?
            } else if count == 2 && self.g.render_state_row_cells_get((cells, 6, self.scratch))? == 0 {
                read(&self.g, self.scratch)?
            } else {
                fg
            };
            let length = i32::from_le_bytes(read(&self.g, q + 32)?);
            let mut text = String::new();
            if length > 0 {
                let size = length.checked_mul(4).context("Ghostty grapheme size overflow")?;
                let ptr = self.output.reserve(&mut self.g, size)?;
                success(self.g.render_state_row_cells_get((cells, 4, ptr))?)?;
                for code in bytes(self.g.memory(), ptr, size).context("Ghostty grapheme")?.as_chunks::<4>().0 {
                    text.push(char::from_u32(u32::from_le_bytes(*code)).unwrap_or(char::REPLACEMENT_CHARACTER));
                }
            }
            // GhosttyStyle at 9f62873b: byte flags at 56, i32 underline at 64.
            let [bold, italic, faint, _, inverse, invisible, strike, overline] = read(&self.g, self.style + 56)?;
            if inverse != 0 {
                std::mem::swap(&mut foreground, &mut background);
            }
            if faint != 0 {
                for (front, back) in foreground.iter_mut().zip(background) {
                    *front = ((u16::from(*front) * 155 + u16::from(back) * 100) / 255) as u8;
                }
            }
            Ok(Cell {
                text,
                foreground,
                background,
                bold: bold != 0,
                italic: italic != 0,
                underline: i32::from_le_bytes(read(&self.g, self.style + 64)?) != 0,
                strikethrough: strike != 0,
                overline: overline != 0,
                invisible: invisible != 0,
            })
        }

        fn update_rows(&mut self, dirty: i32) -> Result<()> {
            let cols = u16::from_le_bytes(self.render_get(1)?);
            let rows = u16::from_le_bytes(self.render_get(2)?) as usize;
            let bg = self.render_get(5)?;
            let fg = self.render_get(6)?;
            let rebuild = dirty == 2
                || self.rows.len() != rows
                || self.rows.first().is_none_or(|line| line.len() != usize::from(cols));
            self.rows.truncate(rows);
            success(self.g.render_state_get((self.render, 4, self.row_slot))?)?;
            let it = i32::from_le_bytes(read(&self.g, self.row_slot)?);
            for row in 0..rows {
                ensure!(self.g.render_state_row_iterator_next(it)? != 0, "missing Ghostty row");
                if !rebuild {
                    success(self.g.render_state_row_get((it, 1, self.scratch))?)?;
                    if read::<1>(&self.g, self.scratch)? == [0] {
                        continue;
                    }
                }
                success(self.g.render_state_row_get((it, 3, self.cell_slot))?)?;
                let cells = i32::from_le_bytes(read(&self.g, self.cell_slot)?);
                let mut line = Vec::with_capacity(cols.into());
                for _ in 0..cols {
                    ensure!(self.g.render_state_row_cells_next(cells)? != 0, "missing Ghostty cell");
                    line.push(self.cell(cells, fg, bg)?);
                }
                if let Some(slot) = self.rows.get_mut(row) {
                    *slot = line.into();
                } else {
                    self.rows.push(line.into());
                }
                put(&mut self.g, self.scratch, &[0])?;
                success(self.g.render_state_row_set((it, 0, self.scratch))?)?;
            }
            put(&mut self.g, self.scratch, &[0; 4])?;
            success(self.g.render_state_set((self.render, 0, self.scratch))?)
        }
    }

    impl<G: Guest> Terminal for Vt<G> {
        fn write(&mut self, bytes: &[u8]) -> Result<()> {
            if !bytes.is_empty() {
                let (ptr, len) = self.input(bytes)?;
                self.g.terminal_vt_write((self.terminal, ptr, len))?;
            }
            Ok(())
        }

        fn reset_and_write(&mut self, history: &[u8]) -> Result<()> {
            self.g.replies().replay = true;
            let result = (|| {
                self.g.terminal_reset(self.terminal)?;
                self.rows.clear();
                self.default_blink()?;
                self.write(history)
            })();
            self.g.replies().replay = false;
            result
        }

        fn take_replies(&mut self) -> Vec<Vec<u8>> {
            std::mem::take(&mut self.g.replies().queue)
        }

        fn resize(&mut self, cols: u16, rows: u16) -> Result<()> {
            success(self.g.terminal_resize((
                self.terminal,
                cols.max(1).into(),
                rows.max(1).into(),
                8,
                18,
            ))?)
        }

        fn snapshot(&mut self) -> Result<Snapshot> {
            success(self.g.render_state_update((self.render, self.terminal))?)?;
            let dirty = i32::from_le_bytes(self.render_get(3)?);
            if dirty != 0 || self.rows.is_empty() {
                self.update_rows(dirty)?;
            }
            let cursor = if self.render_get::<1>(11)? != [0] && self.render_get::<1>(14)? != [0] {
                Some((u16::from_le_bytes(self.render_get(15)?), u16::from_le_bytes(self.render_get(16)?)))
            } else {
                None
            };
            Ok(Snapshot { cursor, rows: self.rows.clone() })
        }

        fn hyperlink_at(&mut self, col: u16, row: u16) -> Result<Option<String>> {
            let point = self.scratch;
            let reference = point + 24;
            put(&mut self.g, point, &1_u32.to_le_bytes())?;
            put(&mut self.g, point + 8, &col.to_le_bytes())?;
            put(&mut self.g, point + 12, &u32::from(row).to_le_bytes())?;
            put(&mut self.g, reference, &12_u32.to_le_bytes())?;
            success(self.g.terminal_grid_ref((self.terminal, point, reference))?)?;
            let uri = self.encode(|g, ptr, len, out| g.grid_ref_hyperlink_uri((reference, ptr, len, out)))?;
            Ok(if uri.is_empty() { None } else { Some(String::from_utf8(uri)?) })
        }

        fn encode_key(&mut self, key: Key<'_>) -> Result<Vec<u8>> {
            let (encoder, event) = (self.key_encoder, self.key_event);
            let (ptr, len) = self.input(key.text.as_bytes())?;
            self.g.key_encoder_setopt_from_terminal((encoder, self.terminal))?;
            self.g.key_event_set_action((event, key.action as i32))?;
            self.g.key_event_set_key((event, i32::try_from(key.key)?))?;
            self.g.key_event_set_mods((event, key.mods.into()))?;
            self.g.key_event_set_consumed_mods((event, key.consumed_mods.into()))?;
            self.g.key_event_set_composing((event, key.composing.into()))?;
            self.g.key_event_set_unshifted_codepoint((event, i32::try_from(key.unshifted_codepoint)?))?;
            self.g.key_event_set_utf8((event, ptr, len))?;
            self.encode(|g, ptr, len, out| g.key_encoder_encode((encoder, event, ptr, len, out)))
        }

        fn encode_paste(&mut self, text: &str) -> Result<Vec<u8>> {
            if text.is_empty() {
                return Ok(Vec::new());
            }
            let (input, size) = self.input(text.as_bytes())?;
            success(self.g.terminal_mode_get((self.terminal, 2004, self.scratch))?)?;
            let bracketed = i32::from(read::<1>(&self.g, self.scratch)? != [0]);
            self.encode(|g, ptr, len, out| g.paste_encode((input, size, bracketed, ptr, len, out)))
        }

        fn encode_mouse(&mut self, mouse: Mouse) -> Result<Vec<u8>> {
            let (encoder, event) = (self.mouse_encoder, self.mouse_event);
            let [top, right, bottom, left] = mouse.padding;
            ensure!(mouse.cell_width > 0 && mouse.cell_height > 0, "empty mouse cell");
            self.g.mouse_encoder_setopt_from_terminal((encoder, self.terminal))?;
            let p = self.scratch;
            let size = [36, mouse.screen_width, mouse.screen_height, mouse.cell_width, mouse.cell_height,
                top, bottom, right, left];
            for (offset, value) in (0..).step_by(4).zip(size) {
                put(&mut self.g, p + offset, &value.to_le_bytes())?;
            }
            self.g.mouse_encoder_setopt((encoder, 2, p))?;
            put(&mut self.g, p, &[mouse.any_button_pressed.into(), 1])?;
            self.g.mouse_encoder_setopt((encoder, 3, p))?;
            self.g.mouse_encoder_setopt((encoder, 4, p + 1))?;
            self.g.mouse_event_set_action((event, mouse.action as i32))?;
            match mouse.button {
                Some(button) => self.g.mouse_event_set_button((event, button.into()))?,
                None => self.g.mouse_event_clear_button(event)?,
            }
            self.g.mouse_event_set_mods((event, mouse.mods.into()))?;
            put(&mut self.g, p, &mouse.x.to_le_bytes())?;
            put(&mut self.g, p + 4, &mouse.y.to_le_bytes())?;
            self.g.mouse_event_set_position((event, p))?;
            self.encode(|g, ptr, len, out| g.mouse_encoder_encode((encoder, event, ptr, len, out)))
        }
    }

    #[test]
    fn host_ranges_must_fit_the_callers_memory() {
        let mut replies = Replies::default();
        for (ptr, len) in [(-1, 1), (0, -1), (2, 2), (i32::MAX, i32::MAX)] {
            assert!(log(b"abc", ptr, len).is_err());
            assert!(replies.accept(b"abc", ptr, len).is_err());
        }
        replies.accept(b"abc", 1, 2).unwrap();
        assert_eq!(replies.queue, [b"bc"]);
    }
}
