use std::collections::BTreeMap;

use sha2::{Digest, Sha256};
use wasmparser::types::{EntityType, TypesRef};
use wasmparser::{GlobalType, MemoryType, RefType, TableType, ValType, Validator};

const VT: &[u8; 630_932] = include_bytes!("../assets/ghostty-vt.wasm");
const PTY: &[u8; 137] = include_bytes!("../assets/ghostty-write-pty.wasm");

fn assert_function(types: TypesRef<'_>, name: &str, ty: EntityType, args: &[ValType], results: &[ValType]) {
    let EntityType::Func(id) = ty else {
        panic!("expected a function for {name}, got {ty:?}");
    };
    let function = types[id].unwrap_func();
    assert_eq!(function.params(), args, "{name} parameters");
    assert_eq!(function.results(), results, "{name} results");
}

fn exports<'a>(types: TypesRef<'a>, import: &str, args: &[ValType], pages: u64) -> BTreeMap<&'a str, EntityType> {
    let mut imports = types.core_imports().unwrap();
    let (module, name, ty) = imports.next().expect("missing host function");
    // An exact singleton also rejects duplicate imports and every WASI namespace.
    assert_eq!((module, name), ("env", import));
    assert_function(types, name, ty, args, &[]);
    assert!(imports.next().is_none(), "unexpected import");

    let mut exports: BTreeMap<_, _> = types.core_exports().unwrap().collect();
    let Some(EntityType::Memory(memory)) = exports.remove("memory") else {
        panic!("expected exported memory");
    };
    assert_eq!(memory, MemoryType {
        memory64: false,
        shared: false,
        initial: pages,
        maximum: None,
        page_size_log2: None,
    });
    exports
}

#[test]
fn write_pty_integrity() {
    assert_eq!(format!("{:x}", Sha256::digest(PTY)), "5e94c2a7dc393cab0b43be85db31a81bf2d4a3aeebb656cadf779db8447f565d");
    assert_pty_abi(PTY);
}

fn assert_pty_abi(bytes: &[u8]) {
    let types = Validator::new().validate_all(bytes).unwrap();
    let types = types.as_ref();
    let args = [ValType::I32; 4];
    let mut exports = exports(types, "t3_write_pty", &args, 16);
    let Some(EntityType::Global(stack)) = exports.remove("__stack_pointer") else {
        panic!("expected exported stack pointer");
    };
    assert_eq!(stack, GlobalType { content_type: ValType::I32, mutable: true, shared: false });
    let name = "ghostty_write_pty";
    assert_function(types, name, exports.remove(name).unwrap(), &args, &[]);
    assert!(exports.is_empty(), "unexpected exports: {exports:?}");
}

#[test]
fn vt_integrity() {
    assert_eq!(format!("{:x}", Sha256::digest(VT)), "51b016a6aa3c29ead71c7c8acf8c01d43b064bae19957a9c9f9e2bf469267629");
    const REVISION: &[u8] = b"9f62873bf195e4d8a762d768a1405a5f2f7b1697";
    assert!(VT.windows(REVISION.len()).any(|window| window == REVISION));
    assert_vt_abi(VT);
}

fn assert_vt_abi(bytes: &[u8]) {
    use ValType::{I32, I64};
    let types = Validator::new().validate_all(bytes).unwrap();
    let types = types.as_ref();
    let mut exports = exports(types, "log", &[I32; 2], 20);
    let Some(EntityType::Table(table)) = exports.remove("__indirect_function_table") else {
        panic!("expected exported function table");
    };
    assert_eq!(table, TableType {
        element_type: RefType::FUNCREF,
        table64: false,
        initial: 38,
        maximum: None,
        shared: false,
    });

    // Frozen Ghostty 9f62873b exports grouped by signature, including functions we don't call.
    let mut check = |args: &[ValType], results: &[ValType], names: &str| {
        for suffix in names.split_whitespace() {
            let name = format!("ghostty_{suffix}");
            let ty = exports.remove(name.as_str()).unwrap_or_else(|| panic!("missing {name}"));
            assert_function(types, &name, ty, args, results);
        }
    };
    check(&[], &[I32], "type_json wasm_alloc_opaque wasm_alloc_u8 wasm_alloc_sgr_attribute wasm_alloc_usize");
    check(&[I32], &[], "
        key_event_free key_encoder_free mouse_event_free mouse_event_clear_button
        mouse_encoder_free mouse_encoder_reset osc_free osc_reset
        style_default sgr_free sgr_reset formatter_free
        render_state_row_cells_free render_state_free terminal_free terminal_reset
        selection_gesture_event_free kitty_graphics_placement_iterator_free tracked_grid_ref_free
        wasm_free_opaque wasm_free_u8 wasm_free_sgr_attribute render_state_row_iterator_free wasm_free_usize");
    check(&[I32], &[I32], "
        key_event_get_action key_event_get_key key_event_get_mods key_event_get_consumed_mods
        key_event_get_composing key_event_get_unshifted_codepoint osc_command_type style_is_default
        sgr_attribute_tag sgr_attribute_value render_state_row_iterator_next render_state_row_cells_next
        kitty_graphics_placement_next tracked_grid_ref_has_value wasm_alloc_u8_array wasm_alloc_u16_array
        mouse_event_get_action mouse_event_get_mods");
    check(&[I32; 2], &[], "
        key_event_set_action key_event_set_key key_event_set_mods key_event_set_consumed_mods
        key_event_set_composing key_event_set_unshifted_codepoint key_encoder_setopt_from_terminal
        mouse_event_set_button mouse_event_set_position mouse_event_get_position
        mouse_encoder_setopt_from_terminal osc_next terminal_scroll_viewport selection_gesture_free
        selection_gesture_reset wasm_free_u8_array wasm_free_u16_array mouse_event_set_mods mouse_event_set_action");
    check(&[I32; 2], &[I32], "
        key_event_new key_event_get_utf8 key_encoder_new mouse_event_new
        mouse_event_get_button mouse_encoder_new osc_new osc_end
        paste_is_safe sys_set sgr_new sgr_next sgr_unknown_full sgr_unknown_partial
        render_state_new render_state_update render_state_colors_get render_state_row_cells_new
        render_state_row_cells_select terminal_select_all selection_gesture_new kitty_graphics_image
        kitty_graphics_placement_iterator_new grid_ref_cell grid_ref_row grid_ref_style
        tracked_grid_ref_snapshot build_info alloc render_state_row_iterator_new");
    check(&[I32; 3], &[], "key_event_set_utf8 key_encoder_setopt mouse_encoder_setopt terminal_vt_write free");
    check(&[I32; 3], &[I32], "
        osc_command_data render_state_get render_state_set render_state_row_get
        render_state_row_set render_state_row_cells_get terminal_new terminal_set
        terminal_mode_get terminal_mode_set terminal_get terminal_select_word
        terminal_select_word_between terminal_select_line terminal_select_output terminal_selection_adjust
        terminal_selection_order selection_gesture_event_new selection_gesture_event_set terminal_grid_ref
        terminal_grid_ref_track kitty_graphics_get kitty_graphics_image_get kitty_graphics_placement_iterator_set
        kitty_graphics_placement_get tracked_grid_ref_point tracked_grid_ref_set");
    check(&[I32; 4], &[], "color_rgb_get");
    check(&[I32; 4], &[I32], "
        focus_encode sgr_set_params formatter_terminal_new formatter_format_buf
        formatter_format_alloc terminal_selection_ordered terminal_selection_contains terminal_selection_equal
        selection_gesture_event selection_gesture_get terminal_point_from_grid_ref kitty_graphics_placement_rect
        kitty_graphics_placement_render_info grid_ref_graphemes grid_ref_hyperlink_uri");
    check(&[I32; 5], &[I32], "
        key_encoder_encode mouse_encoder_encode mode_report_encode size_report_encode
        terminal_selection_format_buf terminal_selection_format_alloc render_state_get_multi
        render_state_row_get_multi render_state_row_cells_get_multi terminal_resize terminal_get_multi
        kitty_graphics_image_get_multi kitty_graphics_placement_get_multi kitty_graphics_placement_pixel_size
        kitty_graphics_placement_grid_size kitty_graphics_placement_viewport_pos");
    check(&[I32; 6], &[I32], "paste_encode selection_gesture_get_multi kitty_graphics_placement_source_rect");
    check(&[I32; 6], &[], "sys_log_stderr");
    check(&[I64, I32, I32], &[I32], "cell_get row_get");
    check(&[I64, I32, I32, I32, I32], &[I32], "cell_get_multi row_get_multi");
    assert!(exports.is_empty(), "unexpected exports: {exports:?}");
}

// Inputs and expected cells/replies from conao3/rust-t3code-gpui @ 00b70cc7,
// crates/t3-terminal/tests/fixtures/original-terminal.json.
#[cfg(not(target_family = "wasm"))]
mod fixtures {
    use anyhow::Result;
    use t3_terminal::{Key, KeyAction, Mouse, MouseAction, Snapshot, TerminalRuntime};

    fn lines(snapshot: &Snapshot) -> Vec<String> {
        snapshot.rows.iter().map(|row| {
            row.iter().map(|cell| if cell.text.is_empty() { " " } else { &cell.text })
                .collect::<String>().trim_end().to_owned()
        }).collect()
    }

    macro_rules! suite {
        ($name:ident, $engine:expr) => {
            mod $name {
                use super::*;

                #[test]
                fn partial_utf8_csi_osc() -> Result<()> {
                    let mut vt = $engine.spawn_vt(12, 4)?;
                    vt.write(&[230, 151])?;
                    vt.write(&[165, 230, 156, 172])?;
                    vt.write(b"\x1b[3")?;
                    vt.write("1m赤\x1b[0m\x1b]8;;https://example.com\x1b".as_bytes())?;
                    vt.write(b"\\link\x1b]8;;\x1b\\")?;
                    let snapshot = vt.snapshot()?;
                    assert_eq!(lines(&snapshot), ["日 本 赤 link", "", "", ""]);
                    assert_eq!(snapshot.cursor, Some((10, 0)));
                    assert_eq!(snapshot.rows[0][4].foreground, [204, 102, 102]);
                    assert_eq!(vt.hyperlink_at(6, 0)?.as_deref(), Some("https://example.com"));
                    assert_eq!(vt.hyperlink_at(4, 0)?, None);
                    Ok(())
                }

                #[test]
                fn unicode_styles_wrap() -> Result<()> {
                    let mut vt = $engine.spawn_vt(12, 4)?;
                    vt.write("a界\u{1f642}e\u{301}\r\n\x1b[1;3;4;7;9;53mstyle\x1b[0m".as_bytes())?;
                    let first = vt.snapshot()?;
                    assert_eq!(lines(&first), ["a界 \u{1f642} e\u{301}", "style", "", ""]);
                    assert_eq!(first.cursor, Some((5, 1)));
                    let cell = &first.rows[1][0];
                    assert!(cell.bold && cell.italic && cell.underline && cell.strikethrough && cell.overline);
                    assert_eq!((cell.foreground, cell.background), ([0; 3], [245; 3]));
                    assert_eq!(vt.snapshot()?, first);
                    vt.write(b"\r\n\x1b[2;31;44mdim\x1b[0m\r\nlong long long long word")?;
                    let next = vt.snapshot()?;
                    assert_eq!(lines(&next), ["style", "dim", "long long lo", "ng long word"]);
                    assert_eq!(next.cursor, Some((11, 3)));
                    assert_eq!(next.rows[1][0].foreground, [174, 125, 136]);
                    assert_eq!(next.rows[1][0].background, [129, 162, 190]);
                    Ok(())
                }

                #[test]
                fn combining_grapheme_and_cursor() -> Result<()> {
                    let mut vt = $engine.spawn_vt(12, 4)?;
                    let grapheme = format!("e{}", "\u{301}".repeat(64));
                    vt.write(format!("{grapheme}界\u{1f642}\x1b[5 q").as_bytes())?;
                    let visible = vt.snapshot()?;
                    assert_eq!(visible.rows[0][0].text, grapheme);
                    assert_eq!(visible.cursor, Some((5, 0)));
                    vt.write(b"\x1b[?25l")?;
                    assert_eq!(vt.snapshot()?.cursor, None);
                    vt.write(b"\x1b[?25h\x1b[6 q")?;
                    assert_eq!(vt.snapshot()?, visible);
                    Ok(())
                }

                #[test]
                fn query_replay() -> Result<()> {
                    let mut vt = $engine.spawn_vt(12, 4)?;
                    vt.write(b"\x1b[5n\x1b[6n")?;
                    assert_eq!(vt.take_replies(), [b"\x1b[0n".as_slice(), b"\x1b[1;1R"]);
                    vt.reset_and_write(b"old\x1b[5n\x1b[6n")?;
                    assert!(vt.take_replies().is_empty());
                    let replay = vt.snapshot()?;
                    assert_eq!(lines(&replay), ["old", "", "", ""]);
                    assert_eq!(replay.cursor, Some((3, 0)));
                    vt.write(b"\x1b[5n")?;
                    assert_eq!(vt.take_replies(), [b"\x1b[0n"]);
                    Ok(())
                }

                #[test]
                fn keyboard_paste_mouse() -> Result<()> {
                    let mut vt = $engine.spawn_vt(12, 4)?;
                    let left = Key {
                        key: 76, mods: 2, consumed_mods: 0, unshifted_codepoint: 0,
                        text: "", action: KeyAction::Press, composing: false,
                    };
                    assert_eq!(vt.encode_key(left)?, b"\x1b[1;5D");
                    assert_eq!(vt.encode_key(Key { key: 77, ..left })?, b"\x1b[1;5C");
                    assert_eq!(vt.encode_key(Key { key: 68, mods: 0, ..left })?, b"\x1b[3~");
                    let text = "hello\n日本語\r\n";
                    assert_eq!(vt.encode_paste(text)?, "hello\r日本語\r\r".as_bytes());
                    vt.write(b"\x1b[?2004h\x1b[?1006h\x1b[?1000h")?;
                    assert_eq!(vt.encode_paste(text)?, "\x1b[200~hello\n日本語\r\n\x1b[201~".as_bytes());
                    for action in [MouseAction::Press, MouseAction::Release, MouseAction::Motion] {
                        assert!(vt.encode_mouse(Mouse {
                            action, button: Some(0), mods: 0, x: 12., y: 14., screen_width: 96, screen_height: 72,
                            cell_width: 8, cell_height: 18, padding: [4; 4], any_button_pressed: false,
                        })?.is_empty());
                    }
                    vt.write(b"\x1b[>11u")?;
                    let a = Key { key: 20, mods: 0, unshifted_codepoint: 97, text: "a", ..left };
                    assert_eq!(vt.encode_key(a)?, b"\x1b[97u");
                    assert_eq!(vt.encode_key(Key { action: KeyAction::Repeat, ..a })?, b"\x1b[97;1:2u");
                    assert_eq!(vt.encode_key(Key { action: KeyAction::Release, ..a })?, b"\x1b[97;1:3u");
                    assert_eq!(vt.encode_key(left)?, b"\x1b[1;5:1D");
                    let upper = Key { mods: 1, consumed_mods: 1, text: "A", ..a };
                    assert_eq!(vt.encode_key(upper)?, b"\x1b[97;2u");
                    assert_eq!(vt.encode_key(Key { key: 7, unshifted_codepoint: 49, text: "!", ..upper })?, b"\x1b[49;2u");
                    Ok(())
                }

                #[test]
                fn independent_memory_replies_and_resize() -> Result<()> {
                    let mut a = $engine.spawn_vt(12, 4)?;
                    let mut b = $engine.spawn_vt(12, 4)?;
                    a.write(b"hello world\r\nsecond line\x1b[6n")?;
                    b.reset_and_write(b"other\x1b[6n")?;
                    assert_eq!(lines(&a.snapshot()?), ["hello world", "second line", "", ""]);
                    assert_eq!(lines(&b.snapshot()?), ["other", "", "", ""]);
                    assert!(b.take_replies().is_empty());
                    assert_eq!(a.take_replies(), [b"\x1b[2;12R"]);
                    assert!(a.take_replies().is_empty());
                    a.resize(8, 3)?;
                    assert_eq!(lines(&a.snapshot()?), ["rld", "second l", "ine"]);
                    drop(a);
                    b.write(b"!\x1b[6n")?;
                    assert_eq!(lines(&b.snapshot()?), ["other!", "", "", ""]);
                    assert_eq!(b.take_replies(), [b"\x1b[1;7R"]);
                    Ok(())
                }
            }
        };
    }

    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    suite!(wasmtime, t3_terminal::WasmtimeRuntime);
    #[cfg(any(target_os = "android", feature = "wasmi-backend"))]
    suite!(wasmi, t3_terminal::WasmiRuntime);
}
