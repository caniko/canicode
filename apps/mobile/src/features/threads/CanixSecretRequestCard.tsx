import { useAtomValue } from "@effect/atom-react";
import {
  canixSecretRequestAnswerInput,
  canixSecretRequestDisplay,
  canixSecretRequestMetadataRows,
  canixSecretRequestPrivacyNote,
  secretRequestFailureMessage,
  secretRequestLink,
  type CanixSecretRequestItem,
  type CanixSecretRequestReply,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  type CanixSecretRegistrationReceipt,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };
const PRIVATE_SYMBOL: AppSymbolName = { ios: "checkmark.shield", android: "lock" };
const WARNING_SYMBOL: AppSymbolName = { ios: "exclamationmark.triangle", android: "error" };

export function CanixSecretRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "canix_secret_request") return null;
  const display = canixSecretRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return (
      <PendingCanixSecretRequestForm
        environmentId={props.environmentId}
        item={item}
        iconColor={props.iconColor}
      />
    );
  }
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere"
      ? LOCK_SYMBOL
      : display.outcome === "registered"
        ? "checkmark"
        : display.outcome === "commit_failed" || display.outcome === "uncertain"
          ? WARNING_SYMBOL
          : "minus";
  return (
    <View className="mb-3 gap-1.5 px-1">
      <View className="min-h-9 flex-row items-center gap-2">
        <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
        <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
          {item.label} · {display.label}
        </Text>
      </View>
      {display.kind === "answered" && display.receipt !== undefined ? (
        <CanixReceiptView receipt={display.receipt} />
      ) : null}
    </View>
  );
}

function CanixReceiptView({ receipt }: { readonly receipt: CanixSecretRegistrationReceipt }) {
  const gt = useGT();
  if (receipt.outcome === "registered") {
    const shortSha = receipt.committedSha.slice(0, 12);
    return (
      <View className="gap-1 rounded-xl border border-border bg-card-alt px-3 py-2">
        <Text selectable className="font-mono text-xs text-foreground">
          {receipt.path}
        </Text>
        <Text className="font-sans text-xs text-foreground-muted">
          {receipt.rekey === "queued" && receipt.opsId !== undefined
            ? gt`Commit ${{ sha: shortSha }} · Rekey queued (${{ opsId: receipt.opsId }})`
            : gt`Commit ${{ sha: shortSha }} · Rekey pending`}
        </Text>
      </View>
    );
  }
  return (
    <View className="gap-1 rounded-xl border border-danger-foreground/40 bg-card-alt px-3 py-2">
      <Text selectable className="font-mono text-xs text-foreground">
        {receipt.path}
      </Text>
      <Text className="font-sans text-xs text-foreground-muted">{receipt.message}</Text>
    </View>
  );
}

function PendingCanixSecretRequestForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: CanixSecretRequestItem;
  readonly iconColor: ColorValue;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const canManageProviders = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const canMaintainEnvironment = useEnvironmentScope(
    props.environmentId,
    AuthEnvironmentMaintainScope,
  );
  const canRegister = canOperate && canManageProviders && canMaintainEnvironment;
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer canix secret request",
    // The failure cause holds the request; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const [secret, setSecret] = useState("");
  const [verifyConsented, setVerifyConsented] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  const verifyUrl = item.canix.verifyUrl;
  const confirmedVerifyUrl =
    verifyUrl === undefined ? undefined : verifyConsented ? verifyUrl : undefined;
  const environmentLabel = config?.environment.label ?? config?.hostname ?? item.environmentLabel;
  const metadataRows = canixSecretRequestMetadataRows(item, environmentLabel, m);
  const link = secretRequestLink(item);
  const canSubmit =
    canRegister &&
    !submitting &&
    canixSecretRequestAnswerInput(item, {
      type: "registerCanix",
      secret,
      ...(confirmedVerifyUrl === undefined ? {} : { confirmedVerifyUrl }),
    }) !== null;

  const send = async (reply: CanixSecretRequestReply) => {
    const input = canixSecretRequestAnswerInput(item, reply);
    if (input === null || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const typed = reply.type === "registerCanix" ? reply.secret : secret;
    setSecret("");
    const result = await answer({ environmentId: props.environmentId, input }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") return;
    setSecret(typed);
    if (!isAtomCommandInterrupted(result)) {
      setError(secretRequestFailureMessage(squashAtomCommandFailure(result), m));
    }
  };

  const register = (typed: string) => {
    if (!canRegister) return;
    void send({
      type: "registerCanix",
      secret: typed,
      ...(confirmedVerifyUrl === undefined ? {} : { confirmedVerifyUrl }),
    });
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <View className="flex-row flex-wrap items-center gap-2">
          <Text className="font-t3-bold text-base text-foreground">{item.label}</Text>
          <Text className="rounded-md border border-border px-1.5 py-0.5 font-sans text-xs text-foreground-muted">
            {gt`Canix + agenix`}
          </Text>
        </View>
        {item.reason.trim() ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted" selectable>
            {item.reason}
          </Text>
        ) : null}
      </View>

      <View className="gap-1.5 rounded-xl border border-border bg-card p-3">
        {metadataRows.map((row) => (
          <View key={row.id} className="gap-0.5">
            <Text className="font-sans text-xs text-foreground-muted">{row.label}</Text>
            <Text
              selectable
              className={
                row.mono ? "font-mono text-xs text-foreground" : "font-sans text-xs text-foreground"
              }
            >
              {row.value}
            </Text>
          </View>
        ))}
      </View>

      {link !== null ? (
        <View className="gap-1.5">
          <Button
            label={gt`Open ${{ host: link.host }}`}
            tone="secondary"
            fullWidth
            onPress={() => void tryOpenExternalUrl(link.href, "secret-request")}
          />
          {item.url !== undefined ? (
            <Text selectable className="font-mono text-xs text-foreground-muted">
              {item.url}
            </Text>
          ) : null}
        </View>
      ) : null}

      <SecretTextInput
        accessibilityLabel={item.label}
        secret
        placeholder={item.placeholder?.trim() || gt`Paste the secret`}
        value={secret}
        onChangeText={(value) => {
          setSecret(value);
          setError(null);
        }}
        editable={!submitting && canRegister}
        returnKeyType="done"
        onSubmitEditing={(value) => register(value)}
      />

      {verifyUrl !== undefined ? (
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text className="font-t3-medium text-xs text-foreground">
            {gt`HTTPS Bearer verification requested`}
          </Text>
          <Text selectable className="font-mono text-xs text-foreground-muted">
            {verifyUrl}
          </Text>
          <View className="flex-row items-center justify-between gap-3">
            <Text className="flex-1 font-sans text-xs text-foreground">
              {gt`Send this secret as a Bearer token to this HTTPS endpoint to verify it before encrypting`}
            </Text>
            <ThemedSwitch
              value={verifyConsented}
              disabled={submitting || !canRegister}
              onValueChange={(next) => {
                setVerifyConsented(next);
                setError(null);
              }}
            />
          </View>
        </View>
      ) : null}

      {!canRegister ? (
        <Text className="font-sans text-xs text-foreground-muted">
          {gt`This session does not have permission to register secrets in Canix.`}
        </Text>
      ) : null}

      {error !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}

      <Button
        label={gt`Register in Canix`}
        tone="primary"
        fullWidth
        disabled={!canSubmit}
        onPress={() => register(secret)}
      />

      <View className="flex-row items-center justify-between gap-2">
        <View className="flex-1 flex-row items-center gap-1.5">
          <SymbolView
            name={PRIVATE_SYMBOL}
            size={13}
            tintColor={props.iconColor}
            type="monochrome"
          />
          <Text className="flex-1 font-sans text-xs text-foreground-muted">
            {canixSecretRequestPrivacyNote(m)}
          </Text>
        </View>
        <Button
          label={gt({ context: "verb, refuses the secret request" })`Decline`}
          tone="text"
          disabled={submitting || !canOperate}
          onPress={() => void send({ type: "decline" })}
        />
      </View>
    </View>
  );
}
