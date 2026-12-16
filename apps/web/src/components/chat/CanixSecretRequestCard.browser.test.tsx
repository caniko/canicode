import "~/index.css";
import {
  EnvironmentId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Redacted from "effect/Redacted";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { CanixSecretRequestCard } from "./CanixSecretRequestCard";

const mocks = vi.hoisted(() => ({
  answerSecretRequest: vi.fn(),
  scopes: new Set<string>(["orchestration:operate", "providers:manage", "environment:maintain"]),
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: (_environmentId: EnvironmentId | null, scope: string) =>
    mocks.scopes.has(scope),
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => mocks.answerSecretRequest) as never,
}));

type CanixItem = Extract<OrchestrationV2TurnItem, { readonly type: "canix_secret_request" }>;

const environmentId = EnvironmentId.make("local");
const now = DateTime.makeUnsafe("2026-12-16T08:00:00.000Z");

function makeItem(overrides: Partial<CanixItem> = {}): CanixItem {
  return {
    id: TurnItemId.make("turn-item:canix-secret-request:1"),
    threadId: ThreadId.make("thread-1"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "waiting",
    title: "GitHub API token",
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    type: "canix_secret_request",
    label: "GitHub API token",
    reason: "Registers the personal access token for CI status checks.",
    canix: {
      name: "github-token",
      category: "forge",
      user: "can",
      env: ["GITHUB_TOKEN", "GH_TOKEN"],
      expires: "2027-06-01",
      custodian: "can",
      project: "canicode",
      verifyUrl: "https://api.github.com/user",
    },
    environmentLabel: "atlas",
    canixStatus: "pending",
    ...overrides,
  };
}

it("displays destination metadata, requires separate verifyUrl consent, and submits exact un-trimmed secret bytes", async () => {
  mocks.answerSecretRequest.mockReset();
  mocks.answerSecretRequest.mockResolvedValue(AsyncResult.success(undefined));
  mocks.scopes = new Set(["orchestration:operate", "providers:manage", "environment:maintain"]);

  await using screen = await render(
    <CanixSecretRequestCard environmentId={environmentId} item={makeItem()} visibility="local" />,
  );

  await expect
    .element(screen.getByText("age/secrets/home/can/forge/github_token.age"))
    .toBeVisible();
  await expect.element(screen.getByText("GITHUB_TOKEN, GH_TOKEN")).toBeVisible();
  await expect.element(screen.getByText("https://api.github.com/user")).toBeVisible();

  const input = screen.getByLabelText("GitHub API token");
  const registerButton = screen.getByRole("button", { name: "Register in Canix" });
  const consentCheckbox = screen.getByRole("checkbox");

  await expect.element(registerButton).toBeDisabled();
  await expect.element(consentCheckbox).not.toBeChecked();

  // Leading and trailing spaces must be preserved without trimming.
  await userEvent.fill(input, "  ghp_exact_spaces_123  ");
  // Still disabled until verifyUrl consent is explicitly checked.
  await expect.element(registerButton).toBeDisabled();

  await userEvent.click(consentCheckbox);
  await expect.element(consentCheckbox).toBeChecked();
  await expect.element(registerButton).toBeEnabled();

  await userEvent.click(registerButton);

  expect(mocks.answerSecretRequest).toHaveBeenCalledTimes(1);
  const call = mocks.answerSecretRequest.mock.calls[0]?.[0] as {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly answer: {
        readonly type: string;
        readonly secret: Redacted.Redacted<string>;
        readonly confirmedVerifyUrl?: string;
      };
    };
  };
  expect(call.environmentId).toBe(environmentId);
  expect(call.input.answer.type).toBe("registerCanix");
  expect(Redacted.value(call.input.answer.secret)).toBe("  ghp_exact_spaces_123  ");
  expect(call.input.answer.confirmedVerifyUrl).toBe("https://api.github.com/user");
});

it("renders durable terminal receipts for registered and commit_failed outcomes", async () => {
  await using registeredScreen = await render(
    <CanixSecretRequestCard
      environmentId={environmentId}
      item={makeItem({
        status: "completed",
        canixStatus: "registered",
        receipt: {
          outcome: "registered",
          path: "age/secrets/home/can/forge/github_token.age",
          committedSha: "0123456789abcdef0123456789abcdef01234567",
          verify: "pass",
          rekey: "queued",
          opsId: "ops-rekey-42",
        },
      })}
      visibility="local"
    />,
  );
  await expect.element(registeredScreen.getByText(/Registered in Canix/)).toBeVisible();
  await expect.element(registeredScreen.getByText(/0123456789ab/)).toBeVisible();
  await expect.element(registeredScreen.getByText(/ops-rekey-42/)).toBeVisible();

  await using failedScreen = await render(
    <CanixSecretRequestCard
      environmentId={environmentId}
      item={makeItem({
        status: "failed",
        canixStatus: "failed",
        receipt: {
          outcome: "commit_failed",
          path: "age/secrets/home/can/forge/github_token.age",
          code: "commit_failed",
          message:
            "Encrypted files were written to age/secrets/home/can/forge/github_token.age but could not be committed.",
        },
      })}
      visibility="local"
    />,
  );
  await expect.element(failedScreen.getByText(/Written in Canix, commit failed/)).toBeVisible();
  await expect.element(failedScreen.getByText(/Encrypted files were written/)).toBeVisible();
});
