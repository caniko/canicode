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
    const nonBlank = { type: "string", minLength: 1, pattern: "\\S" };
    expect(schema.required ?? []).not.toContain("deviceId");
    expect(schema.required ?? []).not.toContain("selection");
    expect(schema.properties).toMatchObject({
      deviceId: { type: "string", pattern: "^\\s*\\S[\\s\\S]{0,255}\\s*$" },
      hostId: { type: "string", pattern: "^\\s*\\S[\\s\\S]{0,127}\\s*$" },
      selection: {
        type: "object",
        required: ["policy"],
        properties: {
          policy: { enum: ["fragpipe"] },
          target: { type: "string" },
          transport: { type: "string" },
          serial: nonBlank,
          preferSerials: {
            type: "array",
            items: { type: "string", pattern: "^\\S(?:[\\s\\S]*\\S)?$" },
            uniqueItems: true,
          },
          model: nonBlank,
          avd: nonBlank,
          simulator: {
            type: "string",
            pattern: "^\\s*[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\\s*$",
          },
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
    const simulator = "abcdef01-2345-6789-abcd-ef0123456789";
    const ios = { hostId: "local", platform: "ios", selection: { policy: "fragpipe", simulator } };
    for (const input of [
      { ...base, selection },
      ios,
      { selection: { policy: "fragpipe", simulator: "00000000-0000-0000-0000-000000000000" } },
      { ...base, deviceId },
      { deviceId },
      { deviceId: "a".repeat(256), hostId: "h".repeat(128) },
      { deviceId: "\u{10400}".repeat(256), hostId: "\u{10400}".repeat(128) },
      { selection: { ...selection, preferSerials: ["A", "B"] } },
      { selection: { policy: "fragpipe", avd: "Pixel\n7", preferSerials: ["A B"] } },
    ]) {
      expect(advertised(input)).toBe(true);
      expect(decode(input)).toEqual(input);
      expect(decodeMcp(input)).toEqual(input);
    }
    for (const [input, expected] of [
      [{ ...ios, selection: { ...ios.selection, simulator: `\t${simulator}\n` } }, ios],
      [
        { deviceId: ` ${"a".repeat(256)} `, hostId: `\t${"h".repeat(128)}\n` },
        { deviceId: "a".repeat(256), hostId: "h".repeat(128) },
      ],
      [
        {
          selection: { ...selection, avd: ` ${selection.avd} `, model: " Pixel 7 ", serial: " A " },
        },
        { selection: { ...selection, model: "Pixel 7", serial: "A" } },
      ],
    ]) {
      expect(advertised(input)).toBe(true);
      expect(decode(input)).toEqual(expected);
      expect(decodeMcp(input)).toEqual(expected);
    }
    for (const input of [{ ...base, deviceId, selection }, base]) {
      expect(advertised(input)).toBe(false);
      expect(() => decode(input)).toThrow("Choose exactly one of deviceId or selection.");
      expect(() => decodeMcp(input)).toThrow("Choose exactly one of deviceId or selection.");
    }
    const blanks = ["", " ", "   ", "\t\n", "\u00a0\ufeff"];
    for (const input of [
      { deviceId: null, selection },
      { deviceId, selection: null },
      { deviceId: "" },
      { deviceId: " " },
      { deviceId: "a".repeat(257) },
      { deviceId, hostId: "h".repeat(129) },
      { deviceId: "\u{10400}".repeat(257) },
      { deviceId, hostId: "\u{10400}".repeat(129) },
      { deviceId, hostId: " " },
      { deviceId, hostId: null },
      { deviceId, platform: null },
      { selection: { ...selection, target: null } },
      { selection: { ...selection, transport: null } },
      { selection: { ...selection, bootTimeoutSeconds: null } },
      ...["avd", "serial", "model", "simulator"].flatMap((key) =>
        [...blanks, null].map((value) => ({ selection: { policy: "fragpipe", [key]: value } })),
      ),
      ...[
        "Pixel",
        simulator.toUpperCase(),
        simulator.slice(1),
        `${simulator}0`,
        `g${simulator.slice(1)}`,
      ].map((value) => ({ selection: { policy: "fragpipe", simulator: value } })),
      { selection: { ...selection, preferSerials: ["\t\n"] } },
      { selection: { ...selection, preferSerials: ["A", "A"] } },
      { selection: { ...selection, preferSerials: ["A", " A "] } },
      { selection: { ...selection, preferSerials: ["A "] } },
      { selection: { ...selection, preferSerials: [""] } },
      { selection: { ...selection, preferSerials: null } },
    ]) {
      expect(advertised(input), JSON.stringify(input)).toBe(false);
      expect(() => decode(input)).toThrow(Schema.SchemaError);
      expect(() => decodeMcp(input)).toThrow(Schema.SchemaError);
    }
  }).pipe(Effect.provide(registration)),
);
