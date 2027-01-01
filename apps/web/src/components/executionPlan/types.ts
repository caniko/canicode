import type {
  EnvironmentId,
  ExecutionPlanGraph,
  ModelRoleAssignment,
  ModelRoleId,
  ParseDiagnostic,
  Pin,
  PlanThreadId,
  ProjectId,
  RoutingContext,
  ThreadNode,
} from "@t3tools/contracts";

export type Orientation = "LR" | "TB";

interface LayoutRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutLane extends LayoutRect {
  /** Zero-based ASAP wave, or null for unscheduled threads. */
  wave: number | null;
}

export interface LayoutCard extends LayoutLane {
  id: PlanThreadId;
}

type DependencyEdge = ExecutionPlanGraph["analysis"]["edges"][number];

export interface LayoutLink extends DependencyEdge {
  path: string;
  /** The route passes through at least one intervening wave, even if its target is blocked. */
  crossesWaves: boolean;
}

export interface GraphViewModel {
  bounds: { width: number; height: number };
  lanes: readonly LayoutLane[];
  cards: readonly LayoutCard[];
  links: readonly LayoutLink[];
}

export type ThreadPatch = Partial<Omit<ThreadNode, "id" | "runModel" | "reviewModel">> & {
  runModel?: Pin | null;
  reviewModel?: Pin | null;
};

export type PlanEdit =
  | { type: "replace-source"; source: string }
  | { type: "thread"; id: PlanThreadId; patch: ThreadPatch; baseRevision: number }
  | { type: "map-role"; role: ModelRoleId; pin: Pin | null }
  | { type: "refresh-summary" };

export interface ThreadAssignments {
  run: ModelRoleAssignment | null;
  review: ModelRoleAssignment | null;
}

export interface PlanPreview {
  graph: ExecutionPlanGraph | null;
  layout: GraphViewModel;
  diagnostics: readonly ParseDiagnostic[];
  assignments: Readonly<Partial<Record<PlanThreadId, ThreadAssignments>>>;
  ready: boolean;
}

interface PlanJob {
  requestId: number;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  draftRevision: number;
  catalogGeneration: number;
}

export interface PlanWorkerRequest extends PlanJob {
  source: string;
  orientation: Orientation;
  routingContext: RoutingContext;
}

export interface PlanWorkerResponse extends PlanJob {
  viewModel: PlanPreview | null;
}
