import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { CRASH_LOG_WINDOW_MS, readLocalCrashRecords } from "../observability/crash-log";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  formatStartupCrashReport,
  parseStartupCrashRecords,
  type StartupCrashRecord,
} from "./crash-log-model";

type CrashLogState =
  | { readonly status: "loading" }
  | { readonly status: "unavailable" }
  | { readonly status: "ready"; readonly records: ReadonlyArray<StartupCrashRecord> };

class ReadCrashLogError extends Schema.TaggedError<ReadCrashLogError>()("ReadCrashLogError", {
  cause: Schema.Unknown,
}) {}

// Read the local log on each visit. Older app versions may also have an Updates log.
const crashLogAtom = Atom.make(
  Effect.tryPromise({
    try: async () => {
      const local = readLocalCrashRecords();
      const entries = await Updates.readLogEntriesAsync(CRASH_LOG_WINDOW_MS).catch(() => []);
      return [...local, ...parseStartupCrashRecords(entries)].sort(
        (a, b) => b.timestamp - a.timestamp,
      );
    },
    catch: (cause) => new ReadCrashLogError({ cause }),
  }).pipe(
    Effect.map((records): CrashLogState => ({ status: "ready", records })),
    Effect.catch((error) =>
      Effect.logWarning("[diagnostics] could not read the local crash log", error).pipe(
        Effect.as<CrashLogState>({ status: "unavailable" }),
      ),
    ),
  ),
).pipe(Atom.withLabel("mobile:diagnostics-crash-log"));

function useCrashLogState(): CrashLogState {
  const result = useAtomValue(crashLogAtom);
  return AsyncResult.isSuccess(result) ? result.value : { status: "loading" };
}

function appIdentity() {
  return {
    version: Constants.expoConfig?.version ?? "0.0.0",
    build: Application.nativeBuildVersion ?? "dev",
  };
}

export function SettingsDiagnosticsRouteScreen() {
  const insets = useSafeAreaInsets();
  const state = useCrashLogState();
  const gt = useGT();
  const [copied, setCopied] = useState(false);

  const records = state.status === "ready" ? state.records : [];
  const recordOccurrences = new Map<string, number>();
  const copyReport = async () => {
    const ok = await tryCopyTextWithHaptic(formatStartupCrashReport(records, appIdentity()), {
      target: "crash report",
    });
    if (ok) setCopied(true);
  };

  return (
    <SettingsScreen title={gt`Diagnostics`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection title={gt`JavaScript crash log`}>
          {state.status === "loading" ? (
            <View className="items-center gap-3 px-6 py-8">
              <AppActivityIndicator />
              <Text className="text-center text-sm text-foreground-muted">
                <T>Reading crash log…</T>
              </Text>
            </View>
          ) : state.status === "unavailable" ? (
            <EmptyState
              icon="exclamationmark.triangle"
              title={gt`Crash log unavailable`}
              detail={gt`The on-device crash log could not be read.`}
            />
          ) : records.length === 0 ? (
            <EmptyState
              icon="checkmark.circle"
              title={gt`No JavaScript crashes`}
              detail={gt`No JavaScript crashes were recorded in the last 7 days.`}
            />
          ) : (
            records.map((record, index) => {
              const identity = `${record.timestamp}:${record.detail}`;
              const occurrence = (recordOccurrences.get(identity) ?? 0) + 1;
              recordOccurrences.set(identity, occurrence);
              return (
                <CrashRow key={`${occurrence}:${identity}`} record={record} first={index === 0} />
              );
            })
          )}
        </SettingsSection>

        <View className="gap-3">
          <SettingsSection title={gt`Actions`}>
            <SettingsActionRow
              icon={copied ? "checkmark" : "doc.on.doc"}
              label={copied ? gt`Copied` : gt`Copy crash report`}
              disabled={state.status !== "ready"}
              onPress={() => void copyReport()}
            />
          </SettingsSection>
          <Text className="px-2 text-sm leading-normal text-foreground-muted">
            <T>
              The report stays on this device unless you share it. Error messages may contain
              private details; read it before sharing.
            </T>
          </Text>
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}

function EmptyState(props: {
  readonly icon: "exclamationmark.triangle" | "checkmark.circle";
  readonly title: string;
  readonly detail: string;
}) {
  return (
    <View className="items-center gap-2 px-6 py-8">
      <SymbolView
        name={props.icon}
        size={28}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text className="text-center text-base text-foreground">{props.title}</Text>
      <Text className="text-center text-sm text-foreground-muted">{props.detail}</Text>
    </View>
  );
}

function CrashRow(props: { readonly record: StartupCrashRecord; readonly first: boolean }) {
  const { record } = props;
  return (
    <View className={props.first ? "gap-1.5 p-4" : "gap-1.5 border-t border-border-subtle p-4"}>
      <Text className="text-xs text-foreground-muted">
        {new Date(record.timestamp).toLocaleString()}
      </Text>
      <Text selectable className="text-base leading-snug text-danger-foreground">
        {record.description}
      </Text>
      {record.frames.length > 0 ? (
        <Text selectable className="font-mono text-xs leading-snug text-foreground-muted">
          {record.frames.slice(0, 4).join("\n")}
        </Text>
      ) : null}
    </View>
  );
}
