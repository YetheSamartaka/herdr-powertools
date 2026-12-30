import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./codex-switch.mjs", import.meta.url));
const digest = (id) => createHash("sha256").update(`agent-usage-account:codex:${id}`).digest("hex");

function indexDir(home) {
  if (process.platform === "win32") return path.join(home, "AppData", "Roaming", "Code", "User", "globalStorage", "wannanbigpig.codex-accounts-manager");
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "Code", "User", "globalStorage", "wannanbigpig.codex-accounts-manager");
  return path.join(home, ".config", "Code", "User", "globalStorage", "wannanbigpig.codex-accounts-manager");
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "usage-codex-switch-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = indexDir(home);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(home, ".ai_deck", "accounts", "codex", "accounts"), { recursive: true });
  const writeAccount = (id, accountId, token) => {
    fs.writeFileSync(path.join(home, ".ai_deck", "accounts", "codex", "accounts", `${id}.json`), JSON.stringify({
      id, account_id: accountId,
      tokens: { id_token: `${token}-id`, access_token: `${token}-access`, refresh_token: `${token}-refresh`, account_id: accountId },
    }));
  };
  fs.writeFileSync(path.join(dir, "accounts-index.json"), JSON.stringify({
    currentAccountId: "codex_personal",
    accounts: [
      { id: "codex_personal", accountId: "acct-personal", accountName: "Personal", isActive: true },
      { id: "codex_work", accountId: "acct-work", accountName: "Work", isActive: false },
    ],
  }));
  writeAccount("codex_personal", "acct-personal", "personal-secret");
  writeAccount("codex_work", "acct-work", "work-secret");
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({
    tokens: { id_token: "personal-secret-id", access_token: "personal-secret-access", refresh_token: "personal-secret-refresh", account_id: "acct-personal" },
  }));
  const run = (acct) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [script, "--home", home, "--acct", acct], { encoding: "utf8" }) };
    } catch (error) {
      return { code: error.status ?? 1, out: String(error.stdout ?? "") };
    }
  };
  return { home, dir, run };
}

test("switching a saved Codex account writes that sign-in and prints no token", (t) => {
  const { home, dir, run } = fixture(t);
  const result = run(digest("acct-work"));
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.out), { ok: true });
  assert.equal(result.out.includes("secret"), false);
  assert.equal(result.out.includes("acct-work"), false);
  const auth = JSON.parse(fs.readFileSync(path.join(home, ".codex", "auth.json"), "utf8"));
  assert.equal(auth.tokens.account_id, "acct-work");
  assert.equal(auth.tokens.access_token, "work-secret-access");
  const index = JSON.parse(fs.readFileSync(path.join(dir, "accounts-index.json"), "utf8"));
  assert.equal(index.currentAccountId, "codex_work");
  assert.deepEqual(index.accounts.map((account) => [account.id, account.isActive]), [["codex_personal", false], ["codex_work", true]]);
});

test("a missing saved sign-in leaves the current Codex login alone", (t) => {
  const { home, run } = fixture(t);
  fs.rmSync(path.join(home, ".ai_deck", "accounts", "codex", "accounts", "codex_work.json"));
  const before = fs.readFileSync(path.join(home, ".codex", "auth.json"), "utf8");
  const result = run(digest("acct-work"));
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.out).ok, false);
  assert.equal(result.out.includes("secret"), false);
  assert.equal(fs.readFileSync(path.join(home, ".codex", "auth.json"), "utf8"), before);
});

test("an unknown flag does not switch Codex", (t) => {
  const { home, run } = fixture(t);
  const before = fs.readFileSync(path.join(home, ".codex", "auth.json"), "utf8");
  let code = 0, out = "";
  try {
    out = execFileSync(process.execPath, [script, "--home", home, "--check", "--acct", digest("acct-work")], { encoding: "utf8" });
  } catch (error) {
    code = error.status ?? 1;
    out = String(error.stdout ?? "");
  }
  assert.equal(code, 1);
  assert.equal(JSON.parse(out).ok, false);
  assert.equal(fs.readFileSync(path.join(home, ".codex", "auth.json"), "utf8"), before);
});

test("an unknown digest does not switch Codex", (t) => {
  const { home, run } = fixture(t);
  const before = fs.readFileSync(path.join(home, ".codex", "auth.json"), "utf8");
  const result = run(digest("acct-other"));
  assert.equal(result.code, 1);
  assert.equal(fs.readFileSync(path.join(home, ".codex", "auth.json"), "utf8"), before);
});
