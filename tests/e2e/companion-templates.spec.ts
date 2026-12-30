import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { AppError } from "../../src/middleware/error";
import { resolveProfileInheritance } from "../../src/routes/profiles/inheritance.service";

// Bundled Bambu machine presets keep machine_start_gcode (the M620 AMS load
// macros and the gcode_claim_action calls) in a companion file named
// `<preset> template <key>.json` that nothing in the preset points at. The
// companions carry no `type`, only `name`, `instantiation: "false"` and the
// setting. A resolver that only walks `inherits` slices without the printer's
// start gcode (bambuddy#2838).

let resourcesRoot: string;
const originalResources = process.env.ORCASLICER_RESOURCES_PATH;

function write(vendor: string, file: string, profile: object | string, category = "machine"): void {
  const dir = path.join(resourcesRoot, "profiles", vendor, category);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), typeof profile === "string" ? profile : JSON.stringify(profile));
}

const GENERIC = ";generic stub";
const H3C_START = ";===== machine: H3C start ======";

beforeAll(() => {
  resourcesRoot = fs.mkdtempSync(path.join(os.tmpdir(), "companion-"));
  write("BBL", "fdm_machine_common.json", {
    type: "machine",
    name: "fdm_machine_common",
    machine_start_gcode: GENERIC,
    machine_end_gcode: GENERIC,
    nozzle_diameter: ["0.4"],
  });
  write("BBL", "fdm_bbl_3dp_001_common.json", {
    type: "machine",
    name: "fdm_bbl_3dp_001_common",
    inherits: "fdm_machine_common",
  });
  write("BBL", "Bambu Lab H3C 0.4 nozzle.json", {
    type: "machine",
    name: "Bambu Lab H3C 0.4 nozzle",
    inherits: "fdm_bbl_3dp_001_common",
    from: "system",
    instantiation: "true",
    printer_model: "Bambu Lab H3C",
  });
  write("BBL", "Bambu Lab H3C 0.4 nozzle template machine_start_gcode.json", {
    name: "Bambu Lab H3C 0.4 nozzle template machine_start_gcode",
    instantiation: "false",
    machine_start_gcode: H3C_START,
  });
  write("BBL", "Bambu Lab H3C 0.4 nozzle template layer_change_gcode.json", {
    name: "Bambu Lab H3C 0.4 nozzle template layer_change_gcode",
    instantiation: "false",
    layer_change_gcode: ";LAYER",
  });
  // A 0.6 nozzle variant has no companion of its own and inherits its 0.4
  // sibling's.
  write("BBL", "Bambu Lab H3C 0.6 nozzle.json", {
    type: "machine",
    name: "Bambu Lab H3C 0.6 nozzle",
    inherits: "Bambu Lab H3C 0.4 nozzle",
    from: "system",
    instantiation: "true",
    nozzle_diameter: ["0.6"],
  });
  // A preset that sets the key itself keeps it.
  write("BBL", "Own Start.json", {
    type: "machine",
    name: "Own Start",
    inherits: "fdm_machine_common",
    machine_start_gcode: ";own",
  });
  write("BBL", "Own Start template machine_start_gcode.json", {
    name: "Own Start template machine_start_gcode",
    machine_start_gcode: ";companion",
  });
  // Another vendor's same-named parent must not pick up BBL's companion.
  write("Other", "Bambu Lab H3C 0.4 nozzle.json", {
    type: "machine",
    name: "Bambu Lab H3C 0.4 nozzle",
    machine_start_gcode: ";other vendor",
  });
  process.env.ORCASLICER_RESOURCES_PATH = resourcesRoot;
});

afterAll(() => {
  process.env.ORCASLICER_RESOURCES_PATH = originalResources;
  fs.rmSync(resourcesRoot, { recursive: true, force: true });
});

function stub(inherits: string, extra: object = {}): Buffer {
  return Buffer.from(JSON.stringify({ name: "My H3C", inherits, from: "User", ...extra }));
}

describe("companion templates", () => {
  it("fills the start gcode the preset keeps in a companion over its generic ancestor's", async () => {
    const resolved = await resolveProfileInheritance("printers", stub("Bambu Lab H3C 0.4 nozzle"));
    expect(resolved.machine_start_gcode).toBe(H3C_START);
    expect(resolved.layer_change_gcode).toBe(";LAYER");
    // Unrelated ancestor values stay.
    expect(resolved.machine_end_gcode).toBe(GENERIC);
  });

  it("keeps the preset's own identity, not the companion's", async () => {
    const resolved = await resolveProfileInheritance("printers", stub("Bambu Lab H3C 0.4 nozzle"));
    expect(resolved.name).toBe("My H3C");
    expect(resolved.instantiation).not.toBe("false");
    expect(resolved.inherits).toBe("Bambu Lab H3C 0.4 nozzle");
  });

  it("gives a variant its 0.4 sibling's companion through the walk", async () => {
    const resolved = await resolveProfileInheritance("printers", stub("Bambu Lab H3C 0.6 nozzle"));
    expect(resolved.machine_start_gcode).toBe(H3C_START);
    expect(resolved.nozzle_diameter).toEqual(["0.6"]);
  });

  it("lets the user's own delta win over a companion", async () => {
    const resolved = await resolveProfileInheritance(
      "printers",
      stub("Bambu Lab H3C 0.4 nozzle", { machine_start_gcode: ";user" }),
    );
    expect(resolved.machine_start_gcode).toBe(";user");
  });

  it("never overwrites a key the ancestor defines itself", async () => {
    const resolved = await resolveProfileInheritance("printers", stub("Own Start"));
    expect(resolved.machine_start_gcode).toBe(";own");
  });

  it("does not hand a companion to another vendor's preset of the same name", async () => {
    // Prefer the child's own vendor: "Other" defines the name, BBL is preferred
    // for a vendorless stub, so ask for the Other one through its own child.
    write("Other", "Other child.json", {
      type: "machine",
      name: "Other child",
      inherits: "Bambu Lab H3C 0.4 nozzle",
    });
    const resolved = await resolveProfileInheritance("printers", stub("Other child"));
    expect(resolved.machine_start_gcode).toBe(";other vendor");
  });

  it("refuses to slice with a silently generic start gcode when a companion is unreadable", async () => {
    write("BBL", "Broken 0.4 nozzle.json", {
      type: "machine",
      name: "Broken 0.4 nozzle",
      inherits: "fdm_machine_common",
    });
    write("BBL", "Broken 0.4 nozzle template machine_start_gcode.json", "{ not json");
    await expect(resolveProfileInheritance("printers", stub("Broken 0.4 nozzle"))).rejects.toMatchObject({
      status: 500,
    });
    await expect(resolveProfileInheritance("printers", stub("Broken 0.4 nozzle"))).rejects.toBeInstanceOf(AppError);
  });

  it("leaves a preset without companions as it was", async () => {
    const resolved = await resolveProfileInheritance("printers", stub("fdm_bbl_3dp_001_common"));
    expect(resolved.machine_start_gcode).toBe(GENERIC);
  });
});
