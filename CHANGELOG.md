# Changelog

## [Unreleased]

### Added

- Preview a plan from an unsent draft or a proposed plan, check its dependencies and prepare it for execution.
- Try the Rust builds with the `candidate-` Nix packages. The default CLI, server, desktop and Home Manager packages still use the bridge.
- The upstream watcher still imports later scans when an archive is missing or invalid. Automatic integration waits for continuous run history and all missing scans. To restore a saved scan, use `--manifest FILE --recover RUN:ATTEMPT[:ARTIFACT]` with the exact key the watcher reports.
- Publish web and desktop themes and set the environment default with Home Manager. The same module manages server preferences, client settings and keybindings.
- Press **Ctrl+Shift+N** and choose **Thread type → Autopilot** to review unsettled threads. Autopilot can delegate individual reviews and suggests what to settle, continue, wait for or review manually. Configure its system prompt and both models in **Settings → Threads → Autopilot** or with Nix (`programs.canicode.autopilot` or `services.canicode.autopilot`: `systemPrompt`, `orchestratorModel` and `suborchestratorModel`). Each model takes an `instanceId` and a `model`. Workers follow the latest authorized request in each thread. Nothing starts or settles automatically.
- Change how many runs remain in an active loop from the composer, the loop banner, or `/loop N`. The current run keeps its prompt.
- Delegate a batch of tasks with a choice of one completion notification for the group or one per child. Only coordinators can delegate further.
- Configure policy packs and managed Oh My Pi sessions to check model selection, effort, and usage. Paperclip can bind an implementation run to a signed task snapshot.
- Install a Linux desktop launcher and icons through Nix. In managed mode, the desktop leaves server startup and shutdown to the service.
- Linux servers can now start on demand with systemd socket activation and stop after five idle minutes. Active terminals and background work keep the server running.
- Android phone streams now use AV1 or HEVC when the phone has a hardware encoder and the viewer supports it. Otherwise they use H.264.

### Changed

- Headless previews and HTML rendering now request GPU acceleration.
- The chat minimap highlights all visible turns. Streaming replies reuse unchanged rows, and typing in a plain draft skips attachment processing.
- Android releases now require the configured production signing certificate. A missing key stops publication instead of shipping a debug-signed APK.
- On Linux, window controls sit in the app header. Local file links open in the default app. Ctrl-click to use your preferred editor.
- The sidebar shows `OPs` for threads waiting on an operations request.

### Fixed

- The upstream watcher now reports security alerts on cherry-picked patches and recovers older advisories missed by earlier scans.
- Projects opened through a symlink can run plans that use registered sibling repositories.
- `desktop connect` now renews credentials without changing custom routes or labels, even when HTTP and WebSocket paths differ or the catalog came from an older desktop build.
- Pushing a correction to an upstream port now starts a separate review for the new commit, even if the original review is already open. Other ports can still advance.
- Automatic integration waits for missing artifact listings even when a recent scan is cached.
- Read-only Neon 4 reviews can use Extra thinking when the host’s isolated Oh My Pi worker supports it.
- Searching `orchestrator_capabilities` for `neon-4` or `neon-4 extra` now finds the Oh My Pi model and shows its actual review permissions.
- “Pass ONLY” limits the review prompt without blocking read-only checkout access. Explicit supplied-only reviews still require no checkout or tools.
- Scoped Oh My Pi coordinators can discover and call delegation tools when the client uses stateless MCP.
- On Linux, clicking or dragging the right scrollbar no longer resizes the window.
- The `OPs` badge clears when Canix starts an operation, even if the operation never reports a result. It returns if Canix queues the operation for approval again.
- Restoring a settled thread reveals it in the sidebar, even outside the folder preview.
- Text selection in WebKit no longer highlights the gaps between blocks.
- Capturing a checkpoint after a failed run preserves the failure status.
- Pasting a Canicode pairing link into the mobile app’s Address field fills in the server address and pairing code.
- Choose a model in Settings even when connected environments have different defaults.
- Skip optional questions in provider forms without cancelling the request.
- Claude and Pi use approved workspace settings for text generation. Claude also rechecks the checkout before applying a pending selection.
- Linux desktop previews can display inline HTML and play media through WebKit.
