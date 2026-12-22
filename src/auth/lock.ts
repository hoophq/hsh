import { randomUUID } from "crypto";
import { readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import { uptime } from "os";
import { join } from "path";
import { setTimeout as sleep } from "timers/promises";
import { getHshDir } from "../config/store.ts";

/**
 * How long to wait for another holder: a save runs up to four keychain
 * helpers (read, write, two old-backend deletes), each bounded by a 5 s
 * timeout, with slack.
 */
const WAIT_MS = 30_000;
/** Clock adjustments a lock's mtime may be off by when compared to boot time. */
const BOOT_SLACK_MS = 60_000;
const RETRY_MS = 25;

/**
 * Run `fn` holding the session lock (`auth.lock` in the state directory).
 *
 * A session is two writes: the token (in a keychain) and its metadata
 * (auth.json).  Without the lock, two hsh processes saving at once, such
 * as parallel kubectl calls that each receive a rotated token, can leave
 * one save's token beside the other's expiry, and a legacy migration can
 * write a token back after a concurrent logout.
 */
export async function withSessionLock<T>(fn: () => Promise<T>): Promise<T> {
  const path = join(getHshDir(), "auth.lock");
  const owner = `${process.pid} ${randomUUID()}`;
  await acquire(path, owner);
  // process.exit() skips `finally`; the exit hook still releases the lock.
  const release = () => {
    try {
      if (readFileSync(path, "utf-8") === owner) unlinkSync(path);
    } catch {
      // Already gone.
    }
  };
  process.on("exit", release);
  try {
    return await fn();
  } finally {
    process.off("exit", release);
    release();
  }
}

async function acquire(path: string, owner: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    if (create(path, owner)) return;
    if (staleOwner(path) !== null && breakStale(path, owner)) continue;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for another hsh process to finish updating the session (${path})`);
    }
    await sleep(RETRY_MS);
  }
}

/** Create `path` holding `owner`; false when it already exists. */
function create(path: string, owner: string): boolean {
  try {
    writeFileSync(path, owner, { flag: "wx", mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return false;
  }
}

/**
 * Remove the lock at `path` if its holder is gone.  Two waiters that saw
 * the same dead holder must not both remove it: the later one would remove
 * the lock the earlier one has taken since.  So the check and the removal
 * run under a guard file only one process can create.  Returns false when
 * another process holds the guard.
 */
function breakStale(path: string, owner: string): boolean {
  const guard = `${path}.break`;
  if (!create(guard, owner)) {
    // A holder that died inside this short section leaves the guard behind.
    const abandoned = staleOwner(guard);
    try {
      if (abandoned !== null && readFileSync(guard, "utf-8") === abandoned) unlinkSync(guard);
    } catch {
      // Released meanwhile.
    }
    return false;
  }
  try {
    // Nobody else can remove the lock now, and nobody can take it while it exists.
    if (staleOwner(path) !== null) unlinkSync(path);
  } finally {
    unlinkSync(guard);
  }
  return true;
}

/**
 * The lock's content if its holder is gone, else null.  A live holder keeps
 * its lock however long it takes; only a dead pid, or a lock written before
 * this boot (its pid may now belong to another process), is stale.
 */
function staleOwner(path: string): string | null {
  let content: string;
  let mtimeMs: number;
  try {
    content = readFileSync(path, "utf-8");
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return null; // released meanwhile: retry the create
  }
  if (mtimeMs < Date.now() - uptime() * 1000 - BOOT_SLACK_MS) return content;

  const pid = Number(content.split(" ")[0]);
  // No pid yet: the holder created the file and is about to write it.
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH" ? content : null;
  }
}
