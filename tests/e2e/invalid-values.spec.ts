import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWriteStream, promises as fs } from "fs";
import os from "os";
import path from "path";
import archiver from "archiver";
import { Open } from "unzipper";
import {
  describeInvalidParams,
  parseInvalidParams,
  stripInheritSentinels,
  stripRejectedSettings,
} from "../../src/routes/slicing/invalid-values";

const CLI_LOG = `Param values in 3mf/config error:
raft_first_layer_expansion: -1 not in range [0.000000,340282346638528859811704183484516925440.000000]
tree_support_wall_count: -1 not in range [0.000000,2.000000]
wall_loops: 1000 not in range [0.000000,999.000000]
run found error, return -18, exit...
`;

let dir: string;

async function make3mf(file: string, settings: Record<string, unknown>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(file);
    const archive = archiver("zip");
    output.on("close", () => resolve());
    archive.on("error", reject);
    archive.pipe(output);
    archive.append("<model/>", { name: "3D/3dmodel.model" });
    archive.append(JSON.stringify(settings), { name: "Metadata/project_settings.config" });
    archive.append("plate", { name: "Metadata/model_settings.config" });
    void archive.finalize();
  });
}

async function readSettings(file: string): Promise<Record<string, unknown>> {
  const directory = await Open.file(file);
  const entry = directory.files.find((f) => f.path === "Metadata/project_settings.config");
  return JSON.parse((await entry!.buffer()).toString("utf-8"));
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "invalid-values-"));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("invalid 3MF parameter handling", () => {
  it("parses the CLI's rejected values", () => {
    const params = parseInvalidParams(CLI_LOG);
    expect(params.map((p) => [p.key, p.value])).toEqual([
      ["raft_first_layer_expansion", "-1"],
      ["tree_support_wall_count", "-1"],
      ["wall_loops", "1000"],
    ]);
    expect(describeInvalidParams(params)).toBe(
      "raft_first_layer_expansion = -1, tree_support_wall_count = -1, wall_loops = 1000",
    );
  });

  it("strips only rejected -1 inherit sentinels and keeps the rest of the 3MF", async () => {
    const file = path.join(dir, "model.3mf");
    await make3mf(file, {
      raft_first_layer_expansion: "-1",
      tree_support_wall_count: ["-1"],
      wall_loops: "1000",
      z_offset: "-1",
      layer_height: "0.2",
    });

    const removed = await stripInheritSentinels(file, parseInvalidParams(CLI_LOG));

    expect(removed.sort()).toEqual(["raft_first_layer_expansion", "tree_support_wall_count"]);
    expect(await readSettings(file)).toEqual({
      wall_loops: "1000",
      z_offset: "-1",
      layer_height: "0.2",
    });
    const names = (await Open.file(file)).files.map((f) => f.path).sort();
    expect(names).toEqual([
      "3D/3dmodel.model",
      "Metadata/model_settings.config",
      "Metadata/project_settings.config",
    ]);
  });

  it("leaves the file untouched when no rejected key holds the sentinel", async () => {
    const file = path.join(dir, "model.3mf");
    await make3mf(file, { wall_loops: "1000" });
    const before = await fs.readFile(file);

    const removed = await stripInheritSentinels(file, parseInvalidParams(CLI_LOG));

    expect(removed).toEqual([]);
    expect(Buffer.compare(before, await fs.readFile(file))).toBe(0);
  });

  it("strips every rejected key, whatever its value, for slices with own profiles", async () => {
    const file = path.join(dir, "model.3mf");
    await make3mf(file, {
      wall_filament: "0",
      retraction_distances_when_cut: ["30"],
      layer_height: "0.2",
    });
    const log = `wall_filament: 0 not in range [1.000000,1000.000000]
retraction_distances_when_cut: 30 not in range [10.000000,18.000000]
`;

    const removed = await stripRejectedSettings(file, parseInvalidParams(log));

    expect(removed.sort()).toEqual(["retraction_distances_when_cut", "wall_filament"]);
    expect(await readSettings(file)).toEqual({ layer_height: "0.2" });
  });
});
