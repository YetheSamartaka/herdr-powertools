import assert from "node:assert/strict";
import test from "node:test";
import { startOptions, commandLine, closedChat, reopen } from "./codex-tab.mjs";
const id = "11111111-2222-4333-8444-555555555555", old = "11111111-0000-4333-8444-555555555555";
const hint = chat => `To continue this session, run:\n  codex resume ${chat}\nPS C:\\x> `;
test("options are kept, a chat id and a prompt are not", () => {
  const js = "C:/npm/node_modules/@openai/codex/bin/codex.js";
  assert.deepEqual(startOptions(["node", js, "--no-daemon", "-s", "read-only", "resume", old, "fix it"]), ["--no-daemon", "-s", "read-only"]);
  assert.deepEqual(startOptions(["node", js]), ["--no-daemon"]);
  assert.equal(commandLine(["-c", "a='b c'"], "powershell.exe"), "codex -c 'a=''b c'''");
  assert.equal(commandLine(["-c", "a='b c'"], "bash"), "codex -c 'a='\\''b c'\\'''");
});
test("only the id printed as Codex closed is taken", () => {
  assert.equal(closedChat("", hint(id)), id);
  assert.equal(closedChat(hint(old), hint(old) + hint(id)), id);
  assert.equal(closedChat(hint(old), hint(old) + "PS>"), null);
});
// A terminal that closes Codex after `presses` presses.
function fake({ state = "idle", presses = 1, chat = id } = {}) {
  const calls = [], t = { on: true, state };
  const hc = async args => {
    calls.push(args.join(" "));
    if (args[0] === "get") return JSON.stringify({ state: "live", status: t.on ? { app: "codex", state: t.state } : null, foreground: t.on ? { pid: 9, name: "node.exe", argv: ["node", "codex.js", "--no-daemon"] } : { name: "powershell.exe" } });
    if (args[0] === "read") return t.on ? "" : chat ? hint(chat) : "PS>";
    if (args[0] === "keys" && --presses === 0) t.on = false;
    if (args[0] === "send") t.on = true;
    return "";
  };
  return { calls, hc, wait: async () => {} };
}
test("a chat reopens in its tab, also at a usage limit, or with a draft or a dialog open", async () => {
  for (const [presses, state] of [[1, "idle"], [2, "done"], [3, "error"]]) {
    const f = fake({ presses, state }); let changed = 0;
    assert.deepEqual(await reopen({ terminal: "t7", acct: "a", change: async () => { changed++; }, ...f }), { terminal: "t7", fresh: false });
    assert.equal(changed, 1);
    assert.ok(f.calls.includes(`send t7 codex --no-daemon resume ${id}`));
    assert.equal(f.calls.at(-1), "label t7 codex.account=a codex.pid=9");
  }
  const empty = fake({ chat: null });
  assert.equal((await reopen({ terminal: "t7", acct: "a", change: async () => {}, ...empty })).fresh, true);
  assert.ok(empty.calls.includes("send t7 codex --no-daemon"));
});
test("a busy chat and a refused change leave everything as it is", async () => {
  for (const state of ["working", "blocked"]) {
    const f = fake({ state });
    await assert.rejects(reopen({ terminal: "t7", acct: "a", change: async () => assert.fail("changed"), ...f }), /busy/);
    assert.equal(f.calls.some(c => /^(keys|send)/.test(c)), false);
  }
  const f = fake();
  await assert.rejects(reopen({ terminal: "t7", acct: "a", change: async () => { throw new Error("no sign-in"); }, ...f }), /no sign-in/);
  assert.equal(f.calls.some(c => /^(keys|send)/.test(c)), false);
});
