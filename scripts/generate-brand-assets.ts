#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone zero-dependency Node CLI runnable before workspace dependencies are installed.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { BRAND_ASSET_DIRECTORY, WEB_ICON_FILENAMES } from "./lib/brand-assets.ts";
import { WINDOWS_ICON_SIZES, encodePngIco, readPngDimensions } from "./lib/icon-export.ts";

const APP_SIZES = [16, 32, 48, 64, 128, 180, 192, 256, 512, 1024] as const;
const ICNS_FRAMES = [
  ["icp4", 16],
  ["icp5", 32],
  ["icp6", 64],
  ["ic07", 128],
  ["ic08", 256],
  ["ic09", 512],
  ["ic10", 1024],
] as const;
const TRAY_ICONS = {
  "tray-16.png": 16,
  "tray-22.png": 22,
  "tray-24.png": 24,
  "tray-32.png": 32,
  "tray-template.png": 32,
  "tray-template@2x.png": 64,
} as const;
const ANDROID_DENSITIES = [
  ["mdpi", 108, 48],
  ["hdpi", 162, 72],
  ["xhdpi", 216, 96],
  ["xxhdpi", 324, 144],
  ["xxxhdpi", 432, 192],
] as const;
const RENDERERS = {
  "rsvg-convert": (src: string, dst: string, size: number) => [
    "--width",
    String(size),
    "--height",
    String(size),
    "--output",
    dst,
    src,
  ],
  inkscape: (src: string, dst: string, size: number) => [
    src,
    "--export-area-page",
    `--export-width=${size}`,
    `--export-height=${size}`,
    `--export-filename=${dst}`,
  ],
} as const;
const ROOT = NodePath.join(import.meta.dirname, "..");
const BACKGROUND = "#0B0F14";

function encodeIcns(renditions: ReadonlyMap<number, Buffer>): Buffer {
  const chunks: Buffer[] = [];
  let length = 8;
  for (const [type, size] of ICNS_FRAMES) {
    const png = rendition(renditions, size);
    const header = Buffer.alloc(8);
    header.write(type, 0, "ascii");
    header.writeUInt32BE(header.length + png.length, 4);
    chunks.push(header, png);
    length += header.length + png.length;
  }
  const header = Buffer.alloc(8);
  header.write("icns", 0, "ascii");
  header.writeUInt32BE(length, 4);
  return Buffer.concat([header, ...chunks], length);
}

function rendition(images: ReadonlyMap<number, Buffer>, size: number): Buffer {
  const png = images.get(size);
  if (!png) throw new Error(`Missing ${size}×${size} icon rendition.`);
  return png;
}

function collectAssets(scratch: string, renderer: keyof typeof RENDERERS): Map<string, Buffer> {
  const output = new Map<string, Buffer>();
  function rasterize(source: Buffer | string, sizes: Iterable<number>): Map<number, Buffer> {
    const svgPath = NodePath.join(scratch, "source.svg");
    NodeFS.writeFileSync(svgPath, source);
    const images = new Map<number, Buffer>();
    for (const size of new Set(sizes)) {
      const outputPath = NodePath.join(scratch, `${size}.png`);
      NodeChildProcess.execFileSync(renderer, RENDERERS[renderer](svgPath, outputPath, size), {
        windowsHide: true,
      });
      const png = NodeFS.readFileSync(outputPath);
      NodeFS.rmSync(outputPath);
      const { width, height } = readPngDimensions(png);
      if (width !== size || height !== size) {
        throw new Error(`${renderer} rendered ${width}×${height}; expected ${size}×${size}.`);
      }
      images.set(size, png);
    }
    return images;
  }

  const logo = NodeFS.readFileSync(NodePath.join(ROOT, "assets/brand/canicode-logo.svg"));
  const mono = NodeFS.readFileSync(
    NodePath.join(ROOT, "assets/brand/canicode-mark-mono.svg"),
    "utf8",
  );
  const tile = /<path id="tile"[^>]*\/>/;
  const logoSvg = logo.toString("utf8");
  if (!tile.test(logoSvg)) throw new Error('Canicode logo is missing its id="tile" path.');
  const viewBox = (svg: string, box: string) => svg.replace(/viewBox="[^"]*"/, `viewBox="${box}"`);

  const icons = rasterize(logo, [...APP_SIZES, ...ANDROID_DENSITIES.map(([, , legacy]) => legacy)]);
  for (const size of APP_SIZES) output.set(`icon-${size}.png`, rendition(icons, size));
  const ico = (sizes: readonly number[]) =>
    encodePngIco(sizes.map((size) => ({ size, contents: rendition(icons, size) })));
  output.set("canicode.ico", ico(WINDOWS_ICON_SIZES));
  output.set("canicode.icns", encodeIcns(icons));

  // iOS supplies its own mask and requires artwork without transparent corners.
  const ios = logoSvg.replace(tile, `<rect width="1024" height="1024" fill="${BACKGROUND}" />`);
  output.set("icon-ios-1024.png", rendition(rasterize(ios, [1024]), 1024));

  const tray = rasterize(viewBox(mono, "104 104 816 816"), Object.values(TRAY_ICONS));
  for (const [name, size] of Object.entries(TRAY_ICONS)) output.set(name, rendition(tray, size));

  // Keep the untiled mark within the adaptive icon's central 72dp safe zone on its 108dp canvas.
  const adaptiveSizes = ANDROID_DENSITIES.map(([, size]) => size);
  const adaptiveBox = "-192 -192 1408 1408";
  const foreground = rasterize(viewBox(logoSvg.replace(tile, ""), adaptiveBox), adaptiveSizes);
  const monochrome = rasterize(viewBox(mono, adaptiveBox), adaptiveSizes);
  for (const [density, size, legacySize] of ANDROID_DENSITIES) {
    const dir = `android/mipmap-${density}`;
    output.set(`${dir}/ic_launcher_foreground.png`, rendition(foreground, size));
    output.set(`${dir}/ic_launcher_monochrome.png`, rendition(monochrome, size));
    output.set(`${dir}/ic_launcher.png`, rendition(icons, legacySize));
  }
  output.set(
    "android/ic_launcher_background.xml",
    Buffer.from(
      `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n  <color name="ic_launcher_background">${BACKGROUND}</color>\n</resources>\n`,
    ),
  );

  const webIcons = {
    faviconIco: ico([16, 32, 48]),
    favicon16Png: rendition(icons, 16),
    favicon32Png: rendition(icons, 32),
    appleTouchIconPng: rendition(icons, 180),
    icon192Png: rendition(icons, 192),
    icon512Png: rendition(icons, 512),
    logoSvg: logo,
  } satisfies Record<keyof typeof WEB_ICON_FILENAMES, Buffer>;

  const assets = new Map<string, Buffer>();
  for (const [name, bytes] of output)
    assets.set(NodePath.join(ROOT, BRAND_ASSET_DIRECTORY, name), bytes);
  for (const key of Object.keys(webIcons) as (keyof typeof webIcons)[]) {
    const name = WEB_ICON_FILENAMES[key];
    assets.set(NodePath.join(ROOT, BRAND_ASSET_DIRECTORY, "web", name), webIcons[key]);
    assets.set(NodePath.join(ROOT, "apps/web/public", name), webIcons[key]);
  }
  return assets;
}

export function runBrandAssetGenerator(args: readonly string[]): void {
  if (args.length === 1 && args[0] === "--help") {
    console.log("Usage: node scripts/generate-brand-assets.ts [--check]");
    return;
  }
  const check = args.length === 1 && args[0] === "--check";
  if (args.length !== 0 && !check) throw new Error(`Unknown arguments: ${args.join(" ")}`);
  const renderer = (Object.keys(RENDERERS) as (keyof typeof RENDERERS)[]).find(
    (tool) => NodeChildProcess.spawnSync(tool, ["--version"], { windowsHide: true }).status === 0,
  );
  if (!renderer) throw new Error("Install rsvg-convert or Inkscape and add it to PATH.");
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "canicode-brand-"));
  try {
    const assets = collectAssets(scratch, renderer);
    const stale: string[] = [];
    for (const [path, bytes] of assets) {
      if (NodeFS.existsSync(path) && NodeFS.readFileSync(path).equals(bytes)) continue;
      if (check) {
        stale.push(NodePath.relative(ROOT, path));
      } else {
        NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
        NodeFS.writeFileSync(path, bytes);
      }
    }
    if (stale.length > 0) throw new Error(`Stale Canicode brand assets:\n${stale.join("\n")}`);
    console.log(
      `${check ? "Verified" : "Generated"} ${assets.size} Canicode brand assets with ${renderer}.`,
    );
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) runBrandAssetGenerator(process.argv.slice(2));
