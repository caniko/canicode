import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { isSourceControlProviderOffered } from "@t3tools/client-runtime/operations/projects";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  readHostCredentialSettings,
  sourceControlClients,
  sourceControlHostSettingsFields,
  sourceControlProviderReady,
  sourceControlProviderSummary,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
  type SourceControlHostSettings,
} from "@t3tools/client-runtime/source-control-clients";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type SourceControlSignInPrompt,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, type Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type ReactNode, useRef, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Image, Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { commandError, formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { sourceControlEnvironment } from "../../state/sourceControl.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { promptSecret, showAlert } from "../../ui/uikit.ts";
import { Note, SettingsPage, Switch, TextBlock } from "./controls.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";
import { sourceControlMarks } from "./sourceControlIcons/index.ts";

type Navigation = StackNavigationProp<SettingsRoutes>;

function useQuery<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) {
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  return {
    data: AsyncResult.getOrElse(result, () => null),
    error: result._tag === "Failure" ? formatQueryError(result.cause) : null,
    isPending: result.waiting,
    refresh,
  };
}

const saveFailure = (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : mNow(msg("The settings could not be saved."));
};

const hasSecret = (value: unknown) =>
  typeof value === "string" ? value.length > 0 : value !== undefined;

const MARK_SIZE = 18;

/** A forge mark from scripts/source-control-icons.ts, else the fallback. */
function Mark(props: { readonly mark: string; readonly fallback: string }) {
  const theme = useTheme();
  const mark = sourceControlMarks[props.mark];
  if (mark === undefined) return <Icon name={props.fallback} size={MARK_SIZE} color={theme.icon} />;
  return (
    <Image
      image={mark.image}
      resizeMode="contain"
      layout={{ width: MARK_SIZE, height: MARK_SIZE }}
      {...(mark.tinted ? { style: { tintColor: theme.icon } } : {})}
    />
  );
}

/** One integration in a list: a status dot, its state, an optional switch, and its own page. */
function IntegrationRow(props: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly detail?: string | null;
  readonly description: string;
  readonly ready: boolean;
  readonly onPress?: () => void;
  readonly toggle?: {
    readonly value: boolean;
    readonly disabled: boolean;
    readonly onChange: (value: boolean) => void;
  };
}) {
  const theme = useTheme();
  const summary = (
    <View layout={{ gap: 2 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View
          layout={{ width: 7, height: 7 }}
          style={{ background: props.ready ? theme.online : theme.iconMuted, cornerRadius: 3.5 }}
        />
        {props.icon}
        <Text fontSize={16} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
          {props.label}
        </Text>
        {props.detail ? (
          <Text fontSize={12} color={theme.secondary} numberOfLines={1} layout={{ flexShrink: 1 }}>
            {props.detail}
          </Text>
        ) : null}
      </View>
      <Text fontSize={12} color={theme.secondary} numberOfLines={2}>
        {props.description}
      </Text>
    </View>
  );
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 14,
        paddingBottom: 14,
      }}
    >
      {props.onPress ? (
        <Pressable onPress={props.onPress} layout={{ flex: 1 }}>
          {summary}
        </Pressable>
      ) : (
        <View layout={{ flex: 1 }}>{summary}</View>
      )}
      {props.toggle ? (
        <Switch
          value={props.toggle.value}
          disabled={props.toggle.disabled}
          onChange={props.toggle.onChange}
        />
      ) : null}
      {props.onPress ? (
        <Pressable
          onPress={props.onPress}
          layout={{ minWidth: 24, minHeight: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="chevron.right" size={12} color={theme.iconSubtle} />
        </Pressable>
      ) : null}
    </View>
  );
}

/** A captioned single-line field; uncontrolled, so remount it with a new `key` to clear it. */
function LabeledField(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly defaultValue: string;
  readonly description?: string | undefined;
  readonly onChange: (text: string) => void;
}) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 2, paddingLeft: 18, paddingRight: 18, paddingTop: 10, paddingBottom: 6 }}>
      <Text fontSize={12} fontWeight="bold" color={theme.secondary}>
        {props.label.toUpperCase()}
      </Text>
      <TextInput
        defaultValue={props.defaultValue}
        placeholder={props.placeholder}
        onTextChanged={(change) => props.onChange(change.text)}
        layout={{ height: 40 }}
      />
      {props.description === undefined ? null : (
        <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
          {props.description}
        </Text>
      )}
    </View>
  );
}

/** A row that collects a secret through a secure prompt; the value itself is never shown. */
function SecretRow(props: {
  readonly title: string;
  readonly promptTitle?: string;
  readonly subtitle?: string;
  readonly placeholder: string;
  readonly confirmText: string;
  readonly disabled: boolean;
  readonly onEntered: (value: string) => void;
}) {
  const theme = useTheme();
  return (
    <GroupedRow
      icon="key"
      title={props.title}
      {...(props.subtitle === undefined ? {} : { subtitle: props.subtitle })}
      {...(props.disabled ? { tint: theme.tertiary } : {})}
      {...(props.disabled
        ? {}
        : {
            onPress: () =>
              void promptSecret({
                title: props.promptTitle ?? props.title,
                placeholder: props.placeholder,
                confirmText: props.confirmText,
              }).then((value) => {
                const trimmed = value?.trim();
                if (trimmed) props.onEntered(trimmed);
              }),
          })}
    />
  );
}

function ActionLine(props: {
  readonly icon: string;
  readonly title: string;
  readonly disabled?: boolean;
  readonly destructive?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const tint =
    props.disabled === true ? theme.tertiary : props.destructive ? theme.danger : theme.primary;
  return (
    <GroupedRow
      icon={props.icon}
      title={props.title}
      tint={tint}
      {...(props.disabled === true ? {} : { onPress: props.onPress })}
    />
  );
}

/** The hosting integrations on this environment and their settings. */
export function SourceControlSections(props: {
  readonly target: SettingsTarget;
  readonly canWrite: boolean;
}) {
  return <EnvironmentProviders target={props.target} canWrite={props.canWrite} />;
}

function EnvironmentProviders(props: {
  readonly target: SettingsTarget;
  readonly canWrite: boolean;
}) {
  const navigation = useNavigation<Navigation>();
  const m = useMessages();
  const { environmentId } = props.target;
  const discovery = useQuery(sourceControlEnvironment.discovery({ environmentId, input: {} }));
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const [failure, setFailure] = useState<string | null>(null);
  const items = discovery.data?.sourceControlProviders ?? [];
  const offered = props.target.serverConfig.settings.offeredSourceControlProviders;
  const disabled = !props.canWrite || !canUpdate;
  if (items.length === 0) {
    return discovery.error ? (
      <GroupedSection title={m(msg("Source control providers"))} footer={discovery.error}>
        <ActionLine
          icon="arrow.clockwise"
          title={m(msg("Scan again"))}
          onPress={discovery.refresh}
        />
      </GroupedSection>
    ) : null;
  }
  const setOffered = (kind: string, value: boolean) => {
    setFailure(null);
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      {
        environmentId,
        input: { patch: { offeredSourceControlProviders: { [kind]: value } } },
      },
      { label: "save source control providers" },
    ).then((result) => {
      if (result._tag !== "Success") setFailure(saveFailure(result));
    });
  };
  return (
    <>
      <GroupedSection title={m(msg("Source control providers"))}>
        {items.map((item) => {
          const definition = sourceControlClients.find(item.kind);
          return (
            <IntegrationRow
              key={item.kind}
              icon={<Mark mark={item.kind} fallback="arrow.triangle.branch" />}
              label={item.label}
              detail={Option.getOrNull(item.version)}
              description={sourceControlProviderSummary(item, m)}
              ready={sourceControlProviderReady(item)}
              {...(definition?.credentials || definition?.settings
                ? {
                    onPress: () =>
                      navigation.push("SourceControlProvider", { environmentId, kind: item.kind }),
                  }
                : {})}
              toggle={{
                value: isSourceControlProviderOffered(offered, item.kind),
                disabled,
                onChange: (value) => setOffered(item.kind, value),
              }}
            />
          );
        })}
      </GroupedSection>
      {failure === null ? null : <Note tone="danger">{failure}</Note>}
    </>
  );
}

/** The environment a detail page edits, once it is connected, and whether this session may. */
function useDetailEnvironment(environmentId: EnvironmentId) {
  const environment = useAtomValue(settingsTargetsAtom).find(
    (entry) => entry.environmentId === environmentId,
  );
  const canWrite = useEnvironmentScope(
    environment === undefined ? null : environmentId,
    AuthSettingsWriteScope,
  );
  return { environment, canWrite };
}

function Unavailable() {
  const m = useMessages();
  return <Note>{m(msg("Connect this environment to change its settings."))}</Note>;
}

export function SourceControlProviderScreen() {
  const { environmentId, kind } = useRoute().params as SettingsRoutes["SourceControlProvider"];
  const m = useMessages();
  const { environment, canWrite } = useDetailEnvironment(environmentId);
  const definition = sourceControlClients.find(kind);
  const discovery = useQuery(sourceControlEnvironment.discovery({ environmentId, input: {} }));
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const item = discovery.data?.sourceControlProviders.find((entry) => entry.kind === kind);
  const credentials = definition?.credentials;
  const appSignIn = item?.appSignIn === true ? credentials?.appSignIn : undefined;
  const disabled = !canWrite || !canUpdate;
  if (!environment || !definition) {
    return (
      <SettingsPage>
        <Unavailable />
      </SettingsPage>
    );
  }
  return (
    <SettingsPage>
      {item ? (
        <Note>
          {[Option.getOrNull(item.version), sourceControlProviderSummary(item, m)]
            .filter(Boolean)
            .join(" · ")}
        </Note>
      ) : null}
      {appSignIn ? (
        <GroupedSection
          title={m(msg({ context: "settings section title" })`Sign in`)}
          footer={m(msg("A far higher API rate limit than a personal token or CLI login."))}
        >
          <AppSignInRow
            environment={environment}
            definition={definition}
            appSignIn={appSignIn}
            disabled={disabled}
          />
        </GroupedSection>
      ) : null}
      {!credentials && definition.settings ? (
        <SourceControlHostFieldsForm
          environment={environment}
          definition={definition}
          settings={definition.settings}
          disabled={disabled}
          onSaved={discovery.refresh}
        />
      ) : null}
      {credentials ? (
        <SourceControlTokenForm
          title={
            appSignIn
              ? m(msg("Or use your own credentials"))
              : m(msg({ context: "access token field" })`Token`)
          }
          environment={environment}
          definition={definition}
          credentials={credentials}
          disabled={disabled}
          onSaved={discovery.refresh}
        />
      ) : null}
    </SettingsPage>
  );
}

/** Signs an environment in through a forge's own app, such as T3 Code for GitHub. */
function AppSignInRow(props: {
  readonly environment: SettingsTarget;
  readonly definition: SourceControlDefinition;
  readonly appSignIn: SourceControlAppSignIn;
  readonly disabled: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { environment, definition, appSignIn } = props;
  const environmentId = environment.environmentId;
  const host = appSignIn.hosts[0] ?? "";
  const { signIns } = readHostCredentialSettings(
    environment.serverConfig.settings,
    definition.kind,
  );
  const signedIn = (signIns[host] ?? "").length > 0;
  // The attempt a pending `wait` belongs to; a cancel or a newer attempt makes its outcome stale.
  const attempt = useRef<SourceControlSignInPrompt | null>(null);
  const input = { provider: definition.kind, host };
  const [pending, setPending] = useState<SourceControlSignInPrompt | "starting" | null>(null);

  const showCode = (prompt: SourceControlSignInPrompt) => {
    copyText(prompt.userCode);
    void showAlert(
      prompt.userCode,
      mNow(
        msg`Enter this code on ${{ host: "GitHub" }}, then approve ${{ app: appSignIn.appName }}. It is copied. The server finishes signing in even if you leave the app.`,
      ),
      [
        { title: mNow(msg("Cancel")), style: "cancel" },
        { title: mNow(msg`Open ${{ host: "GitHub" }}`) },
      ],
    ).then((index) => {
      if (index === 1) openUrl(prompt.verificationUri);
      else if (index === 0) {
        attempt.current = null;
        setPending(null);
        void runAtomCommand(
          appAtomRegistry,
          sourceControlEnvironment.cancelSignIn,
          { environmentId, input },
          { reportFailure: false },
        );
      }
    });
  };

  const signIn = async () => {
    setPending("starting");
    const started = await runAtomCommand(
      appAtomRegistry,
      sourceControlEnvironment.startSignIn,
      { environmentId, input },
      { reportFailure: false },
    );
    if (started._tag !== "Success") {
      setPending(null);
      void showAlert(mNow(msg("Could not start the sign-in")), commandError(started) ?? "");
      return;
    }
    const prompt = started.value;
    attempt.current = prompt;
    setPending(prompt);
    showCode(prompt);
    const finished = await runAtomCommand(
      appAtomRegistry,
      sourceControlEnvironment.waitForSignIn,
      { environmentId, input },
      { reportFailure: false },
    );
    if (attempt.current !== prompt) return;
    attempt.current = null;
    setPending(null);
    if (finished._tag !== "Success") {
      void showAlert(mNow(msg("Sign-in did not finish")), commandError(finished) ?? "");
    }
  };

  const signOut = () =>
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      {
        environmentId,
        // Send the whole map; other hosts' redaction markers preserve their sessions.
        input: {
          patch: {
            sourceControlHosts: { [definition.kind]: { signIns: { ...signIns, [host]: "" } } },
          },
        },
      },
      { label: `sign out of ${appSignIn.appName}` },
    );

  const onPress = () => {
    if (signedIn) {
      void showAlert(
        appSignIn.appName,
        m(
          msg`Signed in. ${{ host: "GitHub" }} requests use the app's higher rate limit, in repositories where the app is installed.`,
        ),
        [
          { title: m(msg("Install on an organization")) },
          { title: m(msg("Sign out")), style: "destructive" },
          { title: m(msg("Cancel")), style: "cancel" },
        ],
      ).then((index) => {
        if (index === 0) openUrl(appSignIn.installUrl);
        else if (index === 1) signOut();
      });
    } else if (pending !== null && pending !== "starting") {
      showCode(pending);
    } else if (pending === null) {
      void signIn();
    }
  };

  return (
    <GroupedRow
      icon="person.crop.circle"
      title={appSignIn.appName}
      detail={
        signedIn
          ? m(msg("Signed in"))
          : pending === "starting"
            ? m(msg("Starting…"))
            : pending !== null
              ? m(msg`Enter ${{ code: pending.userCode }}`)
              : m(msg("Sign in"))
      }
      chevron
      {...(props.disabled ? { tint: theme.tertiary } : { onPress })}
    />
  );
}

function SourceControlTokenForm(props: {
  readonly title: string;
  readonly environment: SettingsTarget;
  readonly definition: SourceControlDefinition;
  readonly credentials: SourceControlHostCredentials;
  readonly disabled: boolean;
  readonly onSaved: () => void;
}) {
  const m = useMessages();
  const { definition, credentials } = props;
  const { environmentId } = props.environment;
  // Translates the GitHub definition's English `tokenAccess`, as apps/mobile does.
  const tokenAccess =
    definition.kind === "github"
      ? m(msg("read and write access to pull requests and contents"))
      : credentials.tokenAccess;
  const { tokens } = readHostCredentialSettings(
    props.environment.serverConfig.settings,
    definition.kind,
  );
  const defaultHost = definition.publicHost ?? "";
  const [host, setHost] = useState(defaultHost);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const target = host.trim().toLowerCase();
  const saved = hasSecret(tokens[target]);
  const savedHosts = Object.entries(tokens)
    .filter(([, value]) => hasSecret(value))
    .map(([name]) => name);

  const save = async (token: string) => {
    if (!target) return;
    setSaving(true);
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      {
        environmentId,
        // Send the whole map; other tokens' redaction markers preserve their values.
        input: {
          patch: {
            sourceControlHosts: { [definition.kind]: { tokens: { ...tokens, [target]: token } } },
          },
        },
      },
      { label: `save ${definition.label} token` },
    );
    setSaving(false);
    if (result._tag !== "Success") {
      setFailure(saveFailure(result));
      return;
    }
    props.onSaved();
  };
  const locked = props.disabled || saving;
  return (
    <>
      <GroupedSection title={props.title}>
        <TextBlock
          lines={[
            m(
              msg`A token saved here is used before ${{ envVar: credentials.tokenEnvVar }} and the ${{ cliName: credentials.cliName }} login, so ${{ provider: definition.label }} works without the ${{ cliLabel: credentials.cliLabel }}. Give it ${{ access: tokenAccess }}.`,
            ),
          ]}
        />
        <LabeledField
          label={m(msg({ context: "source control host name field" })`Host`)}
          placeholder={defaultHost}
          defaultValue={defaultHost}
          onChange={setHost}
        />
        <SecretRow
          title={m(msg`${{ provider: definition.label }} token`)}
          {...(saved ? { subtitle: m(msg("Saved. Enter a new token to replace it")) } : {})}
          placeholder={m(msg({ context: "access token field" })`Token`)}
          confirmText={m(msg("Save"))}
          disabled={locked || !target}
          onEntered={(token) => void save(token)}
        />
        {target || defaultHost ? (
          <ActionLine
            icon="arrow.up.right"
            title={m(msg("Create a token"))}
            onPress={() => openUrl(credentials.newTokenUrl(target || defaultHost))}
          />
        ) : null}
        {saved ? (
          <ActionLine
            icon="trash"
            title={m(msg({ context: "verb, removes a saved token" })`Remove`)}
            destructive
            disabled={locked}
            onPress={() => void save("")}
          />
        ) : null}
      </GroupedSection>
      <Note>
        {saving
          ? m(msg("Saving…"))
          : savedHosts.length === 0
            ? m(
                msg`No token saved; the server uses ${{ envVar: credentials.tokenEnvVar }} or the ${{ cliName: credentials.cliName }} login.`,
              )
            : m(msg`Saved for ${{ hosts: savedHosts.join(", ") }}.`)}
      </Note>
      {failure ? <Note tone="danger">{failure}</Note> : null}
    </>
  );
}

/** Credentials for a host that names its own fields rather than one token per host. */
function SourceControlHostFieldsForm(props: {
  readonly environment: SettingsTarget;
  readonly definition: SourceControlDefinition;
  readonly settings: SourceControlHostSettings;
  readonly disabled: boolean;
  readonly onSaved: () => void;
}) {
  const m = useMessages();
  const { definition } = props;
  const { environmentId } = props.environment;
  const saved: Readonly<Record<string, unknown>> =
    props.environment.serverConfig.settings.sourceControlHosts[definition.kind] ?? {};
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [generation, setGeneration] = useState(0);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const fields = sourceControlHostSettingsFields(props.settings);
  const isSet = (key: string) => hasSecret(saved[key]);
  const changed = Object.fromEntries(
    Object.entries(drafts).flatMap(([key, value]) => (value.trim() ? [[key, value.trim()]] : [])),
  );
  const save = async (patch: Record<string, string>) => {
    setSaving(true);
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: { sourceControlHosts: { [definition.kind]: patch } } } },
      { label: `save ${definition.label} settings` },
    );
    setSaving(false);
    if (result._tag !== "Success") {
      setFailure(saveFailure(result));
      return;
    }
    setDrafts({});
    setGeneration((value) => value + 1);
    props.onSaved();
  };
  const locked = props.disabled || saving;
  return (
    <>
      <GroupedSection title={m(msg("Credentials"))}>
        {fields.map((field) =>
          field.secret ? (
            <SecretRow
              key={field.key}
              title={field.label}
              {...(drafts[field.key]
                ? { subtitle: m(msg("Entered. Save to keep it")) }
                : isSet(field.key)
                  ? { subtitle: m(msg("Saved. Enter a new value to replace it")) }
                  : field.description === undefined
                    ? {}
                    : { subtitle: field.description })}
              placeholder={field.label}
              confirmText={m(msg("OK"))}
              disabled={locked}
              onEntered={(value) => setDrafts({ ...drafts, [field.key]: value })}
            />
          ) : (
            <LabeledField
              key={`${field.key}-${generation}`}
              label={field.label}
              placeholder={
                typeof saved[field.key] === "string" && saved[field.key] !== ""
                  ? String(saved[field.key])
                  : (field.placeholder ?? "")
              }
              defaultValue=""
              description={field.description}
              onChange={(value) => setDrafts({ ...drafts, [field.key]: value })}
            />
          ),
        )}
        <ActionLine
          icon="checkmark.circle"
          title={saving ? m(msg("Saving…")) : m(msg("Save"))}
          disabled={locked || Object.keys(changed).length === 0}
          onPress={() => void save(changed)}
        />
        {fields.some((field) => isSet(field.key)) ? (
          <ActionLine
            icon="trash"
            title={m(msg({ context: "verb, removes saved credentials" })`Remove`)}
            destructive
            disabled={locked}
            onPress={() => void save(Object.fromEntries(fields.map((field) => [field.key, ""])))}
          />
        ) : null}
      </GroupedSection>
      {failure ? <Note tone="danger">{failure}</Note> : null}
    </>
  );
}
