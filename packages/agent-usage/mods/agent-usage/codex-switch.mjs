// Switch the local Codex login to a saved personal or work account.
// The VS Code Codex Accounts Manager keeps quota summaries in its index and the
// matching sign-in in the AiDeck mirror. This script reads that sign-in only to
// write ~/.codex/auth.json (and sync macOS keychain when Codex uses it). It
// prints { ok } or { ok: false, error } and never prints tokens, emails, or
// account ids.
//
//   node codex-switch.mjs --acct <digest> [--home <dir>]

import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DIGEST = /^[0-9a-f]{64}$/;
const SAFE_ID = /^[A-Za-z0-9._-]{1,80}$/;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;
// `security -i` reads a line into a 4096-byte buffer and stores what fits of a longer one.
const SECURITY_LINE_BYTES = 4094;
const KEYCHAIN_TOO_LONG = "This sign-in is too long for the macOS keychain tool. Switch it in Codex Accounts Manager instead.";

export const accountDigest = (id) => createHash("sha256").update(`agent-usage-account:codex:${id}`).digest("hex");

function arg(argv, name) {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const value = argv[i + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
}

function rejectUnknownArgs(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--acct" || argv[i] === "--home") { i++; continue; }
    throw new Error("unknown flag");
  }
}

function readText(file, maxBytes = 8_000_000) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > maxBytes) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readJson(file) {
  const raw = readText(file);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function vscodeIndex(home, customHome, platform = process.platform) {
  if (platform === "win32") {
    return path.join(home, "AppData", "Roaming", "Code", "User", "globalStorage", "wannanbigpig.codex-accounts-manager", "accounts-index.json");
  }
  if (platform === "darwin") {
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
  fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Parse top-level `cli_auth_credentials_store` from ~/.codex/config.toml.
export function parseCredentialsStore(tomlText) {
  if (typeof tomlText !== "string") return null;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[")) break; // Top-level keys precede table headers.
    const match = /^cli_auth_credentials_store\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(trimmed);
    if (match) {
      const value = (match[1] ?? match[2] ?? "").trim().toLowerCase();
      if (value === "file" || value === "keyring" || value === "auto") return value;
    }
  }
  return null;
}

export function codexKeychainAccount(home) {
  const codexHome = path.join(home, ".codex");
  let resolved = codexHome;
  try { resolved = fs.realpathSync(codexHome); } catch {}
  return `cli|${createHash("sha256").update(resolved).digest("hex").slice(0, 16)}`;
}

// Escape a value for a double-quoted argument in `security -i` stdin mode.
// Single-line JSON guarantees no raw line breaks that would terminate the command early.
export function formatSecurityAddCommand(account, authObject) {
  const esc = (value) => String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const compact = typeof authObject === "string" ? JSON.stringify(JSON.parse(authObject)) : JSON.stringify(authObject);
  return `add-generic-password -U -s "Codex Auth" -a "${esc(account)}" -w "${esc(compact)}"\n`;
}

async function defaultSecurityProbe(account) {
  try {
    await execFileAsync("security", ["find-generic-password", "-s", "Codex Auth", "-a", account], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

async function defaultSecurityInteractive(command) {
  return new Promise((resolve, reject) => {
    const child = spawn("security", ["-i"], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      done(reject, new Error("keychain timeout"));
    }, 10_000);
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (err) => done(reject, err));
    child.on("close", (code) => {
      // `security -i` can exit 0 on EOF even when an interactive command fails,
      // reporting the error on stderr.
      if (code !== 0 || stderr.trim()) return done(reject, new Error("keychain command failed"));
      done(resolve);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(command);
  });
}

// Codex keeps its login in auth.json unless `cli_auth_credentials_store` says otherwise. "auto"
// reads the keychain first, so it only matters there while an entry exists.
export async function detectKeychainUse(home, { platform = process.platform, probe = defaultSecurityProbe } = {}) {
  if (platform !== "darwin") return false;
  const configText = readText(path.join(home, ".codex", "config.toml"), 1_000_000);
  const store = parseCredentialsStore(configText);
  if (store === "keyring") return true;
  return store === "auto" && Boolean(await probe(codexKeychainAccount(home)));
}

export const fitsKeychain = (home, authObject) =>
  Buffer.byteLength(formatSecurityAddCommand(codexKeychainAccount(home), authObject)) - 1 <= SECURITY_LINE_BYTES;

export async function syncCodexKeychain(home, authObject, { platform = process.platform, runInteractive = defaultSecurityInteractive } = {}) {
  if (platform !== "darwin") return;
  const command = formatSecurityAddCommand(codexKeychainAccount(home), authObject);
  await runInteractive(command);
}

async function withSwitchLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockDir = path.join(dir, ".herdr-codex-switch.lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      break;
    } catch (error) {
      // Windows answers EPERM or EBUSY while another run's lock is being removed.
      if (!["EEXIST", "EPERM", "EBUSY"].includes(error?.code)) throw error;
      if (Date.now() >= deadline) return { ok: false, error: "Another Codex account switch is in progress." };
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > LOCK_STALE_MS) fs.rmSync(lockDir, { recursive: true, force: true });
      } catch { /* The other run just finished. */ }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
  }
}

function hasMirrorForAccount(index, mirrorDir, digest) {
  const accounts = Array.isArray(index?.accounts) ? index.accounts : [];
  for (const item of accounts) {
    if (typeof item?.accountId !== "string" || !item.accountId || accountDigest(item.accountId) !== digest) continue;
    if (typeof item.id !== "string" || !SAFE_ID.test(item.id)) continue;
    const mirror = readJson(path.join(mirrorDir, `${item.id}.json`));
    const tokens = tokensOf(mirror);
    if (tokens && accountDigest(tokens.accountId) === digest) return true;
  }
  return false;
}

function backupUnsavedAuth(authPath, rawCurrent, current, index, mirrorDir) {
  if (rawCurrent === null || !rawCurrent.trim()) return null;
  const hasApiKey = typeof current?.OPENAI_API_KEY === "string" && current.OPENAI_API_KEY.trim().length > 0;
  const currentTokens = tokensOf(current);
  const currentDigest = currentTokens ? accountDigest(currentTokens.accountId) : null;
  if (!hasApiKey && currentDigest && hasMirrorForAccount(index, mirrorDir, currentDigest)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(path.dirname(authPath), `auth.backup-${stamp}-${randomBytes(4).toString("hex")}.json`);
  fs.mkdirSync(path.dirname(backupPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(backupPath, rawCurrent, { flag: "wx", mode: 0o600 });
  return backupPath;
}

export async function switchCodexAccount(digest, {
  home,
  customHome = false,
  platform = process.platform,
  probe = defaultSecurityProbe,
  runInteractive = defaultSecurityInteractive,
} = {}) {
  if (!DIGEST.test(digest ?? "")) return { ok: false, error: "That Codex account is not saved." };
  const resolvedHome = home || os.homedir();
  const codexDir = path.join(resolvedHome, ".codex");
  return withSwitchLock(codexDir, async () => {
    const indexPath = vscodeIndex(resolvedHome, customHome, platform);
    const index = readJson(indexPath);
    const account = (Array.isArray(index?.accounts) ? index.accounts : []).find((item) =>
      typeof item?.accountId === "string" && item.accountId && accountDigest(item.accountId) === digest);
    if (!account || typeof account.id !== "string" || !SAFE_ID.test(account.id)) {
      return { ok: false, error: "That Codex account is not saved." };
    }
    const mirrorDir = path.join(aideckRoot(resolvedHome, customHome), "accounts", "codex", "accounts");
    const mirror = readJson(path.join(mirrorDir, `${account.id}.json`));
    const tokens = tokensOf(mirror);
    if (!tokens || accountDigest(tokens.accountId) !== digest) {
      return { ok: false, error: "No saved sign-in for that account. Switch it once in Codex Accounts Manager, then try again." };
    }
    const authPath = path.join(codexDir, "auth.json");
    const rawCurrent = readText(authPath);
    let current = null;
    if (rawCurrent !== null) {
      try { current = JSON.parse(rawCurrent); } catch { current = null; }
    }
    const usesKeychain = await detectKeychainUse(resolvedHome, { platform, probe });
    const syncIndexAndCurrent = () => {
      if (index && Array.isArray(index.accounts) && index.currentAccountId !== account.id) {
        index.currentAccountId = account.id;
        for (const item of index.accounts) if (item && typeof item === "object") item.isActive = item.id === account.id;
        try { writeAtomic(indexPath, JSON.stringify(index, null, 2)); } catch {}
      }
      const currentPath = path.join(aideckRoot(resolvedHome, customHome), "accounts", "codex", "current.json");
      if (fs.existsSync(path.dirname(currentPath))) {
        try { writeAtomic(currentPath, JSON.stringify({ id: account.id, updated_at: Date.now() }, null, 2)); } catch {}
      }
    };
    const currentId = current?.tokens?.account_id;
    const hasApiKey = typeof current?.OPENAI_API_KEY === "string" && current.OPENAI_API_KEY.trim().length > 0;
    if (!hasApiKey && typeof currentId === "string" && currentId && accountDigest(currentId) === digest) {
      if (usesKeychain) {
        const currentTokens = tokensOf(current);
        const payload = currentTokens ? current : {
          OPENAI_API_KEY: null,
          tokens: {
            id_token: tokens.id,
            access_token: tokens.access,
            refresh_token: tokens.refresh,
            account_id: tokens.accountId,
          },
          last_refresh: new Date().toISOString(),
        };
        if (!fitsKeychain(resolvedHome, payload)) return { ok: false, error: KEYCHAIN_TOO_LONG };
        try {
          await syncCodexKeychain(resolvedHome, payload, { platform, runInteractive });
        } catch {
          return { ok: false, error: "Could not update the Codex keychain entry." };
        }
        syncIndexAndCurrent();
      }
      return { ok: true, already: true };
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
    // Checked before anything is written, so both stores keep the account they have.
    if (usesKeychain && !fitsKeychain(resolvedHome, auth)) return { ok: false, error: KEYCHAIN_TOO_LONG };
    try {
      backupUnsavedAuth(authPath, rawCurrent, current, index, mirrorDir);
    } catch {
      return { ok: false, error: "Could not back up the current Codex sign-in before switching." };
    }
    const text = JSON.stringify(auth, null, 2);
    writeAtomic(authPath, text);
    if (usesKeychain) {
      try {
        await syncCodexKeychain(resolvedHome, auth, { platform, runInteractive });
      } catch {
        return { ok: false, error: "Could not update the Codex keychain entry." };
      }
    }
    syncIndexAndCurrent();
    return { ok: true };
  });
}

async function main() {
  const argv = process.argv.slice(2);
  rejectUnknownArgs(argv);
  const digest = arg(argv, "--acct");
  const customHome = arg(argv, "--home");
  const result = await switchCodexAccount(digest, { home: customHome || os.homedir(), customHome: Boolean(customHome) });
  process.stdout.write(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stdout.write(JSON.stringify({ ok: false, error: "Could not switch the Codex account." }));
    process.exitCode = 1;
  });
}
