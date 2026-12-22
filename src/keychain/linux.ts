import { spawnSync } from "child_process";
import type { KeychainBackend } from "./interface.ts";
import { profileKey } from "./profile.ts";

const ATTR_KEY = "application";
const ATTR_VAL = "hsh";
const PROFILE_ATTR = "profile";

/**
 * Bounded timeout for all secret-tool CLI calls (ms).
 * A wedged Secret Service daemon must not block the user's shell indefinitely.
 */
const TIMEOUT_MS = 5000;

/**
 * Largest secret `secret-tool store` reads from stdin: one 8192-byte
 * buffer (read_password_stdin in libsecret's secret-tool.c).  Past it,
 * secret-tool prints "password is too long", stores the first 8192 bytes
 * and still exits 0.
 */
const MAX_SECRET_BYTES = 8192;

/**
 * Linux libsecret backend — delegates to the `secret-tool` CLI provided
 * by the `libsecret-tools` package (Debian/Ubuntu) or `libsecret` (Arch,
 * Fedora).  Requires a running Secret Service daemon (gnome-keyring or
 * KWallet with the compatibility bridge).
 *
 * Items are stored with two lookup attributes:
 *   application = "hsh"
 *   profile     = canonical path of the hsh state directory (see profileKey)
 *
 * `secret-tool` reads the secret from stdin on `store` and prints it to
 * stdout on `lookup` — no shell quoting issues with the token value.
 *
 * If `secret-tool` is not installed or no daemon is running, the
 * availability check returns false and the auto-detector falls back to
 * the file backend.
 */
export class LinuxKeychain implements KeychainBackend {
  readonly id = "libsecret";
  readonly name = "libsecret (secret-tool)";

  /**
   * The profile is injectable for integration tests so they can operate on
   * a scratch item.  Production code passes none: the profile then follows
   * HSH_HOME, so each state directory has its own item.
   */
  constructor(private readonly fixedProfile?: string) {}

  private get profile(): string {
    return this.fixedProfile ?? profileKey();
  }

  async set(value: string): Promise<void> {
    const bytes = Buffer.byteLength(value);
    if (bytes > MAX_SECRET_BYTES) {
      throw new Error(
        `libsecret: token too large to store (${bytes} bytes, secret-tool limit ${MAX_SECRET_BYTES}); ` +
        `set HSH_KEYCHAIN_BACKEND=file to use the fallback file`,
      );
    }

    // secret-tool store reads the secret from stdin — never on the command line.
    const profile = this.profile;
    const result = spawnSync("secret-tool", [
      "store",
      "--label", `hsh token (${profile})`,
      ATTR_KEY, ATTR_VAL,
      PROFILE_ATTR, profile,
    ], {
      input: value,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: TIMEOUT_MS,
    });

    if (result.error) {
      throw new Error(`libsecret set timed out or failed to spawn: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(
        `libsecret set failed (exit ${result.status}): ${result.stderr?.toString().trim()}`,
      );
    }
  }

  async get(): Promise<string | null> {
    const result = spawnSync("secret-tool", [
      "lookup",
      ATTR_KEY, ATTR_VAL,
      PROFILE_ATTR, this.profile,
    ], { stdio: "pipe", timeout: TIMEOUT_MS });

    if (result.error) {
      // Timeout or spawn failure — treat as absent rather than crashing.
      return null;
    }
    if (result.status !== 0) {
      // Non-zero means item not found or daemon unavailable — treat as absent.
      return null;
    }

    const token = result.stdout?.toString().trim();
    return token || null;
  }

  async delete(): Promise<void> {
    const result = spawnSync("secret-tool", [
      "clear",
      ATTR_KEY, ATTR_VAL,
      PROFILE_ATTR, this.profile,
    ], { stdio: "pipe", timeout: TIMEOUT_MS });

    if (result.error) {
      throw new Error(`libsecret delete timed out or failed to spawn: ${result.error.message}`);
    }
    // `secret-tool clear` exits 1 with nothing on stderr when no item
    // matched; with an error message, the daemon failed to delete.
    const stderr = result.stderr?.toString().trim() ?? "";
    if (result.status !== 0 && !(result.status === 1 && stderr === "")) {
      throw new Error(`libsecret delete failed (exit ${result.status}): ${stderr}`);
    }
  }

  /**
   * Check whether `secret-tool` is installed AND a Secret Service daemon
   * answers.  We look up an item that never exists: with a working daemon
   * `secret-tool` exits 1 and prints nothing.  Without a session bus or a
   * daemon it also exits 1 but prints the error ("Cannot autolaunch D-Bus
   * without X11 $DISPLAY", "The name is not activatable", …, possibly
   * translated).  So the probe fails closed: any stderr output, any other
   * status, a signal or a timeout means "use the file backend".
   *
   * We also check that the binary exists first to avoid a slow timeout when
   * the PATH lookup itself fails.
   */
  static isAvailable(): boolean {
    // Fast check: is the binary on PATH?
    const which = spawnSync("which", ["secret-tool"], { stdio: "pipe" });
    if (which.status !== 0) return false;

    const probe = spawnSync("secret-tool", ["lookup", "__hsh_probe__", "__absent__"], {
      stdio: "pipe",
      timeout: 2000,
    });
    if (probe.error) return false; // spawn failed (binary gone, timeout, etc.)

    // 1 = clean miss; 0 = someone stored an item under the probe attribute.
    const answered = probe.status === 0 || probe.status === 1;
    return answered && (probe.stderr?.length ?? 0) === 0;
  }
}
