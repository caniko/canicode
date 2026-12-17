import { useAtomValue } from "@effect/atom-react";
import {
  autopilotMemberStatusLabel,
  autopilotShiftStatusLabel,
} from "@t3tools/client-runtime/state/autopilot";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg, part, plural } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { autopilot } from "../../state/autopilot.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

export function AutopilotThreadView(props: {
  readonly environmentId: EnvironmentId;
  readonly bottomInset: number;
  readonly sideInset: number;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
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

  const cardStyle = {
    background: theme.card,
    borderColor: theme.border,
    cornerRadius: 16,
  } as const;

  return (
    <ScrollPage
      gap={12}
      paddingTop={16}
      paddingHorizontal={Math.max(16, props.sideInset + 16)}
      paddingBottom={props.bottomInset + 24}
      background={theme.screen}
      safeArea={false}
    >
      <View layout={{ gap: 6, padding: 16, borderWidth: 1 }} style={cardStyle}>
        <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
          {m(msg("Autopilot"))}
        </Text>
        <Text fontSize={14} color={theme.secondary}>
          {m(
            msg(
              "Autopilot threads review and coordinate other threads instead of running chat turns. Start or configure shifts on desktop or web.",
            ),
          )}
        </Text>
      </View>

      {server === null ? (
        <View layout={{ padding: 16, borderWidth: 1 }} style={cardStyle}>
          <Text fontSize={14} color={theme.secondary}>
            {m(msg("Autopilot is unavailable on this environment."))}
          </Text>
        </View>
      ) : snapshot === undefined ? (
        <View layout={{ padding: 16, borderWidth: 1 }} style={cardStyle}>
          <Text fontSize={14} color={theme.secondary}>
            {m(msg("Loading Autopilot status…"))}
          </Text>
        </View>
      ) : snapshot === null ? (
        <View layout={{ gap: 4, padding: 16, borderWidth: 1 }} style={cardStyle}>
          <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
            {m(msg("No active shift"))}
          </Text>
          <Text fontSize={14} color={theme.secondary}>
            {m(
              msg(
                "Start a shift or run a review from desktop or web to monitor and control it here.",
              ),
            )}
          </Text>
        </View>
      ) : (
        <>
          <View layout={{ gap: 12, padding: 16, borderWidth: 1 }} style={cardStyle}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
                {autopilotShiftStatusLabel(snapshot.status, m)}
              </Text>
              <Text fontSize={12} color={theme.secondary}>
                {m(
                  msg`${plural(
                    { count: snapshot.members.length },
                    {
                      one: part`${{ count: snapshot.members.length }} thread`,
                      other: part`${{ count: snapshot.members.length }} threads`,
                    },
                  )}`,
                )}
              </Text>
            </View>

            {failed ? (
              <Text fontSize={12} color={theme.danger}>
                {m(msg("Could not update Autopilot shift."))}
              </Text>
            ) : null}

            {active && server.canOperate && active.status !== "draining" ? (
              <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {active.status === "running" ? (
                  <Button
                    compact
                    tone="secondary"
                    label={m(msg("Pause"))}
                    disabled={pendingAction !== null}
                    onPress={() => void runControl("pause")}
                  />
                ) : (
                  <Button
                    compact
                    tone="primary"
                    label={m(msg("Resume"))}
                    disabled={pendingAction !== null}
                    onPress={() => void runControl("resume")}
                  />
                )}
                <Button
                  compact
                  tone="danger"
                  label={m(msg("Stop"))}
                  disabled={pendingAction !== null}
                  onPress={() => void runControl("stop")}
                />
              </View>
            ) : null}
          </View>

          {snapshot.members.map((member) => {
            const title = titles.get(member.threadId) ?? member.threadId;
            const note = member.checkpoint?.summary ?? member.reason;
            return (
              <Pressable
                key={member.threadId}
                onPress={() => props.onOpenThread(member.threadId)}
                layout={{ gap: 4, padding: 16, borderWidth: 1 }}
                style={cardStyle}
              >
                <View
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    fontSize={14}
                    fontWeight="semibold"
                    color={theme.foreground}
                    layout={{ flex: 1 }}
                  >
                    {title}
                  </Text>
                  <Text fontSize={12} color={theme.secondary}>
                    {autopilotMemberStatusLabel(member.status, m)}
                  </Text>
                </View>
                <Text fontSize={12} color={theme.secondary}>
                  {m(
                    msg`${plural(
                      { count: member.turns },
                      {
                        one: part`${{ count: member.turns }} turn`,
                        other: part`${{ count: member.turns }} turns`,
                      },
                    )}`,
                  )}
                </Text>
                {note ? (
                  <Text numberOfLines={3} fontSize={12} color={theme.secondary}>
                    {note}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </>
      )}
    </ScrollPage>
  );
}
