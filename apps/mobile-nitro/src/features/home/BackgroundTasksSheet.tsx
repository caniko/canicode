import { useAtomValue } from "@effect/atom-react";
import {
  backgroundTaskLabel,
  backgroundTaskStatus,
} from "@t3tools/client-runtime/state/backgroundTasks";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { backgroundTasks } from "../../state/backgroundTasks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

export function BackgroundTasksButton({ onPress }: { readonly onPress: () => void }) {
  const m = useMessages();
  const { active, enabled } = useAtomValue(backgroundTasks.list);
  if (!enabled) return null;
  return (
    <Button
      tone="text"
      compact
      label={
        active.length
          ? m(msg`Background tasks (${{ count: active.length }})`)
          : m(msg("Background tasks"))
      }
      onPress={onPress}
    />
  );
}

export function BackgroundTasksSheet() {
  const m = useMessages();
  const theme = useTheme();
  const { active, recent, reconnecting } = useAtomValue(backgroundTasks.list);
  const [failed, setFailed] = useState(false);
  const cancel = async (
    environmentId: (typeof active)[number]["environmentId"],
    taskId: string,
  ) => {
    setFailed(false);
    const result = await runAtomCommand(
      appAtomRegistry,
      backgroundTasks.cancel,
      { environmentId, input: { taskId } },
      { reportFailure: false },
    );
    if (result._tag === "Failure") setFailed(true);
  };
  const rows = [...active, ...recent];
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <NavigationBar title={{ text: m(msg("Background tasks")) }} />
      <ScrollPage
        gap={12}
        paddingTop={16}
        paddingHorizontal={20}
        paddingBottom={24}
        background={theme.sheet}
      >
        {active.length > 0 ? (
          <Text color={theme.foreground}>
            {m(msg("Cancelling stops launches waiting for this environment."))}
          </Text>
        ) : null}
        {failed ? (
          <Text color={theme.warningForeground}>{m(msg("Could not cancel task."))}</Text>
        ) : null}
        {reconnecting ? (
          <Text color={theme.foreground}>{m(msg("Reconnecting…"))}</Text>
        ) : !rows.length ? (
          <Text color={theme.foreground}>{m(msg("No background tasks"))}</Text>
        ) : null}
        {rows.map((task) => (
          <View
            key={task.environmentId + ":" + task.taskId}
            layout={{ gap: 4, paddingVertical: 8 }}
          >
            <Text fontWeight="semibold" color={theme.foreground}>
              {backgroundTaskLabel(task, m)}
            </Text>
            <Text color={theme.foreground}>
              {task.server} · {task.work.cwd}
            </Text>
            <Text color={task.status === "failed" ? theme.warningForeground : theme.foreground}>
              {backgroundTaskStatus(task, m)}
            </Text>
            {task.status === "running" ? (
              <Button
                compact
                label={m(msg("Cancel"))}
                onPress={() => void cancel(task.environmentId, task.taskId)}
              />
            ) : null}
          </View>
        ))}
      </ScrollPage>
    </View>
  );
}
