import { createWriteStream, promises as fs } from "fs";
import archiver from "archiver";
import { Open } from "unzipper";

/** OrcaSlicer / Bambu Studio CLI return code for CLI_INVALID_VALUES_IN_3MF. */
export const CLI_INVALID_VALUES_IN_3MF = -18;

const PROJECT_SETTINGS = "Metadata/project_settings.config";
const INVALID_LINE = /^([A-Za-z0-9_]+): (\S+) not in range .*$/gm;

/** "Inherit from parent" sentinel the GUI writes for unset numeric options. */
const INHERIT_SENTINEL = "-1";

export interface InvalidParam {
  key: string;
  value: string;
  line: string;
}

/**
 * Parse the CLI's "Param values in 3mf/config error" report, e.g.
 * `tree_support_wall_count: -1 not in range [0.000000,2.000000]`.
 */
export function parseInvalidParams(log: string): InvalidParam[] {
  const params: InvalidParam[] = [];
  for (const match of log.matchAll(INVALID_LINE)) {
    params.push({ key: match[1], value: match[2], line: match[0].trim() });
  }
  return params;
}

/** Human-readable summary of the rejected values, for error messages. */
export function describeInvalidParams(params: InvalidParam[]): string {
  return params.map(({ key, value }) => `${key} = ${value}`).join(", ");
}

function isInheritSentinel(value: unknown): boolean {
  if (value === INHERIT_SENTINEL) return true;
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => item === INHERIT_SENTINEL)
  );
}

/**
 * Remove the rejected keys from the 3MF's embedded project settings when they
 * hold the GUI's `-1` inherit sentinel, so the parent/default value applies
 * as it does in the desktop slicer. Keys with any other value are left alone
 * (a genuinely invalid setting must surface to the user). Rewrites the file
 * in place and returns the removed keys; returns [] when nothing was removed.
 */
export async function stripInheritSentinels(
  threeMfPath: string,
  params: InvalidParam[],
): Promise<string[]> {
  const candidates = params.filter((param) => param.value === INHERIT_SENTINEL).map((param) => param.key);
  return stripProjectSettings(threeMfPath, candidates, isInheritSentinel);
}

/**
 * Remove every rejected key from the 3MF's embedded project settings,
 * whatever its value.
 *
 * Only for slices that load their own printer/process (and filament) profiles
 * via `--load-settings`: those profiles set these options anyway, but the CLI
 * validates the embedded settings first and aborts on values another slicer
 * accepts (Bambu Studio writes `wall_filament = 0` for "default",
 * OrcaSlicer requires >= 1). The desktop slicer resets such values on import;
 * this mirrors that. Returns the removed keys.
 */
export async function stripRejectedSettings(
  threeMfPath: string,
  params: InvalidParam[],
): Promise<string[]> {
  return stripProjectSettings(threeMfPath, params.map((param) => param.key), () => true);
}

async function stripProjectSettings(
  threeMfPath: string,
  keys: string[],
  shouldRemove: (value: unknown) => boolean,
): Promise<string[]> {
  const candidates = new Set(keys);
  if (candidates.size === 0) return [];

  const directory = await Open.file(threeMfPath);
  const settingsEntry = directory.files.find((file) => file.path === PROJECT_SETTINGS);
  if (!settingsEntry) return [];

  let settings: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse((await settingsEntry.buffer()).toString("utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    settings = parsed as Record<string, unknown>;
  } catch {
    return [];
  }

  const removed = [...candidates].filter(
    (key) => Object.prototype.hasOwnProperty.call(settings, key) && shouldRemove(settings[key]),
  );
  if (removed.length === 0) return [];
  for (const key of removed) delete settings[key];

  const tmpPath = `${threeMfPath}.sanitized`;
  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(tmpPath);
    const archive = archiver("zip", { zlib: { level: 6 } });
    output.on("close", () => resolve());
    output.on("error", reject);
    archive.on("error", reject);
    archive.pipe(output);
    (async () => {
      for (const file of directory.files) {
        if (file.type !== "File") continue;
        const content =
          file.path === PROJECT_SETTINGS
            ? Buffer.from(JSON.stringify(settings, null, 4), "utf-8")
            : await file.buffer();
        archive.append(content, { name: file.path });
      }
      await archive.finalize();
    })().catch(reject);
  });
  await fs.rename(tmpPath, threeMfPath);
  return removed;
}
