import { afterEach, describe, expect, it } from "vitest";
import { sidecarRevision } from "../../src/routes/health/health.service";

const original = process.env.SIDECAR_REVISION;

afterEach(() => {
  if (original === undefined) delete process.env.SIDECAR_REVISION;
  else process.env.SIDECAR_REVISION = original;
});

describe("sidecar revision", () => {
  it("reports the commit baked in at build time", () => {
    process.env.SIDECAR_REVISION = "61B705AF3D3D47BDB5A370F7A1AA2209C3C9C257";
    expect(sidecarRevision()).toBe("61b705af3d3d47bdb5a370f7a1aa2209c3c9c257");
  });

  it("reports unknown when unset or not a commit id", () => {
    delete process.env.SIDECAR_REVISION;
    expect(sidecarRevision()).toBe("unknown");
    process.env.SIDECAR_REVISION = "main; rm -rf /";
    expect(sidecarRevision()).toBe("unknown");
  });
});
