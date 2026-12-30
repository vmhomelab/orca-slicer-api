import { promises as fs } from "fs";
import * as path from "path";
import * as os from "os";
import { execFile } from "child_process";
import { AppError } from "../../middleware/error";
import type {
  SlicingSettings,
  SliceResult,
  SliceMetaData,
  UploadedProfiles,
} from "./models";
import { Open } from "unzipper";
import {
  CLI_INVALID_VALUES_IN_3MF,
  describeInvalidParams,
  parseInvalidParams,
  stripInheritSentinels,
  stripRejectedSettings,
} from "./invalid-values";
import { nozzleRackArgs, parseNozzleRack } from "./nozzle-rack";

export async function sliceModel(
  file: Buffer,
  filename: string,
  settings: SlicingSettings,
  tempProfiles?: UploadedProfiles,
): Promise<SliceResult> {
  // Before any work dir exists: a bad rack is a 400 that leaves nothing behind.
  const nozzleRack = parseNozzleRack(settings);

  let workdir: string;
  let inPath: string;
  let inputDir: string;
  let outputDir: string;
  try {
    workdir = await fs.mkdtemp(path.join(os.tmpdir(), "slice-"));
    inputDir = path.join(workdir, "input");
    outputDir = path.join(workdir, "output");
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });

    inPath = path.join(inputDir, filename);
    await fs.writeFile(inPath, file);

    if (tempProfiles) {
      await writeTempProfiles(tempProfiles, inputDir);
    }
  } catch (error) {
    throw new AppError(
      500,
      "Failed to prepare slicing",
      error instanceof Error ? error.message : String(error),
    );
  }

  const basePath = process.env.DATA_PATH || path.join(process.cwd(), "data");

  const args: string[] = [];

  if (settings.exportType === "3mf") {
    args.push("--export-3mf", "result.3mf");
  }

  const sliceArg = settings.plate === undefined ? "1" : settings.plate;
  args.push("--slice", sliceArg);

  if (settings.arrange !== undefined) {
    args.push("--arrange", settings.arrange ? "1" : "0");
  }

  if (settings.orient !== undefined) {
    args.push("--orient", settings.orient ? "1" : "0");
  }

  if (tempProfiles?.printer && tempProfiles?.preset) {
    const settingsArg = `${inputDir}/printer.json;${inputDir}/preset.json`;
    args.push("--load-settings", settingsArg);
  } else if (settings.printer && settings.preset) {
    const settingsArg = `${basePath}/printers/${settings.printer}.json;${basePath}/presets/${settings.preset}.json`;
    args.push("--load-settings", settingsArg);
  }

  if (tempProfiles?.filaments?.length) {
    const filamentsArg = tempProfiles.filaments
      .map((_profile, index) => path.join(inputDir, `filament-${index + 1}.json`))
      .join(";");
    args.push("--load-filaments", filamentsArg);
  } else if (settings.filament) {
    args.push(
      "--load-filaments",
      `${basePath}/filaments/${settings.filament}.json`,
    );
  }

  const loadsOwnSettings = args.includes("--load-settings");

  args.push(...nozzleRackArgs(nozzleRack));

  if (settings.bedType) {
    args.push("--curr-bed-type", settings.bedType);
  }

  if (settings.multicolorOnePlate) {
    args.push("--allow-multicolor-oneplate");
  }

  args.push("--allow-newer-file");
  args.push("--outputdir", outputDir);

  args.push(inPath);

  if (!process.env.ORCASLICER_PATH) {
    throw new AppError(
      500,
      "Slicing is not configured properly on the server",
      "ORCASLICER_PATH environment variable is not defined",
    );
  }

  const slicerPath = process.env.ORCASLICER_PATH as string;
  let sanitized = false;
  for (;;) {
    const run = await runSlicer(slicerPath, args);
    if (!run.error) break;

    const resultJsonPath = path.join(outputDir, "result.json");
    let json;
    try {
      const content = await fs.readFile(resultJsonPath, "utf-8");
      json = JSON.parse(content);
    } catch {
      await fs.rm(workdir, { recursive: true, force: true });

      throw new AppError(500, "Failed to slice the model", run.error.message);
    }

    if (json?.error_string) {
      const invalid =
        json.return_code === CLI_INVALID_VALUES_IN_3MF
          ? parseInvalidParams(`${run.stdout}\n${run.stderr}`)
          : [];

      // Bambu Studio / Orca GUI exports store "-1" for options that inherit
      // from the parent preset; the headless CLI rejects them. Drop exactly
      // the rejected sentinel keys from the 3MF and retry once, like the GUI
      // falling back to the inherited value. When the request loads its own
      // printer/process profiles, those set the options anyway, so every
      // rejected embedded value is dropped (e.g. Bambu Studio's
      // `wall_filament = 0`), like the GUI resetting them on import.
      if (!sanitized && invalid.length > 0 && inPath.toLowerCase().endsWith(".3mf")) {
        const removed = loadsOwnSettings
          ? await stripRejectedSettings(inPath, invalid)
          : await stripInheritSentinels(inPath, invalid);
        if (removed.length > 0) {
          sanitized = true;
          console.warn(`Retrying slice without rejected 3MF settings: ${removed.join(", ")}`);
          await fs.rm(path.join(outputDir, "result.json"), { force: true });
          continue;
        }
      }

      await fs.rm(workdir, { recursive: true, force: true });

      const detail = invalid.length > 0 ? ` Rejected values: ${describeInvalidParams(invalid)}.` : "";
      throw new AppError(
        500,
        `Slicing failed with error from slicer: ${json.error_string}${detail}`,
      );
    }

    await fs.rm(workdir, { recursive: true, force: true });

    throw new AppError(500, "Failed to slice the model", run.error.message);
  }

  const files = await fs.readdir(outputDir);
  let resultFiles: string[];

  if (settings.exportType === "3mf") {
    resultFiles = files
      .filter((f) => f.toLowerCase().endsWith(".3mf"))
      .map((f) => path.join(outputDir, f));
  } else {
    resultFiles = files
      .filter((f) => f.toLowerCase().endsWith(".gcode"))
      .map((f) => path.join(outputDir, f));
  }

  return { gcodes: resultFiles, workdir };
}

interface SlicerRun {
  error: Error | null;
  stdout: string;
  stderr: string;
}

/** Run the slicer CLI, keeping its output for error diagnostics. */
function runSlicer(slicerPath: string, args: string[]): Promise<SlicerRun> {
  return new Promise((resolve) => {
    execFile(
      slicerPath,
      args,
      { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({ error: error ?? null, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

/**
 * Extract metadata (print time, filament used) from a G-code or 3MF file.
 * @param filePath The path to the file.
 * @returns The extracted metadata.
 */
export async function getMetaDataFromFile(
  filePath: string,
): Promise<SliceMetaData> {
  let data = {
    printTime: 0,
    filamentUsedG: 0,
    filamentUsedMm: 0,
  };

  if (filePath.endsWith(".gcode")) {
    try {
      const content = await fs.readFile(filePath, "utf-8");
      data = parseMetaDataFromString(content);
    } catch (error) {
      console.error(
        "Failed to read G-code file for metadata extraction:",
        error,
      );
    }
  } else if (filePath.endsWith(".3mf")) {
    try {
      const dir = await Open.file(filePath);
      for (const file of dir.files.filter((f) => f.path.endsWith(".gcode"))) {
        const content = (await file.buffer()).toString("utf-8");
        const metaData = parseMetaDataFromString(content);
        data.printTime += metaData.printTime;
        data.filamentUsedG += metaData.filamentUsedG;
        data.filamentUsedMm += metaData.filamentUsedMm;
      }
    } catch (error) {
      console.error("Failed to read 3MF file for metadata extraction:", error);
    }
  }

  return data;
}

function parseMetaDataFromString(content: string): SliceMetaData {
  const data: SliceMetaData = {
    printTime: 0,
    filamentUsedG: 0,
    filamentUsedMm: 0,
  };

  try {
    // Extract print time
    const timeIndex = content.indexOf("total estimated time");
    if (timeIndex !== -1) {
      const timeSlice = content.slice(timeIndex, timeIndex + 80);
      const timeMatch = timeSlice.match(
        /total estimated time:\s*((?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?)/i,
      );
      if (timeMatch) {
        const days = parseInt(timeMatch[2] || "0");
        const hours = parseInt(timeMatch[3] || "0");
        const minutes = parseInt(timeMatch[4] || "0");
        const seconds = parseInt(timeMatch[5] || "0");
        data.printTime = days * 86400 + hours * 3600 + minutes * 60 + seconds;
      }
    }

    if (timeIndex === -1) {
      const altTimeIndex = content.indexOf(
        "; estimated printing time (normal mode)",
      );
      if (altTimeIndex !== -1) {
        const timeSlice = content.slice(altTimeIndex, altTimeIndex + 100);
        const timeMatch = timeSlice.match(
          /; estimated printing time \(normal mode\) = \s*((?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?)/i,
        );
        if (timeMatch) {
          const days = parseInt(timeMatch[2] || "0");
          const hours = parseInt(timeMatch[3] || "0");
          const minutes = parseInt(timeMatch[4] || "0");
          const seconds = parseInt(timeMatch[5] || "0");
          data.printTime = days * 86400 + hours * 3600 + minutes * 60 + seconds;
        }
      }
    }

    // Extract filament used [mm]
    const filamentMmIndex = content.indexOf("; filament used [mm]");
    if (filamentMmIndex !== -1) {
      const filamentMmSlice = content.slice(
        filamentMmIndex,
        filamentMmIndex + 50,
      );
      const mmMatch = filamentMmSlice.match(
        /; filament used \[mm\] = \s*(\d+(\.\d+)?)/,
      );
      if (mmMatch) {
        data.filamentUsedMm = parseFloat(mmMatch[1]);
      }
    }

    // Extract filament used [g]
    const filamentGIndex = content.indexOf("; filament used [g]");
    if (filamentGIndex !== -1) {
      const filamentGSlice = content.slice(filamentGIndex, filamentGIndex + 50);
      const gMatch = filamentGSlice.match(
        /; filament used \[g\] = \s*(\d+(\.\d+)?)/,
      );
      if (gMatch) {
        data.filamentUsedG = parseFloat(gMatch[1]);
      }
    }

    // BambuStudio writes the totals into its header block instead, e.g.
    // "; total filament length [mm] : 97.30" / "; total filament weight [g] : 0.82".
    if (data.filamentUsedMm === 0) {
      const mmMatch = content.match(/^; total filament length \[mm\] :\s*(\d+(?:\.\d+)?)/m);
      if (mmMatch) {
        data.filamentUsedMm = parseFloat(mmMatch[1]);
      }
    }
    if (data.filamentUsedG === 0) {
      const gMatch = content.match(/^; total filament weight \[g\] :\s*(\d+(?:\.\d+)?)/m);
      if (gMatch) {
        data.filamentUsedG = parseFloat(gMatch[1]);
      }
    }
  } catch (err) {
    console.error("Failed to parse metadata from string:", err);
  }

  return data;
}

async function writeTempProfiles(
  profiles: UploadedProfiles,
  inputDir: string,
): Promise<void> {
  try {
    const printerPath = path.join(inputDir, "printer.json");
    const presetPath = path.join(inputDir, "preset.json");

    const writes: Promise<void>[] = [];

    if (profiles.printer && profiles.printer.length > 0) {
      writes.push(fs.writeFile(printerPath, profiles.printer));
    }
    if (profiles.preset && profiles.preset.length > 0) {
      writes.push(fs.writeFile(presetPath, profiles.preset));
    }
    for (const [index, filament] of (profiles.filaments || []).entries()) {
      if (filament.length > 0) {
        writes.push(fs.writeFile(path.join(inputDir, `filament-${index + 1}.json`), filament));
      }
    }

    await Promise.all(writes);
  } catch (error) {
    throw new AppError(
      500,
      "Failed to write temporary profiles",
      error instanceof Error ? error.message : String(error),
    );
  }
}
