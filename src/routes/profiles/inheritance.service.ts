import { promises as fs } from "fs";
import path from "path";
import { AppError } from "../../middleware/error";
import type { Category } from "../slicing/models";

type Profile = Record<string, unknown>;

const profileTypes: Record<Category, string> = {
  printers: "machine",
  presets: "process",
  filaments: "filament",
};

/** A companion file of a system profile; `profile` is undefined when unreadable. */
interface Companion {
  name: string;
  profile: Profile | undefined;
}

/** System profiles of one category, indexed per vendor directory. */
interface ProfileIndex {
  /** vendor directory name -> profile name -> profile */
  byVendor: Map<string, Map<string, Profile>>;
  /** profile name -> vendors that define it, in a deterministic order */
  vendorsByName: Map<string, string[]>;
  /** vendor directory name -> profile name -> its companion files */
  companions: Map<string, Map<string, Companion[]>>;
}

/**
 * A system profile may keep a setting in a companion file named
 * `<profile name> template <setting key>.json` instead of inline. Nothing in
 * the profile points at it and the file has no `type`, so a resolver that only
 * walks `inherits` never sees it. Bambu machine presets keep `machine_start_gcode`
 * (the M620 AMS load macros) there; without it the sliced file has a generic
 * start gcode and the printer heats up and extrudes nothing (bambuddy#2838).
 */
const TEMPLATE_MARKER = " template ";

/** Files read at once; bounds open file handles on a tree of thousands. */
const READ_BATCH = 128;

/** Companion bookkeeping that must not replace the profile's own identity. */
const COMPANION_IDENTITY_KEYS = new Set(["name", "inherits", "instantiation", "type", "from"]);

/**
 * Vendors preferred when an uploaded profile names a parent that several
 * vendors define. Bambu Lab first (BambuStudio: "BBL", test fixtures:
 * "BambuLab"), then OrcaSlicer's shared filament library.
 */
const PREFERRED_VENDORS = ["BBL", "BambuLab", "OrcaFilamentLibrary"];

/**
 * Resolves an uploaded Orca/Bambu profile against the system profile resources.
 * Parent names are always looked up from the resource index; they are never used
 * as filesystem paths.
 *
 * Every vendor directory ships its own abstract base profiles under the same
 * names (`fdm_filament_common`, `fdm_process_common`, ...) with different
 * values, e.g. a 2.85 mm filament diameter for one vendor. Parents are
 * therefore resolved inside the vendor that owns the child profile, falling
 * back to the preferred shared vendors and then to a unique definition.
 */
export async function resolveProfileInheritance(
  category: Category,
  content: Buffer,
): Promise<Profile> {
  return resolveParsedProfile(category, parseProfile(category, content));
}

/**
 * The profile as the slicer would use it: its `inherits` chain flattened. A
 * profile that names no parent is already flat and comes back unchanged.
 */
export async function flattenProfile(category: Category, profile: unknown): Promise<Profile> {
  if (!isProfile(profile)) {
    throw new AppError(400, "A `profile` object is required");
  }
  const inherits = profile.inherits;
  const inherited = typeof inherits === "string" && inherits.trim().length > 0;
  return inherited ? resolveParsedProfile(category, profile) : profile;
}

async function resolveParsedProfile(category: Category, profile: Profile): Promise<Profile> {
  const inherits = validateInheritedProfile(category, profile);
  const index = await loadProfiles(category);

  if (!index.vendorsByName.has(inherits)) {
    throw new AppError(
      400,
      `Unable to resolve inherited ${category} profile: parent "${inherits}" was not found.`,
    );
  }

  const resolved = resolveProfile(profile, undefined, index, category, new Set<string>());
  return category === "filaments" ? withFilamentLiftOverrides(resolved) : resolved;
}

/**
 * OrcaSlicer filament overrides that its GUI fills with "nil" (= use the
 * printer value) when a system preset does not define them. Bambu Lab's own
 * filament chains do not, and the OrcaSlicer CLI segfaults when they are
 * absent from a loaded filament. Bambu Studio ignores them.
 */
const FILAMENT_LIFT_OVERRIDE_KEYS = [
  "filament_retract_lift_above",
  "filament_retract_lift_below",
  "filament_retract_lift_enforce",
];

function withFilamentLiftOverrides(profile: Profile): Profile {
  const result = { ...profile };
  for (const key of FILAMENT_LIFT_OVERRIDE_KEYS) {
    if (result[key] === undefined) result[key] = ["nil"];
  }
  return result;
}

function parseProfile(category: Category, content: Buffer): Profile {
  try {
    const parsed: unknown = JSON.parse(content.toString("utf8"));
    if (!isProfile(parsed)) {
      throw new Error("Profile must be an object");
    }
    return parsed;
  } catch {
    throw new AppError(400, `Invalid inherited ${category} profile JSON.`);
  }
}

function validateInheritedProfile(category: Category, profile: Profile): string {
  const inherits = profile.inherits;
  if (typeof inherits !== "string" || inherits.trim().length === 0) {
    throw new AppError(
      400,
      `Inherited ${category} profile must include a non-empty "inherits" string.`,
    );
  }
  if (inherits.includes("/") || inherits.includes("\\") || inherits.includes("\0")) {
    throw new AppError(
      400,
      `Inherited ${category} profile must use a valid "inherits" profile name.`,
    );
  }
  return inherits;
}

async function loadProfiles(category: Category): Promise<ProfileIndex> {
  const resourcesPath = process.env.ORCASLICER_RESOURCES_PATH;
  if (!resourcesPath) {
    throw new AppError(500, "Profile inheritance resolution is not configured.");
  }

  const profilesRoot = path.resolve(resourcesPath, "profiles");
  let files: string[];
  try {
    files = await findJsonFiles(profilesRoot);
  } catch {
    throw new AppError(500, "Profile inheritance resources are unavailable.");
  }
  files.sort();
  const contents = await readAll(files);

  const byVendor = new Map<string, Map<string, Profile>>();
  const vendorsByName = new Map<string, string[]>();
  const companions = new Map<string, Map<string, Companion[]>>();
  for (const [position, file] of files.entries()) {
    // Undefined (unreadable) fails JSON.parse below, like any malformed file.
    const content = contents[position] ?? "";
    const relative = path.relative(profilesRoot, file).split(path.sep);
    // Vendor index files (profiles/<Vendor>.json) are not profiles.
    if (relative.length < 2) continue;
    const vendor = relative[0];
    const owner = companionOwner(relative, category);
    if (owner) {
      const name = path.basename(file, ".json");
      let profile: Profile | undefined;
      try {
        const parsed: unknown = JSON.parse(content);
        if (isProfile(parsed)) profile = parsed;
      } catch {
        // Kept as unreadable: refusing the slice that needs it beats slicing
        // with a generic start gcode (see applyCompanions).
      }
      const byOwner = companions.get(vendor) ?? new Map<string, Companion[]>();
      byOwner.set(owner, [...(byOwner.get(owner) ?? []), { name, profile }]);
      companions.set(vendor, byOwner);
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(content);
      if (
        isProfile(parsed) &&
        parsed.type === profileTypes[category] &&
        typeof parsed.name === "string" &&
        parsed.name.trim().length > 0
      ) {
        let vendorProfiles = byVendor.get(vendor);
        if (!vendorProfiles) {
          vendorProfiles = new Map<string, Profile>();
          byVendor.set(vendor, vendorProfiles);
        }
        if (vendorProfiles.has(parsed.name)) continue;
        vendorProfiles.set(parsed.name, parsed);
        const vendors = vendorsByName.get(parsed.name) ?? [];
        vendors.push(vendor);
        vendorsByName.set(parsed.name, vendors);
      }
    } catch {
      // A malformed unrelated system profile must not prevent valid parents
      // elsewhere in Orca's resource tree from being resolved.
    }
  }
  return { byVendor, vendorsByName, companions };
}

/**
 * Read the files a few hundred at a time. A system tree holds thousands of
 * small files and one await after the other took seconds per resolve; the
 * order of the result is the order of `files`.
 */
async function readAll(files: string[]): Promise<(string | undefined)[]> {
  const contents: (string | undefined)[] = [];
  for (let start = 0; start < files.length; start += READ_BATCH) {
    const batch = files.slice(start, start + READ_BATCH);
    contents.push(...(await Promise.all(batch.map((file) => fs.readFile(file, "utf8").catch(() => undefined)))));
  }
  return contents;
}

/**
 * The profile a companion file belongs to, or undefined when the file is not
 * one. Companions sit directly in the category directory
 * (`<vendor>/machine/<owner> template <key>.json`); the last marker is the
 * separator before the setting key, so the owner keeps every earlier word.
 */
function companionOwner(relative: string[], category: Category): string | undefined {
  if (relative.length !== 3 || relative[1] !== profileTypes[category]) return undefined;
  const base = path.basename(relative[2], ".json");
  const marker = base.lastIndexOf(TEMPLATE_MARKER);
  return marker > 0 ? base.slice(0, marker) : undefined;
}

/**
 * `profile` with the settings its companion files carry. A companion only fills
 * a key the profile leaves unset, so it ranks above what the profile's own
 * parents provide (the model's real start gcode beats `fdm_machine_common`'s
 * stub) and below anything the profile or a descendant sets.
 */
function applyCompanions(profile: Profile, vendor: string, name: string, index: ProfileIndex): Profile {
  const found = index.companions.get(vendor)?.get(name);
  if (!found) return profile;
  const merged = { ...profile };
  for (const companion of found) {
    if (!companion.profile) {
      throw new AppError(500, `Bundled profile template is not valid JSON: "${companion.name}"`);
    }
    for (const [key, value] of Object.entries(companion.profile)) {
      if (!COMPANION_IDENTITY_KEYS.has(key) && !(key in merged)) merged[key] = value;
    }
  }
  return merged;
}

/**
 * Pick the vendor whose definition of `name` should be used: the child's own
 * vendor, then the preferred shared vendors, then a vendor that is the only
 * one defining the name, then the first vendor in sorted order.
 */
function selectVendor(name: string, childVendor: string | undefined, index: ProfileIndex): string | undefined {
  const vendors = index.vendorsByName.get(name);
  if (!vendors || vendors.length === 0) return undefined;
  if (childVendor && vendors.includes(childVendor)) return childVendor;
  for (const preferred of PREFERRED_VENDORS) {
    if (vendors.includes(preferred)) return preferred;
  }
  return vendors[0];
}

async function findJsonFiles(directory: string): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return findJsonFiles(entryPath);
      if (entry.isFile() && entry.name.endsWith(".json")) return [entryPath];
      return [];
    }),
  );
  return nested.flat();
}

function resolveProfile(
  profile: Profile,
  vendor: string | undefined,
  index: ProfileIndex,
  category: Category,
  ancestors: Set<string>,
): Profile {
  const inherits = validateInheritedProfile(category, profile);
  if (ancestors.has(inherits)) {
    throw new AppError(400, `Unable to resolve inherited ${category} profile: inheritance cycle detected.`);
  }

  const parentVendor = selectVendor(inherits, vendor, index);
  const stock = parentVendor ? index.byVendor.get(parentVendor)?.get(inherits) : undefined;
  if (!parentVendor || !stock) {
    throw new AppError(
      400,
      `Unable to resolve inherited ${category} profile: parent "${inherits}" was not found.`,
    );
  }

  const parent = applyCompanions(stock, parentVendor, inherits, index);
  const parentInherits = parent.inherits;
  if (parentInherits === undefined) return { ...parent, ...profile };
  if (typeof parentInherits !== "string" || parentInherits.trim().length === 0) {
    throw new AppError(500, "Profile inheritance resources contain an invalid parent profile.");
  }

  const nextAncestors = new Set(ancestors).add(inherits);
  return {
    ...resolveProfile(parent, parentVendor, index, category, nextAncestors),
    ...profile,
  };
}

function isProfile(value: unknown): value is Profile {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
