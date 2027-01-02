import type { ExecutionPlanGraph, ParseDiagnostic, PlanThreadId } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ArrowDownIcon, ArrowRightIcon, MinusIcon, PlusIcon } from "lucide-react";
import { useId, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { ThreadCard } from "./ThreadCard";
import type { GraphViewModel, LayoutLink, Orientation, PlanPreview } from "./types";

export interface PlanCanvasProps {
  graph: ExecutionPlanGraph;
  viewModel: GraphViewModel | PlanPreview;
  orientation: Orientation;
  selectedId: PlanThreadId | null;
  onSelect: (id: PlanThreadId | null) => void;
  onOrientationChange: (orientation: Orientation) => void;
}

const narrowQuery = "(max-width: 640px)";
function subscribeWidth(notify: () => void) {
  const query = window.matchMedia(narrowQuery);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

function groupBy<T, K extends keyof T>(items: readonly T[], key: K) {
  const groups = new Map<T[K], T[]>();
  for (const item of items) {
    const group = groups.get(item[key]);
    if (group) group.push(item);
    else groups.set(item[key], [item]);
  }
  return groups;
}

function indexDiagnostics(diagnostics: readonly ParseDiagnostic[]) {
  const index = new Map<PlanThreadId, ParseDiagnostic[]>();
  for (const diagnostic of diagnostics) {
    const ids = new Set(diagnostic.relatedIds);
    if (diagnostic.threadId) ids.add(diagnostic.threadId);
    for (const id of ids) {
      const entries = index.get(id);
      if (entries) entries.push(diagnostic);
      else index.set(id, [diagnostic]);
    }
  }
  return index;
}

function reachable(
  root: PlanThreadId | null,
  links: Map<PlanThreadId, LayoutLink[]>,
  next: "from" | "to",
) {
  const seen = new Set<PlanThreadId>();
  if (root !== null) seen.add(root);
  for (const id of seen) {
    for (const link of links.get(id) ?? []) seen.add(link[next]);
  }
  return seen;
}

interface Highlights {
  card(id: PlanThreadId): "idle" | "active" | "upstream" | "downstream" | "dimmed";
  edge(link: LayoutLink): "idle" | "direct" | "transitive" | "dimmed";
}

function highlights(
  active: PlanThreadId | null,
  incoming: Map<PlanThreadId, LayoutLink[]>,
  outgoing: Map<PlanThreadId, LayoutLink[]>,
): Highlights {
  const upstream = reachable(active, incoming, "from");
  const downstream = reachable(active, outgoing, "to");
  return {
    card(id) {
      if (!active) return "idle";
      if (id === active) return "active";
      if (upstream.has(id)) return "upstream";
      if (downstream.has(id)) return "downstream";
      return "dimmed";
    },
    edge({ from, to }: LayoutLink) {
      if (!active) return "idle";
      if (from === active || to === active) return "direct";
      return upstream.has(to) || downstream.has(from) ? "transitive" : "dimmed";
    },
  };
}

function Edges({ viewModel, highlight }: { viewModel: GraphViewModel; highlight: Highlights }) {
  const id = useId();
  return (
    <svg
      aria-hidden
      className="pointer-events-none absolute inset-0 size-full overflow-visible"
      fill="none"
    >
      <defs>
        <marker
          id={`${id}-arrow`}
          markerWidth="8"
          markerHeight="8"
          refX="8"
          refY="4"
          orient="auto"
          markerUnits="userSpaceOnUse"
        >
          <path d="M0 0 8 4 0 8Z" fill="context-stroke" />
        </marker>
        <marker
          id={`${id}-cross`}
          markerWidth="10"
          markerHeight="10"
          refX="10"
          refY="5"
          orient="auto"
          markerUnits="userSpaceOnUse"
        >
          <path d="M0 0 10 5 0 10 3 5Z" fill="context-stroke" />
        </marker>
      </defs>
      {viewModel.links.map((link) => {
        const state = highlight.edge(link);
        return (
          <path
            key={`${link.from}-${link.to}`}
            data-highlight={state}
            d={link.path}
            markerEnd={`url(#${id}-${link.crossesWaves ? "cross" : "arrow"})`}
            stroke="currentColor"
            strokeWidth={state === "direct" ? 3 : 1.5}
            strokeDasharray={link.crossesWaves ? "6 4" : undefined}
            className={`motion-safe:transition-opacity ${state === "dimmed" ? "opacity-20" : ""} ${state === "idle" || state === "dimmed" ? "text-muted-foreground" : "text-info-foreground"}`}
          />
        );
      })}
    </svg>
  );
}

// Moving a card between lanes remounts its button. Never take focus from the source editor.
function restoreCardFocus(item: HTMLLIElement | null) {
  if (document.activeElement === document.body) item?.querySelector("button")?.focus();
}

export function PlanCanvas({
  graph,
  viewModel: model,
  orientation,
  selectedId,
  onSelect,
  onOrientationChange,
}: PlanCanvasProps) {
  const gt = useGT();
  const viewport = useRef<HTMLDivElement>(null);
  const narrow = useSyncExternalStore(subscribeWidth, () => window.matchMedia(narrowQuery).matches);
  const [zoom, setZoom] = useState(1);
  const [hovered, setHovered] = useState<PlanThreadId | null>(null);
  const [focused, setFocused] = useState<PlanThreadId | null>(null);
  const [focusDismissed, setFocusDismissed] = useState(false);
  const threads = new Map(graph.document.threads.map((thread) => [thread.id, thread]));
  const roles = new Map(graph.document.roles.map(({ role, pin }) => [role, pin]));
  const viewModel = "layout" in model ? model.layout : model;
  const assignments = "assignments" in model ? model.assignments : undefined;
  const diagnostics = indexDiagnostics("diagnostics" in model ? model.diagnostics : []);
  const lanes = groupBy(viewModel.cards, "wave");
  if (hovered !== null && !threads.has(hovered)) setHovered(null);
  if (focused !== null && !threads.has(focused)) setFocused(null);
  const active = hovered ?? (focusDismissed ? null : focused) ?? selectedId;
  const highlight = highlights(
    active && threads.has(active) ? active : null,
    groupBy(viewModel.links, "to"),
    groupBy(viewModel.links, "from"),
  );
  const { bounds } = viewModel;

  function resetZoom(fit: boolean) {
    const element = viewport.current;
    if (!element) return;
    element.scrollTo(0, 0);
    setZoom(
      fit
        ? Math.min(1, element.clientWidth / bounds.width, element.clientHeight / bounds.height)
        : 1,
    );
  }

  return (
    <section
      aria-label={gt`Execution plan`}
      className="flex h-full min-h-0 min-w-0 flex-col gap-2"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !active) return;
        event.stopPropagation();
        viewport.current
          ?.querySelector<HTMLButtonElement>(`[data-thread-id="${selectedId ?? active}"]`)
          ?.focus();
        setHovered(null);
        setFocusDismissed(true);
        onSelect(null);
      }}
    >
      {!narrow && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToggleGroup
            aria-label={gt`Wave direction`}
            value={[orientation]}
            onValueChange={([next]) => {
              if (next === "LR" || next === "TB") onOrientationChange(next);
            }}
          >
            <Toggle value="LR" aria-label={gt`Left to right`}>
              <ArrowRightIcon aria-hidden />
            </Toggle>
            <Toggle value="TB" aria-label={gt`Top to bottom`}>
              <ArrowDownIcon aria-hidden />
            </Toggle>
          </ToggleGroup>
          <div className="flex items-center gap-1">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Zoom out`}
              disabled={zoom <= 0.1}
              onClick={() => setZoom(Math.max(0.1, zoom / 1.25))}
            >
              <MinusIcon />
            </Button>
            <output className="min-w-12 text-center text-xs tabular-nums">
              <T>
                <Var>{Math.round(zoom * 100)}</Var>%
              </T>
            </output>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Zoom in`}
              disabled={zoom >= 3}
              onClick={() => setZoom(Math.min(3, zoom * 1.25))}
            >
              <PlusIcon />
            </Button>
            <Button size="compact" variant="outline" onClick={() => resetZoom(true)}>
              <T>Fit</T>
            </Button>
            <Button size="compact" variant="ghost" onClick={() => resetZoom(false)}>
              <T>Reset</T>
            </Button>
          </div>
        </div>
      )}
      <div ref={viewport} className="min-h-0 flex-auto overflow-auto overscroll-contain">
        <div
          className="relative isolate grid gap-3"
          style={narrow ? undefined : { ...bounds, zoom }}
        >
          {viewModel.lanes.map((lane) => {
            const cards = lanes.get(lane.wave);
            if (!cards?.length && lane.wave === null) return null;
            return (
              <section
                key={lane.wave ?? "blocked"}
                className={
                  narrow
                    ? "grid gap-1.5"
                    : "absolute rounded-xl bg-muted/30 ring-1 ring-border/60 ring-inset"
                }
                style={
                  narrow
                    ? undefined
                    : { left: lane.x, top: lane.y, width: lane.width, height: lane.height }
                }
              >
                <h3
                  className={`px-2 py-1 text-xs font-semibold ${lane.wave === null ? "text-warning-foreground" : "text-muted-foreground"}`}
                >
                  {lane.wave === null ? (
                    <T>Blocked</T>
                  ) : (
                    <T>
                      Wave <Var>{lane.wave}</Var>
                    </T>
                  )}
                </h3>
                <ol className="grid gap-2">
                  {cards?.map((card) => {
                    const thread = threads.get(card.id);
                    if (!thread) return null;
                    return (
                      <li
                        key={card.id}
                        ref={focused === card.id ? restoreCardFocus : undefined}
                        className={narrow ? undefined : "absolute z-10"}
                        style={
                          narrow
                            ? undefined
                            : {
                                left: card.x - lane.x,
                                top: card.y - lane.y,
                                width: card.width,
                                height: card.height,
                              }
                        }
                        onFocus={() => {
                          setHovered(null);
                          setFocused(card.id);
                          setFocusDismissed(false);
                        }}
                        onBlur={() => setFocused(null)}
                      >
                        <ThreadCard
                          thread={thread}
                          route={
                            assignments?.[card.id] ?? {
                              run: roles.get(thread.runRole) ?? null,
                              review: roles.get(thread.reviewRole) ?? null,
                            }
                          }
                          diagnostics={diagnostics.get(card.id) ?? []}
                          highlightState={highlight.card(card.id)}
                          selected={selectedId === card.id}
                          onSelect={onSelect}
                          onHover={setHovered}
                        />
                      </li>
                    );
                  })}
                </ol>
              </section>
            );
          })}
          {!narrow && <Edges viewModel={viewModel} highlight={highlight} />}
        </div>
      </div>
    </section>
  );
}
