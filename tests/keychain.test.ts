import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "fs";
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync, writeFileSync, chmodSync, symlinkSync, unlinkSync, utimesSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runTool } from "../src/keychain/exec.ts";
import { spawnSync } from "child_process";
import { FileKeychain } from "../src/keychain/file.ts";
import { LinuxKeychain } from "../src/keychain/linux.ts";
import { getKeychain, _resetKeychainCache, _setKeychainForTests } from "../src/keychain/auto.ts";
import type { KeychainBackend, KeychainBackendId } from "../src/keychain/interface.ts";
import { profileKey } from "../src/keychain/profile.ts";
import { saveToken, getToken, clearToken } from "../src/auth/store.ts";
import { withSessionLock } from "../src/auth/lock.ts";
import * as safeWriteModule from "../src/util/safe-write.ts";
import { setTimeout as sleep } from "timers/promises";

/**
 * Tests for the keychain abstraction layer (RD-184).
 *
 * We test the FileKeychain directly (it's the cross-platform fallback
 * and the backend used in CI) and the auto-detector's override logic.
 * macOS and Linux native backends are tested only on their respective
 * platforms — they require the real OS keychain daemon.
 */

let tmpHome: string;
let originalHome: string | undefined;
let originalKeychainBackend: string | undefined;

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), "hsh-keychain-test-"));
  originalHome = process.env.HSH_HOME;
  process.env.HSH_HOME = tmpHome;
  originalKeychainBackend = process.env.HSH_KEYCHAIN_BACKEND;
  process.env.HSH_KEYCHAIN_BACKEND = "file";
  _resetKeychainCache();
});

afterEach(() => {
  if (originalHome === undefined) {
    delete process.env.HSH_HOME;
  } else {
    process.env.HSH_HOME = originalHome;
  }
  if (originalKeychainBackend === undefined) {
    delete process.env.HSH_KEYCHAIN_BACKEND;
  } else {
    process.env.HSH_KEYCHAIN_BACKEND = originalKeychainBackend;
  }
  _resetKeychainCache();
  rmSync(tmpHome, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// FileKeychain
// ---------------------------------------------------------------------------

describe("FileKeychain", () => {
  test("set/get round-trip", async () => {
    const kc = new FileKeychain();
    await kc.set("my-secret-token");
    expect(await kc.get()).toBe("my-secret-token");
  });

  test("get returns null when no token stored", async () => {
    const kc = new FileKeychain();
    expect(await kc.get()).toBeNull();
  });

  test("set overwrites previous value", async () => {
    const kc = new FileKeychain();
    await kc.set("first");
    await kc.set("second");
    expect(await kc.get()).toBe("second");
  });

  test("delete removes stored token", async () => {
    const kc = new FileKeychain();
    await kc.set("to-delete");
    await kc.delete();
    expect(await kc.get()).toBeNull();
  });

  test("delete is a no-op when no token exists", async () => {
    const kc = new FileKeychain();
    // Should not throw.
    await kc.delete();
    expect(await kc.get()).toBeNull();
  });

  const asRoot = process.getuid?.() === 0;
  test.skipIf(asRoot)("delete fails loudly when the file cannot be removed", async () => {
    const kc = new FileKeychain();
    await kc.set("stuck");
    chmodSync(tmpHome, 0o500);
    try {
      await expect(kc.delete()).rejects.toThrow(/EACCES|permission/i);
    } finally {
      chmodSync(tmpHome, 0o700);
    }
    expect(await kc.get()).toBe("stuck");
  });

  test("token file is written with mode 0600", async () => {
    const kc = new FileKeychain();
    await kc.set("sensitive");
    const tokenPath = join(tmpHome, "token");
    expect(existsSync(tokenPath)).toBe(true);
    const mode = statSync(tokenPath).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("token file content is the raw token (no JSON wrapping)", async () => {
    const kc = new FileKeychain();
    const token = "eyJhbGciOiJSUzI1NiJ9.payload.sig";
    await kc.set(token);
    const raw = readFileSync(join(tmpHome, "token"), "utf-8").trim();
    expect(raw).toBe(token);
  });

  test("handles tokens containing newlines gracefully (trims)", async () => {
    const kc = new FileKeychain();
    await kc.set("tok\n");
    expect(await kc.get()).toBe("tok");
  });
});

// ---------------------------------------------------------------------------
// getKeychain / auto-detector
// ---------------------------------------------------------------------------

describe("getKeychain auto-detector", () => {
  test("HSH_KEYCHAIN_BACKEND=file returns FileKeychain", () => {
    process.env.HSH_KEYCHAIN_BACKEND = "file";
    _resetKeychainCache();
    expect(getKeychain().name).toBe("file (fallback)");
  });

  test("unknown HSH_KEYCHAIN_BACKEND falls back to platform auto-detect", () => {
    process.env.HSH_KEYCHAIN_BACKEND = "bogus-value";
    _resetKeychainCache();
    // Should not throw — logs a warning and auto-detects.
    const kc = getKeychain();
    expect(kc).toBeDefined();
    expect(typeof kc.name).toBe("string");
  });

  test("result is cached after first call", () => {
    process.env.HSH_KEYCHAIN_BACKEND = "file";
    _resetKeychainCache();
    const first = getKeychain();
    const second = getKeychain();
    expect(first).toBe(second); // same object reference
  });

  test("_resetKeychainCache forces re-detection on next call", () => {
    process.env.HSH_KEYCHAIN_BACKEND = "file";
    _resetKeychainCache();
    const first = getKeychain();
    _resetKeychainCache();
    const second = getKeychain();
    // Different object instances after reset.
    expect(first).not.toBe(second);
  });
});

// ---------------------------------------------------------------------------
// Native helpers' input limits — checked before any process starts
// ---------------------------------------------------------------------------

describe("native token size limits", () => {
  test("libsecret refuses a token secret-tool would truncate", async () => {
    await expect(new LinuxKeychain("scratch").set("a".repeat(8193))).rejects.toThrow(/too large/);
  });

  test("macOS refuses a command security -i would split", async () => {
    await expect(new MacOSKeychain("hsh-test", "token").set("a".repeat(4096))).rejects.toThrow(/too large/);
  });
});

// ---------------------------------------------------------------------------
// runTool — keychain helpers run without blocking the event loop
// ---------------------------------------------------------------------------

describe("runTool", () => {
  test("the event loop keeps running while a helper waits", async () => {
    // The helper exits only after this test creates the flag file, which
    // it can do only if the event loop is free while the helper runs.
    const flag = join(tmpHome, "flag");
    const pending = runTool("sh", ["-c", 'while [ ! -e "$0" ]; do sleep 0.01; done; cat', flag], {
      input: "piped",
      timeoutMs: 5000,
    });
    writeFileSync(flag, "");
    const result = await pending;
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("piped");
  });

  test("a helper past its timeout is killed and reported", async () => {
    // Exercises the real timeout timer: a short one keeps the test fast.
    const result = await runTool("sleep", ["10"], { timeoutMs: 50 });
    expect(result.error?.message).toMatch(/timed out/);
  });

  test("a missing helper is reported, not thrown", async () => {
    const result = await runTool("hsh-no-such-helper", [], { timeoutMs: 5000 });
    expect(result.error).toBeDefined();
    expect(result.status).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// LinuxKeychain.isAvailable — probe against a stand-in secret-tool
// ---------------------------------------------------------------------------

describe("LinuxKeychain.isAvailable", () => {
  let binDir: string;
  let originalPath: string | undefined;

  beforeEach(() => {
    binDir = mkdtempSync(join(tmpdir(), "hsh-fake-secret-tool-"));
    originalPath = process.env.PATH;
    process.env.PATH = `${binDir}:${originalPath ?? ""}`;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    rmSync(binDir, { recursive: true, force: true });
  });

  function fakeSecretTool(body: string): void {
    const path = join(binDir, "secret-tool");
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  }

  test("a clean miss (exit 1, no stderr) means the daemon answered", () => {
    fakeSecretTool("exit 1");
    expect(LinuxKeychain.isAvailable()).toBe(true);
  });

  test("a D-Bus error the old phrase list missed means unavailable", () => {
    fakeSecretTool('echo "secret-tool: Cannot autolaunch D-Bus without X11 \\$DISPLAY" >&2; exit 1');
    expect(LinuxKeychain.isAvailable()).toBe(false);
  });

  test("a translated error means unavailable", () => {
    fakeSecretTool('echo "secret-tool: Impossible de se connecter au bus" >&2; exit 1');
    expect(LinuxKeychain.isAvailable()).toBe(false);
  });

  test("any other exit status means unavailable", () => {
    fakeSecretTool("exit 2");
    expect(LinuxKeychain.isAvailable()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// profileKey — native items are scoped to the state directory
// ---------------------------------------------------------------------------

describe("profileKey", () => {
  test("two HSH_HOMEs get different keys", () => {
    const other = mkdtempSync(join(tmpdir(), "hsh-keychain-other-"));
    try {
      const first = profileKey();
      process.env.HSH_HOME = other;
      expect(profileKey()).not.toBe(first);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  test("a symlinked HSH_HOME shares its target's key", () => {
    const link = join(tmpdir(), `hsh-keychain-link-${process.pid}-${Date.now()}`);
    symlinkSync(tmpHome, link);
    try {
      const direct = profileKey();
      process.env.HSH_HOME = link;
      expect(profileKey()).toBe(direct);
    } finally {
      unlinkSync(link);
    }
  });
});

// ---------------------------------------------------------------------------
// auth/store integration — uses keychain via getKeychain()
// ---------------------------------------------------------------------------

describe("auth/store via FileKeychain", () => {
  // Import dynamically so HSH_HOME + HSH_KEYCHAIN_BACKEND are already set.
  test("saveToken stores token in keychain, metadata in auth.json (no token field)", async () => {
    const { saveToken } = await import("../src/auth/store.ts");
    const expires = new Date(Date.now() + 3600_000).toISOString();
    await saveToken("my.jwt.token", expires, "user@example.com");

    // Token should be in ~/.hsh/token (FileKeychain), not auth.json.
    const tokenPath = join(tmpHome, "token");
    expect(existsSync(tokenPath)).toBe(true);
    expect(readFileSync(tokenPath, "utf-8").trim()).toBe("my.jwt.token");

    const authPath = join(tmpHome, "auth.json");
    expect(existsSync(authPath)).toBe(true);
    const meta = JSON.parse(readFileSync(authPath, "utf-8")) as {
      token?: string;
      expiresAt: string;
      email?: string;
    };
    expect(meta.token).toBeUndefined();
    expect(meta.expiresAt).toBe(expires);
    expect(meta.email).toBe("user@example.com");
  });

  test("getToken returns stored token when not expired", async () => {
    const { saveToken, getToken } = await import("../src/auth/store.ts");
    const expires = new Date(Date.now() + 3600_000).toISOString();
    await saveToken("valid.jwt.tok", expires);
    expect(await getToken()).toBe("valid.jwt.tok");
  });

  test("getToken returns null when token is expired", async () => {
    const { saveToken, getToken } = await import("../src/auth/store.ts");
    // Expired 2 minutes ago.
    const expires = new Date(Date.now() - 120_000).toISOString();
    await saveToken("expired.jwt.tok", expires);
    expect(await getToken()).toBeNull();
  });

  test("getToken returns null when no auth.json exists", async () => {
    const { getToken } = await import("../src/auth/store.ts");
    expect(await getToken()).toBeNull();
  });

  test("clearToken removes both keychain token and auth.json", async () => {
    const { saveToken, clearToken, getToken } = await import("../src/auth/store.ts");
    const expires = new Date(Date.now() + 3600_000).toISOString();
    await saveToken("tok", expires);
    await clearToken();
    expect(await getToken()).toBeNull();
    expect(existsSync(join(tmpHome, "token"))).toBe(false);
    expect(existsSync(join(tmpHome, "auth.json"))).toBe(false);
  });

  test("legacy migration: token in auth.json is moved to keychain on getToken()", async () => {
    const { getToken } = await import("../src/auth/store.ts");
    const { safeWriteJson } = await import("../src/util/safe-write.ts");

    // Write the old format (with token inline in auth.json).
    const legacyToken = "legacy.jwt.tok";
    const expires = new Date(Date.now() + 3600_000).toISOString();
    safeWriteJson(join(tmpHome, "auth.json"), {
      token: legacyToken,
      expiresAt: expires,
      email: "old@example.com",
    }, { mode: 0o600 });

    // getToken() should migrate and return the token.
    const tok = await getToken();
    expect(tok).toBe(legacyToken);

    // After migration: token is in keychain file, removed from auth.json.
    const tokenPath = join(tmpHome, "token");
    expect(existsSync(tokenPath)).toBe(true);
    expect(readFileSync(tokenPath, "utf-8").trim()).toBe(legacyToken);

    const meta = JSON.parse(readFileSync(join(tmpHome, "auth.json"), "utf-8")) as {
      token?: string;
      expiresAt: string;
    };
    expect(meta.token).toBeUndefined();
    expect(meta.expiresAt).toBe(expires);
  });

  test("legacy migration failure: user stays authenticated via inline token fallback", async () => {
    const legacyToken = "legacy.migration-fail.tok";
    const legacy = { token: legacyToken, expiresAt: inAnHour() };
    writeFileSync(join(tmpHome, "auth.json"), JSON.stringify(legacy), { mode: 0o600 });

    // A backend that refuses every write: the migration must fail.
    const broken = new MemoryKeychain();
    broken.failSet = true;
    _setKeychainForTests(broken);

    expect(await getToken()).toBe(legacyToken);
    // Nothing was migrated, and auth.json still holds the credential so the
    // migration is retried on the next invocation.
    expect(broken.value).toBeNull();
    expect(JSON.parse(readFileSync(join(tmpHome, "auth.json"), "utf-8"))).toEqual(legacy);
  });
});

// ---------------------------------------------------------------------------
// auth/store — the session stays with the backend that saved it
// ---------------------------------------------------------------------------

const inAnHour = () => new Date(Date.now() + 3600_000).toISOString();

/** Resolves after pending I/O callbacks and microtasks have run. */
function nextMacrotask(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

/** In-memory backend standing in for a native keychain. */
class MemoryKeychain implements KeychainBackend {
  readonly name = "memory";
  value: string | null = null;
  failDelete = false;
  failSet = false;
  /** set(value) stores at once but resolves only when this promise does. */
  hold = new Map<string, Promise<void>>();

  constructor(readonly id: KeychainBackendId = "libsecret") {}

  async set(value: string): Promise<void> {
    if (this.failSet) throw new Error("keyring locked");
    this.value = value;
    await this.hold.get(value);
  }

  async get(): Promise<string | null> {
    return this.value;
  }

  async delete(): Promise<void> {
    if (this.failDelete) throw new Error("daemon timed out");
    this.value = null;
  }
}

describe("auth/store backend switches", () => {
  test("auth.json records the backend that holds the token", async () => {
    await saveToken("a.b.c", inAnHour());
    const meta = JSON.parse(readFileSync(join(tmpHome, "auth.json"), "utf-8")) as { backend?: string };
    expect(meta.backend).toBe("file");
  });

  test("a session is still read from its backend after the selection changes", async () => {
    await saveToken("file.saved.tok", inAnHour());
    const native = new MemoryKeychain();
    _setKeychainForTests(native);
    expect(await getToken()).toBe("file.saved.tok");
  });

  test("logout clears the backend that holds the token, not the selected one", async () => {
    await saveToken("file.saved.tok", inAnHour());
    const native = new MemoryKeychain();
    native.value = "unrelated";
    _setKeychainForTests(native);
    await clearToken();
    expect(existsSync(join(tmpHome, "token"))).toBe(false);
    expect(native.value).toBe("unrelated");
  });

  test("a save in a new backend removes the token from the old one", async () => {
    await saveToken("old.file.tok", inAnHour());
    const native = new MemoryKeychain();
    _setKeychainForTests(native);
    await saveToken("new.native.tok", inAnHour());
    expect(native.value).toBe("new.native.tok");
    expect(existsSync(join(tmpHome, "token"))).toBe(false);
    expect(await getToken()).toBe("new.native.tok");
  });

  test("an old token whose removal failed is still cleared by logout", async () => {
    await saveToken("old.file.tok", inAnHour());
    const native = new MemoryKeychain();
    _setKeychainForTests(native);
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const fileDelete = spyOn(FileKeychain.prototype, "delete").mockImplementation(async () => {
      throw new Error("busy");
    });
    try {
      await saveToken("new.native.tok", inAnHour());
      expect(await getToken()).toBe("new.native.tok");
      // The old token is still on disk: logout must not report success.
      await expect(clearToken()).rejects.toThrow(/file \(fallback\): busy/);
      expect(existsSync(join(tmpHome, "auth.json"))).toBe(true);
    } finally {
      fileDelete.mockRestore();
      quiet.mockRestore();
    }

    await clearToken();
    expect(existsSync(join(tmpHome, "token"))).toBe(false);
    expect(native.value).toBeNull();
    expect(existsSync(join(tmpHome, "auth.json"))).toBe(false);
  });
});

describe("saveToken when auth.json cannot be written", () => {
  const failWrites = () =>
    spyOn(safeWriteModule, "safeWriteJson").mockImplementation(() => {
      throw new Error("disk full");
    });

  test("the token it replaced is put back", async () => {
    const native = new MemoryKeychain();
    _setKeychainForTests(native);
    await saveToken("old.tok", inAnHour());

    const write = failWrites();
    try {
      await expect(saveToken("new.tok", inAnHour())).rejects.toThrow("disk full");
    } finally {
      write.mockRestore();
    }
    expect(native.value).toBe("old.tok");
  });

  test("a token written to a new backend is removed again", async () => {
    await saveToken("old.file.tok", inAnHour());
    const native = new MemoryKeychain();
    _setKeychainForTests(native);

    const write = failWrites();
    try {
      await expect(saveToken("new.native.tok", inAnHour())).rejects.toThrow("disk full");
    } finally {
      write.mockRestore();
    }
    expect(native.value).toBeNull();
    expect(await getToken()).toBe("old.file.tok");
  });
});

describe("clearToken failures", () => {
  test("a failed backend delete is reported and keeps auth.json for a retry", async () => {
    const native = new MemoryKeychain();
    _setKeychainForTests(native);
    await saveToken("native.tok", inAnHour());

    native.failDelete = true;
    await expect(clearToken()).rejects.toThrow(/memory: daemon timed out/);
    expect(existsSync(join(tmpHome, "auth.json"))).toBe(true);
    expect(await getToken()).toBe("native.tok");

    native.failDelete = false;
    await clearToken();
    expect(native.value).toBeNull();
    expect(existsSync(join(tmpHome, "auth.json"))).toBe(false);
  });

  test("a legacy inline token is removed even when the backend delete fails", async () => {
    const native = new MemoryKeychain();
    native.failDelete = true;
    _setKeychainForTests(native);
    writeFileSync(join(tmpHome, "auth.json"), JSON.stringify({ token: "legacy.tok", expiresAt: inAnHour() }));

    await expect(clearToken()).rejects.toThrow(/daemon timed out/);
    expect(existsSync(join(tmpHome, "auth.json"))).toBe(false);
  });
});

describe("session lock", () => {
  test("concurrent saves leave a token beside its own expiry", async () => {
    const native = new MemoryKeychain();
    const firstWrite = Promise.withResolvers<void>();
    native.hold.set("first.tok", firstWrite.promise);
    _setKeychainForTests(native);
    const expiry: Record<string, string> = {
      "first.tok": new Date(Date.now() + 3600_000).toISOString(),
      "second.tok": new Date(Date.now() + 7200_000).toISOString(),
    };

    // Unlocked, the second save would finish while the first waits on its
    // keychain write, and the first would then write its expiry last.
    const saves = Promise.all([
      saveToken("first.tok", expiry["first.tok"]),
      saveToken("second.tok", expiry["second.tok"]),
    ]);
    await nextMacrotask();
    firstWrite.resolve();
    await saves;

    const meta = JSON.parse(readFileSync(join(tmpHome, "auth.json"), "utf-8")) as { expiresAt: string };
    expect(meta.expiresAt).toBe(expiry[native.value!]);
  });

  test("a migration racing a logout cannot bring the session back", async () => {
    const native = new MemoryKeychain();
    const migrationWrite = Promise.withResolvers<void>();
    native.hold.set("legacy.tok", migrationWrite.promise);
    _setKeychainForTests(native);
    writeFileSync(join(tmpHome, "auth.json"), JSON.stringify({ token: "legacy.tok", expiresAt: inAnHour() }));

    // Unlocked, the logout would finish while the migration waits on its
    // keychain write, and the migration would then rewrite auth.json.
    const both = Promise.all([getToken(), clearToken()]);
    await nextMacrotask();
    migrationWrite.resolve();
    await both;

    expect(existsSync(join(tmpHome, "auth.json"))).toBe(false);
    expect(native.value).toBeNull();
    expect(await getToken()).toBeNull();
  });

  test("a lock left by a dead process is taken over, and released after use", async () => {
    const dead = spawnSync("true").pid;
    writeFileSync(join(tmpHome, "auth.lock"), `${dead} leftover`);
    await saveToken("after.crash.tok", inAnHour());
    expect(await getToken()).toBe("after.crash.tok");
    expect(existsSync(join(tmpHome, "auth.lock"))).toBe(false);
  });

  test("a live holder keeps its lock however long it holds it", async () => {
    const lock = join(tmpHome, "auth.lock");
    writeFileSync(lock, `${process.pid} slow-holder`);
    const longAgo = new Date(Date.now() - 45_000);
    utimesSync(lock, longAgo, longAgo);

    const save = saveToken("waited.tok", inAnHour());
    await sleep(200);
    expect(readFileSync(lock, "utf-8")).toBe(`${process.pid} slow-holder`);
    expect(existsSync(join(tmpHome, "auth.json"))).toBe(false);

    unlinkSync(lock);
    await save;
    expect(await getToken()).toBe("waited.tok");
  });

  test("a lock written before this boot is taken over though its pid is alive again", async () => {
    const lock = join(tmpHome, "auth.lock");
    writeFileSync(lock, `${process.pid} before-reboot`);
    utimesSync(lock, new Date(0), new Date(0));
    await saveToken("after.reboot.tok", inAnHour());
    expect(await getToken()).toBe("after.reboot.tok");
    expect(existsSync(lock)).toBe(false);
  });

  test("two waiters taking over the same dead lock never both hold it", async () => {
    const lock = join(tmpHome, "auth.lock");
    const realRead = fs.readFileSync;
    // Another waiter runs its whole takeover right after this one's k-th
    // look at the lock, before it acts on what it read.
    for (const k of [1, 2, 3]) {
      writeFileSync(lock, `${spawnSync("true").pid} dead-holder`);
      let active = 0;
      let most = 0;
      const hold = async () => {
        most = Math.max(most, ++active);
        await sleep(50);
        active--;
      };
      let reads = 0;
      let other: Promise<void> | undefined;
      const read = spyOn(fs, "readFileSync").mockImplementation(((...args: unknown[]) => {
        const result = (realRead as (...a: unknown[]) => unknown)(...args);
        if (args[0] === lock && ++reads === k) other = withSessionLock(hold);
        return result;
      }) as typeof fs.readFileSync);
      try {
        await withSessionLock(hold);
        await other;
      } finally {
        read.mockRestore();
      }
      expect(other).toBeDefined();
      expect(most).toBe(1);
    }
  });
});

// ---------------------------------------------------------------------------
// MacOSKeychain — real Keychain integration (darwin only)
// ---------------------------------------------------------------------------
//
// Exercises the real `security -i` path against the logged-in user's
// keychain using a scratch service name, so the actual hsh token slot is
// never touched. Skipped off-macOS. On CI macOS runners the default
// keychain is unlocked, so these run there too.

import { MacOSKeychain } from "../src/keychain/macos.ts";

const darwinOnly = process.platform === "darwin" ? describe : describe.skip;

darwinOnly("MacOSKeychain (real keychain, scratch service)", () => {
  // Unique per-run service name so parallel/aborted runs never collide.
  const scratchService = `hsh-test-${process.pid}-${Date.now()}`;
  const kc = new MacOSKeychain(scratchService, "token");

  afterEach(async () => {
    await kc.delete();
  });

  test("set/get round-trip via security -i (token off argv)", async () => {
    await kc.set("scratch-token-value");
    expect(await kc.get()).toBe("scratch-token-value");
  });

  test("set overwrites existing value in place (-U)", async () => {
    await kc.set("first");
    await kc.set("second");
    expect(await kc.get()).toBe("second");
  });

  test("values needing quoting survive the -i protocol", async () => {
    const tricky = 'sp ace "quoted" back\\slash $dollar `tick`';
    await kc.set(tricky);
    expect(await kc.get()).toBe(tricky);
  });

  test("get returns null for absent item", async () => {
    expect(await kc.get()).toBeNull();
  });

  test("delete is idempotent", async () => {
    await kc.set("x");
    await kc.delete();
    await kc.delete(); // second delete must not throw
    expect(await kc.get()).toBeNull();
  });

  test("control characters are rejected before touching the keychain", async () => {
    await expect(kc.set("line1\nline2")).rejects.toThrow(/control characters/);
    // Nothing must have been stored.
    expect(await kc.get()).toBeNull();
  });

  test("the longest command security -i reads round-trips", async () => {
    const fixed = Buffer.byteLength(`add-generic-password -s "${scratchService}" -a "token" -U -w ""\n`);
    const longest = "t".repeat(4095 - fixed);
    await kc.set(longest);
    expect(await kc.get()).toBe(longest);
    await expect(kc.set(longest + "t")).rejects.toThrow(/too large/);
    expect(await kc.get()).toBe(longest);
  });

  test("each HSH_HOME gets its own item", async () => {
    const other = mkdtempSync(join(tmpdir(), "hsh-keychain-other-"));
    const scoped = new MacOSKeychain(`${scratchService}-scoped`);
    try {
      await scoped.set("profile-a");
      process.env.HSH_HOME = other;
      expect(await scoped.get()).toBeNull();
      await scoped.set("profile-b");
      process.env.HSH_HOME = tmpHome;
      expect(await scoped.get()).toBe("profile-a");
    } finally {
      await scoped.delete();
      process.env.HSH_HOME = other;
      await scoped.delete();
      rmSync(other, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// LinuxKeychain — real Secret Service integration (when a daemon answers)
// ---------------------------------------------------------------------------
//
// Runs where secret-tool and a Secret Service daemon are available, e.g.
// `dbus-run-session` with an unlocked gnome-keyring. Uses scratch profiles
// so the real hsh item is never touched.

const secretServiceOnly =
  process.platform === "linux" && LinuxKeychain.isAvailable() ? describe : describe.skip;

secretServiceOnly("LinuxKeychain (real Secret Service, scratch profile)", () => {
  const scratch = `hsh-test-${process.pid}-${Date.now()}`;
  const kc = new LinuxKeychain(scratch);

  afterEach(async () => {
    await kc.delete();
  });

  test("set/get round-trip", async () => {
    await kc.set("scratch-token-value");
    expect(await kc.get()).toBe("scratch-token-value");
  });

  test("delete is idempotent", async () => {
    await kc.set("x");
    await kc.delete();
    await kc.delete();
    expect(await kc.get()).toBeNull();
  });

  test("the largest secret secret-tool reads round-trips; a larger one is refused", async () => {
    const largest = "t".repeat(8192);
    await kc.set(largest);
    expect(await kc.get()).toBe(largest);
    await expect(kc.set(largest + "t")).rejects.toThrow(/too large/);
    expect(await kc.get()).toBe(largest);
  });

  test("each HSH_HOME gets its own item", async () => {
    const other = mkdtempSync(join(tmpdir(), "hsh-keychain-other-"));
    const scoped = new LinuxKeychain();
    try {
      await scoped.set("profile-a");
      process.env.HSH_HOME = other;
      expect(await scoped.get()).toBeNull();
      await scoped.set("profile-b");
      process.env.HSH_HOME = tmpHome;
      expect(await scoped.get()).toBe("profile-a");
    } finally {
      await scoped.delete();
      process.env.HSH_HOME = other;
      await scoped.delete();
      rmSync(other, { recursive: true, force: true });
    }
  });
});
