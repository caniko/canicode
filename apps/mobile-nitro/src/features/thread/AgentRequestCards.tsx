import { useAtomValue } from "@effect/atom-react";
import {
  feedbackCardPreview,
  feedbackConversationHint,
  feedbackPreviewFields,
  feedbackRequestDisplay,
  feedbackRequestFailureMessage,
  type FeedbackRequestItem,
  feedbackTraceLines,
  feedbackTraceSummary,
} from "@t3tools/client-runtime/feedback-request";
import {
  canixSecretRequestAnswerInput,
  canixSecretRequestDisplay,
  canixSecretRequestMetadataRows,
  canixSecretRequestPrivacyNote,
  secretRequestAnswerInput,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestLink,
  secretRequestPrivacyNote,
  secretRequestReference,
  secretRequestSources,
  type CanixSecretRequestItem,
  type CanixSecretRequestReply,
  type SecretRequestItem,
  type SecretRequestReply,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import { createOperatorRequestEnvironmentAtoms } from "@t3tools/client-runtime/state/operator-requests";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isFeedbackRequestActivityGroup,
  isHandoffRequestActivityGroup,
  isLinkRequestActivityGroup,
  isSecretRequestActivityGroup,
  isCanixSecretRequestActivityGroup,
  type ThreadFeedEntry,
} from "@t3tools/client-runtime/work-log/thread-feed";
import {
  type AgentFeedbackPreview,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  canixSecretPath,
  type EnvironmentId,
  isOperatorRequestTerminalStatus,
  type OperatorRequestRecord,
  type OrchestrationV2ProjectedTurnItem,
  type SecretProviderId,
  validateCanixSecretValue,
} from "@t3tools/contracts";
import { msg, select } from "gt-i18n";
import { useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { promptSecrets } from "../../ui/uikit.ts";
import { Switch } from "../settings/controls.tsx";
import { HandoffRequestCard } from "./HandoffRequestCard.tsx";
import { LinkRequestCard } from "./LinkRequestCard.tsx";
import {
  Card,
  RequestError,
  RequestField,
  RequestNote,
  RequestOutcome,
  RequestTitle,
} from "./RequestCards.tsx";

type ActivityGroup = Extract<ThreadFeedEntry, { type: "activity-group" }>;

/** The feed entries apps/mobile draws as an agent's request card instead of work rows. */
export const isAgentRequestActivityGroup = (entry: ActivityGroup) =>
  isSecretRequestActivityGroup(entry) ||
  isCanixSecretRequestActivityGroup(entry) ||
  isFeedbackRequestActivityGroup(entry) ||
  isHandoffRequestActivityGroup(entry) ||
  isLinkRequestActivityGroup(entry) ||
  (entry.activities.length === 1 &&
    entry.activities[0]?.projectedItem.item.type === "operator_request");

export function AgentRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const { projectedItem } = props;
  const content =
    projectedItem.item.type === "secret_request" ? (
      <SecretRequestCard environmentId={props.environmentId} projectedItem={projectedItem} />
    ) : projectedItem.item.type === "canix_secret_request" ? (
      <CanixSecretRequestCard environmentId={props.environmentId} projectedItem={projectedItem} />
    ) : projectedItem.item.type === "feedback_request" ? (
      <FeedbackRequestCard environmentId={props.environmentId} projectedItem={projectedItem} />
    ) : projectedItem.item.type === "handoff_request" ? (
      <HandoffRequestCard environmentId={props.environmentId} projectedItem={projectedItem} />
    ) : projectedItem.item.type === "link_request" ? (
      <LinkRequestCard environmentId={props.environmentId} projectedItem={projectedItem} />
    ) : projectedItem.item.type === "operator_request" ? (
      <OperatorRequestCard
        key={projectedItem.item.request.requestId}
        environmentId={props.environmentId}
        request={projectedItem.item.request}
        local={projectedItem.visibility === "local"}
      />
    ) : null;
  return <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>{content}</View>;
}

/** A selectable chip, like apps/mobile's small Chip. */
function Chip(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
      layout={{
        height: 32,
        justifyContent: "center",
        paddingLeft: 12,
        paddingRight: 12,
        borderWidth: 1,
      }}
      style={{
        background: props.selected ? `${theme.primary}1a` : theme.inputBackground,
        borderColor: props.selected ? theme.primary : theme.border,
        cornerRadius: 16,
        opacity: props.disabled ? 0.5 : 1,
      }}
    >
      <Text
        fontSize={14}
        fontWeight="medium"
        color={props.selected ? theme.foreground : theme.secondary}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
const answerOptions = { reportFailure: false, reportDefect: false } as const;
const operatorRequests = createOperatorRequestEnvironmentAtoms(connectionAtomRuntime);

function OperatorRequestCard({
  environmentId,
  request,
  local,
}: {
  readonly environmentId: EnvironmentId;
  readonly request: OperatorRequestRecord;
  readonly local: boolean;
}) {
  const m = useMessages();
  const canAnswer = useAtomValue(operatorRequests.answer.permissionAtom(environmentId));
  const canCancel = useAtomValue(operatorRequests.cancel.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resolved, setResolved] = useState<OperatorRequestRecord>();
  const status = isOperatorRequestTerminalStatus(request.status)
    ? request.status
    : (resolved?.status ?? request.status);
  if (isOperatorRequestTerminalStatus(status)) {
    const outcome = m(
      msg`${select({ status }, { submitted: "Submitted", declined: "Declined", cancelled: "Cancelled", expired: "Expired" })}`,
    );
    return (
      <RequestOutcome
        icon={status === "submitted" ? "checkmark" : "minus"}
        label={`${request.title} · ${outcome}`}
      />
    );
  }
  async function decide(action: "decline" | "cancel") {
    setBusy(true);
    setError(null);
    const { requestId, threadId, turnItemId } = request;
    const target = { requestId, threadId, turnItemId };
    const result =
      action === "decline"
        ? await runAtomCommand(
            appAtomRegistry,
            operatorRequests.answer,
            {
              environmentId,
              input: { ...target, status: "declined", decidedVia: "inline" },
            },
            answerOptions,
          )
        : await runAtomCommand(
            appAtomRegistry,
            operatorRequests.cancel,
            { environmentId, input: target },
            answerOptions,
          );
    setBusy(false);
    if (result._tag === "Success") setResolved(result.value);
    else if (!isAtomCommandInterrupted(result)) {
      setError(mNow(msg("Could not update the operator request.")));
    }
  }
  return (
    <Card>
      <RequestTitle title={request.title} detail={request.reason ?? ""} />
      <RequestError message={error} />
      {local && canAnswer ? (
        <Button label={m(msg("Decline"))} disabled={busy} onPress={() => void decide("decline")} />
      ) : null}
      {local && canCancel ? (
        <Button
          label={m(msg("Cancel request"))}
          tone="text"
          disabled={busy}
          onPress={() => void decide("cancel")}
        />
      ) : null}
    </Card>
  );
}

function SecretRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "secret_request") return null;
  const display = secretRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return <PendingSecretRequest environmentId={props.environmentId} item={item} />;
  }
  return (
    <RequestOutcome
      icon={
        display.kind === "pending-elsewhere"
          ? "lock"
          : display.outcome === "saved"
            ? "checkmark"
            : "minus"
      }
      label={`${item.label} · ${display.label}`}
    />
  );
}

/**
 * The value is typed into a native secure alert (no inline field: alpha.17's TextInput cannot
 * mask), handed straight to the RPC and dropped; it never enters React state, so a failed
 * answer asks for it again instead of keeping it.
 */
function PendingSecretRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { item } = props;
  const inputs = secretRequestInputs(item, m);
  const multiple = item.fields !== undefined;
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  // The server accepts a reference answer only with this scope; without it the card is typed.
  const canUseReferences = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  // A reference answers one value, so a card with fields is always typed.
  const sources =
    multiple || !canUseReferences
      ? NO_SOURCES
      : secretRequestSources(config, config?.settings.secretProviders ?? {}, m);
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const source = sources.find((candidate) => candidate.id === sourceId) ?? null;
  const [reference, setReference] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A tap can land while the alert or an answer is still open; this guard is synchronous.
  const inFlight = useRef(false);
  const privacyNote = secretRequestPrivacyNote(item, m);
  const link = secretRequestLink(item);

  const send = async (reply: SecretRequestReply) => {
    const input = secretRequestAnswerInput(item, reply);
    if (input === null) return;
    setSubmitting(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.answerSecretRequest,
      { environmentId: props.environmentId, input },
      // The failure cause holds the request; keep it out of the console.
      answerOptions,
    );
    setSubmitting(false);
    if (result._tag === "Success") {
      setReference("");
    } else if (!isAtomCommandInterrupted(result)) {
      setError(secretRequestFailureMessage(squashAtomCommandFailure(result), mNow));
    }
  };
  const guarded = async (run: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      await run();
    } finally {
      inFlight.current = false;
    }
  };
  const enterValues = () =>
    guarded(async () => {
      const typed = await promptSecrets({
        title: item.label,
        message: privacyNote,
        fields: inputs.map((input) => ({
          label: multiple ? input.label : item.label,
          // An alert's fields have no labels of their own.
          placeholder: !multiple
            ? input.placeholder
            : input.placeholder
              ? `${input.label} (${input.placeholder})`
              : input.label,
          secure: input.secret,
        })),
        confirmText: mNow(msg("Save securely")),
      });
      if (typed === undefined) return;
      await send({
        type: "save",
        values: Object.fromEntries(inputs.map((input, index) => [input.key, typed[index] ?? ""])),
      });
    });
  const saveReference = () =>
    guarded(async () => {
      if (source === null) return;
      if (secretRequestReference(source, reference) === undefined) {
        setError(source.invalidReferenceMessage);
        return;
      }
      await send({ type: "reference", source, reference });
    });

  return (
    <Card>
      <RequestTitle title={item.label} detail={item.reason} />
      {link !== null ? (
        <View layout={{ gap: 6 }}>
          <Button
            label={m(msg`Open ${{ host: link.host }}`)}
            tone="secondary"
            fullWidth
            onPress={() => openUrl(link.href)}
          />
          {/* A link found in the reason is already shown there. */}
          {item.url !== undefined ? (
            <Text fontSize={12} color={theme.muted}>
              {item.url}
            </Text>
          ) : null}
        </View>
      ) : null}
      {sources.length > 0 ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Chip
            label={m(msg({ context: "noun, enter the secret value directly" })`Value`)}
            selected={source === null}
            disabled={submitting}
            onPress={() => {
              setSourceId(null);
              setError(null);
            }}
          />
          {sources.map((candidate) => (
            <Chip
              key={candidate.id}
              label={candidate.label}
              selected={candidate.id === source?.id}
              disabled={submitting}
              onPress={() => {
                setSourceId(candidate.id);
                setError(null);
              }}
            />
          ))}
        </View>
      ) : null}
      {source === null ? null : (
        <RequestField
          key={source.id}
          placeholder={source.referencePlaceholder}
          editable={!submitting}
          onChange={(text) => {
            setReference(text);
            setError(null);
          }}
        />
      )}
      <RequestError message={error} />
      {source === null ? (
        <Button
          label={multiple ? m(msg("Enter values securely")) : m(msg("Enter securely"))}
          icon="lock"
          tone="primary"
          fullWidth
          disabled={submitting}
          onPress={() => void enterValues()}
        />
      ) : (
        <Button
          label={m(msg("Save securely"))}
          tone="primary"
          fullWidth
          disabled={submitting || reference.trim().length === 0}
          onPress={() => void saveReference()}
        />
      )}
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="checkmark.shield" size={13} color={theme.iconSubtle} />
          <Text fontSize={12} color={theme.muted} layout={{ flex: 1 }}>
            {privacyNote}
          </Text>
        </View>
        <Button
          label={m(msg({ context: "verb, refuses the secret request" })`Decline`)}
          tone="text"
          compact
          disabled={submitting}
          onPress={() => void guarded(() => send({ type: "decline" }))}
        />
      </View>
    </Card>
  );
}

function CanixSecretRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "canix_secret_request") return null;
  const display = canixSecretRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return <PendingCanixSecretRequest environmentId={props.environmentId} item={item} />;
  }
  return (
    <View layout={{ gap: 6 }}>
      <RequestOutcome
        icon={
          display.kind === "pending-elsewhere"
            ? "lock"
            : display.outcome === "registered"
              ? "checkmark"
              : display.outcome === "commit_failed" || display.outcome === "uncertain"
                ? "exclamationmark.triangle"
                : "minus"
        }
        label={`${item.label} · ${display.label}`}
      />
      {display.kind === "answered" && display.receipt !== undefined ? (
        <View layout={{ paddingLeft: 4, paddingRight: 4, gap: 2 }}>
          <Text fontSize={12} color={theme.foreground}>
            {display.receipt.path}
          </Text>
          {display.receipt.outcome === "registered" ? (
            <Text fontSize={12} color={theme.muted}>
              {display.receipt.rekey === "queued" && display.receipt.opsId !== undefined
                ? m(
                    msg`Commit ${{ sha: display.receipt.committedSha.slice(0, 12) }} · Rekey queued (${{ opsId: display.receipt.opsId }})`,
                  )
                : m(
                    msg`Commit ${{ sha: display.receipt.committedSha.slice(0, 12) }} · Rekey pending`,
                  )}
            </Text>
          ) : (
            <Text fontSize={12} color={theme.danger}>
              {display.receipt.message}
            </Text>
          )}
        </View>
      ) : null}
    </View>
  );
}

function PendingCanixSecretRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: CanixSecretRequestItem;
}) {
  const theme = useTheme();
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
  const [verifyConsented, setVerifyConsented] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const verifyUrl = item.canix.verifyUrl;
  const confirmedVerifyUrl =
    verifyUrl === undefined ? undefined : verifyConsented ? verifyUrl : undefined;
  const environmentLabel = config?.environment.label ?? config?.hostname ?? item.environmentLabel;
  const metadataRows = canixSecretRequestMetadataRows(item, environmentLabel, m);
  const privacyNote = canixSecretRequestPrivacyNote(m);
  const link = secretRequestLink(item);
  const canOpenPrompt = canRegister && !submitting && (verifyUrl === undefined || verifyConsented);

  const send = async (reply: CanixSecretRequestReply) => {
    const input = canixSecretRequestAnswerInput(item, reply);
    if (input === null) return;
    setSubmitting(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.answerSecretRequest,
      { environmentId: props.environmentId, input },
      answerOptions,
    );
    setSubmitting(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      setError(secretRequestFailureMessage(squashAtomCommandFailure(result), mNow));
    }
  };
  const guarded = async (run: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      await run();
    } finally {
      inFlight.current = false;
    }
  };
  const registerSecret = () =>
    guarded(async () => {
      if (!canOpenPrompt) return;
      const typed = await promptSecrets({
        title: item.label,
        message: `${canixSecretPath(item.canix)}\n\n${privacyNote}`,
        fields: [
          {
            label: item.label,
            placeholder: item.placeholder?.trim() || mNow(msg("Paste the secret")),
            secure: true,
          },
        ],
        confirmText: mNow(msg("Register in Canix")),
      });
      if (typed === undefined) return;
      const raw = typed[0] ?? "";
      if (validateCanixSecretValue(raw) !== null) {
        setError(mNow(msg("Enter a non-empty single-line secret value.")));
        return;
      }
      await send({
        type: "registerCanix",
        secret: raw,
        ...(confirmedVerifyUrl === undefined ? {} : { confirmedVerifyUrl }),
      });
    });

  return (
    <Card>
      <RequestTitle title={item.label} detail={item.reason} />
      <View
        layout={{ gap: 6, padding: 10, borderWidth: 1 }}
        style={{ background: theme.inputBackground, borderColor: theme.border, cornerRadius: 12 }}
      >
        {metadataRows.map((row) => (
          <View key={row.id} layout={{ gap: 2 }}>
            <Text fontSize={11} color={theme.muted}>
              {row.label}
            </Text>
            <Text fontSize={12} color={theme.foreground}>
              {row.value}
            </Text>
          </View>
        ))}
      </View>
      {link !== null ? (
        <View layout={{ gap: 6 }}>
          <Button
            label={m(msg`Open ${{ host: link.host }}`)}
            tone="secondary"
            fullWidth
            onPress={() => openUrl(link.href)}
          />
          {item.url !== undefined ? (
            <Text fontSize={12} color={theme.muted}>
              {item.url}
            </Text>
          ) : null}
        </View>
      ) : null}
      {verifyUrl !== undefined ? (
        <View
          layout={{ gap: 8, padding: 10, borderWidth: 1 }}
          style={{ background: theme.inputBackground, borderColor: theme.border, cornerRadius: 12 }}
        >
          <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
            {m(msg("HTTPS Bearer verification requested"))}
          </Text>
          <Text fontSize={12} color={theme.muted}>
            {verifyUrl}
          </Text>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Text fontSize={12} color={theme.foreground} layout={{ flex: 1 }}>
              {m(
                msg(
                  "Send this secret as a Bearer token to this HTTPS endpoint to verify it before encrypting",
                ),
              )}
            </Text>
            <Switch
              value={verifyConsented}
              disabled={submitting || !canRegister}
              onChange={(next) => {
                setVerifyConsented(next);
                setError(null);
              }}
            />
          </View>
        </View>
      ) : null}
      {!canRegister ? (
        <RequestNote>
          {m(msg("This session does not have permission to register secrets in Canix."))}
        </RequestNote>
      ) : null}
      <RequestError message={error} />
      <Button
        label={m(msg("Register in Canix"))}
        icon="lock"
        tone="primary"
        fullWidth
        disabled={!canOpenPrompt}
        onPress={() => void registerSecret()}
      />
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="checkmark.shield" size={13} color={theme.iconSubtle} />
          <Text fontSize={12} color={theme.muted} layout={{ flex: 1 }}>
            {privacyNote}
          </Text>
        </View>
        <Button
          label={m(msg({ context: "verb, refuses the secret request" })`Decline`)}
          tone="text"
          compact
          disabled={submitting || !canOperate}
          onPress={() => void guarded(() => send({ type: "decline" }))}
        />
      </View>
    </Card>
  );
}

const FEEDBACK_TITLE = msg("Feedback for the T3 team");

function FeedbackRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  const [open, setOpen] = useState(false);
  if (item.type !== "feedback_request") return null;
  const display = feedbackRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return <PendingFeedbackRequest environmentId={props.environmentId} item={item} />;
  }
  return (
    <View layout={{ gap: 8 }}>
      <RequestOutcome
        icon={
          display.kind === "pending-elsewhere"
            ? "lock"
            : display.outcome === "sent"
              ? "checkmark"
              : "minus"
        }
        label={`${m(FEEDBACK_TITLE)} · ${display.label}`}
        onPress={() => setOpen((value) => !value)}
      />
      {open ? (
        <View layout={{ paddingLeft: 4, paddingRight: 4 }}>
          <FeedbackPreview preview={item.preview} />
        </View>
      ) : null}
    </View>
  );
}

function PendingFeedbackRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: FeedbackRequestItem;
}) {
  const theme = useTheme();
  const m = useMessages();
  const canAnswer = useAtomValue(
    serverEnvironment.answerFeedbackRequest.permissionAtom(props.environmentId),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [includeConversation, setIncludeConversation] = useState(false);
  // Two taps can land before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const disabled = submitting || !canAnswer;

  const send = async (reply: "send" | "decline") => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.answerFeedbackRequest,
      {
        environmentId: props.environmentId,
        input: {
          threadId: props.item.threadId,
          turnItemId: props.item.id,
          answer: reply,
          includeConversation,
        },
      },
      { reportFailure: false },
    ).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    setError(feedbackRequestFailureMessage(squashAtomCommandFailure(result), mNow));
  };

  return (
    <Card>
      <View layout={{ gap: 4 }}>
        <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
          {m(msg("Send this report to the T3 team?"))}
        </Text>
        <RequestNote>
          {m(
            msg(
              "This is everything that leaves your machine. Nothing is sent unless you tap Send.",
            ),
          )}
        </RequestNote>
      </View>
      {props.item.conversationTrace !== undefined ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={14} color={theme.foreground}>
              {m(msg("Include the conversation"))}
            </Text>
            <RequestNote>{feedbackConversationHint(props.item.conversationTrace, m)}</RequestNote>
          </View>
          <Switch
            value={includeConversation}
            disabled={disabled}
            onChange={setIncludeConversation}
          />
        </View>
      ) : null}
      <FeedbackPreview preview={feedbackCardPreview(props.item, includeConversation)} />
      {error !== null ? (
        <RequestError message={error} />
      ) : !canAnswer ? (
        <RequestNote>
          {m(msg("Only someone who can run agents on this machine can send or decline it."))}
        </RequestNote>
      ) : null}
      <Button
        label={m(msg("Send"))}
        tone="primary"
        fullWidth
        disabled={disabled}
        onPress={() => void send("send")}
      />
      <Button
        label={m(msg("Don't send"))}
        tone="text"
        fullWidth
        disabled={disabled}
        onPress={() => void send("decline")}
      />
    </Card>
  );
}

function FeedbackPreview(props: { readonly preview: AgentFeedbackPreview }) {
  const theme = useTheme();
  const m = useMessages();
  const { preview } = props;
  const [outlineOpen, setOutlineOpen] = useState(false);
  return (
    <View layout={{ gap: 8 }}>
      {feedbackPreviewFields(preview, m).map((field) => (
        <View key={field.label} layout={{ gap: 2 }}>
          <Text fontSize={12} color={theme.muted}>
            {field.label}
          </Text>
          <Text fontSize={14} lineHeight={20} color={theme.foreground}>
            {field.value}
          </Text>
        </View>
      ))}
      {preview.trace !== null ? (
        <View layout={{ gap: 4 }}>
          <Pressable onPress={() => setOutlineOpen((value) => !value)}>
            <Text fontSize={12} color={theme.muted}>
              {`${feedbackTraceSummary(preview.trace, m)} · ${outlineOpen ? m(msg("Hide")) : m(msg("Show"))}`}
            </Text>
          </Pressable>
          {outlineOpen
            ? feedbackTraceLines(preview.trace, m).map((entry) => (
                <View key={entry.key} layout={{ gap: 2 }}>
                  <Text fontSize={12} color={theme.muted}>
                    {entry.line}
                  </Text>
                  {entry.text !== undefined ? (
                    <Text fontSize={12} color={theme.foreground}>
                      {entry.text}
                    </Text>
                  ) : null}
                </View>
              ))
            : null}
        </View>
      ) : null}
    </View>
  );
}
