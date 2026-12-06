// @effect-diagnostics nodeBuiltinImport:off -- Assert on real filesystem links and ownership markers.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { ensureProductHome, readProductRuntimeMarker } from "./productHome.ts";

let root: string;
beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "canicode-home-test-"));
});
afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

describe("Canicode home ownership", () => {
  it("does not write for discovery, then claims and reopens its own home", () => {
    const alias = NodePath.join(root, "alias");
    const storage = NodePath.join(root, "storage");
    NodeFS.mkdirSync(storage);
    NodeFS.symlinkSync(storage, alias, "junction");
    const home = NodePath.join(alias, ".canicode-v2");
    expect(ensureProductHome(home, { homeDirectory: root })).toBe(home);
    expect(NodeFS.existsSync(home)).toBe(false);
    expect(ensureProductHome(home, { homeDirectory: root, claim: true })).toBe(home);
    expect(
      NodeFS.readFileSync(NodePath.join(storage, ".canicode-v2", ".product-identity"), "utf8"),
    ).toBe("canicode\n");
    NodeFS.mkdirSync(NodePath.join(home, "userdata"));
    expect(ensureProductHome(home, { homeDirectory: root })).toBe(home);
  });

  it("refuses an upstream directory even with a Canicode marker", () => {
    const upstream = NodePath.join(root, ".t3", "userdata");
    NodeFS.mkdirSync(upstream, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(upstream, ".product-identity"), "canicode\n");
    expect(() => ensureProductHome(upstream, { homeDirectory: root, claim: true })).toThrow(
      /upstream/,
    );
    const alias = NodePath.join(root, "alias");
    NodeFS.symlinkSync(upstream, alias, "junction");
    expect(() =>
      ensureProductHome(NodePath.join(alias, "future"), { homeDirectory: root, claim: true }),
    ).toThrow(/upstream/);
    expect(NodeFS.readdirSync(upstream)).toEqual([".product-identity"]);
  });

  it("opens an owned home beside a dangling upstream home without accepting the dangling home", () => {
    const target = NodePath.join(root, ".canicode-v2");
    ensureProductHome(target, { homeDirectory: root, claim: true });
    const upstream = NodePath.join(root, ".t3");
    NodeFS.symlinkSync(NodePath.join(root, "missing"), upstream, "junction");

    expect(ensureProductHome(target, { homeDirectory: root })).toBe(target);
    expect(() => ensureProductHome(upstream, { homeDirectory: root })).toThrow();
  });

  it.each(["userdata", "dev"])("refuses upstream %s pointing into an owned home", (variant) => {
    const target = NodePath.join(root, ".canicode-v2");
    ensureProductHome(target, { homeDirectory: root, claim: true });
    const state = NodePath.join(target, variant);
    const upstream = NodePath.join(root, ".t3");
    NodeFS.mkdirSync(state);
    NodeFS.mkdirSync(upstream);
    NodeFS.symlinkSync(state, NodePath.join(upstream, variant), "junction");

    expect(() => ensureProductHome(target, { homeDirectory: root })).toThrow(/upstream/);
  });

  it.each(["userdata", "dev"])("refuses %s attachments linked to upstream", (variant) => {
    const target = NodePath.join(root, ".canicode-v2");
    ensureProductHome(target, { homeDirectory: root, claim: true });
    const state = NodePath.join(target, variant);
    const attachments = NodePath.join(root, ".t3", variant, "attachments");
    NodeFS.mkdirSync(state);
    NodeFS.mkdirSync(attachments, { recursive: true });
    NodeFS.symlinkSync(attachments, NodePath.join(state, "attachments"), "junction");

    expect(() => ensureProductHome(target, { homeDirectory: root })).toThrow(/linked state/);
  });

  it("refuses to claim foreign or unmarked data and never overwrites the marker", () => {
    const target = NodePath.join(root, "data");
    NodeFS.mkdirSync(target);
    NodeFS.writeFileSync(NodePath.join(target, "settings.json"), "foreign");
    expect(() => ensureProductHome(target, { homeDirectory: root, claim: true })).toThrow(
      /nonempty/,
    );
    const marker = NodePath.join(target, ".product-identity");
    NodeFS.writeFileSync(marker, "t3code\n");
    expect(() => ensureProductHome(target, { homeDirectory: root, claim: true })).toThrow(
      /ownership marker/,
    );
    expect(NodeFS.readFileSync(marker, "utf8")).toBe("t3code\n");
  });

  it("rejects linked state and foreign runtime markers reached through directory links", () => {
    const target = NodePath.join(root, "owned");
    const foreign = NodePath.join(root, "foreign");
    NodeFS.mkdirSync(foreign);
    ensureProductHome(target, { homeDirectory: root, claim: true });
    NodeFS.symlinkSync(foreign, NodePath.join(target, "userdata"), "junction");
    expect(() => ensureProductHome(target, { homeDirectory: root })).toThrow(/linked state/);
    NodeFS.writeFileSync(NodePath.join(foreign, ".install-product"), "canicode\n");
    expect(
      readProductRuntimeMarker(NodePath.join(target, "userdata"), ".install-product"),
    ).toBeUndefined();
  });
});
