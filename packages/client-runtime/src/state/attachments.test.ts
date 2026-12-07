import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type AttachmentCreateUploadUrlInput,
  type AttachmentCreateUploadUrlResult,
  type AttachmentDeleteInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { AtomRegistry } from "effect/reactivity";

import type { AtomCommand } from "./runtime.ts";
import { parseNormalizedImageUpload, runAttachmentUploadCycle } from "./attachments.ts";

const environmentId = EnvironmentId.make("environment-1");
const registry = {} as AtomRegistry.AtomRegistry;

type CreateUploadUrlCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentCreateUploadUrlInput },
  AttachmentCreateUploadUrlResult,
  never
>;

type RemoveCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentDeleteInput },
  unknown,
  never
>;

function makeCreateUploadUrl(attachmentId: string): CreateUploadUrlCommand {
  return {
    label: "test:create-upload-url",
    run: () =>
      Effect.succeed({
        attachmentId,
        relativeUrl: `/api/attachments/upload/${attachmentId}`,
        expiresAt: 1,
      }),
  };
}

const removeCalls: string[] = [];
const remove: RemoveCommand = {
  label: "test:remove",
  run: (_registry, input) =>
    Effect.sync(() => {
      removeCalls.push(input.input.attachmentId);
    }),
};

const uploadInput: AttachmentCreateUploadUrlInput = {
  type: "file",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 3,
};

describe("runAttachmentUploadCycle", () => {
  it.effect("returns the canonical PNG for a 200 and only the id for a legacy 204", () =>
    Effect.gen(function* () {
      const attachment = {
        type: "image",
        id: "pending",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 47,
      };
      const cycle = {
        registry,
        createUploadUrl: makeCreateUploadUrl("pending"),
        remove,
        environmentId,
        resolveUploadUrl: () => "https://environment.test/upload",
      };
      const normalized = {
        type: "normalized-image",
        name: "photo.jxl",
        mimeType: "image/jxl",
        sizeBytes: 12,
      } as const;
      const transport = (id: string) =>
        Effect.sync(() =>
          parseNormalizedImageUpload(200, JSON.stringify({ attachment: { ...attachment, id } })),
        );
      expect(
        yield* runAttachmentUploadCycle({
          ...cycle,
          upload: uploadInput,
          transport: () => Effect.void,
        }),
      ).toEqual({ status: "uploaded", attachmentId: "pending" });
      expect(
        yield* runAttachmentUploadCycle({
          ...cycle,
          upload: normalized,
          transport: () => transport("pending"),
        }),
      ).toEqual({ status: "uploaded", attachmentId: "pending", descriptor: attachment });
      expect(
        yield* runAttachmentUploadCycle({
          ...cycle,
          upload: normalized,
          transport: () => transport("other"),
        }),
      ).toMatchObject({ status: "failed", step: "transfer", attachmentId: "pending" });
    }),
  );
  it.effect("aborts the transfer and deletes the fresh mint when interrupted", () =>
    Effect.gen(function* () {
      removeCalls.length = 0;
      const transferStarted = Promise.withResolvers<void>();
      let aborted = false;
      const cycle = yield* Effect.forkChild(
        runAttachmentUploadCycle({
          registry,
          createUploadUrl: makeCreateUploadUrl("pending-cancelled"),
          remove,
          environmentId,
          upload: uploadInput,
          resolveUploadUrl: () => "https://environment.test/upload",
          transport: () =>
            Effect.callback<void>(() => {
              transferStarted.resolve();
              return Effect.sync(() => {
                aborted = true;
              });
            }),
        }),
      );
      yield* Effect.promise(() => transferStarted.promise);
      yield* Fiber.interrupt(cycle);

      expect(aborted).toBe(true);
      expect(removeCalls).toEqual(["pending-cancelled"]);
    }),
  );

  it.effect("keeps the minted id on transfer failure so the caller can retry or release", () =>
    Effect.gen(function* () {
      removeCalls.length = 0;
      const result = yield* runAttachmentUploadCycle({
        registry,
        createUploadUrl: makeCreateUploadUrl("pending-failed"),
        remove,
        environmentId,
        upload: uploadInput,
        resolveUploadUrl: () => "https://environment.test/upload",
        transport: () => Effect.fail({ _tag: "UploadRejected", status: 413 } as const),
      });

      expect(result).toMatchObject({
        status: "failed",
        step: "transfer",
        attachmentId: "pending-failed",
      });
      expect(removeCalls).toEqual([]);
    }),
  );
});
