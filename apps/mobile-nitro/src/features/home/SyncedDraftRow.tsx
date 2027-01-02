import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentMachineKind } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openNewChatWithDraft } from "../../navigation/rootNavigation.ts";
import {
  type SyncedNewChatDraft,
  deleteSyncedNewChatDraft,
  openSyncedNewChatDraft,
} from "../../state/composerDraftSync.ts";
import { environmentProjects } from "../../state/threads.ts";
import { ContextMenu, type MenuEntry } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { SwipeActions } from "../../ui/SwipeActions.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "./ThreadListRow.tsx";

const TITLE_LINE_HEIGHT = 23;
const PROJECT_ICON_SIZE = 20;

export function SyncedDraftRow(props: {
  readonly draft: SyncedNewChatDraft;
  readonly environmentLabel: string | null;
  readonly machine: EnvironmentMachineKind | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { draft } = props;
  const project = useAtomValue(
    environmentProjects.projectAtom({
      environmentId: draft.environmentId,
      projectId: draft.projectId,
    }),
  );

  const preview =
    draft.prompt.trim().split("\n")[0]?.trim() ||
    draft.attachments[0]?.name ||
    m(msg({ context: "noun, the draft being dictated into" })`Draft`);

  const menu: MenuEntry[] = [
    {
      id: "delete",
      title: m(msg({ context: "verb, thread action" })`Delete`),
      systemImage: "trash",
      destructive: true,
    },
  ];

  const handleOpen = () => {
    openSyncedNewChatDraft(draft);
    openNewChatWithDraft();
  };

  const handleDelete = async (): Promise<boolean> => {
    deleteSyncedNewChatDraft(draft.draftId);
    return true;
  };

  const titleInset = project === null ? 0 : PROJECT_ICON_SIZE + 8;
  const row = (
    <Pressable onPress={handleOpen} style={{ background: theme.screen }}>
      <View layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 10, paddingBottom: 10 }}>
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
          {project === null ? null : (
            <View layout={{ height: TITLE_LINE_HEIGHT, justifyContent: "center" }}>
              <ProjectFavicon
                environmentId={draft.environmentId}
                projectTitle={project.title}
                workspaceRoot={project.workspaceRoot}
                faviconPath={project.faviconPath}
                projectIcon={project.projectIcon}
                size={PROJECT_ICON_SIZE}
              />
            </View>
          )}
          <Text
            fontSize={16}
            lineHeight={TITLE_LINE_HEIGHT}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={2}
            layout={{ flex: 1 }}
          >
            {preview}
          </Text>
        </View>
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            marginTop: 4,
            paddingLeft: titleInset,
          }}
        >
          <Icon name="square.and.pencil" size={12} color={theme.warning} />
          <Text fontSize={13} color={theme.secondary}>
            {m(msg({ context: "noun, the draft being dictated into" })`Draft`)}
          </Text>
          {props.environmentLabel === null ? null : (
            <>
              <Text fontSize={13} color={theme.tertiary}>
                {"·"}
              </Text>
              {props.machine !== undefined ? (
                <Icon
                  name={ENVIRONMENT_MACHINE_SYMBOLS[props.machine]}
                  size={12}
                  color={theme.tertiary}
                />
              ) : null}
              <Text fontSize={13} color={theme.tertiary} numberOfLines={1}>
                {props.environmentLabel}
              </Text>
            </>
          )}
        </View>
      </View>
    </Pressable>
  );

  return (
    <SwipeActions
      actions={[
        {
          id: "delete",
          title: m(msg({ context: "verb, thread action" })`Delete`),
          accessibilityLabel: m(msg`Delete ${{ title: preview }}`),
          systemImage: "trash",
          tone: "danger",
        },
      ]}
      resetKey={draft.draftId}
      background={theme.screen}
      onAction={handleDelete}
    >
      <ContextMenu items={menu} onSelect={() => void handleDelete()}>
        {row}
      </ContextMenu>
    </SwipeActions>
  );
}
