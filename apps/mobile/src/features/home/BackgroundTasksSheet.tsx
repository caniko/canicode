import { useAtomValue } from "@effect/atom-react";
import {
  backgroundTaskLabel,
  backgroundTaskStatus,
} from "@t3tools/client-runtime/state/backgroundTasks";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { backgroundTasks } from "../../state/backgroundTasks";
import { appAtomRegistry } from "../../state/atom-registry";

export function BackgroundTasksButton() {
  const gt = useGT();
  const navigation = useNavigation();
  const { active, enabled } = useAtomValue(backgroundTasks.list);
  if (!enabled) return null;
  return (
    <Button
      size="compact"
      tone="text"
      label={
        active.length ? gt`Background tasks (${{ count: active.length }})` : gt`Background tasks`
      }
      onPress={() => navigation.navigate("BackgroundTasks")}
    />
  );
}

export function BackgroundTasksSheet() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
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
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Background tasks`} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <NativeScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-3 px-5 pt-4 pb-6"
        >
          {active.length > 0 && (
            <Text>{gt`Cancelling stops launches waiting for this environment.`}</Text>
          )}
          {failed && <Text accessibilityRole="alert">{gt`Could not cancel task.`}</Text>}
          {reconnecting ? (
            <Text>{gt`Reconnecting…`}</Text>
          ) : (
            !rows.length && <Text>{gt`No background tasks`}</Text>
          )}
          {rows.map((task) => (
            <View key={task.environmentId + ":" + task.taskId} className="gap-1 py-2">
              <Text className="font-t3-medium">{backgroundTaskLabel(task, m)}</Text>
              <Text>
                {task.server} · {task.work.cwd}
              </Text>
              <Text accessibilityLiveRegion="polite">{backgroundTaskStatus(task, m)}</Text>
              {task.status === "running" && (
                <Button
                  size="compact"
                  label={gt`Cancel`}
                  onPress={() => void cancel(task.environmentId, task.taskId)}
                />
              )}
            </View>
          ))}
        </NativeScrollView>
      </ScreenContent>
    </View>
  );
}
