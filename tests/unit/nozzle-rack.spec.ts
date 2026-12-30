import { describe, expect, it } from "vitest";
import { AppError } from "../../src/middleware/error";
import { nozzleRackArgs, parseNozzleRack, rackNozzleVolumeTypes } from "../../src/routes/slicing/nozzle-rack";

// An H3C is one extruder with nine hotends, one of them for TPU 2.85mm.
// Without the rack the CLI slices for one Standard hotend, puts the TPU on it,
// and the printer refuses the file (HMS 0500-80D0).

const H3C_TYPES = "Standard,Standard,Standard,Standard,Standard,Standard,Standard,TPU285,Standard";
const H3C_DIAMETERS = "0.4,0.4,0.4,0.4,0.4,0.4,0.4,0.4,0.2";
const H3C = { counts: [9], volumeTypes: H3C_TYPES.split(","), diameters: H3C_DIAMETERS.split(",") };

describe("parseNozzleRack", () => {
  it("returns undefined without a rack", () => {
    expect(parseNozzleRack({}, "bambu")).toBeUndefined();
    expect(parseNozzleRack({ extruderNozzleCount: " , " }, "bambu")).toBeUndefined();
  });

  it("takes the hotends of an H3C in the CLI's spelling", () => {
    expect(
      parseNozzleRack(
        {
          extruderNozzleCount: "9",
          extruderNozzleVolumeType: H3C_TYPES.replace("TPU285", "tpu285").replace(/,/g, ";"),
          extruderNozzleDiameter: H3C_DIAMETERS,
        },
        "bambu",
      ),
    ).toEqual(H3C);
  });

  it("leaves the diameters out when none are given", () => {
    expect(
      parseNozzleRack({ extruderNozzleCount: "2", extruderNozzleVolumeType: "High Flow,TPU High Flow" }, "bambu"),
    ).toEqual({ counts: [2], volumeTypes: ["High Flow", "TPU High Flow"], diameters: undefined });
  });

  it("accepts a sidecar without a flavor, as a local Bambu Studio run is", () => {
    expect(parseNozzleRack({ extruderNozzleCount: "1", extruderNozzleVolumeType: "Standard" }, undefined)).toEqual({
      counts: [1],
      volumeTypes: ["Standard"],
      diameters: undefined,
    });
  });

  it.each([
    ["a type the CLI does not know", { extruderNozzleCount: "2", extruderNozzleVolumeType: "Standard,HT01" }],
    ["fewer types than hotends", { extruderNozzleCount: "9", extruderNozzleVolumeType: "Standard,TPU285" }],
    ["types without a count", { extruderNozzleVolumeType: "Standard" }],
    ["a count that is not a whole number", { extruderNozzleCount: "1.5", extruderNozzleVolumeType: "Standard" }],
    ["a count of zero", { extruderNozzleCount: "0", extruderNozzleVolumeType: "Standard" }],
    ["a count without types", { extruderNozzleCount: "2" }],
    [
      "fewer diameters than hotends",
      { extruderNozzleCount: "2", extruderNozzleVolumeType: "Standard,Standard", extruderNozzleDiameter: "0.4" },
    ],
    [
      "a diameter that is not a number",
      { extruderNozzleCount: "1", extruderNozzleVolumeType: "Standard", extruderNozzleDiameter: "0.4mm" },
    ],
    [
      "a diameter of zero",
      { extruderNozzleCount: "1", extruderNozzleVolumeType: "Standard", extruderNozzleDiameter: "0" },
    ],
  ])("refuses %s", (_label, bad) => {
    expect(() => parseNozzleRack(bad, "bambu")).toThrow(AppError);
    try {
      parseNozzleRack(bad, "bambu");
    } catch (error) {
      expect((error as AppError).status).toBe(400);
    }
  });

  it("refuses a rack on the OrcaSlicer image", () => {
    expect(() => parseNozzleRack({ extruderNozzleCount: "1", extruderNozzleVolumeType: "Standard" }, "orca")).toThrow(
      AppError,
    );
  });
});

describe("rackNozzleVolumeTypes", () => {
  it("is Hybrid for hotends of different types, as Bambu Studio writes it", () => {
    expect(rackNozzleVolumeTypes(H3C)).toEqual(["Hybrid"]);
  });

  it("is the hotends' own type when they all have it", () => {
    expect(rackNozzleVolumeTypes({ counts: [3], volumeTypes: ["High Flow", "High Flow", "High Flow"] })).toEqual([
      "High Flow",
    ]);
  });

  it("is one value per extruder", () => {
    expect(rackNozzleVolumeTypes({ counts: [2, 1], volumeTypes: ["Standard", "Standard", "TPU285"] })).toEqual([
      "Standard",
      "TPU285",
    ]);
  });
});

describe("nozzleRackArgs", () => {
  const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  it("passes the rack with commas, which the CLI needs for enum lists", () => {
    const args = nozzleRackArgs(H3C);
    expect(value(args, "--extruder-nozzle-count")).toBe("9");
    expect(value(args, "--extruder-nozzle-volume-type")).toBe(H3C_TYPES);
    expect(value(args, "--extruder-nozzle-diameter")).toBe(H3C_DIAMETERS);
    expect(value(args, "--nozzle-volume-type")).toBe("Hybrid");
    expect(args.join(" ")).not.toContain(";");
  });

  it("passes no diameters when the rack has none", () => {
    const args = nozzleRackArgs({ counts: [1], volumeTypes: ["Standard"] });
    expect(args).toContain("--extruder-nozzle-volume-type");
    expect(args).not.toContain("--extruder-nozzle-diameter");
  });

  it("adds nothing without a rack", () => {
    expect(nozzleRackArgs(undefined)).toEqual([]);
  });
});
