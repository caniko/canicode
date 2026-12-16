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
import { pipe } from "effect/Function";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  LockIcon,
  MinusIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { WorkLogRow } from "./WorkLog";

export function CanixSecretRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: CanixSecretRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const messages = useMessages();
  const display = canixSecretRequestDisplay(item, props.visibility, messages);
  if (display.kind === "pending") {
    return <PendingCanixSecretRequestForm environmentId={props.environmentId} item={item} />;
  }
  if (display.kind === "pending-elsewhere") {
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<LockIcon className="size-3.5 text-icon-muted" aria-hidden />}
        label={
          <>
            {item.label} · {display.label}
          </>
        }
      />
    );
  }
  const Icon =
    display.outcome === "registered"
      ? CheckIcon
      : display.outcome === "commit_failed" || display.outcome === "uncertain"
        ? AlertTriangleIcon
        : MinusIcon;
  return (
    <div data-v2-item-type={item.type} className="flex min-w-0 flex-col gap-1.5">
      <WorkLogRow
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        label={
          <>
            {item.label} · {display.label}
          </>
        }
      />
      {display.receipt !== undefined ? <CanixReceiptSummary receipt={display.receipt} /> : null}
    </div>
  );
}

function CanixReceiptSummary({ receipt }: { readonly receipt: CanixSecretRegistrationReceipt }) {
  if (receipt.outcome === "registered") {
    const shortSha = receipt.committedSha.slice(0, 12);
    return (
      <div className="ml-5 flex min-w-0 flex-col gap-1 rounded-lg border border-border/50 bg-card/60 px-3 py-2 text-xs text-muted-foreground">
        <p className="font-mono break-all text-foreground">{receipt.path}</p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>
            <T>
              Commit <Var>{shortSha}</Var>
            </T>
          </span>
          <span>
            {receipt.verify === "pass" ? <T>Verification passed</T> : <T>Verification skipped</T>}
          </span>
          <span>
            {receipt.rekey === "queued" && receipt.opsId !== undefined ? (
              <T>
                Rekey queued (<Var>{receipt.opsId}</Var>)
              </T>
            ) : (
              <T>Rekey pending</T>
            )}
          </span>
        </div>
      </div>
    );
  }
  return (
    <div className="ml-5 flex min-w-0 flex-col gap-1 rounded-lg border border-destructive/35 bg-destructive/5 px-3 py-2 text-xs text-muted-foreground">
      <p className="font-mono break-all text-foreground">{receipt.path}</p>
      <p>{receipt.message}</p>
    </div>
  );
}

function PendingCanixSecretRequestForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: CanixSecretRequestItem;
}) {
  const { item } = props;
  const gt = useGT();
  const messages = useMessages();
  const formId = useId();
  const errorId = useId();
  const privacyId = useId();
  const inputId = `${formId}-secret`;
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
  const [revealed, setRevealed] = useState(false);
  const [verifyConsented, setVerifyConsented] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const verifyUrl = item.canix.verifyUrl;
  const confirmedVerifyUrl =
    verifyUrl === undefined ? undefined : verifyConsented ? verifyUrl : undefined;
  const pendingInput = canixSecretRequestAnswerInput(item, {
    type: "registerCanix",
    secret,
    ...(confirmedVerifyUrl === undefined ? {} : { confirmedVerifyUrl }),
  });
  const canSubmit = canRegister && !submitting && pendingInput !== null;
  const describedBy = error !== null ? `${privacyId} ${errorId}` : privacyId;
  const environmentLabel = config?.environment.label ?? config?.hostname ?? item.environmentLabel;
  const metadataRows = canixSecretRequestMetadataRows(item, environmentLabel, messages);
  const link = secretRequestLink(item);
  const masked = !revealed;

  const toggleRevealed = () => {
    const field = inputRef.current;
    const start = field?.selectionStart ?? null;
    const end = field?.selectionEnd ?? null;
    flushSync(() => setRevealed((current) => !current));
    field?.getBoundingClientRect();
    field?.setSelectionRange(start, end);
  };

  const send = async (reply: CanixSecretRequestReply) => {
    const input = canixSecretRequestAnswerInput(item, reply);
    if (input === null || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const typed = secret;
    setSecret("");
    const result = await answer({ environmentId: props.environmentId, input }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") return;
    setSecret(typed);
    if (!isAtomCommandInterrupted(result)) {
      pipe(
        squashAtomCommandFailure(result),
        (failure) => secretRequestFailureMessage(failure, messages),
        setError,
      );
    }
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canRegister) return;
    void send({
      type: "registerCanix",
      secret,
      ...(confirmedVerifyUrl === undefined ? {} : { confirmedVerifyUrl }),
    });
  };

  return (
    <form
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
      onSubmit={onSubmit}
      autoComplete="off"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <label htmlFor={inputId} className="text-sm font-medium text-foreground">
            {item.label}
          </label>
          <Badge variant="outline" size="sm">
            <T>Canix + agenix</T>
          </Badge>
        </div>
        {item.reason.trim() ? (
          <p className="text-sm wrap-anywhere text-muted-foreground">{item.reason}</p>
        ) : null}
      </div>

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg border border-border/50 bg-background/50 px-3 py-2 text-xs">
        {metadataRows.map((row) => (
          <div key={row.id} className="contents">
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd
              className={
                row.mono ? "font-mono break-all text-foreground" : "wrap-anywhere text-foreground"
              }
            >
              {row.value}
            </dd>
          </div>
        ))}
      </dl>

      {link !== null ? (
        <div className="flex min-w-0 flex-col items-start gap-1.5">
          <Button
            variant="outline"
            size="sm"
            render={<a href={link.href} target="_blank" rel="noopener noreferrer" />}
          >
            <T>
              Open <Var>{link.host}</Var>
            </T>
            <ExternalLinkIcon aria-hidden />
          </Button>
          {item.url !== undefined ? (
            <p className="font-mono text-xs wrap-anywhere text-muted-foreground">{item.url}</p>
          ) : null}
        </div>
      ) : null}

      <InputGroup>
        <InputGroupInput
          ref={inputRef}
          id={inputId}
          type={masked ? "password" : "text"}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          data-bwignore
          placeholder={item.placeholder?.trim() || gt`Paste the secret`}
          value={secret}
          disabled={submitting || !canRegister}
          aria-invalid={error !== null || undefined}
          aria-describedby={describedBy}
          onChange={(event) => {
            setSecret(event.currentTarget.value);
            setError(null);
          }}
        />
        <InputGroupAddon align="inline-end">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Show ${{ label: item.label }}`}
            aria-pressed={revealed}
            disabled={submitting || !canRegister}
            onMouseDown={(event) => event.preventDefault()}
            onClick={toggleRevealed}
          >
            {revealed ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
          </Button>
        </InputGroupAddon>
      </InputGroup>

      {verifyUrl !== undefined ? (
        <div className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border/60 bg-background/40 px-3 py-2.5 text-xs">
          <p className="font-medium text-foreground">
            <T>HTTPS Bearer verification requested</T>
          </p>
          <p className="font-mono break-all text-muted-foreground">{verifyUrl}</p>
          <label className="flex cursor-pointer items-start gap-2 text-foreground">
            <Checkbox
              checked={verifyConsented}
              disabled={submitting || !canRegister}
              onCheckedChange={(checked) => {
                setVerifyConsented(checked === true);
                setError(null);
              }}
            />
            <span>
              <T>
                Send this secret as a Bearer token to this HTTPS endpoint to verify it before
                encrypting
              </T>
            </span>
          </label>
        </div>
      ) : null}

      {!canRegister ? (
        <p className="text-xs text-muted-foreground">
          <T>This session does not have permission to register secrets in Canix.</T>
        </p>
      ) : null}

      {error !== null ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p
          id={privacyId}
          className="flex min-w-0 grow basis-52 items-center gap-1.5 text-xs text-muted-foreground"
        >
          <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden />
          {canixSecretRequestPrivacyNote(messages)}
        </p>
        <div className="ms-auto flex shrink-0 items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={submitting || !canOperate}
            onClick={() => void send({ type: "decline" })}
          >
            <T>Decline</T>
          </Button>
          <Button type="submit" disabled={!canSubmit}>
            <T>Register in Canix</T>
          </Button>
        </div>
      </div>
    </form>
  );
}
