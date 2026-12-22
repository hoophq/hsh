/**
 * Keychain backend interface.
 *
 * Each backend stores a single string value (the JWT access token) under
 * a key scoped to the hsh state directory.  The interface is intentionally minimal
 * and synchronous-feeling at the call site — all I/O is async but callers
 * `await` them directly.
 *
 * Implementations:
 *   - MacOSKeychain   — macOS Keychain via `security` CLI (no native deps)
 *   - LinuxKeychain   — libsecret via `secret-tool` CLI
 *   - FileKeychain    — plaintext 0600 JSON file (fallback / CI / headless)
 *
 * Use `getKeychain()` from `./auto.ts` instead of constructing backends
 * directly — it handles platform detection and availability checks.
 */
export interface KeychainBackend {
  /** Recorded with the session so reads and logout use the same backend. */
  readonly id: KeychainBackendId;

  /** Human-readable name shown in debug/warning messages. */
  readonly name: string;

  /**
   * Store `value` under the hsh token slot.
   * Overwrites any existing value.
   */
  set(value: string): Promise<void>;

  /**
   * Retrieve the stored token, or `null` if absent / inaccessible.
   * Never throws — backend errors are treated as "no token".
   */
  get(): Promise<string | null>;

  /**
   * Remove the stored token.  Resolves when it is gone or was never there;
   * rejects when removal failed (permission, timeout, spawn failure), so a
   * caller never reports a logout that left the token behind.
   */
  delete(): Promise<void>;
}

/** Stable backend identifier, recorded in auth.json next to the session. */
export type KeychainBackendId = "macos" | "libsecret" | "file";
