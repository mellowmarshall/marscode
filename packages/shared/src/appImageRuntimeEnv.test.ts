import { describe, expect, it } from "vite-plus/test";

import { stripAppImageRuntimeEnv } from "./appImageRuntimeEnv.ts";

describe("stripAppImageRuntimeEnv", () => {
  it("strips both current APPDIR and stale previous AppImage mounts across path vars", () => {
    const scrubbed = stripAppImageRuntimeEnv({
      APPIMAGE: "/opt/apps/MarsCode-main.AppImage",
      APPDIR: "/tmp/.mount_MarsCopbFjEb",
      ARGV0: "/opt/apps/MarsCode-main.AppImage",
      OWD: "/home/dev",
      PATH: "/tmp/.mount_MarsCopbFjEb:/tmp/.mount_MarsCokkhonP/usr/bin:/usr/bin",
      LD_LIBRARY_PATH: "/tmp/.mount_MarsCopbFjEb/usr/lib:/tmp/.mount_MarsCokkhonP/usr/lib",
      XDG_DATA_DIRS:
        "/tmp/.mount_MarsCopbFjEb/usr/share/:/tmp/.mount_MarsCokkhonP/usr/share/:/usr/share",
      GSETTINGS_SCHEMA_DIR:
        "/tmp/.mount_MarsCopbFjEb/usr/share/glib-2.0/schemas:/tmp/.mount_MarsCokkhonP/usr/share/glib-2.0/schemas",
      KEEP: "1",
    });

    expect(scrubbed).toEqual({
      PATH: "/usr/bin",
      XDG_DATA_DIRS: "/usr/share",
      KEEP: "1",
    });
    for (const key of [
      "APPIMAGE",
      "APPDIR",
      "ARGV0",
      "OWD",
      "LD_LIBRARY_PATH",
      "GSETTINGS_SCHEMA_DIR",
    ]) {
      expect(scrubbed).toHaveProperty(key, undefined);
    }
  });

  it("strips stale own-app AppImage mounts even after APPIMAGE and APPDIR were cleared", () => {
    const scrubbed = stripAppImageRuntimeEnv({
      LD_LIBRARY_PATH: "/tmp/.mount_MarsCokkhonP/usr/lib",
      GSETTINGS_SCHEMA_DIR: "/tmp/.mount_T3-Codold123/usr/share/glib-2.0/schemas",
      XDG_DATA_DIRS: "/tmp/.mount_T3Code999/usr/share:/usr/share",
      PATH: "/usr/bin",
    });

    expect(scrubbed).toEqual({
      XDG_DATA_DIRS: "/usr/share",
      PATH: "/usr/bin",
    });
    expect(scrubbed).toHaveProperty("LD_LIBRARY_PATH", undefined);
    expect(scrubbed).toHaveProperty("GSETTINGS_SCHEMA_DIR", undefined);
  });

  it("leaves unrelated env and non-app mounts untouched when outside an AppImage", () => {
    const plain = { PATH: "/usr/bin", LD_LIBRARY_PATH: "/opt/lib" };
    expect(stripAppImageRuntimeEnv(plain)).toBe(plain);

    const otherMount = { PATH: "/tmp/.mount_Other123/usr/bin:/usr/bin" };
    expect(stripAppImageRuntimeEnv(otherMount)).toBe(otherMount);
  });

  it("preserves parent-traversal entries, user library entries, and lone current-dir colon", () => {
    const scrubbed = stripAppImageRuntimeEnv({
      APPIMAGE: "/opt/apps/MarsCode-main.AppImage",
      APPDIR: "/tmp/.mount_MarsCopbFjEb",
      LD_LIBRARY_PATH:
        "/tmp/.mount_MarsCopbFjEb/usr/lib;/tmp/.mount_MarsCoOld123/usr/lib;/tmp/link/../.mount_MarsCoOld123/lib;/opt/custom/lib",
      PATH: "/tmp/.mount_MarsCopbFjEb:",
    });

    expect(scrubbed).toEqual({
      LD_LIBRARY_PATH: "/tmp/link/../.mount_MarsCoOld123/lib:/opt/custom/lib",
      PATH: ":",
    });
  });
});
