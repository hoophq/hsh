import { spawn } from "child_process";

export interface ToolResult {
  /** Exit status; null when the helper did not exit normally. */
  status: number | null;
  stdout: string;
  stderr: string;
  /** Set when the helper could not start or was killed at the timeout. */
  error?: Error;
}

/**
 * Run a keychain helper (`security`, `secret-tool`) without blocking the
 * event loop, writing `input` to its stdin.  Never rejects: failures are
 * reported in `error`, like spawnSync's result.
 */
export function runTool(
  cmd: string,
  args: string[],
  opts: { input?: string; timeoutMs: number },
): Promise<ToolResult> {
  const { promise, resolve } = Promise.withResolvers<ToolResult>();
  let stdout = "";
  let stderr = "";
  let error: Error | undefined;

  const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
  const timer = setTimeout(() => {
    error = new Error(`${cmd} timed out after ${opts.timeoutMs} ms`);
    child.kill("SIGKILL");
  }, opts.timeoutMs);

  child.stdout.setEncoding("utf-8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf-8").on("data", (chunk: string) => (stderr += chunk));
  child.on("error", (err) => {
    clearTimeout(timer);
    resolve({ status: null, stdout, stderr, error: error ?? err });
  });
  child.on("close", (status) => {
    clearTimeout(timer);
    resolve({ status, stdout, stderr, error });
  });
  // A helper that exits without reading stdin must not crash us with EPIPE.
  child.stdin.on("error", () => {});
  child.stdin.end(opts.input ?? "");
  return promise;
}
