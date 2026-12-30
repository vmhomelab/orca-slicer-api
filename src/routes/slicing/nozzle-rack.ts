import { AppError } from "../../middleware/error";
import type { SlicingSettings } from "./models";

/** The hotends of a rack printer, for the CLI's `extruder_nozzle_*` options. */
export interface NozzleRack {
  // Hotends per extruder, in extruder order.
  counts: number[];
  // One type per hotend, extruders in order, each extruder's in rack order.
  volumeTypes: string[];
  // One diameter per hotend, same order; undefined when not given.
  diameters?: string[];
}

// The types one hotend of a rack can be, as the Bambu Studio CLI spells them
// for `extruder_nozzle_volume_type`.
const HOTEND_TYPES = new Map(
  ["Standard", "High Flow", "TPU High Flow", "TPU285", "E3D High Flow"].map((name) => [
    name.toLowerCase(),
    name,
  ]),
);

// What an extruder is when its hotends differ: Bambu Studio's own value for an
// H3C with a TPU285 hotend among Standard ones.
const MIXED_NOZZLE_VOLUME_TYPE = "Hybrid";

function listOf(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  return String(raw)
    .split(/[,;]/)
    .map((e) => e.trim())
    .filter((e) => e.length > 0);
}

/**
 * Parse `extruderNozzleCount`, `extruderNozzleVolumeType` and
 * `extruderNozzleDiameter` into a rack (an H3C is one extruder with nine
 * hotends, and a filament prints on the hotend whose type it needs: TPU 2.85 mm
 * only on the TPU285 one). Without a rack the CLI slices for one Standard
 * hotend and the printer refuses the file (HMS 0500-80D0).
 *
 * Returns undefined when none of the three was given. Anything the CLI could
 * misread is a 400. Bambu Studio only: the OrcaSlicer image sets
 * `SLICER_FLAVOR=orca` and takes no rack.
 */
export function parseNozzleRack(
  settings: SlicingSettings,
  flavor: string | undefined = process.env.SLICER_FLAVOR,
): NozzleRack | undefined {
  const counts = listOf(settings.extruderNozzleCount);
  const types = listOf(settings.extruderNozzleVolumeType);
  const diameters = listOf(settings.extruderNozzleDiameter);
  if (counts.length === 0 && types.length === 0 && diameters.length === 0) {
    return undefined;
  }
  const invalid = (detail: string) => new AppError(400, "Invalid nozzle rack", detail);

  if (flavor === "orca") {
    throw invalid("A nozzle rack is only supported by the Bambu Studio sidecar");
  }
  if (counts.length === 0) {
    throw invalid("extruderNozzleCount is required with a nozzle rack");
  }
  const parsedCounts = counts.map((c) => {
    if (!/^[1-9]\d*$/.test(c)) {
      throw invalid(`extruderNozzleCount must list whole numbers, got "${c}"`);
    }
    return Number(c);
  });
  const total = parsedCounts.reduce((a, b) => a + b, 0);

  if (types.length !== total) {
    throw invalid(`extruderNozzleVolumeType must list one type per hotend (${total}), got ${types.length}`);
  }
  const volumeTypes = types.map((t) => {
    const name = HOTEND_TYPES.get(t.toLowerCase());
    if (!name) {
      throw invalid(`Unknown hotend type "${t}"; expected one of ${[...HOTEND_TYPES.values()].join(", ")}`);
    }
    return name;
  });

  if (diameters.length > 0) {
    if (diameters.length !== total) {
      throw invalid(`extruderNozzleDiameter must list one diameter per hotend (${total}), got ${diameters.length}`);
    }
    for (const d of diameters) {
      if (!/^\d+(\.\d+)?$/.test(d) || Number(d) <= 0) {
        throw invalid(`extruderNozzleDiameter must list diameters in mm, got "${d}"`);
      }
    }
  }
  return { counts: parsedCounts, volumeTypes, diameters: diameters.length > 0 ? diameters : undefined };
}

/**
 * Each extruder's `nozzle_volume_type`: its hotends' type when they all share
 * one, else "Hybrid" as Bambu Studio writes it. Derived here, so a caller sends
 * only the rack.
 */
export function rackNozzleVolumeTypes(rack: NozzleRack): string[] {
  const out: string[] = [];
  let next = 0;
  for (const count of rack.counts) {
    const own = new Set(rack.volumeTypes.slice(next, next + count));
    next += count;
    out.push(own.size === 1 ? [...own][0] : MIXED_NOZZLE_VOLUME_TYPE);
  }
  return out;
}

/**
 * The CLI arguments for a rack; none without one. Enum lists take "," -- ";"
 * crashes the 02.09.02.62 and .65 CLIs.
 */
export function nozzleRackArgs(rack: NozzleRack | undefined): string[] {
  if (!rack) return [];
  const args = [
    // Without it the CLI slices every extruder as Standard, whatever hotends
    // the rack holds.
    "--nozzle-volume-type",
    rackNozzleVolumeTypes(rack).join(","),
    "--extruder-nozzle-count",
    rack.counts.join(","),
    "--extruder-nozzle-volume-type",
    rack.volumeTypes.join(","),
  ];
  if (rack.diameters) {
    args.push("--extruder-nozzle-diameter", rack.diameters.join(","));
  }
  return args;
}
