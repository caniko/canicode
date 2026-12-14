import { useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type ModelSelection,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { newThreadId } from "../../lib/utils";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";

export function DraftThreadType({
  project,
  modelSelection,
}: {
  project: ScopedProjectRef;
  modelSelection: ModelSelection;
}) {
  const gt = useGT();
  const router = useRouter();
  const { environmentId, projectId } = project;
  const supported = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(environmentId)?.autopilotWorkspace === true,
  );
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const read = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const operate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const create = useOrchestrationCommand(threadEnvironment.create);
  const [pending, setPending] = useState(false);
  if (!supported || !read || !operate) return null;

  async function createAutopilot() {
    if (pending || !connected) return;
    setPending(true);
    const origin = router.state.location;
    // Keep unsent chat text and attachments on their original draft.
    const threadId = newThreadId();
    const time = new Date().toLocaleString();
    const result = await create({
      environmentId,
      input: {
        threadId,
        projectId,
        modelSelection,
        title: gt`Autopilot · ${{ time }}`,
        threadKind: "autopilot",
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      },
    });
    if (result._tag === "Success" && router.state.location === origin) {
      await router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
      });
    }
    setPending(false);
  }

  return (
    <div className="mx-auto mb-2 flex w-fit">
      <Select
        value="chat"
        disabled={pending || !connected}
        onValueChange={(kind) => {
          if (kind === "autopilot") void createAutopilot();
        }}
      >
        <SelectTrigger size="sm" variant="ghost" aria-label={gt`Thread type`}>
          <span className="text-muted-foreground">
            <T>Thread type</T>
          </span>
          {pending ? gt`Creating…` : gt`Chat`}
        </SelectTrigger>
        <SelectPopup side="top" alignItemWithTrigger={false}>
          <SelectItem value="chat">
            <T>Chat</T>
          </SelectItem>
          <SelectItem value="autopilot">
            <T>Autopilot</T>
          </SelectItem>
        </SelectPopup>
      </Select>
    </div>
  );
}
