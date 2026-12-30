import { describe, expect, it } from "vitest";
import { request } from "./setup";

// POST /profiles/resolve returns what the slicer would use for a preset: the
// `inherits:` chain flattened against the bundled profiles. Printbuddy shows
// these values in its slice dialog (an older sidecar answers 404 there).

describe("POST /profiles/resolve", () => {
  it("flattens an inherits-only stub against the bundled profiles", async () => {
    const res = await request
      .post("/profiles/resolve")
      .send({ category: "machine", profile: { inherits: "Bambu Lab P1S 0.4 nozzle" } });

    expect(res.status).toBe(200);
    expect(res.body.profile.nozzle_diameter).toEqual(["0.4"]);
    expect(res.body.profile.bed_shape).toEqual(["0x0", "256x0", "256x256", "0x256"]);
  });

  it("keeps a user's own values over the bundled ones", async () => {
    const res = await request.post("/profiles/resolve").send({
      category: "machine",
      profile: { name: "Mine", inherits: "Bambu Lab P1S 0.4 nozzle", nozzle_diameter: ["0.6"] },
    });

    expect(res.status).toBe(200);
    expect(res.body.profile.nozzle_diameter).toEqual(["0.6"]);
    expect(res.body.profile.name).toBe("Mine");
    expect(res.body.profile.bed_shape).toBeDefined();
  });

  it.each([
    ["machine", "Bambu Lab P1S 0.4 nozzle"],
    ["process", "0.20mm Standard @BambuLab"],
    ["filament", "Generic PLA"],
  ])("accepts the %s category", async (category, inherits) => {
    const res = await request.post("/profiles/resolve").send({ category, profile: { inherits } });
    // Unknown parents in the fixture tree are a 400 from the resolver, never
    // a category error.
    expect([200, 400]).toContain(res.status);
    expect(res.body.message ?? "").not.toMatch(/category/i);
  });

  it("returns an already flat profile unchanged", async () => {
    const flat = { name: "Flat", type: "machine", nozzle_diameter: ["0.8"] };
    const res = await request.post("/profiles/resolve").send({ category: "machine", profile: flat });

    expect(res.status).toBe(200);
    expect(res.body.profile).toEqual(flat);
  });

  it("treats an empty profile as flat", async () => {
    const res = await request.post("/profiles/resolve").send({ category: "machine", profile: {} });
    expect(res.status).toBe(200);
    expect(res.body.profile).toEqual({});
  });

  it.each([
    ["no category", { profile: { inherits: "x" } }],
    ["the storage name of a category", { category: "printers", profile: { inherits: "x" } }],
    ["a prototype property as category", { category: "constructor", profile: { inherits: "x" } }],
    ["no profile", { category: "machine" }],
    ["a profile that is not an object", { category: "machine", profile: "x" }],
    ["a profile that is an array", { category: "machine", profile: [] }],
  ])("rejects %s", async (_label, body) => {
    const res = await request.post("/profiles/resolve").send(body);
    expect(res.status).toBe(400);
  });

  it("answers 400 for a parent the bundled profiles do not have", async () => {
    const res = await request
      .post("/profiles/resolve")
      .send({ category: "machine", profile: { inherits: "No Such Parent" } });
    expect(res.status).toBe(400);
  });

  it("refuses a path as parent name", async () => {
    const res = await request
      .post("/profiles/resolve")
      .send({ category: "machine", profile: { inherits: "../../etc/passwd" } });
    expect(res.status).toBe(400);
  });
});
