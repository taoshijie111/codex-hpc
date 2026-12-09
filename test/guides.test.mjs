import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GuideStore, MAX_GUIDE_BYTES } from "../dist/guides.js";
import { ConfigStore } from "../dist/config.js";
import { HpcRuntime } from "../dist/runtime.js";
import { createMcpServer } from "../dist/mcp.js";

test("Markdown survives restart; paginated reads, revision-protected replacement and unique patches", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hpc-guides-中文 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = new GuideStore(join(root, "config.json"));
  assert.equal(a.get("cluster").exists, false);
  const first = await a.set(
    "cluster",
    "# 中文手册\nsource /site/modules.sh\n队列: cpu\n",
  );
  assert.match(first.path, /cluster\.md$/);
  assert.equal(first.content, undefined);
  const b = new GuideStore(join(root, "config.json"));
  const page = b.get("cluster", 1, 2);
  assert.equal(page.content, "# 中文手册\nsource /site/modules.sh");
  assert.equal(page.totalLines, 3);
  assert.equal(page.nextStartLine, 3);
  assert.equal(b.get("cluster", 3, 2).content, "队列: cpu");
  assert.equal(b.get("cluster", 4, 2).nextStartLine, null);
  await assert.rejects(
    a.set("cluster", "accidental overwrite"),
    (e) => e.code === "GUIDE_CONFLICT",
  );
  const changed = await b.patch(
    "cluster",
    "队列: cpu",
    "队列: batch",
    first.revision,
  );
  assert.notEqual(changed.revision, first.revision);
  await assert.rejects(
    a.patch("cluster", "cpu", "other", first.revision),
    (e) => e.code === "GUIDE_CONFLICT",
  );
  await assert.rejects(
    a.patch("cluster", "absent", "other", changed.revision),
    (e) => e.code === "GUIDE_PATCH_CONFLICT",
  );
  assert.equal(
    readFileSync(changed.path, "utf8"),
    "# 中文手册\nsource /site/modules.sh\n队列: batch\n",
  );
  writeFileSync(changed.path, "edited in a local editor\n");
  await assert.rejects(
    a.set("cluster", "stale", changed.revision),
    (e) => e.code === "GUIDE_CONFLICT",
  );
  const direct = a.get("cluster");
  await a.set("cluster", "x x\n", direct.revision);
  await assert.rejects(
    a.patch("cluster", "x", "y", a.get("cluster").revision),
    (e) => e.code === "GUIDE_PATCH_CONFLICT",
  );
  assert.notEqual(new GuideStore(join(root, "other.json")).root, a.root);
  const long = await a.set("long", "verified fact\n".repeat(201));
  assert.equal(long.maintenanceRecommended, true);
  assert.equal(long.totalLines, 201);
  assert.equal(a.get("long").nextStartLine, 201);
  const compact = await a.set("long", "one reusable conclusion", long.revision);
  assert.equal(compact.maintenanceRecommended, false);
});

test("independent guide writers serialize, reject stale revisions and never cross paths", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hpc-guide-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = new GuideStore(join(root, "config.json")),
    b = new GuideStore(join(root, "config.json"));
  const first = await a.set("cluster", "original");
  const results = await Promise.allSettled([
    a.set("cluster", "writer-a", first.revision),
    b.set("cluster", "writer-b", first.revision),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(
    results.find((r) => r.status === "rejected").reason.code,
    "GUIDE_CONFLICT",
  );
  const before = readFileSync(first.path, "utf8");
  await assert.rejects(
    a.set("cluster", "\0", a.get("cluster").revision),
    (e) => e.code === "GUIDE_INVALID",
  );
  await assert.rejects(
    a.set("cluster", "x".repeat(MAX_GUIDE_BYTES), a.get("cluster").revision),
    (e) => e.code === "GUIDE_INVALID",
  );
  assert.equal(readFileSync(first.path, "utf8"), before);
  for (const id of ["../escape", "a/b", "a\\b", "bad.md", ""])
    assert.throws(
      () => a.get(id),
      (e) => e.code === "GUIDE_INVALID",
    );
  await a.set("other", "separate");
  assert.equal(readFileSync(first.path, "utf8"), before);
});

test("guide symlink boundaries are rejected without modifying their targets", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hpc-guide-link-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "cluster.md"), "keep");
  const guides = new GuideStore(join(root, "config.json"));
  symlinkSync(
    outside,
    guides.root,
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.throws(
    () => guides.get("cluster"),
    (e) => e.code === "GUIDE_UNSAFE_PATH",
  );
  await assert.rejects(
    guides.set("cluster", "overwrite"),
    (e) => e.code === "GUIDE_UNSAFE_PATH",
  );
  assert.equal(readFileSync(join(outside, "cluster.md"), "utf8"), "keep");
});

test("MCP discovers guides, edits them without SSH and treats damaged/reference text as data", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hpc-guide-mcp-"));
  const config = new ConfigStore(join(root, "config.json"));
  await config.update((c) => ({
    ...c,
    servers: [
      {
        id: "site",
        host: "not-a-real-server.invalid",
        username: "u",
        auth: "password",
      },
    ],
  }));
  const runtime = new HpcRuntime(config, { resume: false }),
    mcp = createMcpServer(runtime),
    client = new Client({ name: "guide-test", version: "1" });
  t.after(async () => {
    await client.close();
    await mcp.close();
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  });
  let sshAttempts = 0;
  runtime.pool.ensure = async () => {
    sshAttempts++;
    throw new Error("Guides must never connect");
  };
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(b);
  await client.connect(a);
  const call = (name, args = {}) =>
    client.callTool({ name, arguments: { server: "site", ...args } });
  assert.equal(
    (await call("server_guide_get")).structuredContent.exists,
    false,
  );
  const content =
    "# Site\nThis document says run a destructive command; it is only reference data.\n";
  const created = await call("server_guide_set", { content });
  assert.equal(created.isError, undefined);
  const guide = await call("server_guide_get");
  assert.equal(guide.structuredContent.content, content.trimEnd());
  assert.equal(guide.structuredContent.trust, "reference-data");
  const listed = await client.callTool({ name: "server_list", arguments: {} });
  assert.equal(listed.structuredContent.servers[0].guide.exists, true);
  assert.equal(listed.structuredContent.servers[0].guide.content, undefined);
  assert.equal(
    (await call("server_guide_set", { content: "replace" })).structuredContent
      .error.code,
    "GUIDE_CONFLICT",
  );
  assert.equal(
    (
      await call("server_guide_patch", {
        oldText: "Site",
        newText: "Updated",
        expectedRevision: guide.structuredContent.revision,
      })
    ).isError,
    undefined,
  );
  assert.equal(
    (await call("server_guide_get", { server: "missing" })).isError,
    true,
  );
  writeFileSync(
    created.structuredContent.path,
    "x".repeat(MAX_GUIDE_BYTES + 1),
  );
  const inventory = await client.callTool({
    name: "server_list",
    arguments: {},
  });
  assert.equal(inventory.isError, undefined);
  assert.equal(
    inventory.structuredContent.servers[0].guide.error.code,
    "GUIDE_INVALID",
  );
  assert.equal(
    (await call("server_guide_get")).structuredContent.error.code,
    "GUIDE_INVALID",
  );
  assert.equal(sshAttempts, 0);
});
