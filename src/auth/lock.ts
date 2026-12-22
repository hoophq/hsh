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
    try {
      writeFileSync(path, owner, { flag: "wx", mode: 0o600 });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }

    const stale = staleOwner(path);
    if (stale !== null) {
      // Only remove the lock we judged stale, not one taken over since.
      try {
        if (readFileSync(path, "utf-8") === stale) unlinkSync(path);
      } catch {
        // Released meanwhile.
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for another hsh process to finish updating the session (${path})`);
    }
    await sleep(RETRY_MS);
  }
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
