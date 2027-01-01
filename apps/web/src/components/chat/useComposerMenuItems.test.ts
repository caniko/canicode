import { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { useComposerMenuItems } from "./useComposerMenuItems";

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useGT: () => String.raw,
  useMessages: () => ({}),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => false }));
vi.mock("~/state/peerLinks", () => ({ offersLinkedEnvironmentsAtom: () => null }));
vi.mock("~/state/entities", () => ({ useVisibleThreadShells: () => [], useProjects: () => [] }));
vi.mock("~/state/environments", () => ({
  useEnvironmentIdentities: () => [],
  useEnvironmentMachines: () => new Map(),
}));
vi.mock("~/state/queries", () => ({
  useDebouncedValue: (value: unknown) => value,
  useThreadSearch: () => [],
  useComposerPathSearch: () => ({ entries: [] }),
}));
vi.mock("~/state/pullRequests", () => ({ usePullRequestList: () => ({}) }));
vi.mock("~/state/query", () => ({ useEnvironmentQuery: () => ({}) }));

it("lists eligible skills in / once and keeps only noncolliding provider commands", () => {
  function SlashMenu() {
    const { items } = useComposerMenuItems({
      composerTrigger: { kind: "slash-command", query: "", rangeStart: 0, rangeEnd: 1 },
      environmentId: EnvironmentId.make("local"),
      linkedEnvironments: new Map(),
      gitCwd: null,
      activeThreadId: null,
      pullRequestProjectId: null,
      pullRequestRepository: null,
      threadPullRequests: undefined,
      sideChatAvailable: false,
      sideChatDisabledReason: null,
      freshSessionAvailable: false,
      compactSlashCommandAvailable: false,
      selectedProvider: ProviderDriverKind.make("claudeAgent"),
      selectedProviderSkills: [
        { name: "review", path: "/review/SKILL.md", enabled: true },
        { name: "deploy", path: "/deploy/SKILL.md", enabled: true },
        { name: "hidden", path: "/hidden/SKILL.md", enabled: false },
      ],
      selectedProviderSlashCommands: [{ name: "review" }, { name: "status" }],
      workspaceSkillsScanning: false,
      questionAttachmentTarget: null,
      modelMentions: { instanceEntries: [], modelOptionsByInstance: new Map() },
    });
    return items
      .filter((item) => item.type === "skill" || item.type === "provider-slash-command")
      .map((item) => item.label)
      .sort()
      .join(" ");
  }

  expect(renderToStaticMarkup(createElement(SlashMenu))).toBe(
    "/skill:deploy /skill:review /status",
  );
});
