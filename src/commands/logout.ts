import { Command } from "commander";
import { logout } from "../auth/manager.ts";
import { logoutDaemon } from "./tunnel.ts";
import { error, success } from "../ui/output.ts";

export const logoutCommand = new Command("logout")
  .description("Clear local Hoop credentials (and the tunnel daemon's, if installed)")
  // Do NOT pass a default here — commander auto-defaults the derived
  // `tunnel` boolean to true and flips it to false when --no-tunnel is
  // present. An explicit `false` default would pin it to false and
  // silently skip the daemon logout (same bug as the login command).
  .option(
    "--no-tunnel",
    "Leave the tunnel daemon logged in, even if it is installed"
  )
  .action(async (opts: { tunnel: boolean }) => {
    // Step 1: clear the CLI's own credentials + cached sessions.
    let cleared = true;
    try {
      await logout();
      success("Logged out successfully.");
    } catch (err) {
      cleared = false;
      error(`Logout failed: ${err instanceof Error ? err.message : String(err)}`);
      error("Your session may still be usable. Fix the cause and run `hsh logout` again.");
    }

    // Step 2: best-effort daemon logout (clears its token + tears the
    // tunnel down). Silently skipped if the daemon isn't present. Runs
    // even when step 1 failed: the two credential stores are independent.
    if (opts.tunnel) {
      await logoutDaemon(true);
    }

    if (!cleared) {
      process.exitCode = 1;
    }
  });
