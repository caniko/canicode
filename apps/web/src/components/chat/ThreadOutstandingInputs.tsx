import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MessageCircleQuestionIcon } from "lucide-react";

import { usePendingOperatorRequests } from "~/state/operatorRequests";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { OperatorRequestCard } from "./OperatorRequestCard";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

export function ThreadOutstandingInputs({ environmentId, threadId }: ScopedThreadRef) {
  const gt = useGT();
  const { entries } = usePendingOperatorRequests();
  const pending = entries.filter(
    (entry) => entry.environmentId === environmentId && entry.request.threadId === threadId,
  );
  if (pending.length === 0) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-outstanding-inputs-heading"
      title={gt`Outstanding inputs`}
      actions={
        <span className="text-2xs tabular-nums text-muted-foreground">{pending.length}</span>
      }
    >
      <ul data-thread-outstanding-inputs className="max-h-48 overflow-y-auto">
        {pending.map(({ request }) => (
          <li key={JSON.stringify([environmentId, request.requestId])}>
            <Dialog>
              <DialogTrigger render={<ThreadDetailsControl />} title={request.title}>
                <MessageCircleQuestionIcon
                  aria-hidden
                  className={THREAD_DETAILS_PANEL_ICON_CLASS}
                />
                <span className="truncate">{request.title}</span>
              </DialogTrigger>
              <DialogPopup>
                <DialogHeader>
                  <DialogTitle>{gt`Outstanding inputs`}</DialogTitle>
                </DialogHeader>
                <DialogPanel>
                  <OperatorRequestCard environmentId={environmentId} request={request} />
                </DialogPanel>
              </DialogPopup>
            </Dialog>
          </li>
        ))}
      </ul>
    </ThreadDetailsSection>
  );
}
