import { join } from "path";
import { readFileSync, existsSync, unlinkSync } from "fs";
import { getHshDir } from "../config/store.ts";
import { safeWriteJson } from "../util/safe-write.ts";
import { getKeychain, keychainById } from "../keychain/auto.ts";
import type { KeychainBackend, KeychainBackendId } from "../keychain/interface.ts";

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
  switch (meta?.backend) {
    case "macos":
    case "libsecret":
    case "file":
      return keychainById(meta.backend);
    default:
      return getKeychain();
  }
}

export function getAuthData(): AuthData | null {
  const path = getAuthPath();
  if (!existsSync(path)) {
    return null;
  }
  try {
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw) as LegacyAuthData;
    // Strip the legacy token field from the in-memory view.
    const { token: _ignored, ...rest } = parsed;
    return rest;
  } catch {
    return null;
  }
}

export async function getToken(): Promise<string | null> {
  // First, check whether we even have metadata (fast path: no auth.json → not logged in).
  const path = getAuthPath();
  if (!existsSync(path)) {
    // But also check the keychain — a migrate-in-progress or partial state
    // could leave a token without metadata.  Treat as "not authenticated".
    return null;
  }

  let meta: LegacyAuthData;
  try {
    const raw = readFileSync(path, "utf-8");
    meta = JSON.parse(raw) as LegacyAuthData;
  } catch {
    return null;
  }

  // --- Legacy migration path ---
  // If auth.json still carries the token (written by hsh < 0.3), try to
  // migrate it to the keychain.  If migration succeeds the token is now in
  // the keychain and we fall through to the normal read below.  If it fails
  // (keychain unavailable, daemon down, …) we return the legacy inline token
  // directly so the user is never locked out — the migration will be retried
  // on the next invocation.
  if (meta.token) {
    const migrated = await migrateFromLegacy(meta);
    if (!migrated) {
      // Migration failed — return the legacy token directly to keep the
      // user authenticated.  Expiry check still applies.
      if (isTokenExpired(meta)) return null;
      return meta.token;
    }
    // Migration succeeded; fall through to the keychain read below.
  }

  if (isTokenExpired(meta)) {
    return null;
  }

  return sessionKeychain(meta).get();
}

export async function saveToken(token: string, expiresAt: string, email?: string): Promise<void> {
  const previous = sessionKeychain(getAuthData());
  const keychain = getKeychain();
  await keychain.set(token);

  // Persist only the non-sensitive metadata to auth.json.
  const data: AuthData = { expiresAt, ...(email ? { email } : {}), backend: keychain.id };
  safeWriteJson(getAuthPath(), data, { mode: 0o600 });

  // The backend changed since the last save: the old token must not stay
  // behind where nothing points at it anymore.
  if (previous.id !== keychain.id) {
    try {
      await previous.delete();
    } catch (err) {
      console.error(
        `[hsh] Could not remove the previous token from ${previous.name}: ` +
        (err instanceof Error ? err.message : String(err)),
      );
    }
  }
}

/**
 * Remove the session.  Throws when a credential could not be removed, so
 * logout never reports success while a token is still usable.  When the
 * recorded backend fails to delete, auth.json is kept: it names the
 * backend a retried `hsh logout` must clear.
 */
export async function clearToken(): Promise<void> {
  const meta = getAuthData();
  const keychain = sessionKeychain(meta);
  const failures: string[] = [];

  let tokenCleared = true;
  try {
    await keychain.delete();
  } catch (err) {
    tokenCleared = false;
    failures.push(`${keychain.name}: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Without a recorded backend (legacy inline token) the two steps are
  // independent: auth.json itself may hold the token.
  if (tokenCleared || !meta?.backend) {
    try {
      unlinkSync(getAuthPath());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        failures.push(`auth.json: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(`could not clear local credentials (${failures.join("; ")})`);
  }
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
async function migrateFromLegacy(legacy: LegacyAuthData): Promise<boolean> {
  if (!legacy.token) return true;
  try {
    const keychain = getKeychain();
    await keychain.set(legacy.token);
    const { token: _dropped, ...meta } = legacy;
    safeWriteJson(getAuthPath(), { ...meta, backend: keychain.id }, { mode: 0o600 });
    return true;
  } catch {
    // Keychain unavailable or write failed — leave auth.json intact.
    // Caller will use the legacy inline token for this session.
    return false;
  }
}
