// Switch the local Codex login to a saved personal or work account.
// The VS Code Codex Accounts Manager keeps quota summaries in its index and the
// matching sign-in in the AiDeck mirror. This script reads that sign-in only to
// write ~/.codex/auth.json. It prints { ok } or { ok: false, error } and never
// prints tokens, emails, or account ids.
//
//   node codex-switch.mjs --acct <digest> [--home <dir>]

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DIGEST = /^[0-9a-f]{64}$/;
const SAFE_ID = /^[A-Za-z0-9._-]{1,80}$/;

const accountDigest = (id) => createHash("sha256").update(`agent-usage-account:codex:${id}`).digest("hex");

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i < 0) return null;
  const value = process.argv[i + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
}

function rejectUnknownArgs() {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--acct" || args[i] === "--home") { i++; continue; }
    throw new Error("unknown flag");
  }
}

function fail(error) {
  process.stdout.write(JSON.stringify({ ok: false, error }));
  process.exitCode = 1;
}

function readJson(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 8_000_000) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function vscodeIndex(home, customHome) {
  if (process.platform === "win32") {
    return path.join(home, "AppData", "Roaming", "Code", "User", "globalStorage", "wannanbigpig.codex-accounts-manager", "accounts-index.json");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Code", "User", "globalStorage", "wannanbigpig.codex-accounts-manager", "accounts-index.json");
  }
  const configHome = customHome ? path.join(home, ".config") : (process.env.XDG_CONFIG_HOME || path.join(home, ".config"));
  return path.join(configHome, "Code", "User", "globalStorage", "wannanbigpig.codex-accounts-manager", "accounts-index.json");
}

function aideckRoot(home, customHome) {
  if (!customHome) {
    const env = process.env.AIDECK_DATA_DIR?.trim();
    if (env) return env.replace(/^['"]|['"]$/g, "");
  }
  return path.join(home, ".ai_deck");
}

function tokensOf(doc) {
  const source = doc?.tokens && typeof doc.tokens === "object" ? doc.tokens : doc;
  const id = source?.id_token ?? source?.idToken;
  const access = source?.access_token ?? source?.accessToken;
  const refresh = source?.refresh_token ?? source?.refreshToken;
  const accountId = source?.account_id ?? source?.accountId ?? doc?.account_id;
  if (![id, access, refresh, accountId].every((value) => typeof value === "string" && value)) return null;
  return { id, access, refresh, accountId };
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function syncCodexKeychain(home, content) {
  if (process.platform !== "darwin") return;
  try {
    const codexHome = path.join(home, ".codex");
    let resolved = codexHome;
    try { resolved = fs.realpathSync(codexHome); } catch {}
    const account = `cli|${createHash("sha256").update(resolved).digest("hex").slice(0, 16)}`;
    await execFileAsync("security", ["add-generic-password", "-U", "-s", "Codex Auth", "-a", account, "-w", content]);
  } catch {
    // Codex on macOS prefers the keychain. A failed sync still leaves auth.json switched.
  }
}

async function main() {
  rejectUnknownArgs();
  const digest = arg("--acct");
  if (!DIGEST.test(digest ?? "")) return fail("That Codex account is not saved.");
  const customHome = arg("--home");
  const home = customHome || os.homedir();
  const indexPath = vscodeIndex(home, Boolean(customHome));
  const index = readJson(indexPath);
  const account = (Array.isArray(index?.accounts) ? index.accounts : []).find((item) =>
    typeof item?.accountId === "string" && item.accountId && accountDigest(item.accountId) === digest);
  if (!account || typeof account.id !== "string" || !SAFE_ID.test(account.id)) return fail("That Codex account is not saved.");
  const mirror = readJson(path.join(aideckRoot(home, Boolean(customHome)), "accounts", "codex", "accounts", `${account.id}.json`));
  const tokens = tokensOf(mirror);
  if (!tokens || accountDigest(tokens.accountId) !== digest) {
    return fail("No saved sign-in for that account. Switch it once in Codex Accounts Manager, then try again.");
  }
  const authPath = path.join(home, ".codex", "auth.json");
  const current = readJson(authPath);
  const currentId = current?.tokens?.account_id;
  if (typeof currentId === "string" && currentId && accountDigest(currentId) === digest) {
    process.stdout.write(JSON.stringify({ ok: true, already: true }));
    return;
  }
  const auth = {
    OPENAI_API_KEY: null,
    tokens: {
      id_token: tokens.id,
      access_token: tokens.access,
      refresh_token: tokens.refresh,
      account_id: tokens.accountId,
    },
    last_refresh: new Date().toISOString(),
  };
  const text = JSON.stringify(auth, null, 2);
  writeAtomic(authPath, text);
  await syncCodexKeychain(home, text);
  if (index && Array.isArray(index.accounts)) {
    index.currentAccountId = account.id;
    for (const item of index.accounts) if (item && typeof item === "object") item.isActive = item.id === account.id;
    try { writeAtomic(indexPath, JSON.stringify(index, null, 2)); } catch {}
  }
  const currentPath = path.join(aideckRoot(home, Boolean(customHome)), "accounts", "codex", "current.json");
  if (fs.existsSync(path.dirname(currentPath))) {
    try { writeAtomic(currentPath, JSON.stringify({ id: account.id, updated_at: Date.now() }, null, 2)); } catch {}
  }
  process.stdout.write(JSON.stringify({ ok: true }));
}

main().catch(() => fail("Could not switch the Codex account."));
