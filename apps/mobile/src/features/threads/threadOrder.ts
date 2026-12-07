import * as ThreadOrder from "@t3tools/client-runtime/state/thread-order";

import { m } from "../../i18n/messages";
import { scopedThreadKey } from "../../lib/scopedEntities";

export {
  applyPendingThreadOrder,
  computeThreadMoveAvailability,
  createPendingThreadOrder,
  createThreadMovePlanner,
  reconcilePendingThreadOrder,
  threadDropLifecycle,
  threadOrderAfterMove,
  type OrderRow,
  type PendingThreadOrder,
  type ThreadDragSection,
  type ThreadMoveAvailability,
  type ThreadMoveDestination,
} from "@t3tools/client-runtime/state/thread-order";

export function adjacentThreadMoveDestination(
  ordered: ReadonlyArray<ThreadOrder.OrderRow>,
  moved: ThreadOrder.OrderRow,
  direction: "up" | "down",
): ThreadOrder.ThreadMoveDestination | null {
  const index = ordered.findIndex(
    (row) => row.id === moved.id && row.environmentId === moved.environmentId,
  );
  if (index === -1) return null;
  const target = ordered[index + (direction === "up" ? -1 : 1)];
  return target === undefined
    ? null
    : {
        targetId: scopedThreadKey(target.environmentId, target.id),
        placement: direction === "up" ? "before" : "after",
      };
}

export function computeVisibleThreadMoveAvailability(
  input: Parameters<typeof ThreadOrder.createThreadMovePlanner>[0] & {
    readonly visible: ReadonlyArray<ThreadOrder.OrderRow>;
  },
): Map<string, ThreadOrder.ThreadMoveAvailability> {
  const { visible, ordered } = input;
  if (visible.length === ordered.length && visible.every((row, index) => row === ordered[index])) {
    return ThreadOrder.computeThreadMoveAvailability(input);
  }
  const planMove = ThreadOrder.createThreadMovePlanner(input);
  const availability = new Map<string, ThreadOrder.ThreadMoveAvailability>();
  for (const [index, row] of visible.entries()) {
    const key = scopedThreadKey(row.environmentId, row.id);
    const canMove = (target: ThreadOrder.OrderRow | undefined, placement: "before" | "after") =>
      target !== undefined &&
      planMove(key, { targetId: scopedThreadKey(target.environmentId, target.id), placement }) !==
        null;
    availability.set(key, {
      canMoveUp: canMove(visible[index - 1], "before"),
      canMoveDown: canMove(visible[index + 1], "after"),
    });
  }
  return availability;
}

export function threadDragAction(
  source: ThreadOrder.ThreadDragSection,
  destination: ThreadOrder.ThreadDragSection,
  resolve = m,
) {
  return ThreadOrder.threadDragAction(source, destination, resolve);
}
