import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { accountAt, family, look, reference } from "./agent-session.mjs";
const id = "11111111-2222-4333-8444-555555555555";
test("the account is the one signed in when Codex started", () => {
  const limits = { codexAcct: "b", codexSince: 200, codexPast: [["a", null, 100], ["c", 100, 200]] };
  assert.deepEqual([50, 100, 150, 250].map(at => accountAt(at, limits, null)), ["a", "c", "c", "b"]);
  assert.equal(accountAt(350, limits, { acct: "d", since: 300 }), "d");
  assert.equal(accountAt(250, limits, { acct: "d", since: 300 }), "b");
  assert.equal(accountAt(50, null, null), null);
});
test("a process older than its parent is not its child", () => {
  const all = new Map([[1, { parent: 0, start: 10 }], [2, { parent: 1, start: 20 }], [3, { parent: 2, start: 30 }], [4, { parent: 1, start: 5 }]]);
  assert.deepEqual(family(all, 1), [1, 2, 3]);
});
test("a chat is found through the shell it runs in; a label of an earlier Codex is not used", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-")); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true }); fs.writeFileSync(path.join(home, file), text); };
  put(".claude/sessions/2.json", JSON.stringify({ sessionId: id })); put(`.claude/projects/p/${id}.jsonl`, "");
  const all = new Map([[1, { parent: 0, start: 10 }], [2, { parent: 1, start: 20 }]]), table = async () => all;
  const hc = info => async () => JSON.stringify({ pid: 1, ...info });
  const found = await look("t1", { home, table, hc: hc({ status: { app: "claude-code" }, foreground: { pid: 1 } }) });
  assert.equal(found.text, `Claude Code session ${id} · claude --resume ${id} · ${path.join(home, ".claude", "projects", "p", id + ".jsonl")}`);
  put(".local/state/herdr-usage/limits.json", JSON.stringify({ codexAcct: "now", codexSince: 15, codexPast: [] }));
  const codex = pid => look("t1", { home, table, hc: hc({ status: { app: "codex" }, foreground: { pid: 2, argv: ["codex", "resume", id] }, labels: { "codex.account": "labelled", "codex.pid": pid } }) });
  assert.deepEqual([(await codex("2")).acct, (await codex("7")).acct], ["labelled", "now"]);
  assert.equal((await codex("2")).text, reference({ app: "Codex", id, link: `codex://threads/${id}` }));
});
