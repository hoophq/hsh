import { join } from "path";
import { readFileSync, existsSync, unlinkSync } from "fs";
import { getHshDir } from "../config/store.ts";
import { safeWriteJson } from "../util/safe-write.ts";
import { getKeychain, keychainById } from "../keychain/auto.ts";
import type { KeychainBackend, KeychainBackendId } from "../keychain/interface.ts";
import { withSessionLock } from "./lock.ts";

/**
 * Token metadata persisted to auth.json.
 *
 * The actual token string is stored in the OS keychain (macOS Keychain,
 * libsecret on Linux, or a 0600 fallback file).  auth.json holds only
 * the non-sensitive metadata that drives expiry checks and the `hsh status`
 * display — it no longer contains the bearer token itself.
 *
 * Migration: if an existing auth.json still has a `token` field (written
 * by hsh < 0.3), saveToken() will silently migrate it to the keychain and
 * rewrite auth.json without the field.  getToken() also handles the old
 * format transparently during migration.
 */
export interface AuthData {
  expiresAt: string;
  email?: string;
  /**
   * Backend that holds the token.  Reads and logout use it even when the
   * auto-detected backend or HSH_KEYCHAIN_BACKEND has changed since.
   */
  backend?: KeychainBackendId;
  /**
   * Backends that held an earlier token whose removal failed.  They stay
   * recorded until it is removed: the next save and logout retry it.
   */
  staleBackends?: KeychainBackendId[];
}

/** Shape of the legacy auth.json that included the token inline. */
interface LegacyAuthData extends AuthData {
  token?: string;
}

function getAuthPath(): string {
  return join(getHshDir(), "auth.json");
}

/**
 * Where this session's token lives: the backend recorded when it was
 * saved, or the selected one for a session saved before that was recorded.
 */
function sessionKeychain(meta: AuthData | null): KeychainBackend {
  return isBackendId(meta?.backend) ? keychainById(meta.backend) : getKeychain();
}

function isBackendId(id: unknown): id is KeychainBackendId {
  return id === "macos" || id === "libsecret" || id === "file";
}

/** Backends that may still hold an older token, other than `current`. */
function staleBackends(meta: AuthData | null, current: KeychainBackendId): KeychainBackendId[] {
  const recorded = Array.isArray(meta?.staleBackends) ? meta.staleBackends.filter(isBackendId) : [];
  const previous = isBackendId(meta?.backend) ? meta.backend : current;
  return [...new Set([previous, ...recorded])].filter((id) => id !== current);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** auth.json as stored, including a legacy inline token. */
function readAuthFile(): LegacyAuthData | null {
  const path = getAuthPath();
  if (!existsSync(path)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as LegacyAuthData;
  } catch {
    return null;
  }
}

export function getAuthData(): AuthData | null {
  const parsed = readAuthFile();
  if (!parsed) return null;
  // Strip the legacy token field from the in-memory view.
  const { token: _ignored, ...rest } = parsed;
  return rest;
}

export async function getToken(): Promise<string | null> {
  // No auth.json → not logged in, even if a keychain still holds a token.
  let meta = readAuthFile();
  if (!meta) return null;

  // --- Legacy migration path ---
  // If auth.json still carries the token (written by hsh < 0.3), try to
  // migrate it to the keychain.  If migration succeeds the token is now in
  // the keychain and we fall through to the normal read below.  If it fails
  // (keychain unavailable, daemon down, …) we return the legacy inline token
  // directly so the user is never locked out — the migration will be retried
  // on the next invocation.
  if (meta.token) {
    const migrated = await migrateFromLegacy();
    if (!migrated) {
      // Migration failed — return the legacy token directly to keep the
      // user authenticated.  Expiry check still applies.
      if (isTokenExpired(meta)) return null;
      return meta.token;
    }
    // Re-read: the migration rewrote auth.json, or a logout that held the
    // lock first removed it.
    meta = getAuthData();
    if (!meta) return null;
  }

  if (isTokenExpired(meta)) {
    return null;
  }

  return sessionKeychain(meta).get();
}

/**
 * Store a session: the token in the selected backend, the metadata in
 * auth.json.  Holds the session lock so concurrent saves cannot pair one
 * save's token with another's expiry.
 */
export async function saveToken(token: string, expiresAt: string, email?: string): Promise<void> {
  await withSessionLock(async () => {
    const meta = getAuthData();
    const keychain = getKeychain();
    // set() overwrites the session's token when it stays in this backend:
    // keep it to put back if auth.json cannot be written.
    const replaced = meta && sessionKeychain(meta).id === keychain.id ? await keychain.get() : null;
    await keychain.set(token);

    // Persist only the non-sensitive metadata to auth.json.  Older tokens in
    // other backends stay recorded until removed, so logout still finds them.
    const data: AuthData = { expiresAt, ...(email ? { email } : {}), backend: keychain.id };
    const stale = staleBackends(meta, keychain.id);
    try {
      writeAuthFile(data, stale);
    } catch (err) {
      // auth.json still describes the previous session: leave the keychain
      // matching it instead of holding a token nothing points at.
      try {
        await (replaced !== null ? keychain.set(replaced) : keychain.delete());
      } catch (undo) {
        throw new Error(`${errorText(err)}; the new token also stayed in ${keychain.name}: ${errorText(undo)}`);
      }
      throw err;
    }

    if (stale.length === 0) return;
    const remaining: KeychainBackendId[] = [];
    for (const id of stale) {
      const backend = keychainById(id);
      try {
        await backend.delete();
      } catch (err) {
        remaining.push(id);
        console.error(`[hsh] Could not remove the previous token from ${backend.name}: ${errorText(err)}`);
      }
    }
    if (remaining.length < stale.length) writeAuthFile(data, remaining);
  });
}

function writeAuthFile(data: AuthData, stale: KeychainBackendId[]): void {
  safeWriteJson(getAuthPath(), stale.length > 0 ? { ...data, staleBackends: stale } : data, { mode: 0o600 });
}

/**
 * Remove the session.  Throws when a credential could not be removed, so
 * logout never reports success while a token is still usable.  When a
 * recorded backend fails to delete, auth.json is kept: it names the
 * backends a retried `hsh logout` must clear.
 */
export async function clearToken(): Promise<void> {
  await withSessionLock(async () => {
    const meta = getAuthData();
    const current = sessionKeychain(meta);
    const backends = [current, ...staleBackends(meta, current.id).map(keychainById)];
    const failures: string[] = [];

    for (const keychain of backends) {
      try {
        await keychain.delete();
      } catch (err) {
        failures.push(`${keychain.name}: ${errorText(err)}`);
      }
    }
    const tokensCleared = failures.length === 0;

    // Without a recorded backend (legacy inline token) the two steps are
    // independent: auth.json itself may hold the token.
    if (tokensCleared || !meta?.backend) {
      try {
        unlinkSync(getAuthPath());
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          failures.push(`auth.json: ${errorText(err)}`);
        }
      }
    }

    if (failures.length > 0) {
      throw new Error(`could not clear local credentials (${failures.join("; ")})`);
    }
  });
}

export async function isAuthenticated(): Promise<boolean> {
  return (await getToken()) !== null;
}

function isTokenExpired(auth: AuthData): boolean {
  const expiresAt = new Date(auth.expiresAt);
  const now = new Date();
  // Consider expired 60s before actual expiry for safety margin.
  return now.getTime() >= expiresAt.getTime() - 60_000;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payload = Buffer.from(parts[1], "base64url").toString("utf-8");
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

export async function saveTokenFromJwt(token: string): Promise<void> {
  const payload = decodeJwtPayload(token);
  let expiresAt: string;
  let email: string | undefined;

  if (payload?.exp && typeof payload.exp === "number") {
    expiresAt = new Date(payload.exp * 1000).toISOString();
  } else {
    // Default to 24h if no exp claim.
    expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  }

  if (payload?.email && typeof payload.email === "string") {
    email = payload.email;
  }

  await saveToken(token, expiresAt, email);
}

/**
 * Migrate a legacy auth.json (which carries the token inline) to the keychain.
 * Rewrites auth.json without the token field on success.
 *
 * Returns true if migration succeeded, false if it failed (caller must fall
 * back to the legacy inline token so the user is never locked out).
 *
 * Called automatically by getToken() when it detects the old format.
 */
async function migrateFromLegacy(): Promise<boolean> {
  try {
    await withSessionLock(async () => {
      // Re-read under the lock: another process may have migrated the
      // token or logged out since getToken() read auth.json.
      const legacy = readAuthFile();
      if (!legacy?.token) return;
      const keychain = getKeychain();
      await keychain.set(legacy.token);
      const { token: _dropped, ...meta } = legacy;
      safeWriteJson(getAuthPath(), { ...meta, backend: keychain.id }, { mode: 0o600 });
    });
    return true;
  } catch {
    // Keychain unavailable, write failed or lock timed out — leave
    // auth.json intact.  Caller will use the legacy inline token for
    // this session.
    return false;
  }
}
