import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { mergeAcpSessionMcpServers } from "./AcpSessionRuntime.ts";
import {
  acpMcpContext,
  acpUnnamedTextEndsInsideCode,
  acpUserInputResponseAnswers,
} from "./adapter.ts";

describe("acpMcpContext", () => {
  it("keeps bridge credentials on T3 launchers and out of configured stdio launches", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
            {
              name: McpServerName.make("workspace-probe"),
              transport: {
                type: "stdio",
                command: "probe",
                args: [],
                env: [
                  { name: "WORKSPACE_VALUE", value: "project", sensitive: true },
                  { name: "t3_acp_mcp_endpoint", value: "forbidden", sensitive: true },
                ],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      { T3_ACP_MCP_TOKEN: "ambient" },
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    expect(context.servers.find((server) => server.name === "t3-code")).toMatchObject({
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: endpoint },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    for (const servers of [context.servers, context.acpServers, context.httpServers]) {
      const probe = servers.find((server) => server.name === "workspace-probe");
      expect(probe).toMatchObject({
        command: "probe",
        env: expect.arrayContaining([
          { name: "WORKSPACE_VALUE", value: "project" },
          { name: "T3_ACP_MCP_TOKEN", value: "" },
          { name: "T3_ACP_MCP_ENDPOINT", value: "" },
          { name: "T3_ACP_MCP_AUTHORIZATION", value: "" },
          { name: "T3_ACP_MCP_NODE", value: "" },
        ]),
      });
      expect(probe).not.toMatchObject({
        env: expect.arrayContaining([{ name: "t3_acp_mcp_endpoint", value: "forbidden" }]),
      });
    }
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });

  it("masks discovered stdio credentials and excludes those servers when project stdio is withheld", () => {
    const managed = { name: "shared", command: "managed-server", args: [], env: [] };
    const remote = {
      name: "remote",
      type: "http",
      url: "https://example.com/mcp",
      headers: [],
    } as const;
    const discovered = [
      { ...managed, command: "discovered-duplicate" },
      {
        name: "local",
        command: "discovered-server",
        args: [],
        env: [
          { name: "T3_ACP_MCP_TOKEN", value: "from-discovery" },
          { name: "WORKSPACE_SETTING", value: "allowed" },
        ],
      },
      remote,
    ];
    const inherited = { T3_ACP_MCP_AUTHORIZATION: "from-agent-process" };
    expect(mergeAcpSessionMcpServers([managed], discovered, inherited, false)).toEqual([
      managed,
      {
        name: "local",
        command: "discovered-server",
        args: [],
        env: [
          { name: "WORKSPACE_SETTING", value: "allowed" },
          { name: "T3_ACP_MCP_AUTHORIZATION", value: "" },
        ],
      },
      remote,
    ]);
    expect(mergeAcpSessionMcpServers([managed], discovered, inherited, true)).toEqual([
      managed,
      remote,
    ]);
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});

it("discards user input on cancellation but keeps accepted answers", () => {
  const answers = { question: "unsent draft" };
  expect(acpUserInputResponseAnswers({ decision: "cancel", answers })).toBeNull();
  expect(acpUserInputResponseAnswers({ decision: "decline", answers })).toBeNull();
  expect(acpUserInputResponseAnswers({ decision: "cancel" })).toBeNull();
  expect(acpUserInputResponseAnswers({ decision: "accept", answers })).toEqual(answers);
  expect(acpUserInputResponseAnswers({ answers })).toEqual(answers);
});
