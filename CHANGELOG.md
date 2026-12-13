# Changelog

## [Unreleased]

### Added

- Change how many runs remain in an active loop from the composer, the loop banner, or `/loop N`. The current run keeps its prompt.
- Delegate a batch of tasks with a choice of one completion notification for the group or one per child. Only coordinators can delegate further.
- Configure policy packs and managed Oh My Pi sessions to check model selection, effort, and usage. Paperclip can bind an implementation run to a signed task snapshot.
- Install a Linux desktop launcher and icons through Nix. In managed mode, the desktop leaves server startup and shutdown to the service.

### Changed

- Headless previews and HTML rendering now request GPU acceleration.
- The chat minimap highlights all visible turns. Streaming replies reuse unchanged rows, and typing in a plain draft skips attachment processing.
- Android releases now require the configured production signing certificate. A missing key stops publication instead of shipping a debug-signed APK.

### Fixed

- Restoring a settled thread reveals it in the sidebar, even outside the folder preview.
- Text selection in WebKit no longer highlights the gaps between blocks.
- Capturing a checkpoint after a failed run preserves the failure status.
- Pasting a Canicode pairing link into the mobile app’s Address field fills in the server address and pairing code.
