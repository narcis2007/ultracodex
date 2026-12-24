// Every script that has a command line must also run when it is started through a symlink or a Windows junction.
// Before 24.12.2026 they compared argv[1] (the link's path) with import.meta.url (the real path), did nothing and
// exited 0: the MCP server closed at once and the relay guard let every command pass.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ucx-link-"));
const link = path.join(dir, "repo");
fs.symlinkSync(ROOT, link, "junction"); // the type only matters on Windows; a junction needs no admin rights
test.after(() => {
  fs.unlinkSync(link);
  fs.rmSync(dir, { recursive: true, force: true });
});

const run = (script, args = [], { input = "", env = {} } = {}) =>
  spawnSync(process.execPath, [path.join(link, ...script.split("/")), ...args], {
    input,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, ...env },
  });

test("codex-node.mjs runs through a link", () => {
  const r = run("plugins/ultracodex/scripts/codex-node.mjs", ["--help"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ultracodex runner \d+\.\d+\.\d+/);
});

test("mcp-server.mjs answers initialize through a link", () => {
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
  const r = run("plugins/ultracodex/scripts/mcp-server.mjs", [], { input: JSON.stringify(init) + "\n" });
  assert.match(r.stdout, /"serverInfo":\{"name":"ultracodex"/, r.stderr);
});

test("relay-guard.mjs still denies through a link", () => {
  const input = JSON.stringify({ agent_type: "ultracodex:codex-relay", tool_name: "Bash", tool_input: { command: "echo not-the-runner" } });
  const r = run("plugins/ultracodex/scripts/relay-guard.mjs", [], { input });
  assert.match(r.stdout, /"permissionDecision":"deny"/, r.stderr);
});

test("session-start.mjs writes the owner line through a link", () => {
  const envFile = path.join(dir, "env.sh");
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const r = run("plugins/ultracodex/scripts/session-start.mjs", [], { input: JSON.stringify({ session_id: id }), env: { CLAUDE_ENV_FILE: envFile } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(envFile, "utf8"), `export ULTRACODEX_OWNER=${id}\n`);
});

test("tools/build.mjs --check reports through a link", () => {
  const r = run("tools/build.mjs", ["--check"]);
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(r.stdout.trim(), "", "build.mjs --check printed nothing: it did not run");
});
