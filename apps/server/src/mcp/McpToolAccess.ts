import {
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2LinkOrigin,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- visibility only; registration still goes through McpHttpServer.
import { McpSchema, McpServer } from "effect/ai";
import type { Tool, Toolkit } from "effect/ai";

import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as Paperclip from "../orchestration-v2/PaperclipDispatchPolicy.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ToolFailures from "./ToolFailures.ts";
import {
  assertFullAccessNamingLink,
  assertNotLinked,
  assertSameLink,
  callerLinkOrigin,
} from "./linkOrigin.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "./delegatedTaskModes.ts";
import {
  assertBroadestAccess,
  assertFullAccess,
  assertLiveCaller,
  assertTargetWithinLimits,
  type Caller,
  loadCaller,
  readCaller,
  unavailable,
} from "./threadAccess.ts";

export const isOperatorRequestTool = (name: string): boolean =>
  name === "t3_operator_request" || name.startsWith("t3_operator_request_");

export function allowsTool(scope: McpInvocationContext.McpInvocationScope, name: string): boolean {
  if (name === "delegate_task" && scope.thread?.subagent && !scope.thread.coordinator) return false;
  switch (scope.toolPolicy) {
    case "scoped-coordinator":
      return (
        scope.thread?.coordinator === true &&
        ["orchestrator_capabilities", "delegate_task", "task_status", "task_cancel"].includes(name)
      );
    case "operator-request-create":
      return name === "t3_operator_request";
    case "wrapped":
      return !isOperatorRequestTool(name);
    default:
      return true;
  }
}

/** Private constructors only enforce types; the token also blocks runtime construction. */
const builtHere: unique symbol = Symbol("t3/mcp/McpToolAccess/builtHere");

const refuseOutsideConstruction = (token: symbol) => {
  if (token !== builtHere) {
    throw new TypeError("Only McpToolAccess builds MCP tool declarations and handler layers.");
  }
};

let declare: <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  remote: RemoteCheck<P> | undefined,
  forwarded?: Forwarded<P, A, E, R>,
) => Declaration<(params: P) => Effect.Effect<A, E, R>>;

/**
 * What a call bound for a linked environment checks here before it goes: the
 * caller, not the thread or project it names, which live there and are
 * checked there. `undefined` for tools that act as the calling thread itself.
 */
type RemoteCheck<P> = (
  params: P,
) => Effect.Effect<unknown, OrchestratorMcpFailure, Effect.Services<typeof writingCaller>>;
let remoteCheckOf: <Handler>(declaration: Declaration<Handler>) => RemoteCheck<never> | undefined;

/** Wraps a call bound for a linked environment so this environment can admit and record it. */
type Forwarded<P, A, E, R> = (
  params: P,
  environmentId: EnvironmentId,
  forward: Effect.Effect<A, OrchestratorMcpFailure>,
) => Effect.Effect<A, E, R>;
let forwardedOf: <Handler>(
  declaration: Declaration<Handler>,
) => Forwarded<never, unknown, unknown, unknown> | undefined;

type CheckedHandlerOf<D> = D extends Declaration<infer Handler> ? Handler : never;

interface CheckedHandler extends Struct.Lambda {
  <Handler>(declaration: Declaration<Handler>): Handler;
  readonly "~lambda.out": CheckedHandlerOf<this["~lambda.in"]>;
}
let checkedHandler: CheckedHandler;

let handlersLayer: <Tools extends Record<string, Tool.Any>, EX, RX>(
  layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
) => HandlersLayer<Tools, EX, RX>;

/** t3code/no-raw-mcp-registration confines Effect's unchecked registration API to McpHttpServer. */
export class Declaration<out Handler> {
  readonly #handle: Handler;
  readonly #remote: RemoteCheck<never> | undefined;
  readonly #forwarded: Forwarded<never, unknown, unknown, unknown> | undefined;
  private constructor(
    token: typeof builtHere,
    handle: Handler,
    remote: RemoteCheck<never> | undefined,
    forwarded: Forwarded<never, unknown, unknown, unknown> | undefined,
  ) {
    refuseOutsideConstruction(token);
    this.#handle = handle;
    this.#remote = remote;
    this.#forwarded = forwarded;
  }
  static {
    declare = (handle, remote, forwarded) =>
      new Declaration(
        builtHere,
        handle,
        remote,
        forwarded as Forwarded<never, unknown, unknown, unknown> | undefined,
      );
    checkedHandler = Struct.lambda<CheckedHandler>((declaration) => declaration.#handle);
    remoteCheckOf = (declaration) => declaration.#remote;
    forwardedOf = (declaration) => declaration.#forwarded;
  }
}

const refuseReadOnlyClient = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.client?.access === "read-only"
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "This tool changes the environment, and this MCP client was approved for read-only access.",
          }),
        )
      : Effect.void,
  ),
);

const writingCaller = refuseReadOnlyClient.pipe(
  Effect.andThen(loadCaller()),
  Effect.tap(assertLiveCaller),
);

const orchestratingCaller = refuseReadOnlyClient.pipe(
  Effect.andThen(readCaller()),
  Effect.tap(assertLiveCaller),
);

const paperclipForeignWrite = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "Paperclip threads cannot change work outside their dispatch policy.",
});

const refusePaperclipWrite = ({ caller }: Caller) =>
  caller?.paperclipPolicy === undefined ? Effect.void : Effect.fail(paperclipForeignWrite);

const requireThreadCaller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This tool")),
);

export const reads = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) => handle(params),
    () => Effect.void,
  );

// Each of these reads holds one of the server's four SQLite readers for seconds on a large
// database. A burst of agents reading history took every reader, and UI reads waited behind them.
const historyReads = Semaphore.makeUnsafe(2);

/** A read over many threads or a whole timeline. Only two run at once; the rest wait their turn. */
export const readsHistory = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  reads((params: P) => historyReads.withPermits(1)(handle(params)));

export const createsOperatorRequest = <P, A, E, R>(
  handle: (params: P, caller: Caller) => Effect.Effect<A, E, R>,
) =>
  declare(
    (params: P) =>
      McpInvocationContext.McpInvocationContext.pipe(
        Effect.flatMap((scope) =>
          scope.toolPolicy === "operator-request-create" ? writingCaller : orchestratingCaller,
        ),
        Effect.flatMap((caller) => handle(params, caller)),
      ),
    () => orchestratingCaller,
  );

export const decidesOperatorRequest = <P, A, E, R>(
  action: "resolve" | "cancel",
  handle: (params: P, caller: Caller) => Effect.Effect<A, E, R>,
) =>
  createsOperatorRequest<P, A, E | OrchestratorMcpFailure, R>((params, caller) => {
    const { thread, client } = caller.scope;
    if (thread !== undefined) {
      if (
        action === "cancel" &&
        thread.operatorRequestRunId !== undefined &&
        thread.operatorRequestRunId === caller.caller?.activeRunId
      ) {
        return withDispatchModeLimit(caller, handle(params, caller));
      }
    } else if (client !== undefined && !client.linked) {
      return withDispatchModeLimit(caller, handle(params, caller));
    }
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "Only a writable operator can decide requests. Active agents can withdraw their own.",
      }),
    );
  });

const withDispatchModeLimit = Effect.fn("mcp.withDispatchModeLimit")(function* <A, E, R>(
  caller: Caller,
  effect: Effect.Effect<A, E, R>,
) {
  const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
  return yield* effect.pipe(
    Effect.provideService(DispatchModeLimit, { ...caller.limits, refused }),
    Effect.catch((error) =>
      Effect.flatMap(Ref.get(refused), (refusal) =>
        Effect.fail<E | OrchestratorMcpFailure>(
          refusal === undefined ? error : escalationDenied(refusal),
        ),
      ),
    ),
  );
});

export const readsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare((params: P) => requireThreadCaller.pipe(Effect.flatMap(() => handle(params))), undefined);

export const actsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) =>
      requireThreadCaller.pipe(
        Effect.andThen(writingCaller),
        Effect.flatMap(() => handle(params)),
      ),
    undefined,
  );

/**
 * Changes something that belongs to no thread, such as a pending upload or a
 * scheduled task. Work a linked environment started may not: none of it
 * carries the link's origin, so none of it is that link's.
 */
export const writes = <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: {
    /** Whether a linked caller may make it, as for uploads its own sends need. */
    readonly linkedCallers?: "allowed";
  },
) =>
  declare(
    (params: P) =>
      orchestratingCaller.pipe(
        Effect.tap((caller) =>
          options?.linkedCallers === "allowed"
            ? Effect.void
            : assertNotLinked(caller, "change this environment's scheduled tasks"),
        ),
        Effect.flatMap(() => handle(params)),
      ),
    () => orchestratingCaller,
  );

/**
 * Drives work that runs for this environment's owner in modes its definition picks, such as a
 * workflow run. `what` names it in a refusal, after "can" or "cannot".
 */
export const writesOwnerWork = <P, A, E, R>(
  what: string,
  handle: (params: P) => Effect.Effect<A, E, R>,
) => {
  const check = orchestratingCaller.pipe(
    Effect.tap(refusePaperclipWrite),
    Effect.tap((caller) => assertNotLinked(caller, what)),
    Effect.tap((caller) => assertBroadestAccess(caller, what)),
  );
  return declare(
    (params: P) => check.pipe(Effect.flatMap(() => handle(params))),
    () => check,
  );
};

/** Requires handler capability checks, not thread control; linked work is refused the same way. */
export const writesWithCapability = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) => {
  return declare(
    (params: P) =>
      writingCaller.pipe(
        Effect.tap((caller) => assertNotLinked(caller, "start work here that is not its link's")),
        Effect.flatMap(() => handle(params)),
      ),
    () => writingCaller,
  );
};

export const writesThreads = <P, A, E, R>(
  threads: (params: P) => ReadonlyArray<ThreadId | undefined>,
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: { readonly allowPaperclipChild?: boolean },
) =>
  declare(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* writingCaller;
        for (const threadId of threads(params)) {
          if (threadId === undefined || threadId === caller.scope.thread?.threadId) continue;
          if (caller.caller?.paperclipPolicy !== undefined && !options?.allowPaperclipChild) {
            return yield* paperclipForeignWrite;
          }
          const target = yield* caller.threads
            .getThreadShell(threadId)
            .pipe(Effect.mapError(unavailable));
          if (
            caller.caller?.paperclipPolicy !== undefined &&
            (target?.paperclipPolicy?.rootThreadId !== caller.caller.paperclipPolicy.rootThreadId ||
              target.lineage.parentThreadId !== caller.caller.id)
          ) {
            return yield* paperclipForeignWrite;
          }
          if (target !== null && target.deletedAt === null) {
            yield* assertTargetWithinLimits(caller.limits, target);
            yield* assertSameLink(caller, target);
          }
        }
        // Modes can rise after this check; the orchestrator rechecks under lock and records refusal before handlers wrap errors.
        return yield* withDispatchModeLimit(caller, handle(params));
      }),
    () => writingCaller.pipe(Effect.tap(refusePaperclipWrite)),
  );

const escalationDenied = (refusal: DispatchModeRefusal) =>
  new OrchestratorMcpFailure({
    code:
      refusal.mode === "runtime"
        ? "runtime_mode_escalation_denied"
        : "interaction_mode_escalation_denied",
    message: `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's. Its user changed it while this call ran.`,
  });

export interface StartedModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** The linked environment the caller acts for. The thread must carry it. */
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
}

/**
 * Starts threads with the modes `modes` requests, which may not be broader
 * than the caller's. `linked` says what a linked caller gets: threads stamped
 * with its `linkOrigin`, or a refusal where the tool cannot carry one.
 */
export const startsThreads = <P, A, E, R>(
  modes: (params: P) => {
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  },
  handle: (params: P, modes: StartedModes) => Effect.Effect<A, E, R>,
  linked: "stamped" | { readonly refused: string },
) => {
  const started = Effect.fn("McpToolAccess.started")(function* (caller: Caller, params: P) {
    const requested = modes(params);
    return {
      runtimeMode: yield* resolveRuntimeMode(caller.limits.runtimeMode, requested.runtimeMode),
      interactionMode: yield* resolveInteractionMode(
        caller.limits.interactionMode,
        requested.interactionMode,
      ),
      linkOrigin: callerLinkOrigin(caller),
    } satisfies StartedModes;
  });
  return declare(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* writingCaller;
        if (linked !== "stamped") yield* assertNotLinked(caller, linked.refused);
        return yield* handle(params, yield* started(caller, params));
      }),
    (params: P) => Effect.flatMap(writingCaller, (caller) => started(caller, params)),
  );
};

/** One tool with two access rules, picked per call, such as create versus update. */
export const either = <P, A, E, R, A2, E2, R2>(
  useFirst: (params: P) => boolean,
  first: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  second: Declaration<(params: P) => Effect.Effect<A2, E2, R2>>,
) => {
  const remotes = [remoteCheckOf(first), remoteCheckOf(second)] as ReadonlyArray<
    RemoteCheck<P> | undefined
  >;
  return declare(
    (params: P): Effect.Effect<A | A2, E | E2, R | R2> =>
      useFirst(params) ? checkedHandler(first)(params) : checkedHandler(second)(params),
    (params) =>
      remotes[useFirst(params) ? 0 : 1]?.(params) ??
      Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This action acts as the calling thread, which is here. Omit environmentId.",
        }),
      ),
  );
};

/**
 * `declaration`, whose forwarded call to a linked environment runs through
 * `forwarded` here so this environment can admit capacity before sending and
 * record the resulting task.
 */
export const aroundForwarding = <P, A, E, R, E2, R2>(
  declaration: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  forwarded: Forwarded<P, A, E | E2, R2>,
) =>
  declare(
    checkedHandler(declaration) as (params: P) => Effect.Effect<A, E | E2, R | R2>,
    remoteCheckOf(declaration) as RemoteCheck<P> | undefined,
    forwarded,
  );

const fullAccessRequired =
  "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client.";
const changesEnvironment = "change projects or environment settings";

/** Recheck after waits before writing; caller modes may have changed. */
export const writesEnvironment = <P, A, E, R>(
  handle: (
    params: P,
    check: Effect.Effect<Caller, OrchestratorMcpFailure, CheckServices>,
  ) => Effect.Effect<A, E, R>,
  options?: {
    /**
     * Whether a linked caller may make it, as for adding a project: it leaves
     * everything already here as it was.
     */
    readonly linkedCallers?: "allowed";
  },
) => {
  const check = orchestratingCaller.pipe(
    Effect.tap(refusePaperclipWrite),
    Effect.tap((caller) =>
      options?.linkedCallers === "allowed"
        ? Effect.void
        : assertNotLinked(caller, changesEnvironment),
    ),
    Effect.tap((caller) =>
      assertFullAccessNamingLink(caller, fullAccessRequired, changesEnvironment),
    ),
  );
  return declare(
    (params: P) => check.pipe(Effect.flatMap(() => handle(params, check))),
    // Linked work never reaches a link at all; that is checked as the call goes.
    () =>
      orchestratingCaller.pipe(
        Effect.tap(refusePaperclipWrite),
        Effect.tap((caller) => assertFullAccess(caller, fullAccessRequired)),
      ),
  );
};

type CheckServices = Effect.Services<typeof orchestratingCaller>;

type Declarations<Handlers> = {
  readonly [Name in keyof Handlers]: Declaration<Handlers[Name]> & NotCallable;
};

type NotCallable = { readonly call?: never } & { readonly apply?: never };

export type Handlers<Tools extends Record<string, Tool.Any>> = Declarations<
  Toolkit.HandlersFrom<Tools>
>;

export class HandlersLayer<Tools extends Record<string, Tool.Any>, EX = never, RX = never> {
  readonly #layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>;
  private constructor(
    token: typeof builtHere,
    layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
  ) {
    refuseOutsideConstruction(token);
    this.#layer = layer;
  }
  static {
    handlersLayer = (layer) => new HandlersLayer(builtHere, layer);
  }
  static layer<Tools extends Record<string, Tool.Any>, EX, RX>(
    handlers: HandlersLayer<Tools, EX, RX>,
  ) {
    return handlers.#layer;
  }
}

const checkedHandlers = <Handlers>(declarations: Declarations<Handlers>): Handlers =>
  Struct.map(declarations, checkedHandler);

/**
 * A tool runs in a linked environment when its parameters take this target
 * as `environmentId`. Other tools may name an environment for their own
 * reasons, such as the one to link or to move a thread to.
 */
const takesLinkedEnvironment = (tool: Tool.Any) => {
  const parameters: unknown = tool.parametersSchema;
  return (
    Predicate.hasProperty(parameters, "fields") &&
    Predicate.hasProperty(parameters.fields, "environmentId") &&
    parameters.fields.environmentId === OrchestratorMcpEnvironmentTarget
  );
};

const linksUnavailable = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "This environment cannot reach linked environments.",
});

const THREAD_ONLY = new Set<unknown>([
  McpInvocationContext.hiddenFromOutsideClients,
  McpInvocationContext.hiddenWithoutBackgroundWait,
]);

const PAPERCLIP_DETACHED_TOOLS: Readonly<Record<string, true>> = {
  t3_thread_launch: true,
  create_threads: true,
  schedule_task: true,
  run_scheduled_task_now: true,
  delete_scheduled_task: true,
  t3_thread_send: true,
  t3_thread_send_attachments: true,
  t3_worktree_handoff: true,
  write_pull_request_guides: true,
};

const canDiscoverDetachedTools = Effect.fnUntraced(function* (
  threads: Option.Option<ThreadManagement.ThreadManagementService["Service"]>,
) {
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const threadId = Option.getOrUndefined(scope)?.thread?.threadId;
  if (threadId === undefined) return true;
  if (Option.isNone(threads)) return false;
  return yield* threads.value.getThreadShell(threadId).pipe(
    Effect.map((thread) => thread !== null && thread.paperclipPolicy == null),
    Effect.orElseSucceed(() => false),
  );
});

const detachedToolVisibility = McpServer.visibility(
  Effect.map(
    Effect.serviceOption(ThreadManagement.ThreadManagementService),
    (threads) =>
      ({ method, target }) => {
        if (method !== "tools/list") return Effect.succeed(true);
        if (target === Paperclip.admittedLaunchTool) {
          return Effect.sync(McpInvocationContext.canDiscoverPaperclipLaunch);
        }
        return Object.hasOwn(PAPERCLIP_DETACHED_TOOLS, target)
          ? canDiscoverDetachedTools(threads)
          : Effect.succeed(true);
      },
  ),
).layer;

const checkPaperclipAccess = Effect.fn("McpToolAccess.checkPaperclipAccess")(function* (
  name: string,
  scope: McpInvocationContext.McpInvocationScope,
  params: {
    readonly threadId?: ThreadId;
    readonly modelSelection?: ModelSelection;
    readonly action?: string;
    readonly environmentId?: EnvironmentId | undefined;
  },
) {
  const configures = name === "t3_thread_configure" && params.modelSelection !== undefined;
  const detaches =
    Object.hasOwn(PAPERCLIP_DETACHED_TOOLS, name) ||
    (name === "t3_thread_transfer" && params.action !== "status");
  const sendsAttachments = name === "t3_thread_send_attachments";
  if (!configures && !sendsAttachments && (!detaches || scope.thread === undefined)) return;
  const { caller, threads } = yield* loadCaller();
  if (
    caller?.paperclipPolicy !== undefined &&
    (detaches ||
      PeerForwarding.remoteTarget(scope, params.environmentId) !== undefined ||
      (params.threadId !== undefined && params.threadId !== caller.id))
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Paperclip threads cannot start work outside their dispatch policy.",
    });
  }
  if (
    sendsAttachments &&
    params.threadId !== undefined &&
    PeerForwarding.remoteTarget(scope, params.environmentId) === undefined
  ) {
    const target = yield* threads
      .getThreadShell(params.threadId)
      .pipe(Effect.mapError(unavailable));
    if (target?.paperclipPolicy !== undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Paperclip continuations must use the signed thread send operation.",
      });
    }
  }
  if (
    configures &&
    params.modelSelection !== undefined &&
    PeerForwarding.remoteTarget(scope, params.environmentId) === undefined
  ) {
    const target =
      params.threadId === undefined || params.threadId === caller?.id
        ? caller
        : yield* threads.getThreadShell(params.threadId).pipe(Effect.mapError(unavailable));
    if (
      target?.paperclipPolicy !== undefined &&
      !Paperclip.allowedThreadSelection(target, params.modelSelection, {
        driverKind: yield* ProviderAdapterRegistry.resolveDriverKind(
          yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          params.modelSelection.instanceId,
        ),
      })
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "This model selection is not allowed for the Paperclip thread.",
      });
    }
  }
});

/**
 * Every tool that takes a linked environment runs there the same way: its
 * declaration checks the caller here, and the same call goes to the other
 * environment, which checks the rest. The handler here never sees
 * `environmentId`, so it cannot leak into what it writes.
 */
const routed = Effect.fn("McpToolAccess.routed")(function* <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
  declarations: Handlers<Tools>,
  checked: Toolkit.HandlersFrom<Tools>,
) {
  // Optional so toolkits that never leave this environment build without it.
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const threads = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
  const handlers: Record<string, unknown> = { ...checked };
  for (const [name, declaration] of Object.entries<Declaration<unknown>>(declarations)) {
    const tool = toolkit.tools[name];
    if (tool === undefined) continue;
    const remote = remoteCheckOf(declaration);
    if (
      remote === undefined &&
      !THREAD_ONLY.has(Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen))
    )
      return yield* Effect.die(
        `${name} acts as its calling thread, so outside clients must not be offered it.`,
      );
    if (name === McpToolExposure.TOOL_SEARCH) {
      const search = handlers[name] as (
        params: object,
      ) => Effect.Effect<{ readonly tools: ReadonlyArray<McpToolExposure.ListedTool> }>;
      handlers[name] = (params: object) =>
        search(params).pipe(
          Effect.flatMap(
            Effect.fnUntraced(function* (result) {
              if (
                !result.tools.some((tool) => Object.hasOwn(PAPERCLIP_DETACHED_TOOLS, tool.name)) ||
                (yield* canDiscoverDetachedTools(threads))
              )
                return result;
              return {
                tools: result.tools.filter(
                  (tool) => !Object.hasOwn(PAPERCLIP_DETACHED_TOOLS, tool.name),
                ),
              };
            }),
          ),
        );
    }
    const needsPaperclipCheck =
      Object.hasOwn(PAPERCLIP_DETACHED_TOOLS, name) ||
      name === "t3_thread_configure" ||
      name === "t3_thread_transfer";
    if (!takesLinkedEnvironment(tool)) {
      if (needsPaperclipCheck) {
        const here = handlers[name] as (params: object) => Effect.Effect<unknown>;
        handlers[name] = (params: object) =>
          Effect.gen(function* () {
            const scope = yield* McpInvocationContext.McpInvocationContext;
            yield* checkPaperclipAccess(name, scope, params);
            return yield* here(params);
          });
      }
      continue;
    }
    const forwarded = forwardedOf(declaration) as
      | Forwarded<object, unknown, Tool.Failure<Tools[keyof Tools]>, never>
      | undefined;
    if (remote === undefined)
      return yield* Effect.die(
        `${name} takes a linked environment, but it acts as its calling thread, which is here.`,
      );
    const here = handlers[name] as (
      params: object,
    ) => Effect.Effect<unknown, Tool.Failure<Tools[keyof Tools]>>;
    handlers[name] = ({ environmentId, ...params }: { readonly environmentId?: EnvironmentId }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (needsPaperclipCheck)
          yield* checkPaperclipAccess(name, scope, { ...params, environmentId });
        const target = PeerForwarding.remoteTarget(scope, environmentId);
        if (scope.paperclipAdmission !== undefined && target !== undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Paperclip admission is valid only on its issuing environment.",
          });
        }
        if (target === undefined) return yield* here(params);
        if (scope.linkedEnvironments === false) return yield* PeerForwarding.linkedEnvironmentsOff;
        yield* (remote as RemoteCheck<typeof params>)(params);
        if (Option.isNone(forwarding)) return yield* linksUnavailable;
        const call = forwarding.value.call(scope, tool, target, {
          ...params,
          environmentId,
        });
        return forwarded === undefined ? yield* call : yield* forwarded(params, target, call);
      });
  }
  // The MCP result of a declared failure is its message, so its code is noted here for analytics.
  for (const [name, handle] of Object.entries(handlers)) {
    handlers[name] = (params: unknown) =>
      (handle as (params: unknown) => Effect.Effect<unknown, Tool.Failure<Tools[keyof Tools]>>)(
        params,
      ).pipe(
        Effect.tapError(
          Effect.fnUntraced(function* (error) {
            const failure = yield* ToolFailures.ToolCallFailure;
            const code = ToolFailures.declaredFailureCode(error);
            if (failure !== undefined && code !== undefined) failure.code = code;
          }),
        ),
      );
  }
  return handlers as Toolkit.HandlersFrom<Tools>;
});

export const toLayer = <Tools extends Record<string, Tool.Any>, EX = never, RX = never>(
  toolkit: Toolkit.Toolkit<Tools>,
  build: Handlers<Tools> | Effect.Effect<Handlers<Tools>, EX, RX>,
): HandlersLayer<Tools, EX, Exclude<RX, Scope.Scope>> => {
  // Checked as soon as they are given, so a forged declaration fails here.
  const withDeclarations = (declarations: Handlers<Tools>) =>
    routed(toolkit, declarations, checkedHandlers(declarations));
  const handlers = toolkit.toLayer(
    Effect.isEffect(build) ? Effect.flatMap(build, withDeclarations) : withDeclarations(build),
  );
  return handlersLayer(
    Object.hasOwn(toolkit.tools, Paperclip.admittedLaunchTool) ||
      Object.keys(toolkit.tools).some((name) => Object.hasOwn(PAPERCLIP_DETACHED_TOOLS, name))
      ? Layer.merge(handlers, detachedToolVisibility)
      : handlers,
  );
};
