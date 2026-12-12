# Canicode brand assets

Edit [`brand/canicode-logo.svg`](brand/canicode-logo.svg) for the color tile and [`brand/canicode-mark-mono.svg`](brand/canicode-mark-mono.svg) for the monochrome mark. Keep glyph geometry in sync between them.

For both phone clients, edit [`brand/canicode-mobile.svg`](brand/canicode-mobile.svg). The compact C² uses heavier strokes for small sizes. Keep the two filled paths on a 128 × 128 canvas. The generator uses their outlines for Android notifications.

From the repository root, run:

```sh
node scripts/generate-brand-assets.ts
node scripts/generate-brand-assets.ts --check
```

Use `rsvg-convert` from the Nix dev shell for generation and byte-for-byte `--check` verification. The generator needs Node.js 24+ and falls back to Inkscape only when `rsvg-convert` is unavailable. No npm dependencies or macOS packaging tools are needed. `vp run icons:export` and `vp run icons:check` invoke the same generator.

Desktop, tray, Android density and web assets go to `brand/generated/`. Web icons also go to `apps/web/public/`. The same command writes the launcher, header, notification and widget artwork to `apps/mobile/` and `apps/mobile-nitro/`. Android applies its own launcher mask, so the adaptive foreground and monochrome layers stay transparent.
