import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { DeviceToolOpenInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as JsonSchema from "effect/JsonSchema";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import { DeviceService } from "../../../device/DeviceService.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../../../project/ProjectService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";

const registration = McpHttpServer.layerDeviceToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(Layer.mock(DeviceService)({})),
  Layer.provide(Layer.mock(ThreadManagementService)({})),
  Layer.provide(Layer.mock(ProjectService)({})),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-device-open-schema-" })),
  Layer.provide(NodeServices.layer),
);

const encodeSchema = Schema.encodeSync(McpSchema.ToolJson);
const decode = Schema.decodeUnknownSync(DeviceToolOpenInput);
const decodeMcp = Schema.decodeUnknownSync(Schema.toCodecJson(DeviceToolOpenInput));

it.effect("device_open advertises and decodes exactly one deviceId or Fragpipe selection", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const entry = server.tools.find(({ tool }) => tool.name === "device_open");
    assert.isDefined(entry);
    const schema = encodeSchema(entry.tool.inputSchema);
    expect(schema.required ?? []).not.toContain("deviceId");
    expect(schema.required ?? []).not.toContain("selection");
    expect(schema.properties).toMatchObject({
      deviceId: { type: "string" },
      selection: {
        type: "object",
        required: ["policy"],
        properties: {
          policy: { enum: ["fragpipe"] },
          target: { type: "string" },
          transport: { type: "string" },
          serial: { type: "string" },
          preferSerials: { type: "array", items: { type: "string" } },
          model: { type: "string" },
          avd: { type: "string" },
          simulator: { type: "string" },
          bootTimeoutSeconds: { type: "integer" },
        },
      },
    });

    const advertised = Schema.is(
      SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(schema), {
        patterns: "apply",
      }),
    );
    const base = { hostId: "local", platform: "android" };
    const selection = { policy: "fragpipe", target: "auto", avd: "canix-pixel7-api35" };
    const deviceId = "emulator-5554";
    for (const input of [
      { ...base, selection },
      { ...base, deviceId },
      { deviceId },
      { selection: { ...selection, preferSerials: ["A", "B"] } },
    ]) {
      expect(advertised(input)).toBe(true);
      expect(decode(input)).toEqual(input);
      expect(decodeMcp(input)).toEqual(input);
    }
    for (const input of [{ ...base, deviceId, selection }, base]) {
      expect(advertised(input)).toBe(false);
      expect(() => decode(input)).toThrow("Choose exactly one of deviceId or selection.");
      expect(() => decodeMcp(input)).toThrow("Choose exactly one of deviceId or selection.");
    }
    for (const input of [
      { deviceId: null, selection },
      { deviceId, selection: null },
      { deviceId: "" },
      { deviceId: " " },
      { selection: { ...selection, preferSerials: ["A", "A"] } },
      { selection: { ...selection, preferSerials: ["A", " A "] } },
      { selection: { ...selection, preferSerials: ["A "] } },
      { selection: { ...selection, preferSerials: [""] } },
      { selection: { ...selection, preferSerials: null } },
    ]) {
      expect(advertised(input)).toBe(false);
      expect(() => decode(input)).toThrow(Schema.SchemaError);
      expect(() => decodeMcp(input)).toThrow(Schema.SchemaError);
    }
  }).pipe(Effect.provide(registration)),
);
