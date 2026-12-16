import type { PreviewStreamViewport } from "@t3tools/client-runtime/preview/server-browser-stream";
import type {
  PreviewAnnotationElementTarget,
  PreviewAnnotationPoint,
  PreviewAnnotationRect,
  PreviewAnnotationRegionTarget,
  PreviewAnnotationStrokeTarget,
  PreviewAnnotationSubmission,
  PreviewAnnotationSubmissionResult,
  PreviewStreamToolResult,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS,
  COMPOSER_CONTEXT_PREVIEW_MAX_ELEMENTS,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ArrowDown, ArrowUp, MousePointer2, Pencil, RefreshCw, Undo2, X } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { readPreviewAnnotationTheme } from "~/browser/annotationTheme";
import type { ServerBrowserHandle } from "~/browser/ServerBrowserSurface";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn, randomUUID } from "~/lib/utils";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { useThreadShell } from "~/state/entities";

type Mark =
  | PreviewAnnotationElementTarget
  | PreviewAnnotationRegionTarget
  | PreviewAnnotationStrokeTarget;
type Diagnostics = Extract<PreviewStreamToolResult, { type: "diagnostics" }>;

function bounds(points: ReadonlyArray<PreviewAnnotationPoint>): PreviewAnnotationRect {
  let x = Infinity,
    y = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const point of points) {
    x = Math.min(x, point.x);
    y = Math.min(y, point.y);
    right = Math.max(right, point.x);
    bottom = Math.max(bottom, point.y);
  }
  return { x, y, width: right - x, height: bottom - y };
}

function captureSelection(
  canvas: HTMLCanvasElement,
  viewport: PreviewStreamViewport,
  marks: ReadonlyArray<Mark>,
  color: string,
) {
  const box = bounds(
    marks.flatMap((mark) => {
      const rect = "rect" in mark ? mark.rect : mark.bounds;
      return [rect, { x: rect.x + rect.width, y: rect.y + rect.height }];
    }),
  );
  const x = Math.max(0, Math.floor(box.x) - 24);
  const y = Math.max(0, Math.floor(box.y) - 24);
  const width = Math.min(viewport.width, Math.ceil(box.x + box.width) + 24) - x;
  const height = Math.min(viewport.height, Math.ceil(box.y + box.height) + 24) - y;
  if (width <= 0 || height <= 0) return null;
  const crop = document.createElement("canvas");
  const scale = Math.min(canvas.width / viewport.width, 1600 / Math.max(width, height));
  crop.width = Math.ceil(width * scale);
  crop.height = Math.ceil(height * scale);
  const ctx = crop.getContext("2d");
  if (!ctx) return null;
  ctx.scale(scale, scale);
  ctx.translate(-x, -y);
  ctx.drawImage(canvas, 0, 0, viewport.width, viewport.height);
  ctx.lineJoin = ctx.lineCap = "round";
  ctx.strokeStyle = color;
  for (const mark of marks) {
    if ("rect" in mark) {
      ctx.lineWidth = 2;
      ctx.strokeRect(mark.rect.x, mark.rect.y, mark.rect.width, mark.rect.height);
    } else {
      ctx.lineWidth = mark.width;
      ctx.beginPath();
      for (const point of mark.points) ctx.lineTo(point.x, point.y);
      ctx.stroke();
    }
  }
  return {
    dataUrl: crop.toDataURL("image/png"),
    width: crop.width,
    height: crop.height,
    cropRect: { x, y, width, height },
  };
}

export function StreamPreviewOverlay({
  surface,
  viewport,
  threadRef,
  pageUrl,
  pageTitle,
  canSend,
  inspect,
  onSubmit,
  onClose,
}: {
  surface: RefObject<ServerBrowserHandle | null>;
  viewport: PreviewStreamViewport;
  threadRef: ScopedThreadRef;
  pageUrl: string;
  pageTitle: string | null;
  canSend: boolean;
  inspect: boolean;
  onSubmit: (result: PreviewAnnotationSubmissionResult) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const [color] = useState(() => readPreviewAnnotationTheme().primary);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [drawing, setDrawing] = useState(false);
  const [atTop, setAtTop] = useState(false);
  const [draft, setDraft] = useState<Mark | null>(null);
  const drag = useRef<{ id: number; points: PreviewAnnotationPoint[] } | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [diagnostics, setDiagnostics] = useState<Diagnostics | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [comment, setComment] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const thread = useThreadShell(threadRef);
  const speech = useTextFieldSpeech({
    environmentId: threadRef.environmentId,
    projectId: thread?.projectId,
    ownerKey: JSON.stringify(["stream-annotation", threadRef, pageUrl]),
    text: comment,
    textareaRef,
    onTextChange: (text) => setComment(text.slice(0, COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS)),
    disabled: inspect,
  });

  const refresh = useStableCallback(async () => {
    setRefreshing(true);
    setFailed(false);
    const result = await surface.current?.tool({ type: "diagnostics" });
    if (result?.type === "diagnostics") setDiagnostics(result);
    else setFailed(true);
    setRefreshing(false);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the current tab's diagnostic snapshot when its inspector opens
  useEffect(() => {
    if (inspect) void refresh();
  }, [inspect, refresh]);

  const focusLayer = useStableCallback((node: SVGSVGElement | null) => {
    node?.focus({ preventScroll: true });
  });

  const point = (event: PointerEvent, clamp: boolean) => {
    const hit = surface.current?.pagePoint(event.clientX, event.clientY, clamp);
    return hit && { x: hit.x, y: hit.y };
  };
  const move = (event: PointerEvent<SVGSVGElement>, finish: boolean) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    const end = point(event, true);
    if (!end) return;
    const start = current.points[0]!;
    if (finish) {
      drag.current = null;
      setDraft(null);
    }
    if (inspect || (!drawing && Math.hypot(end.x - start.x, end.y - start.y) < 4)) {
      if (!finish) return;
      if (
        !inspect &&
        marks.filter((mark) => "element" in mark).length >= COMPOSER_CONTEXT_PREVIEW_MAX_ELEMENTS
      ) {
        setFailed(true);
        return;
      }
      setPending(true);
      void surface.current?.tool({ type: "inspect", ...start }).then((result) => {
        setPending(false);
        const target = result?.type === "inspect" ? result.target : null;
        if (
          target &&
          target.element.pageUrl ===
            (pageUrl.startsWith("data:") ? "data:" : pageUrl.slice(0, 2048))
        ) {
          setMarks((previous) => (inspect ? [target] : [...previous, target]));
        } else setFailed(true);
      });
      return;
    }
    if (drawing && current.points.length < 4096) current.points.push(end);
    const id = finish ? randomUUID() : "draft";
    const mark: Mark = drawing
      ? { id, color, width: 3, points: current.points, bounds: bounds(current.points) }
      : { id, rect: bounds([start, end]) };
    if (finish) setMarks((previous) => [...previous, mark]);
    else setDraft(mark);
  };
  const canSubmit = marks.length > 0 && !pending && !speech.blocksSubmission;
  const submit = (submission: PreviewAnnotationSubmission) => {
    if (!canSubmit) return;
    const canvas = surface.current?.canvas();
    let screenshot = null;
    try {
      if (canvas) screenshot = captureSelection(canvas, viewport, marks, color);
    } catch {
      // A refused canvas read must not discard the user's text and targets.
    }
    onSubmit({
      submission,
      screenshotFailed: !screenshot,
      annotation: {
        id: randomUUID(),
        pageUrl,
        pageTitle,
        comment: comment.trim(),
        createdAt: new Date().toISOString(),
        screenshot,
        elements: marks.filter((mark) => "element" in mark),
        regions: marks.filter(
          (mark): mark is PreviewAnnotationRegionTarget => "rect" in mark && !("element" in mark),
        ),
        strokes: marks.filter((mark) => "points" in mark),
        styleChanges: [],
      },
    });
  };
  const latest = marks.at(-1);
  const element = latest && "element" in latest ? latest.element : null;
  return (
    <div
      className="absolute inset-0 z-30"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing && !speech.blocksSubmission) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <svg
        ref={focusLayer}
        role="application"
        aria-label={inspect ? gt`Inspect` : gt`Annotate preview`}
        tabIndex={0}
        viewBox={`0 0 ${viewport.width} ${viewport.height}`}
        className="block size-full cursor-crosshair touch-none outline-none"
        onPointerDown={(event) => {
          if (drag.current || pending || event.button !== 0 || !event.isPrimary) return;
          const start = point(event, false);
          if (!start) return;
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          setFailed(false);
          drag.current = { id: event.pointerId, points: [start] };
        }}
        onPointerMove={(event) => move(event, false)}
        onPointerUp={(event) => move(event, true)}
        onPointerCancel={() => {
          drag.current = null;
          setDraft(null);
        }}
      >
        {(draft ? [...marks, draft] : marks).map((mark) =>
          "rect" in mark ? (
            <rect
              key={mark.id}
              {...mark.rect}
              stroke={color}
              fill={color}
              fillOpacity={0.1}
              strokeWidth={2}
            />
          ) : (
            <polyline
              key={mark.id}
              points={mark.points.map(({ x, y }) => `${x},${y}`).join(" ")}
              fill="none"
              stroke={mark.color}
              strokeWidth={mark.width}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ),
        )}
      </svg>
      <div
        className={cn(
          "absolute inset-x-2 mx-auto max-h-[55%] max-w-md overflow-auto rounded-xl border bg-popover p-2 text-xs text-popover-foreground shadow-lg",
          atTop ? "top-2" : "bottom-2",
        )}
      >
        <div className="flex items-center gap-1">
          {inspect ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => void refresh()}
              disabled={refreshing}
            >
              <RefreshCw />
              {gt`Refresh`}
            </Button>
          ) : (
            <>
              <Button
                size="xs"
                variant={drawing ? "ghost" : "secondary"}
                aria-pressed={!drawing}
                onClick={() => setDrawing(false)}
              >
                <MousePointer2 />
                {gt`Select`}
              </Button>
              <Button
                size="icon-xs"
                variant={drawing ? "secondary" : "ghost"}
                aria-pressed={drawing}
                aria-label={gt`Drawing tool`}
                onClick={() => setDrawing(!drawing)}
              >
                <Pencil />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Undo`}
                disabled={!marks.length || pending}
                onClick={() => setMarks(marks.slice(0, -1))}
              >
                <Undo2 />
              </Button>
            </>
          )}
          <span className="min-w-0 flex-1 truncate font-mono">
            {pending ? gt`Loading` : element?.selector}
          </span>
          <Button size="icon-xs" variant="ghost" onClick={() => setAtTop(!atTop)}>
            {atTop ? <ArrowDown /> : <ArrowUp />}
            <span className="sr-only">{atTop ? <T>Move down</T> : <T>Move up</T>}</span>
          </Button>
          <Button size="icon-xs" variant="ghost" aria-label={gt`Close`} onClick={onClose}>
            <X />
          </Button>
        </div>
        {failed ? <p role="alert" className="text-destructive">{gt`An error occurred.`}</p> : null}
        {inspect ? (
          <div className="mt-2 max-h-44 overflow-auto font-mono break-all select-text">
            {element ? (
              <pre className="whitespace-pre-wrap">
                {element.htmlPreview}
                {"\n"}
                {element.styles}
              </pre>
            ) : null}
            {diagnostics ? (
              <>
                <details open>
                  <summary>
                    {gt`Output`} ({diagnostics.consoleEntries.length})
                  </summary>
                  <pre className="whitespace-pre-wrap">
                    {diagnostics.consoleEntries
                      .map((entry) => entry.level + ": " + entry.text)
                      .join("\n")}
                  </pre>
                </details>
                <details open>
                  <summary>
                    {gt`Network`} ({diagnostics.networkEntries.length})
                  </summary>
                  <pre className="whitespace-pre-wrap">
                    {diagnostics.networkEntries
                      .map((entry) => [entry.status ?? "–", entry.method, entry.url].join(" "))
                      .join("\n")}
                  </pre>
                </details>
              </>
            ) : null}
          </div>
        ) : marks.length ? (
          <div className="mt-2 flex flex-wrap items-center justify-end gap-1">
            <Textarea
              ref={textareaRef}
              maxLength={COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS}
              rows={2}
              aria-label={gt`Add a comment`}
              placeholder={gt`Add an optional comment...`}
              value={comment}
              readOnly={speech.freezesEditor}
              onChange={(event) => setComment(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.stopPropagation();
                  submit(canSend && (event.ctrlKey || event.metaKey) ? "send" : "attach");
                }
              }}
            />
            <TextFieldSpeechControls speech={speech} />
            <Button
              size="xs"
              variant="outline"
              disabled={!canSubmit}
              onClick={() => submit("attach")}
            >{gt`Add to chat`}</Button>
            {canSend ? (
              <Button size="xs" disabled={!canSubmit} onClick={() => submit("send")}>
                <T>Send</T>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
