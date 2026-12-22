import { realpathSync } from "fs";
import { resolve } from "path";
import { getHshDir } from "../config/store.ts";

/**
 * Key that ties a native keychain item to one hsh state directory.
 *
 * The macOS Keychain and the Secret Service are shared by every process of
 * the OS user, while config.json (the gateway) and auth.json live under
 * HSH_HOME.  Keying the item by the canonical state directory keeps two
 * profiles, or a test run with a temporary HSH_HOME, from reading or
 * overwriting each other's token.
 */
export function profileKey(): string {
  const dir = resolve(getHshDir());
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}
