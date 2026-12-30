import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  switchCodexAccount,
  formatSecurityAddCommand,
  parseCredentialsStore,
  detectKeychainUse,
} from "./codex-switch.mjs";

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

test("security -i command uses single-line JSON with quotes and backslashes escaped", () => {
  const cmd = formatSecurityAddCommand("cli|0123456789abcdef", {
    OPENAI_API_KEY: null,
    tokens: { id_token: 'id"1\\2\n3', access_token: "acc", refresh_token: "ref", account_id: "acct-work" },
  });
  assert.equal(cmd.endsWith("\n"), true);
  assert.equal(cmd.slice(0, -1).includes("\n"), false);
  assert.match(cmd, /^add-generic-password -U -s "Codex Auth" -a "cli\|0123456789abcdef" -w "/);
  assert.ok(cmd.includes('\\"tokens\\"'));
  assert.ok(cmd.includes('\\\\n3'));
});

test("parseCredentialsStore reads top-level cli_auth_credentials_store and ignores sections/comments", () => {
  assert.equal(parseCredentialsStore('cli_auth_credentials_store = "keyring" # macOS\n'), "keyring");
  assert.equal(parseCredentialsStore("cli_auth_credentials_store = 'file'\n"), "file");
  assert.equal(parseCredentialsStore('# cli_auth_credentials_store = "keyring"\n[profiles.work]\ncli_auth_credentials_store = "keyring"\n'), null);
});

test("macOS keychain sync reports failure, retries on already-switched auth.json, and skips file store", async (t) => {
  const { home } = fixture(t);
  const macDir = path.join(home, "Library", "Application Support", "Code", "User", "globalStorage", "wannanbigpig.codex-accounts-manager");
  fs.mkdirSync(macDir, { recursive: true });
  fs.copyFileSync(path.join(indexDir(home), "accounts-index.json"), path.join(macDir, "accounts-index.json"));

  // Explicit file store skips keychain even if probe would find something.
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'cli_auth_credentials_store = "file"\n');
  assert.equal(await detectKeychainUse(home, { platform: "darwin", probe: async () => true }), false);
  let interactiveCalls = 0;
  const fileRes = await switchCodexAccount(digest("acct-work"), {
    home, customHome: true, platform: "darwin",
    probe: async () => true,
    runInteractive: async () => { interactiveCalls++; },
  });
  assert.deepEqual(fileRes, { ok: true });
  assert.equal(interactiveCalls, 0);

  // Keyring store: failed keychain write returns ok:false, and retrying repairs it on the already path.
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
  assert.equal(await detectKeychainUse(home, { platform: "darwin", probe: async () => false }), true);
  let failKeychain = true;
  const commands = [];
  const runInteractive = async (cmd) => {
    commands.push(cmd);
    if (failKeychain) throw new Error("locked");
  };
  const failed = await switchCodexAccount(digest("acct-personal"), {
    home, customHome: true, platform: "darwin", probe: async () => false, runInteractive,
  });
  assert.equal(failed.ok, false);
  assert.equal(commands.length, 1);
  // auth.json already holds acct-personal, so retrying must still re-sync the keychain.
  failKeychain = false;
  const retried = await switchCodexAccount(digest("acct-personal"), {
    home, customHome: true, platform: "darwin", probe: async () => false, runInteractive,
  });
  assert.deepEqual(retried, { ok: true, already: true });
  assert.equal(commands.length, 2);
  assert.ok(commands[1].includes("personal-secret-access"));
});

test("the keychain counts only when Codex is set to use it", async (t) => {
  const { home } = fixture(t);
  const config = path.join(home, ".codex", "config.toml");
  const uses = (found) => detectKeychainUse(home, { platform: "darwin", probe: async () => found });
  // Codex's default is the file: an entry left from before must not block a switch.
  assert.equal(await uses(true), false);
  fs.writeFileSync(config, 'cli_auth_credentials_store = "auto"\n');
  assert.equal(await uses(true), true);
  assert.equal(await uses(false), false);
});

test("a sign-in too long for security -i is refused before either store changes", async (t) => {
  const { home } = fixture(t);
  const macDir = path.join(home, "Library", "Application Support", "Code", "User", "globalStorage", "wannanbigpig.codex-accounts-manager");
  fs.mkdirSync(macDir, { recursive: true });
  if (indexDir(home) !== macDir) fs.copyFileSync(path.join(indexDir(home), "accounts-index.json"), path.join(macDir, "accounts-index.json"));
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
  const mirrorFile = path.join(home, ".ai_deck", "accounts", "codex", "accounts", "codex_work.json");
  fs.writeFileSync(mirrorFile, fs.readFileSync(mirrorFile, "utf8").replace("work-secret-access", "x".repeat(5000)));
  const authPath = path.join(home, ".codex", "auth.json");
  const before = fs.readFileSync(authPath, "utf8");
  let calls = 0;
  const result = await switchCodexAccount(digest("acct-work"), {
    home, customHome: true, platform: "darwin", runInteractive: async () => { calls++; },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /too long/);
  assert.equal(calls, 0);
  assert.equal(fs.readFileSync(authPath, "utf8"), before);
});

test("switching away from an API key or unsaved sign-in backs up auth.json before overwriting", async (t) => {
  const { home } = fixture(t);
  const authPath = path.join(home, ".codex", "auth.json");
  const apiAuth = JSON.stringify({ OPENAI_API_KEY: "sk-test-key", tokens: null });
  fs.writeFileSync(authPath, apiAuth);
  const res = await switchCodexAccount(digest("acct-work"), { home, customHome: true, platform: process.platform });
  assert.deepEqual(res, { ok: true });
  const backups = fs.readdirSync(path.join(home, ".codex")).filter((f) => f.startsWith("auth.backup-"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(home, ".codex", backups[0]), "utf8"), apiAuth);
  // Switching between two mirrored accounts creates no extra backup.
  const res2 = await switchCodexAccount(digest("acct-personal"), { home, customHome: true, platform: process.platform });
  assert.deepEqual(res2, { ok: true });
  const backupsAfter = fs.readdirSync(path.join(home, ".codex")).filter((f) => f.startsWith("auth.backup-"));
  assert.equal(backupsAfter.length, 1);
});

test("overlapping switches serialize auth.json and keychain updates so both match", async (t) => {
  const { home } = fixture(t);
  const macDir = path.join(home, "Library", "Application Support", "Code", "User", "globalStorage", "wannanbigpig.codex-accounts-manager");
  fs.mkdirSync(macDir, { recursive: true });
  fs.copyFileSync(path.join(indexDir(home), "accounts-index.json"), path.join(macDir, "accounts-index.json"));
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
  let keychainPayload = null;
  let first = true;
  const runInteractive = async (cmd) => {
    const delay = first ? 60 : 5;
    first = false;
    await new Promise((resolve) => setTimeout(resolve, delay));
    const match = /-w "(.*)"\n$/.exec(cmd);
    keychainPayload = JSON.parse(match[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
  };
  const [r1, r2] = await Promise.all([
    switchCodexAccount(digest("acct-work"), { home, customHome: true, platform: "darwin", runInteractive }),
    switchCodexAccount(digest("acct-personal"), { home, customHome: true, platform: "darwin", runInteractive }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  const finalAuth = JSON.parse(fs.readFileSync(path.join(home, ".codex", "auth.json"), "utf8"));
  assert.equal(keychainPayload.tokens.account_id, finalAuth.tokens.account_id);
});
