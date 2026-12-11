import { createDarwinSmcBackend, resolveDarwinBinary } from "./darwin-smc.mjs";

export { createDarwinSmcBackend, resolveDarwinBinary };

/**
 * Fallback stub backend for platforms whose native hardware driver is not yet implemented.
 * Future backends (e.g. `linux-hwmon.mjs`, `windows-bridge.mjs`) plug into `createBackend()`.
 */
export function createUnsupportedBackend(platform = process.platform) {
  const hintByPlatform = {
    linux:
      "Linux hwmon backend is planned (PRs welcome: lib/backends/linux-hwmon.mjs using /sys/class/hwmon + nvidia-smi).",
    win32:
      "Windows backend is planned (PRs welcome: lib/backends/windows-bridge.mjs using NVML / LibreHardwareMonitor / FanControl).",
  };
  const errMsg = `Thermocap hardware backend is not yet supported on platform "${platform}".`;
  const hint = hintByPlatform[platform] || "Currently supported platforms: macOS (Apple Silicon).";

  const unsupported = () => ({
    ok: false,
    bin: null,
    cmd: null,
    args: [],
    stdout: "",
    data: null,
    stderr: errMsg,
    hint,
  });

  return {
    id: `unsupported-${platform}`,
    platform,
    binaryPath: null,
    readStatus: unsupported,
    readStatusAsync: async () => unsupported(),
    setPercent: unsupported,
    setAuto: unsupported,
    doctor() {
      return {
        ok: false,
        backendId: `unsupported-${platform}`,
        backendBin: null,
        sensorsReadable: false,
        writeReady: false,
        writeNote: errMsg,
        fans: [],
        thermal: null,
        error: errMsg,
        hint,
      };
    },
  };
}

/**
 * Resolve the active hardware backend.
 * Callers & tests may inject a custom `options.backend` implementing:
 *   { id, platform, binaryPath, readStatus, readStatusAsync, setPercent, setAuto, doctor }
 */
export function createBackend(options = {}) {
  if (options.backend && typeof options.backend === "object") {
    return options.backend;
  }
  const platform = options.platform || process.platform;
  if (platform === "darwin") {
    return createDarwinSmcBackend(options);
  }
  return createUnsupportedBackend(platform);
}
