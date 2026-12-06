# Canicode brand assets

Edit [`brand/canicode-logo.svg`](brand/canicode-logo.svg) for the color tile and [`brand/canicode-mark-mono.svg`](brand/canicode-mark-mono.svg) for the monochrome mark. Keep glyph geometry in sync between them.

From the repository root, run:

```sh
node scripts/generate-brand-assets.ts
node scripts/generate-brand-assets.ts --check
```

Use `rsvg-convert` from the Nix dev shell for generation and byte-for-byte `--check` verification. The generator needs Node.js 24+ and falls back to Inkscape only when `rsvg-convert` is unavailable. No npm dependencies or macOS packaging tools are needed. `vp run icons:export` and `vp run icons:check` invoke the same generator.

Outputs go to `brand/generated/`: app and tray images, desktop icon containers, Android density assets, and web icons. The web icons are also copied to `apps/web/public/`. Android’s adaptive foreground and monochrome layers are transparent; use `ic_launcher_background.xml` as a color resource. The legacy launcher images include the tile. The new Android assets are staged here for mobile integration; the existing mobile export command does not write to this directory.
