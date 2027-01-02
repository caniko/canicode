import {
  collectComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import type { ComposerFileAttachment } from "~/composerDraftStore";

type PlanSourceResult =
  | { ok: true; source: string }
  | { ok: false; reason: "empty" | "too_large" | "invalid_utf8" };

export function isComposerPlanFile(attachment: ComposerFileAttachment): boolean {
  return attachment.source?._tag === "pasted-text" || /\.(md|txt)$/i.test(attachment.name);
}

export async function resolveComposerPlanSource({
  text,
  attachments,
  maxUtf8Bytes,
}: {
  text: string;
  attachments: readonly ComposerFileAttachment[];
  maxUtf8Bytes: number;
}): Promise<PlanSourceResult> {
  if (/\p{Surrogate}/u.test(text)) return { ok: false, reason: "invalid_utf8" };
  const files = new Map(
    attachments
      .filter(isComposerPlanFile)
      .map((attachment) => [toKindScopedComposerContextId("file", attachment.id), attachment]),
  );
  const parts: (string | ComposerFileAttachment)[] = [];
  let cursor = 0;
  for (const ref of collectComposerContextReferences(text)) {
    // The composer pads chips with spaces. Never count that padding as plan content.
    const before = text.slice(cursor, ref.start);
    if (before.trim()) parts.push(before);
    const attachment = files.get(ref.contextId);
    if (attachment) {
      parts.push(attachment);
      files.delete(ref.contextId);
    }
    cursor = ref.end;
  }
  const tail = text.slice(cursor);
  if (tail.trim()) parts.push(tail);
  parts.push(...files.values());

  const chunks: string[] = [];
  let remaining = maxUtf8Bytes;
  for (const part of parts) {
    if (chunks.length) remaining -= 1;
    if (typeof part === "string") {
      remaining -= new Blob([part]).size;
      if (remaining < 0) return { ok: false, reason: "too_large" };
      chunks.push(part);
    } else {
      if (!part.file) return { ok: false, reason: "invalid_utf8" };
      remaining -= part.file.size;
      if (remaining < 0) return { ok: false, reason: "too_large" };
      try {
        chunks.push(
          new TextDecoder("utf-8", { fatal: true }).decode(await part.file.arrayBuffer()),
        );
      } catch {
        return { ok: false, reason: "invalid_utf8" };
      }
    }
  }
  const source = chunks.join("\n");
  return source.trim() ? { ok: true, source } : { ok: false, reason: "empty" };
}
