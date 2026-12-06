import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  claudeAccountConfigPath,
  readClaudeOauthAccount,
  readClaudeOrganizationId,
} from "./claudeResetCredits.ts";

it.effect(
  "reads the Claude sign-in from its local configuration, including account identity for skills",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const file = yield* claudeAccountConfigPath(directory);
      expect(yield* readClaudeOauthAccount(file)).toBeUndefined();
      yield* fs.writeFileString(
        file,
        '{"oauthAccount":{"organizationUuid":" org-1 ","accountUuid":"account-1"}}',
      );
      expect(yield* readClaudeOauthAccount(file)).toEqual({
        organizationUuid: " org-1 ",
        accountUuid: "account-1",
      });
      expect(yield* readClaudeOrganizationId(file)).toBe("org-1");
      yield* fs.writeFileString(file, "not JSON");
      expect(yield* readClaudeOauthAccount(file)).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
);
