import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * `hsh logout` must not report success while a credential is still on disk:
 * it exits 1 with the reason, and a retry after the cause is fixed succeeds.
 * Runs the real CLI with the file backend (tests/preload.ts) in a temp
 * HSH_HOME.
 */

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "hsh-logout-test-"));
  writeFileSync(join(home, "token"), "a.b.c", { mode: 0o600 });
  writeFileSync(
    join(home, "auth.json"),
    JSON.stringify({ expiresAt: new Date(Date.now() + 3600_000).toISOString(), backend: "file" }),
    { mode: 0o600 },
  );
});

afterEach(() => {
  chmodSync(home, 0o700);
  rmSync(home, { recursive: true, force: true });
});

type RunResult = { code: number | null; stdout: string; stderr: string };

function runLogout(): Promise<RunResult> {
  const { promise, resolve, reject } = Promise.withResolvers<RunResult>();
  const child = spawn("bun", ["run", "src/index.ts", "logout", "--no-tunnel"], {
    env: { ...process.env, HSH_HOME: home, NO_COLOR: "1" },
    cwd: process.cwd(),
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.on("error", reject);
  // "close", not "exit": all output has been read by then.
  child.on("close", (code) => resolve({ code, stdout, stderr }));
  return promise;
}

describe("hsh logout", () => {
  test("removes the token and the metadata", async () => {
    const r = await runLogout();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Logged out successfully.");
    expect(existsSync(join(home, "token"))).toBe(false);
    expect(existsSync(join(home, "auth.json"))).toBe(false);
  });

  test.skipIf(process.getuid?.() === 0)("reports a token it could not remove and exits 1", async () => {
    chmodSync(home, 0o500);
    const failed = await runLogout();
    expect(failed.code).toBe(1);
    expect(failed.stdout).not.toContain("Logged out successfully.");
    expect(failed.stderr).toContain("Logout failed");
    expect(existsSync(join(home, "token"))).toBe(true);
    expect(existsSync(join(home, "auth.json"))).toBe(true);

    chmodSync(home, 0o700);
    const retried = await runLogout();
    expect(retried.code).toBe(0);
    expect(existsSync(join(home, "token"))).toBe(false);
  });
});
