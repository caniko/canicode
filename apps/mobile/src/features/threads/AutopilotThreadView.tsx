import { useAtomValue } from "@effect/atom-react";
import {
  autopilotMemberStatusLabel,
  autopilotShiftStatusLabel,
} from "@t3tools/client-runtime/state/autopilot";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { appAtomRegistry } from "../../state/atom-registry";
import { autopilot } from "../../state/autopilot";
import { environmentThreadShells } from "../../state/threads";

export function AutopilotThreadView(props: {
  readonly environmentId: EnvironmentId;
  readonly topInset: number;
  readonly bottomInset: number;
  readonly contentMaxWidth: number | undefined;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const server = useAtomValue(autopilot.state(props.environmentId));
  const threadShells = useAtomValue(environmentThreadShells.threadShellsAtom);
  const [pendingAction, setPendingAction] = useState<"pause" | "resume" | "stop" | null>(null);
  const [failed, setFailed] = useState(false);

  const snapshot = server?.snapshot;
  const active = snapshot && snapshot.status !== "finished" ? snapshot : null;
  const titles = new Map<ThreadId, string>();
  for (const shell of threadShells) {
    if (shell.environmentId === props.environmentId) {
      titles.set(shell.id, shell.title);
    }
  }

  const runControl = async (action: "pause" | "resume" | "stop") => {
    if (!active || pendingAction !== null) return;
    setFailed(false);
    setPendingAction(action);
    const result = await runAtomCommand(
      appAtomRegistry,
      autopilot.control,
      { environmentId: props.environmentId, input: { shiftId: active.shiftId, action } },
      { reportFailure: false },
    );
    setPendingAction(null);
    if (result._tag === "Failure") setFailed(true);
  };

  return (
    <View className="flex-1">
      <View
        pointerEvents="none"
        className={
          Platform.OS === "android"
            ? "absolute inset-0 bg-thread-canvas"
            : "absolute inset-0 bg-screen"
        }
      />
      <NativeScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerStyle={{
          paddingTop: props.topInset + 16,
          paddingBottom: props.bottomInset + 24,
          paddingHorizontal: 16,
        }}
      >
        <View
          className="self-center gap-4"
          style={
            props.contentMaxWidth !== undefined
              ? { width: "100%", maxWidth: props.contentMaxWidth }
              : { width: "100%" }
          }
        >
          <View className="gap-1.5 rounded-2xl border border-border bg-card p-4">
            <Text className="font-t3-bold text-base text-foreground">{gt`Autopilot`}</Text>
            <Text className="font-sans text-sm text-foreground-secondary">
              {gt`Autopilot threads review and coordinate other threads instead of running chat turns. Start or configure shifts on desktop or web.`}
            </Text>
          </View>

          {server === null ? (
            <View className="rounded-2xl border border-border bg-card p-4">
              <Text className="font-sans text-sm text-foreground-secondary">
                {gt`Autopilot is unavailable on this environment.`}
              </Text>
            </View>
          ) : snapshot === undefined ? (
            <View className="rounded-2xl border border-border bg-card p-4">
              <Text className="font-sans text-sm text-foreground-secondary">
                {gt`Loading Autopilot status…`}
              </Text>
            </View>
          ) : snapshot === null ? (
            <View className="rounded-2xl border border-border bg-card p-4">
              <Text className="font-t3-medium text-sm text-foreground">{gt`No active shift`}</Text>
              <Text className="mt-1 font-sans text-sm text-foreground-secondary">
                {gt`Start a shift or run a review from desktop or web to monitor and control it here.`}
              </Text>
            </View>
          ) : (
            <>
              <View className="gap-3 rounded-2xl border border-border bg-card p-4">
                <View className="flex-row items-center justify-between gap-2">
                  <Text className="font-t3-bold text-sm text-foreground">
                    {autopilotShiftStatusLabel(snapshot.status, m)}
                  </Text>
                  <Text className="font-sans text-xs text-foreground-secondary">
                    {gt`${plural({ count: snapshot.members.length }, { one: part`${{ count: snapshot.members.length }} thread`, other: part`${{ count: snapshot.members.length }} threads` })}`}
                  </Text>
                </View>

                {failed ? (
                  <Text accessibilityRole="alert" className="font-sans text-xs text-danger">
                    {gt`Could not update Autopilot shift.`}
                  </Text>
                ) : null}

                {active && server.canOperate && active.status !== "draining" ? (
                  <View className="flex-row flex-wrap gap-2">
                    {active.status === "running" ? (
                      <Button
                        size="compact"
                        tone="secondary"
                        label={gt`Pause`}
                        loading={pendingAction === "pause"}
                        disabled={pendingAction !== null}
                        onPress={() => void runControl("pause")}
                      />
                    ) : (
                      <Button
                        size="compact"
                        tone="primary"
                        label={gt`Resume`}
                        loading={pendingAction === "resume"}
                        disabled={pendingAction !== null}
                        onPress={() => void runControl("resume")}
                      />
                    )}
                    <Button
                      size="compact"
                      tone="danger"
                      label={gt`Stop`}
                      loading={pendingAction === "stop"}
                      disabled={pendingAction !== null}
                      onPress={() => void runControl("stop")}
                    />
                  </View>
                ) : null}
              </View>

              <View className="gap-2">
                {snapshot.members.map((member) => {
                  const title = titles.get(member.threadId) ?? member.threadId;
                  const note = member.checkpoint?.summary ?? member.reason;
                  return (
                    <Pressable
                      key={member.threadId}
                      accessibilityRole="button"
                      onPress={() => props.onOpenThread(member.threadId)}
                      className="gap-1 rounded-2xl border border-border bg-card p-4 active:opacity-75"
                    >
                      <View className="flex-row items-center justify-between gap-2">
                        <Text
                          numberOfLines={1}
                          className="min-w-0 flex-1 font-t3-medium text-sm text-foreground"
                        >
                          {title}
                        </Text>
                        <Text className="shrink-0 font-sans text-xs text-foreground-secondary">
                          {autopilotMemberStatusLabel(member.status, m)}
                        </Text>
                      </View>
                      <Text className="font-sans text-xs text-foreground-secondary">
                        {gt`${plural({ count: member.turns }, { one: part`${{ count: member.turns }} turn`, other: part`${{ count: member.turns }} turns` })}`}
                      </Text>
                      {note ? (
                        <Text
                          numberOfLines={3}
                          className="mt-0.5 font-sans text-xs text-foreground-secondary"
                        >
                          {note}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            </>
          )}
        </View>
      </NativeScrollView>
    </View>
  );
}
