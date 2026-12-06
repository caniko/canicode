import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Platform } from "react-native";
import { AndroidNavigationAppearanceSection } from "./appearance/sections/AndroidNavigationAppearanceSection";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useFullTranscript } from "../../state/full-transcript";
import { saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";

import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { CodeAppearanceSection } from "./appearance/sections/CodeAppearanceSection";
import { TerminalAppearanceSection } from "./appearance/sections/TerminalAppearanceSection";
import { TextAppearanceSection } from "./appearance/sections/TextAppearanceSection";
import { ThemeAppearanceSection } from "./appearance/sections/ThemeAppearanceSection";
import { ToolCallsAppearanceSection } from "./appearance/sections/ToolCallsAppearanceSection";

function EnvironmentTranscriptSwitch(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const value = useFullTranscript(props.environmentId);
  const mayUpdate = useAtomValue(
    serverEnvironment.updateClientSettings.permissionAtom(props.environmentId),
  );
  const update = useAtomCommand(serverEnvironment.updateClientSettings);
  return (
    <SettingsSwitchRow
      icon="text.alignleft"
      label={gt`Full Transcript Mode`}
      subtitle={props.label}
      disabled={!mayUpdate}
      value={value}
      onValueChange={(fullTranscript) =>
        void update({ environmentId: props.environmentId, input: { patch: { fullTranscript } } })
      }
    />
  );
}

export function SettingsAppearanceRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { savedConnectionsById, isLoadingSavedConnection } = useSavedRemoteConnections();
  const environments = Object.values(savedConnectionsById);
  const fullTranscript = useFullTranscript();
  const savePreferences = useAtomCommand(saveMobilePreferences);

  return (
    <SettingsScreen title={gt`Appearance`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <ThemeAppearanceSection />
        {Platform.OS === "android" ? <AndroidNavigationAppearanceSection /> : null}
        <TextAppearanceSection />
        <TerminalAppearanceSection />
        <CodeAppearanceSection />
        <ToolCallsAppearanceSection />
        <SettingsSection>
          {environments.length === 0 ? (
            <SettingsSwitchRow
              icon="text.alignleft"
              label={gt`Full Transcript Mode`}
              disabled={isLoadingSavedConnection}
              value={fullTranscript}
              onValueChange={(value) => void savePreferences({ fullTranscript: value })}
            />
          ) : (
            environments.map((environment) => (
              <EnvironmentTranscriptSwitch
                key={environment.environmentId}
                environmentId={environment.environmentId}
                label={environment.environmentLabel}
              />
            ))
          )}
          <SettingsRow icon="text.alignleft" label={gt`Thread rows`} target="SettingsThreadRows" />
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}
