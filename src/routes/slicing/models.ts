export interface SlicingSettings {
  printer?: string;
  preset?: string;
  filament?: string;
  bedType?: string;
  plate?: string;
  multicolorOnePlate?: boolean;
  arrange?: boolean;
  orient?: boolean;
  exportType?: "gcode" | "3mf";
  // Rack printers (H3C, P3C), Bambu Studio only: the hotends per extruder
  // ("9"), one type per hotend ("Standard,...,TPU285,Standard") and optionally
  // one diameter per hotend, comma- or semicolon-separated. See nozzle-rack.ts.
  extruderNozzleCount?: string;
  extruderNozzleVolumeType?: string;
  extruderNozzleDiameter?: string;
}

export interface SliceResult {
  gcodes: string[];
  workdir: string;
}

export interface SliceMetaData {
  printTime: number; //print time in seconds
  filamentUsedG: number; // filament used in grams
  filamentUsedMm: number; // total length of filament used in millimeters
}

export type Category = "printers" | "presets" | "filaments";

export interface UploadedProfiles {
  printer?: Buffer;
  preset?: Buffer;
  filaments?: Buffer[];
}
