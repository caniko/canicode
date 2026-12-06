import {
  deriveThreadFeedPresentation,
  type ThreadFeedCache,
} from "@t3tools/client-runtime/work-log/thread-feed";

// The presenter probes synthetic run and work-group IDs, including runless turns.
const transcriptExpansion = new (class extends Set<never> {
  override has() {
    return true;
  }
})();

type PresentationArgs = Parameters<typeof deriveThreadFeedPresentation>;

export function presentMobileThreadFeed(
  transcriptCache: ThreadFeedCache | undefined,
  ...args: PresentationArgs
) {
  if (transcriptCache !== undefined) {
    args[2] = transcriptExpansion;
    args[3] = transcriptExpansion;
    args[6] = transcriptCache;
    args[7] = {
      toolCallVisibility: "showAll",
      revealedMessageId: args[7]?.revealedMessageId ?? null,
    };
  }
  return deriveThreadFeedPresentation(...args);
}
