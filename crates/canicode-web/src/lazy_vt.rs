use std::cell::{Cell, RefCell};
use std::rc::Rc;

use js_sys::{Function, Object, Reflect, Uint8Array, WebAssembly};
use wasm_bindgen::JsCast;
use wasm_bindgen::JsValue;
use wasm_bindgen::closure::Closure;
use wasm_bindgen_futures::JsFuture;

/// Browser-side Ghostty VT instance loaded strictly on demand via async
/// `WebAssembly.instantiateStreaming` (zero synchronous fetched-Wasm instantiation).
pub struct LazyGhosttyVt {
    exports: JsValue,
    memory: WebAssembly::Memory,
    terminal: i32,
    render: i32,
    row_slot: i32,
    cell_slot: i32,
    scratch: i32,
    replay_mode: Rc<Cell<bool>>,
    replies: Rc<RefCell<Vec<Vec<u8>>>>,
    _log_cb: Closure<dyn FnMut(i32, i32)>,
    _pty_cb: Closure<dyn FnMut(i32, i32, i32, i32)>,
}

impl LazyGhosttyVt {
    /// Fetch only on attach. The asset manifest is supplied by the hashed bootstrap.
    pub async fn load_and_spawn(cols: u16, rows: u16) -> Result<Self, String> {
        let window = web_sys::window().ok_or_else(|| "no browser window".to_owned())?;
        let asset = |name: &str| {
            Reflect::get(&window, &JsValue::from_str(name)).ok()
                .and_then(|v| v.as_string())
                .filter(|s| s.starts_with("/assets/") && !s.contains(['\\', '?', '#']))
                .ok_or_else(|| format!("Missing asset path: {name}"))
        };
        let replay_mode = Rc::new(Cell::new(false));
        let replies: Rc<RefCell<Vec<Vec<u8>>>> = Rc::new(RefCell::new(Vec::new()));
        let memory_slot: Rc<RefCell<Option<WebAssembly::Memory>>> = Rc::new(RefCell::new(None));

        let log_memory = memory_slot.clone();
        let log_cb = Closure::<dyn FnMut(i32, i32)>::new(move |ptr: i32, len: i32| {
            if let Some(mem) = log_memory.borrow().as_ref()
                && ptr >= 0 && len > 0
                && let Some(end) = (ptr as u32).checked_add(len as u32)
            {
                let bytes = Uint8Array::new(&mem.buffer());
                if end <= bytes.length() {
                    let msg = bytes.subarray(ptr as u32, end).to_vec();
                    web_sys::console::debug_1(&String::from_utf8_lossy(&msg).as_ref().into());
                }
            }
        });
        let vt_env = Object::new();
        Reflect::set(&vt_env, &JsValue::from_str("log"), log_cb.as_ref().unchecked_ref())
            .map_err(|e| format!("set env.log: {e:?}"))?;
        let vt_imports = Object::new();
        Reflect::set(&vt_imports, &JsValue::from_str("env"), &vt_env)
            .map_err(|e| format!("set vt imports: {e:?}"))?;

        // Async streaming instantiation of ghostty-vt.wasm (never synchronous new WebAssembly.Module).
        let init = web_sys::RequestInit::new();
        init.set_integrity("sha256-UbAWpqo8KerXHHyKz4wB1DsGS64ZlXqcn54r9Gkmdik=");
        let vt_resp_promise = window.fetch_with_str_and_init(&asset("canicodeVt")?, &init);
        let vt_inst_promise = WebAssembly::instantiate_streaming(&vt_resp_promise, &vt_imports);
        let vt_inst_val = JsFuture::from(vt_inst_promise)
            .await
            .map_err(|e| format!("instantiateStreaming(ghostty-vt.wasm) failed: {e:?}"))?;
        let vt_instance: WebAssembly::Instance = Reflect::get(&vt_inst_val, &JsValue::from_str("instance"))
            .map_err(|e| format!("missing vt instance: {e:?}"))?
            .dyn_into()
            .map_err(|e| format!("vt instance cast failed: {e:?}"))?;
        let exports: JsValue = vt_instance.exports().into();
        let memory: WebAssembly::Memory = Reflect::get(&exports, &JsValue::from_str("memory"))
            .map_err(|e| format!("missing vt memory: {e:?}"))?
            .dyn_into()
            .map_err(|e| format!("vt memory cast failed: {e:?}"))?;
        *memory_slot.borrow_mut() = Some(memory.clone());

        // Async streaming instantiation of ghostty-write-pty.wasm trampoline for cross-browser table callback.
        let mem_for_pty = memory_slot.clone();
        let replay_for_pty = replay_mode.clone();
        let replies_for_pty = replies.clone();
        let pty_cb = Closure::<dyn FnMut(i32, i32, i32, i32)>::new(
            move |_term: i32, _ud: i32, ptr: i32, len: i32| {
                if replay_for_pty.get() || ptr < 0 || len <= 0 {
                    return;
                }
                if let Some(mem) = mem_for_pty.borrow().as_ref() {
                    let view = Uint8Array::new(&mem.buffer());
                    let start = ptr as u32;
                    let end = start.saturating_add(len as u32);
                    if end <= view.length() {
                        let slice = view.subarray(start, end);
                        replies_for_pty.borrow_mut().push(slice.to_vec());
                    }
                }
            },
        );
        let pty_env = Object::new();
        Reflect::set(
            &pty_env,
            &JsValue::from_str("t3_write_pty"),
            pty_cb.as_ref().unchecked_ref(),
        )
        .map_err(|e| format!("set env.t3_write_pty: {e:?}"))?;
        let pty_imports = Object::new();
        Reflect::set(&pty_imports, &JsValue::from_str("env"), &pty_env)
            .map_err(|e| format!("set pty imports: {e:?}"))?;

        init.set_integrity("sha256-XpTCp9w5PKsLQ76F2zGoG/LUo67rtlbK33eduER/Vl0=");
        let pty_resp_promise = window.fetch_with_str_and_init(&asset("canicodePty")?, &init);
        let pty_inst_promise = WebAssembly::instantiate_streaming(&pty_resp_promise, &pty_imports);
        let pty_inst_val = JsFuture::from(pty_inst_promise)
            .await
            .map_err(|e| format!("instantiateStreaming(ghostty-write-pty.wasm) failed: {e:?}"))?;
        let pty_instance: WebAssembly::Instance =
            Reflect::get(&pty_inst_val, &JsValue::from_str("instance"))
                .map_err(|e| format!("missing pty instance: {e:?}"))?
                .dyn_into()
                .map_err(|e| format!("pty instance cast failed: {e:?}"))?;
        let pty_fn = Reflect::get(&pty_instance.exports(), &JsValue::from_str("ghostty_write_pty"))
            .map_err(|e| format!("missing ghostty_write_pty export: {e:?}"))?;

        let table: WebAssembly::Table =
            Reflect::get(&exports, &JsValue::from_str("__indirect_function_table"))
                .map_err(|e| format!("missing __indirect_function_table: {e:?}"))?
                .dyn_into()
                .map_err(|e| format!("table cast failed: {e:?}"))?;
        // WebKit requires a separate set to canonicalize the trampoline's function type.
        let cb_idx = table.grow(1).map_err(|e| format!("table.grow: {e:?}"))?;
        let trampoline = pty_fn.dyn_into::<Function>().map_err(|_| "invalid trampoline")?;
        table.set(cb_idx, &trampoline).map_err(|e| format!("table.set: {e:?}"))?;
        let cb_idx = cb_idx as i32;
        let mut vt = Self {
            exports,
            memory,
            terminal: 0,
            render: 0,
            row_slot: 0,
            cell_slot: 0,
            scratch: 0,
            replay_mode,
            replies,
            _log_cb: log_cb,
            _pty_cb: pty_cb,
        };

        vt.scratch = vt.alloc(64)?;
        vt.row_slot = vt.alloc(4)?;
        vt.cell_slot = vt.alloc(4)?;
        let options = vt.scratch + 8;
        vt.write_mem(options, &cols.max(1).to_le_bytes());
        vt.write_mem(options + 2, &rows.max(1).to_le_bytes());
        vt.write_mem(options + 4, &2_000_u32.to_le_bytes());
        vt.check_ok(
            "ghostty_terminal_new",
            vt.call3("ghostty_terminal_new", 0, vt.scratch, options)?,
        )?;
        vt.terminal = vt.read_i32(vt.scratch);
        vt.check_ok(
            "ghostty_terminal_set(userdata)",
            vt.call3("ghostty_terminal_set", vt.terminal, 0, 1)?,
        )?;
        vt.check_ok(
            "ghostty_terminal_set(write_pty)",
            vt.call3("ghostty_terminal_set", vt.terminal, 1, cb_idx)?,
        )?;
        vt.check_ok(
            "ghostty_render_state_new",
            vt.call2("ghostty_render_state_new", 0, vt.scratch)?,
        )?;
        vt.render = vt.read_i32(vt.scratch);
        vt.check_ok(
            "ghostty_render_state_row_iterator_new",
            vt.call2("ghostty_render_state_row_iterator_new", 0, vt.row_slot)?,
        )?;
        vt.check_ok(
            "ghostty_render_state_row_cells_new",
            vt.call2("ghostty_render_state_row_cells_new", 0, vt.cell_slot)?,
        )?;
        vt.check_ok(
            "ghostty_terminal_resize",
            vt.call5("ghostty_terminal_resize", vt.terminal, cols.max(1) as i32, rows.max(1) as i32, 0, 0)?,
        )?;
        Ok(vt)
    }

    pub fn bracketed(&self) -> Result<bool, String> {
        self.check_ok("paste mode", self.call3("ghostty_terminal_mode_get", self.terminal, 2004, self.scratch)?)?;
        Ok(Uint8Array::new(&self.memory.buffer()).get_index(self.scratch as u32) != 0)
    }

    /// Resets terminal and replays history with PTY replies suppressed (matching `t3-terminal`).
    pub fn reset_and_write(&self, history: &[u8]) -> Result<(), String> {
        self.call1_void("ghostty_terminal_reset", self.terminal)?;
        self.replies.borrow_mut().clear();
        self.replay_mode.set(true);
        let res = self.write(history);
        self.replay_mode.set(false);
        res
    }

    /// Writes live PTY bytes into Ghostty VT, capturing any terminal query replies (e.g. DA1).
    pub fn write(&self, data: &[u8]) -> Result<(), String> {
        if data.is_empty() {
            return Ok(());
        }
        let len = i32::try_from(data.len()).map_err(|_| "VT chunk too large".to_owned())?;
        let ptr = self.alloc(len)?;
        self.write_mem(ptr, data);
        let call_res = self.call3_void("ghostty_terminal_vt_write", self.terminal, ptr, len);
        let _ = self.call2_void("ghostty_wasm_free_u8_array", ptr, len);
        call_res
    }

    pub fn take_replies(&self) -> Vec<Vec<u8>> {
        std::mem::take(&mut *self.replies.borrow_mut())
    }

    /// Snapshots visible non-empty text lines from Ghostty's render state.
    pub fn snapshot_lines(&self) -> Result<Vec<String>, String> {
        self.check_ok(
            "ghostty_render_state_update",
            self.call2("ghostty_render_state_update", self.render, self.terminal)?,
        )?;
        self.check_ok(
            "ghostty_render_state_get(row_iterator)",
            self.call3("ghostty_render_state_get", self.render, 4, self.row_slot)?,
        )?;
        let row_iter = self.read_i32(self.row_slot);

        let mut lines = Vec::new();
        while self.call1("ghostty_render_state_row_iterator_next", row_iter)? != 0 {
            self.check_ok(
                "ghostty_render_state_row_get(cells)",
                self.call3("ghostty_render_state_row_get", row_iter, 3, self.cell_slot)?,
            )?;
            let cell_iter = self.read_i32(self.cell_slot);
            let mut line = String::new();
            while self.call1("ghostty_render_state_row_cells_next", cell_iter)? != 0 {
                self.check_ok(
                    "ghostty_render_state_row_cells_get(grapheme_len)",
                    self.call3("ghostty_render_state_row_cells_get", cell_iter, 3, self.scratch)?,
                )?;
                let grapheme_len = self.read_i32(self.scratch);
                if grapheme_len <= 0 {
                    line.push(' ');
                    continue;
                }
                let byte_len = grapheme_len.saturating_mul(4);
                let g_ptr = self.alloc(byte_len)?;
                let res = self.call3("ghostty_render_state_row_cells_get", cell_iter, 4, g_ptr);
                if res.is_ok_and(|s| s == 0) {
                    let raw = self.read_mem(g_ptr, byte_len as usize);
                    for &chunk in raw.as_chunks::<4>().0 {
                        let cp = u32::from_le_bytes(chunk);
                        if let Some(ch) = char::from_u32(cp) {
                            line.push(ch);
                        }
                    }
                }
                let _ = self.call2_void("ghostty_wasm_free_u8_array", g_ptr, byte_len);
            }
            lines.push(line.trim_end().to_owned());
        }
        while lines.last().is_some_and(String::is_empty) {
            lines.pop();
        }
        Ok(lines)
    }

    fn export_fn(&self, name: &str) -> Result<Function, String> {
        Reflect::get(&self.exports, &JsValue::from_str(name))
            .map_err(|e| format!("missing export {name}: {e:?}"))?
            .dyn_into::<Function>()
            .map_err(|_| format!("export {name} is not a function"))
    }

    fn alloc(&self, len: i32) -> Result<i32, String> {
        let ptr = self.call1("ghostty_wasm_alloc_u8_array", len)?;
        if ptr <= 0 {
            return Err("ghostty_wasm_alloc_u8_array returned null".to_owned());
        }
        Ok(ptr)
    }

    fn write_mem(&self, ptr: i32, bytes: &[u8]) {
        let view = Uint8Array::new(&self.memory.buffer());
        view.subarray(ptr as u32, (ptr as u32) + (bytes.len() as u32))
            .copy_from(bytes);
    }

    fn read_mem(&self, ptr: i32, len: usize) -> Vec<u8> {
        let view = Uint8Array::new(&self.memory.buffer());
        view.subarray(ptr as u32, (ptr as u32) + (len as u32)).to_vec()
    }

    fn read_i32(&self, ptr: i32) -> i32 {
        let b = self.read_mem(ptr, 4);
        i32::from_le_bytes([b[0], b[1], b[2], b[3]])
    }

    fn check_ok(&self, op: &str, status: i32) -> Result<(), String> {
        if status == 0 {
            Ok(())
        } else {
            Err(format!("{op} returned status {status}"))
        }
    }

    fn call1(&self, name: &str, a: i32) -> Result<i32, String> {
        let f = self.export_fn(name)?;
        f.call1(&JsValue::NULL, &JsValue::from_f64(a as f64))
            .map_err(|e| format!("{name} trap: {e:?}"))?
            .as_f64()
            .map(|n| n as i32)
            .ok_or_else(|| format!("{name} did not return number"))
    }

    fn call1_void(&self, name: &str, a: i32) -> Result<(), String> {
        let f = self.export_fn(name)?;
        f.call1(&JsValue::NULL, &JsValue::from_f64(a as f64))
            .map_err(|e| format!("{name} trap: {e:?}"))?;
        Ok(())
    }

    fn call2(&self, name: &str, a: i32, b: i32) -> Result<i32, String> {
        let f = self.export_fn(name)?;
        f.call2(&JsValue::NULL, &JsValue::from_f64(a as f64), &JsValue::from_f64(b as f64))
            .map_err(|e| format!("{name} trap: {e:?}"))?
            .as_f64()
            .map(|n| n as i32)
            .ok_or_else(|| format!("{name} did not return number"))
    }

    fn call2_void(&self, name: &str, a: i32, b: i32) -> Result<(), String> {
        let f = self.export_fn(name)?;
        f.call2(&JsValue::NULL, &JsValue::from_f64(a as f64), &JsValue::from_f64(b as f64))
            .map_err(|e| format!("{name} trap: {e:?}"))?;
        Ok(())
    }

    fn call3(&self, name: &str, a: i32, b: i32, c: i32) -> Result<i32, String> {
        let f = self.export_fn(name)?;
        f.call3(
            &JsValue::NULL,
            &JsValue::from_f64(a as f64),
            &JsValue::from_f64(b as f64),
            &JsValue::from_f64(c as f64),
        )
        .map_err(|e| format!("{name} trap: {e:?}"))?
        .as_f64()
        .map(|n| n as i32)
        .ok_or_else(|| format!("{name} did not return number"))
    }

    fn call3_void(&self, name: &str, a: i32, b: i32, c: i32) -> Result<(), String> {
        let f = self.export_fn(name)?;
        f.call3(
            &JsValue::NULL,
            &JsValue::from_f64(a as f64),
            &JsValue::from_f64(b as f64),
            &JsValue::from_f64(c as f64),
        )
        .map_err(|e| format!("{name} trap: {e:?}"))?;
        Ok(())
    }

    fn call5(&self, name: &str, a: i32, b: i32, c: i32, d: i32, e: i32) -> Result<i32, String> {
        let f = self.export_fn(name)?;
        let args = js_sys::Array::new();
        for v in [a, b, c, d, e] {
            args.push(&JsValue::from_f64(v as f64));
        }
        f.apply(&JsValue::NULL, &args)
            .map_err(|err| format!("{name} trap: {err:?}"))?
            .as_f64()
            .map(|n| n as i32)
            .ok_or_else(|| format!("{name} did not return number"))
    }
}
