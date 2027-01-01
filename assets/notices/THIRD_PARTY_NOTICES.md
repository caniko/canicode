# Third-party notices

`vendor/accesskit_atspi_common/` is AccessKit's AT-SPI translation layer 0.19.1 at commit c88605b96d04431f9c3c792464a0f2f253480e94, used under Apache-2.0 or MIT. Its license files and Chromium-derived code notice are retained in that directory. The local patches keep disabled buttons and menu items from reporting AT-SPI Enabled and Sensitive states, and expose expandable controls with their actual expanded state.

`crates/t3-client/src/{error,http,projection,rpc}.rs` and `crates/t3-client/src/rpc/` derive from [t3term](https://github.com/krishhgg/t3term) (commit d1d33e8), used under the MIT License:

```
MIT License

Copyright (c) 2026 Krish Garg

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

`vendor/gpui-pre-linux/` is `gpui-pre-linux` 0.3.12 from [Zed](https://github.com/zed-industries/zed), used under the Apache License 2.0 (`vendor/gpui-pre-linux/LICENSE-APACHE`). It is patched in through `[patch.crates-io]` with local fixes: X11 windows ask wgpu for the `Immediate` present mode (`src/linux/x11/window.rs`), as Wayland windows already ask for `Mailbox`. With the default `Fifo`, presenting a frame blocks the main thread until the next vblank, so key events wait behind it; on an X server whose vblank is slow (no monitor connected, about 1 Hz), typing through XIM falls seconds behind. GPUI paces frames with its own timer at the screen's refresh rate, so `Immediate` does not render more often. X11 accessibility coordinates use the same full client-window origin as GPUI elements, including client-side decoration padding.

`crates/t3code-gpui/assets/InterVariable.ttf` is Inter 4.1 by the Inter Project Authors, distributed under the SIL Open Font License 1.1. The license is in `crates/t3code-gpui/assets/Inter-LICENSE.txt`. Source: https://github.com/rsms/inter/tree/v4.1.

Provider icon SVGs and the stop glyph derive from T3 Code `apps/web/src/components/Icons.tsx` and `ComposerPrimaryActions.tsx` at commit 322f6544df. The relationship graph in `crates/t3code-gpui/src/lineage.rs` and its generated oracle fixture derive from `packages/client-runtime/src/state/threadRelationships.ts` at commit 24e77473ecf41bc1f7142529c7911c1c1aae1d76. The native Lineage controls follow `apps/web/src/components/chat/ThreadRelationshipsControl.tsx` at the same revision.

`crates/t3code-gpui/assets/settings-themes.json` derives from `packages/shared/src/themePalettes.ts`, converted to sRGB with `apps/web/src/themePalette.ts`, at the same revision. `crates/t3code-gpui/assets/settings-theme-previews.json` follows `packages/shared/src/themePreview.ts` and `ThemePreviewCircles.tsx`; the wireframes follow `ThemeWireframe.tsx`; contrast follows the Oklab and sRGB rules in `apps/web/src/index.css`. The Appearance theme controls follow `apps/web/src/components/settings/ThemeSettings.tsx`.

The subagent name and prompt helpers derive from `packages/client-runtime/src/state/{subagentDisplay,subagentRuntime}.ts`, and `Connection::stop_subagent` follows `packages/client-runtime/src/operations/commands.ts`, at that same T3 Code revision.

```text
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

`vendor/gpui-pre-wgpu/` is `gpui-pre-wgpu` 0.3.12, distributed under Apache-2.0 (`vendor/gpui-pre-wgpu/LICENSE-APACHE`). The local patch preserves each selected font's effective weight across shaping, metrics, fallback, rasterization and glyph-cache identities. Variable fonts use the requested weight within their supported axis range; static faces retain their actual weight.

`crates/t3code-gpui/tests/fixtures/FiraMono-Medium.ttf` is copied from the `cosmic-text` 0.19.0 test fonts. It is distributed under the SIL Open Font License 1.1, included as `FiraMono-LICENSE` in that directory.

## GPUI accessibility cache

`vendor/gpui-pre/` is `gpui-pre` 0.3.12, distributed under Apache-2.0 (`vendor/gpui-pre/LICENSE-APACHE`). The local patch replays accessible nodes, focus mappings, bounds and action listeners together with cached view prepaint data. It preserves the accessible tree when a pane reuses its rendering cache. Window bounds reach the platform adapter with each accessible update. Text inputs with exposed values gain a synthetic text run so AT-SPI can read their content.

## T3 Code interface

Interface behavior, permission labels and descriptions are based on [T3 Code](https://github.com/pingdotgg/t3code/tree/24e77473ecf41bc1f7142529c7911c1c1aae1d76), including `apps/web/src/components/chat/runtimeModeConfig.ts` and `ComposerFooterControls.tsx`. Editor icon SVGs in `crates/t3code-gpui/assets/editors` derive from `apps/web/src/components/Icons.tsx` and `JetBrainsIcons.tsx` at that revision. T3 Code is distributed under the MIT License:

```text
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## GPUI component menus

`vendor/gpui-component/` is `gpui-component` 0.9.1, distributed under Apache-2.0 (`vendor/gpui-component/LICENSE-APACHE`). Custom popup menu items expose an explicit accessible label alongside their custom content. Buttons can expose expanded state and opt into an inset keyboard focus ring.

The assistant message metadata and copy behavior in `crates/t3code-gpui/src/{timeline,row_view,markdown_directives,timestamp}.rs` derive from T3 Code `apps/web/src/components/chat/{TimelineAssistantRows,MessageCopyButton}.tsx`, `apps/web/src/timestampFormat.ts`, and `packages/shared/src/{codexMarkdownDirectives,codexFileCitations,codexArtifactTemplates}.ts` at source revision `24e77473ecf41bc1f7142529c7911c1c1aae1d76`, under the T3 Tools Inc. MIT License reproduced above.

ICU4X date/time formatting and its Unicode/CLDR data are distributed under the Unicode License V3, reproduced in `crates/t3code-gpui/assets/licenses/Unicode-3.0.txt` and installed with the application notices.

## Sidebar provider display

`crates/t3code-gpui/src/shell_presentation.rs` derives the display-facing shell fields from T3 Code's `packages/client-runtime/src/state/models.ts` and `packages/shared/src/orchestrationV2PendingBackgroundWork.ts` at the same revision, under the same MIT License. Its oracle executes the original presentation functions and checks the actual sidebar-entry conversion from raw server shells.

The display rules in `crates/t3code-gpui/src/provider_display.rs` derive from T3 Code's `packages/client-runtime/src/state/{providerInstanceDisplay,models}.ts`, `apps/web/src/providerInstances.ts`, and `packages/contracts/src/server.ts` at revision `24e77473ecf41bc1f7142529c7911c1c1aae1d76`. The activity timestamps and compact labels derive from `packages/client-runtime/src/state/threadSort.ts`, `apps/web/src/timestampFormat.ts` and `apps/web/src/components/sidebar/SidebarThreadRow.tsx`. Provider and machine SVGs in `crates/t3code-gpui/assets/providers/` are extracted from that revision's `packages/provider-*/src/client.ts`, `apps/web/src/components/Icons.tsx` and `EnvironmentMachineIcon.tsx`. They retain the T3 Tools Inc. MIT License reproduced above; Simple Icons marks in `Icons.tsx` are CC0. `assets/providers/sources.json` records source hashes, and `tools/parity/provider_assets.mjs` reproduces the embedded theme variants.

## Terminal engine

`crates/t3-terminal/assets/ghostty-vt.wasm` is the MIT-licensed Ghostty VT module at revision `9f62873bf195e4d8a762d768a1405a5f2f7b1697`, obtained from T3 Code source `24e77473ecf41bc1f7142529c7911c1c1aae1d76`. Its unchanged license is `assets/notices/Ghostty-LICENSE`. The artifact SHA-256 is `51b016a6aa3c29ead71c7c8acf8c01d43b064bae19957a9c9f9e2bf469267629`. The Rust ABI adapter in `crates/t3-terminal/` derives from T3 Code's `apps/web/src/terminal/ghostty/{core,runtime}.ts`, under the T3 Tools Inc. MIT License reproduced above. Wasmtime is distributed under Apache-2.0 WITH LLVM-exception.

The separate T3 Code PTY callback `crates/t3-terminal/assets/ghostty-write-pty.wasm` (SHA-256 `5e94c2a7dc393cab0b43be85db31a81bf2d4a3aeebb656cadf779db8447f565d`) comes from `apps/web/scripts/ghostty-write-pty.zig` at `acf761b2f511e1918260a8043e151bbc2849e29a`. Its source and Zig 0.17.0 build recipe live in `crates/t3-terminal/tools/`.

The native Snooze state, preset scheduling, custom date/duration input and editor behavior follow `packages/client-runtime/src/state/threadSettled.ts` and `apps/web/src/components/{CustomSnoozeDialog,settings/SnoozePresetsSettings}.tsx` in T3 Code at revision `24e77473ecf41bc1f7142529c7911c1c1aae1d76`. Sidebar status, receding and unread logic follow `apps/web/src/components/Sidebar.logic.ts`, and work timers follow `packages/client-runtime/src/state/models.ts`, at the same revision, under the T3 Tools Inc. MIT notice retained above. Generated oracle fixtures retain source hashes.

`vendor/gpui-base/` is GPUI Kit 0.9.1, distributed under Apache-2.0 with its original license retained. The local number-input patch leaves keyboard/accessibility focus with a supplied editable input, so the outer spinbutton and inner editor do not both claim the same focus. `AlertDialog` forwards its accessible label to the dialog root.

The thread cleanup undo plans, hosted reference escaping and current pull request selection in `crates/t3code-gpui/src/app/thread_commands.rs` derive from T3 Code at revision `24e77473ecf41bc1f7142529c7911c1aae1d76`, under the T3 Tools Inc. MIT License reproduced above.

The minimap geometry in `crates/t3code-gpui/src/app/minimap.rs` follows T3 Code `MessagesTimeline.logic.ts` at revision `24e77473ecf41bc1f7142529c7911c1aae1d76`, under the T3 Tools Inc. MIT License reproduced above.

## Mathematical and Mermaid diagrams

RaTeX 0.1.16 (`ratex-parser`, `ratex-layout`, `ratex-types`, and `ratex-svg`) renders equations with embedded KaTeX glyph outlines. Its MIT license is retained in `crates/t3code-gpui/assets/licenses/RaTeX-MIT.txt`; the font notices and SIL Open Font License 1.1 are retained alongside it as `KaTeX-fonts-NOTICE.txt` and `SIL-OFL-1.1.txt`.

Pelago 0.1.0 at revision `12676af43b6e9cd5046f5af0403a3666329eb001` renders Mermaid diagrams in Rust. It derives from Obsidian Pele; both copyright notices and its MIT license are retained in `crates/t3code-gpui/assets/licenses/Pelago-MIT.txt`.

## Syntax palettes

`crates/t3code-gpui/assets/pierre-{light,dark}.json` are syntax palettes from `@pierre/highlights` 0.2.0 (`@pierre/theme`, distributed under Apache-2.0) and derive from `primer/github-vscode-theme` (MIT). The Apache-2.0 license and MIT attribution notice are retained in `crates/t3code-gpui/assets/PIERRE-LICENSE` and `crates/t3code-gpui/assets/PIERRE-NOTICE.md` and installed with the application notices.
