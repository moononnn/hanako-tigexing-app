// 提个醒 · 宿主跳转补丁调用器测试
// 覆盖：TXSPATCH 行解析、脚本缺失、成功与失败路径（注入假 spawn，不真的跑 PowerShell）

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { parseJumpPatchOutput, runJumpPatch, jumpPatchScriptPath, JUMP_PATCH_MAGIC } from "../lib/jump-patch.js";

test("parseJumpPatchOutput：取最后一行 TXSPATCH JSON，坏行当没有", () => {
  const ok = parseJumpPatchOutput("hello\n" + JUMP_PATCH_MAGIC + '{"ok":true,"installed":true}\n');
  assert.deepEqual(ok, { ok: true, installed: true });
  assert.equal(parseJumpPatchOutput("no magic here"), null);
  assert.equal(parseJumpPatchOutput(JUMP_PATCH_MAGIC + "{bad json"), null);
});

function fakeSpawn(stdout, code = 0) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.emit("data", Buffer.from(stdout));
      child.emit("close", code);
    });
    return child;
  };
  return { fn, calls };
}

test("runJumpPatch：脚本缺失 → 明确报错，不抛", async () => {
  const r = await runJumpPatch({ appRoot: path.join(os.tmpdir(), "no-such-tigexing-root-" + Date.now()), hanaHome: "X:/h" });
  assert.equal(r.ok, false);
  assert.match(String(r.error), /install-jump-patch\.ps1/);
});

test("runJumpPatch：跑脚本并解析 TXSPATCH 结果；参数带 HanaHome 和 Action", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tigexing-jp-"));
  const assets = path.join(root, "assets");
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(jumpPatchScriptPath(root), "# stub\n");
  const fake = fakeSpawn("noise\n" + JUMP_PATCH_MAGIC + '{"ok":true,"installed":true,"version":"1.0.0"}\n');
  const r = await runJumpPatch({ appRoot: root, hanaHome: "D:/HanaHome/.hanako", action: "install", spawnProcess: fake.fn });
  assert.equal(r.installed, true);
  assert.equal(r.version, "1.0.0");
  const call = fake.calls[0];
  assert.equal(call.cmd, "powershell");
  assert.ok(call.args.includes("-HanaHome"));
  assert.ok(call.args.includes("D:/HanaHome/.hanako"));
  assert.ok(call.args.includes("install"));
  fs.rmSync(root, { recursive: true, force: true });
});

test("runJumpPatch：脚本没吐 TXSPATCH → 返回失败原因", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tigexing-jp-"));
  const assets = path.join(root, "assets");
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(jumpPatchScriptPath(root), "# stub\n");
  const fake = fakeSpawn("something went wrong\n", 1);
  const r = await runJumpPatch({ appRoot: root, hanaHome: "X:/h", action: "status", spawnProcess: fake.fn });
  assert.equal(r.ok, false);
  assert.match(String(r.error), /something went wrong/);
  fs.rmSync(root, { recursive: true, force: true });
});
