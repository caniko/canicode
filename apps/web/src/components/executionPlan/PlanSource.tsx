import { BudgetConfig, type ParseDiagnostic, type SourceSpan } from "@t3tools/contracts";
import { PLAN_LIMITS } from "@t3tools/shared/executionPlan/grammar";
import {
  generatePlanningPrompt,
  type PlanningPromptConfig,
} from "@t3tools/shared/executionPlan/prompt";
import { Schema } from "effect";
import { T, useGT } from "gt-react";
import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";

import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";

export interface PlanSourceProps {
  source: string;
  diagnostics: readonly ParseDiagnostic[];
  jumpToSpan: SourceSpan | null;
  promptConfig: PlanningPromptConfig;
  onSourceChange: (source: string, replacesDocument: boolean) => void;
  onOpenPlanningDraft: (prompt: string) => void | Promise<void>;
}

const { maxBytes } = PLAN_LIMITS;
const isBudget = Schema.is(BudgetConfig);

export function PlanSource({
  source,
  diagnostics,
  jumpToSpan,
  promptConfig,
  onSourceChange,
  onOpenPlanningDraft,
}: PlanSourceProps) {
  const gt = useGT();
  const editorId = useId();
  const editor = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const pendingFile = useRef<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [showGenerator, setShowGenerator] = useState(false);
  const tooLarge = gt`The plan exceeds 512 KiB. Shorten it and try again.`;

  const reveal = useEffectEvent((span: SourceSpan) => {
    const field = editor.current;
    if (!field) return;
    // Textareas expose LF offsets even when the imported Markdown has CRLF endings.
    const text = field.value;
    const offset = (index: number) =>
      source.length === text.length
        ? index
        : source.slice(0, index).replaceAll("\r\n", "\n").length;
    field.focus();
    field.setSelectionRange(offset(span.start), offset(span.end), "backward");
    // With wrapping off each line occupies the same share, even for line-height: normal.
    let lines = 1;
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lines++;
    field.scrollTop = ((span.line - 1) / lines) * field.scrollHeight - field.clientHeight / 2;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reveal a diagnostic in the native textarea only on a new jump request.
  useLayoutEffect(() => {
    if (jumpToSpan) reveal(jumpToSpan);
  }, [jumpToSpan]);

  function changeSource(text: string, replacesDocument: boolean) {
    pendingFile.current = null;
    if (
      text.length > maxBytes ||
      (text.length * 3 > maxBytes && new Blob([text]).size > maxBytes)
    ) {
      setError(tooLarge);
      return;
    }
    setError(null);
    onSourceChange(text, replacesDocument);
  }

  async function importFile(files: FileList) {
    pendingFile.current = null;
    const file = files.item(0);
    if (!file) return;
    if (files.length !== 1 || !/\.(md|txt)$/i.test(file.name)) {
      setError(gt`Choose one .md or .txt file.`);
      return;
    }
    if (file.size > maxBytes) {
      setError(tooLarge);
      return;
    }
    const previous = editor.current?.value;
    pendingFile.current = file;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    } catch {
      if (pendingFile.current === file && editor.current?.value === previous) {
        setError(gt`Could not read the file as UTF-8.`);
      }
      return;
    }
    if (pendingFile.current === file && editor.current?.value === previous) {
      changeSource(text, true);
    }
  }

  return (
    <div className="min-w-0 space-y-3">
      <div
        className="space-y-2"
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(event) => {
          setDragging(false);
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          void importFile(event.dataTransfer.files);
        }}
      >
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed p-3 ${dragging ? "border-ring bg-accent/20" : "border-border/80 bg-muted/20"}`}
        >
          <div>
            <label className="text-sm font-medium" htmlFor={editorId}>
              <T>Plan Markdown</T>
            </label>
            <p className="text-xs text-muted-foreground">
              <T>Paste sections A–E or drop a .md or .txt file (up to 512 KiB).</T>
            </p>
          </div>
          <input
            ref={picker}
            hidden
            type="file"
            accept=".md,.txt"
            onChange={(event) => {
              if (event.currentTarget.files) void importFile(event.currentTarget.files);
              event.currentTarget.value = "";
            }}
          />
          <Button size="sm" variant="outline" onClick={() => picker.current?.click()}>
            <T>Choose file</T>
          </Button>
        </div>
        {error && (
          <Alert size="compact" variant="error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <div className="font-mono">
          <Textarea
            ref={editor}
            id={editorId}
            rows={10}
            wrap="off"
            spellCheck={false}
            aria-invalid={diagnostics.some((diagnostic) => diagnostic.severity === "error")}
            value={source}
            onChange={(event) => {
              const text = event.currentTarget.value;
              const input = event.nativeEvent;
              const replaced = !text.trim() || (input instanceof InputEvent && input.data === text);
              changeSource(text, replaced);
            }}
          />
        </div>
      </div>
      <details
        className="border-t pt-3"
        onToggle={(event) => {
          if (event.currentTarget.open) setShowGenerator(true);
        }}
      >
        <summary className="cursor-pointer text-sm font-medium">
          <T>Planning prompt generator</T>
        </summary>
        {showGenerator && (
          <PlanningPrompt promptConfig={promptConfig} onOpenPlanningDraft={onOpenPlanningDraft} />
        )}
      </details>
    </div>
  );
}

function PlanningPrompt({
  promptConfig,
  onOpenPlanningDraft,
}: Pick<PlanSourceProps, "promptConfig" | "onOpenPlanningDraft">) {
  const gt = useGT();
  const [goal, setGoal] = useState<string>();
  const [repoContext, setRepoContext] = useState<string>();
  const [overrides, setOverrides] = useState<Partial<Record<keyof BudgetConfig, string>>>({});
  const [status, setStatus] = useState<
    "copying" | "copied" | "copyError" | "draftError" | "opening" | null
  >(null);
  const busy = status === "copying" || status === "opening";
  const fields = [
    ["target", gt`Target`],
    ["handoff", gt`Handoff`],
    ["stop", gt`Stop`],
    ["ceiling", gt`Ceiling`],
    ["window", gt`Context window`],
  ] as const;
  const budget = { ...promptConfig.budget };
  for (const [key] of fields) {
    if (overrides[key]) budget[key] = Number(overrides[key]);
  }
  const valid = isBudget(budget);
  const [applied, setApplied] = useState(true);
  const prompt =
    applied && valid
      ? generatePlanningPrompt({
          ...promptConfig,
          budget,
          goal: goal ?? promptConfig.goal ?? "",
          repoContext: repoContext ?? promptConfig.repoContext ?? "",
        })
      : "";

  async function copy() {
    if (!prompt) return;
    setStatus("copying");
    try {
      await navigator.clipboard.writeText(prompt);
      setStatus("copied");
    } catch {
      setStatus("copyError");
    }
  }

  async function openDraft() {
    if (!prompt) return;
    setStatus("opening");
    try {
      await onOpenPlanningDraft(prompt);
      setStatus(null);
    } catch {
      setStatus("draftError");
    }
  }

  return (
    <div className="mt-3 space-y-3 text-sm">
      <fieldset
        disabled={busy}
        className="min-w-0 space-y-2"
        onChange={() => {
          setApplied(false);
          setStatus(null);
        }}
      >
        <label className="block space-y-1">
          <T>Goal (optional)</T>
          <Input
            value={goal ?? promptConfig.goal ?? ""}
            onChange={(event) => setGoal(event.currentTarget.value)}
          />
        </label>
        <label className="block space-y-1">
          <T>Repository context (optional)</T>
          <Textarea
            rows={2}
            value={repoContext ?? promptConfig.repoContext ?? ""}
            onChange={(event) => setRepoContext(event.currentTarget.value)}
          />
        </label>
        <fieldset>
          <legend className="mb-1 font-medium">
            <T>Token budget overrides</T>
          </legend>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] gap-2">
            {fields.map(([key, label]) => (
              <label key={key} className="space-y-1 text-xs text-muted-foreground">
                {label}
                <Input
                  type="number"
                  size="sm"
                  min={1}
                  step={1}
                  placeholder={String(promptConfig.budget[key])}
                  value={overrides[key] ?? ""}
                  onChange={(event) =>
                    setOverrides({ ...overrides, [key]: event.currentTarget.value })
                  }
                />
              </label>
            ))}
          </div>
        </fieldset>
        {!valid && (
          <Alert size="compact" variant="error">
            <AlertDescription>
              <T>
                Use positive whole numbers: target &lt; handoff &lt; stop &lt; ceiling ≤ context
                window.
              </T>
            </AlertDescription>
          </Alert>
        )}
      </fieldset>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">
          <T>Planning prompt</T>
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={!valid || applied}
          onClick={() => setApplied(true)}
        >
          <T>Regenerate</T>
        </Button>
      </div>
      <Textarea
        readOnly
        rows={6}
        aria-label={gt`Planning prompt`}
        placeholder={gt`Regenerate to apply your changes.`}
        value={prompt}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={!prompt || busy} onClick={copy}>
          <T>Copy planning prompt</T>
        </Button>
        <Button size="sm" disabled={!prompt || busy} onClick={openDraft}>
          <T>Open planning draft</T>
        </Button>
        {status === "copied" && (
          <span role="status">
            <T>Copied</T>
          </span>
        )}
      </div>
      {(status === "copyError" || status === "draftError") && (
        <Alert size="compact" variant="error">
          <AlertDescription>
            {status === "copyError"
              ? gt`Could not copy. Select the prompt and copy it manually.`
              : gt`Could not open a planning draft.`}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
