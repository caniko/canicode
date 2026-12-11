import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { m } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { openAttachment } from "./openAttachment.ts";
import {
  attachmentJxlDownload,
  rawFileDownloadMenuItems,
  workspaceJxlDownload,
} from "./rawJxlDownload.ts";

vi.mock("nitro-ui-core", () => ({ Platform: { OS: "android" } }));
vi.mock("../../platform/native.ts", () => ({ openUrl: vi.fn() }));

const threadRef = { threadId: ThreadId.make("thread"), environmentId: EnvironmentId.make("host") };

it("downloads workspace JPEG XL through a scoped attachment URL, not a link share", () => {
  expect(workspaceJxlDownload(threadRef.threadId, "/repo", "assets/art.JXL")).toEqual({
    _tag: "draft-workspace-file",
    cwd: "/repo",
    path: "assets/art.JXL",
    disposition: "attachment",
  });
  expect(workspaceJxlDownload(threadRef.threadId, "/repo", "/tmp/art.jxl")).toEqual({
    _tag: "media-file",
    threadId: threadRef.threadId,
    path: "/tmp/art.jxl",
    disposition: "attachment",
  });
  expect(workspaceJxlDownload(threadRef.threadId, "/repo", "art.png")).toBeNull();
  const url = "https://server.example/assets/signed/art.JXL";
  const actions = rawFileDownloadMenuItems(url, m);
  expect(actions.map(({ id }) => id)).toEqual(["download"]);
  actions[0]!.onPress();
  expect(openUrl).toHaveBeenCalledWith(url);
});

it("routes raw Android JPEG XL attachments away from the gallery and requests a download in their viewer", () => {
  const attachment = {
    type: "image",
    id: "raw",
    name: "art",
    mimeType: "image/jxl",
    sizeBytes: 47,
  } as const;
  const push = vi.fn();
  openAttachment({ push }, threadRef, attachment);
  expect(push).toHaveBeenCalledWith("ThreadAttachment", expect.objectContaining(threadRef));
  expect(attachmentJxlDownload(attachment)).toEqual({
    _tag: "attachment",
    attachmentId: "raw",
    fileName: "art",
    mimeType: "image/jxl",
    disposition: "attachment",
  });
  expect(
    attachmentJxlDownload({ ...attachment, name: "art.png", mimeType: "image/png" }),
  ).toBeNull();
});
