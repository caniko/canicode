import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadTranscriptCopyFormat } from "@t3tools/client-runtime/state/thread-transcript";
import type { EnvironmentId, OrchestrationV2ThreadTranscript, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { BotIcon, CheckIcon, CopyIcon, FileTextIcon, Loader2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { copyThreadTranscript, fetchThreadTranscript } from "../../lib/copyThreadTranscript";
import { Button } from "../ui/button";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface CopyThreadTranscriptButtonProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly compact?: boolean;
}

export function CopyThreadTranscriptButton(props: CopyThreadTranscriptButtonProps) {
  return (
    <ThreadTranscriptMenu
      key={scopedThreadKey(scopeThreadRef(props.environmentId, props.threadId))}
      {...props}
    />
  );
}

function ThreadTranscriptMenu({
  environmentId,
  threadId,
  workspaceRoot,
  compact,
}: CopyThreadTranscriptButtonProps) {
  const gt = useGT();
  const [status, setStatus] = useState<"idle" | "copying" | "copied">("idle");
  const prefetch = useRef<{
    readonly pending: Promise<OrchestrationV2ThreadTranscript>;
    transcript?: OrchestrationV2ThreadTranscript;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Expire the copy confirmation and cancel its timer on unmount.
  useEffect(() => {
    if (status !== "copied") return;
    const timer = window.setTimeout(() => setStatus("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [status]);

  function onOpenChange(open: boolean) {
    if (!open) return;
    const request: NonNullable<typeof prefetch.current> = {
      pending: fetchThreadTranscript(environmentId, threadId),
    };
    prefetch.current = request;
    void request.pending.then(
      (transcript) => {
        request.transcript = transcript;
      },
      () => undefined,
    );
  }

  async function copy(format: ThreadTranscriptCopyFormat) {
    const request = prefetch.current;
    prefetch.current = null;
    setStatus("copying");
    const copied = await copyThreadTranscript({
      environmentId,
      threadId,
      workspaceRoot,
      format,
      prefetched: request?.transcript ?? request?.pending,
    });
    setStatus(copied ? "copied" : "idle");
  }

  const fullLabel = gt`Copy thread to clipboard`;
  const accessibleLabel = status === "copied" ? gt`Copied` : fullLabel;
  const Icon = status === "copied" ? CheckIcon : status === "copying" ? Loader2Icon : CopyIcon;
  return (
    <Menu
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(open) => {
        if (!open) prefetch.current = null;
      }}
    >
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            disabled={status === "copying"}
            render={<Button variant="ghost-muted" size="xs" aria-label={accessibleLabel} />}
          />
        }
        label={accessibleLabel}
      >
        <Icon className={status === "copying" ? "motion-safe:animate-spin" : undefined} />
        {compact ? <T>Copy thread</T> : <T>Copy thread to clipboard</T>}
      </SharedTooltipTrigger>
      <MenuPopup side="top" align="start">
        <MenuGroup>
          <MenuGroupLabel>
            <T>Copy cleaned thread</T>
          </MenuGroupLabel>
          <MenuItem onClick={() => void copy("ai")}>
            <BotIcon />
            <span className="flex flex-col">
              <T>AI-friendly</T>
              <span className="text-xs text-muted-foreground">
                <T>Token-optimized for pasting into AI</T>
              </span>
            </span>
          </MenuItem>
          <MenuItem onClick={() => void copy("human")}>
            <FileTextIcon />
            <span className="flex flex-col">
              <T>Human-friendly</T>
              <span className="text-xs text-muted-foreground">
                <T>Readable Markdown for sharing</T>
              </span>
            </span>
          </MenuItem>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
