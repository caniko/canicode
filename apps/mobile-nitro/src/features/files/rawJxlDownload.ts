import type { AssetResource, ThreadId } from "@t3tools/contracts";
import { isAbsolutePath } from "@t3tools/shared/path";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import type { MessageResolver } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";

export function isAndroidRawJxl({ name, mimeType }: { name: string; mimeType?: string }): boolean {
  return (
    Platform.OS === "android" &&
    (/\.jxl$/i.test(name) || mimeType?.split(";", 1)[0]?.trim().toLowerCase() === "image/jxl")
  );
}

export function workspaceJxlDownload(
  threadId: ThreadId,
  cwd: string,
  path: string,
): AssetResource | null {
  if (!isAndroidRawJxl({ name: path })) return null;
  // The relative form goes through the server's workspace path checks.
  return isAbsolutePath(path)
    ? { _tag: "media-file", threadId, path, disposition: "attachment" }
    : { _tag: "draft-workspace-file", cwd, path, disposition: "attachment" };
}

export function attachmentJxlDownload(attachment: {
  id: string;
  name: string;
  mimeType: string;
}): AssetResource | null {
  return isAndroidRawJxl(attachment)
    ? {
        _tag: "attachment",
        attachmentId: attachment.id,
        fileName: attachment.name,
        mimeType: attachment.mimeType,
        disposition: "attachment",
      }
    : null;
}

export function rawFileDownloadMenuItems(url: string | null, resolve: MessageResolver) {
  return url === null
    ? []
    : [
        {
          id: "download",
          title: resolve(msg("Download")),
          icon: "tray.and.arrow.down",
          onPress: () => openUrl(url),
        },
      ];
}
