export const BRAND_ASSET_DIRECTORY = "assets/brand/generated";

export const WEB_ICON_FILENAMES = {
  faviconIco: "favicon.ico",
  favicon16Png: "favicon-16x16.png",
  favicon32Png: "favicon-32x32.png",
  appleTouchIconPng: "apple-touch-icon.png",
  icon192Png: "icon-192x192.png",
  icon512Png: "icon-512x512.png",
  logoSvg: "canicode-logo.svg",
} as const;

const iosIcon = `${BRAND_ASSET_DIRECTORY}/icon-ios-1024.png` as const;
const desktopIcon = `${BRAND_ASSET_DIRECTORY}/icon-1024.png` as const;
const windowsIcon = `${BRAND_ASSET_DIRECTORY}/canicode.ico` as const;

export const BRAND_ASSET_PATHS = {
  // Expo's iOS icon setting accepts a PNG or an Icon Composer project.
  developmentIconComposerProject: iosIcon,
  developmentIosIconPng: iosIcon,
  developmentUniversalIconPng: desktopIcon,
  developmentDesktopIconPng: desktopIcon,
  developmentWindowsIconIco: windowsIcon,
  nightlyIconComposerProject: iosIcon,
  nightlyIosIconPng: iosIcon,
  nightlyMacIconPng: desktopIcon,
  nightlyLinuxIconPng: desktopIcon,
  nightlyWindowsIconIco: windowsIcon,
  productionIconComposerProject: iosIcon,
  productionIosIconPng: iosIcon,
  productionMacIconPng: desktopIcon,
  productionLinuxIconPng: desktopIcon,
  productionWindowsIconIco: windowsIcon,
} as const;

export type WebAssetBrand = "development" | "nightly" | "production";

export const WEB_ASSET_CHANNELS = ["latest", "nightly"] as const;

export type WebAssetChannel = (typeof WEB_ASSET_CHANNELS)[number];

export function resolveWebAssetBrandForChannel(channel: WebAssetChannel): WebAssetBrand {
  return channel === "nightly" ? "nightly" : "production";
}

export interface IconOverride {
  readonly sourceRelativePath: string;
  readonly targetRelativePath: string;
}

export function resolveWebIconOverrides(
  _brand: WebAssetBrand,
  targetDirectory: string,
): ReadonlyArray<IconOverride> {
  return Object.values(WEB_ICON_FILENAMES).map((filename) => ({
    sourceRelativePath: `${BRAND_ASSET_DIRECTORY}/web/${filename}`,
    targetRelativePath: `${targetDirectory}/${filename}`,
  }));
}

export const DEVELOPMENT_ICON_OVERRIDES = resolveWebIconOverrides("development", "dist/client");

export const DEVELOPMENT_PUBLIC_ICON_OVERRIDES = resolveWebIconOverrides(
  "development",
  "apps/web/public",
);
