import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = path.resolve(__dirname, "../..");

export const DEFAULT_DARWIN_BIN = "/Library/PrivilegedHelperTools/thermocap-smc";

export function resolveDarwinBinary(env = process.env) {
  if (env.THERMOCAP_BACKEND_BIN) {
    return env.THERMOCAP_BACKEND_BIN;
  }
  const candidates = [
    DEFAULT_DARWIN_BIN,
    "/usr/local/bin/thermocap-smc",
    "/opt/homebrew/bin/thermocap-smc",
    path.join(PACKAGE_ROOT, "native", "thermocap-smc"),
    // Graceful fallback if user hasn't re-run `sudo thermocap setup` after upgrading from pifan-smc
    "/Library/PrivilegedHelperTools/pifan-smc",
  ];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return DEFAULT_DARWIN_BIN;
}

function shouldUseSudoForWrite(env = process.env) {
  if (env.THERMOCAP_NO_SUDO === "1") return false;
  if (typeof process.getuid === "function" && process.getuid() === 0) return false;
  return true;
}

function buildErrorResult(bin, cmd, fullArgs, err) {
  const stdout = typeof err.stdout === "string" ? err.stdout.trim() : "";
  const stderr = typeof err.stderr === "string" ? err.stderr.trim() : "";
  let data = null;
  try {
    if (stdout) data = JSON.parse(stdout);
  } catch {
    // ignore non-JSON stdout
  }
  const errMsg = data?.error || stderr || err.message;
  let hint = "";
  if (err.code === "ENOENT") {
    hint = `thermocap-smc binary not found. Run: sudo thcap setup (or sudo "${path.join(PACKAGE_ROOT, "install.sh")}")`;
  } else if (/password is required|a password is required|Root privileges required|sudo/i.test(errMsg)) {
    hint = `Passwordless sudo for ${bin} is not configured. Run: sudo thcap setup (or sudo "${path.join(PACKAGE_ROOT, "install.sh")}")`;
  } else if (/AppleSMC|kern_return=-536870174/i.test(errMsg)) {
    hint = "AppleSMC access blocked (sandbox or missing IOKit entitlement).";
  }
  return {
    ok: false,
    bin,
    cmd,
    args: fullArgs,
    stdout,
    data,
    stderr: errMsg,
    hint,
  };
}

function runDarwinHelperSync(bin, args, options = {}) {
  const env = options.env || process.env;
  const isWrite = Boolean(options.write);
  const timeoutMs = options.timeoutMs ?? (isWrite ? 20000 : 5000);

  let cmd = bin;
  let fullArgs = [...args, "--json"];
  if (isWrite && shouldUseSudoForWrite(env)) {
    cmd = "/usr/bin/sudo";
    fullArgs = ["-n", bin, ...args, "--json"];
  }

  try {
    const stdout = execFileSync(cmd, fullArgs, {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    let data = null;
    try {
      data = JSON.parse(stdout);
    } catch {
      // non-JSON fallback
    }
    return { ok: true, bin, cmd, args: fullArgs, stdout, data, stderr: "" };
  } catch (err) {
    return buildErrorResult(bin, cmd, fullArgs, err);
  }
}

function runDarwinHelperAsync(bin, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 4000;
  const fullArgs = [...args, "--json"];
  return new Promise((resolve) => {
    execFile(bin, fullArgs, { encoding: "utf8", timeout: timeoutMs }, (err, stdout = "", stderr = "") => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        resolve(buildErrorResult(bin, bin, fullArgs, err));
        return;
      }
      const trimmed = String(stdout).trim();
      let data = null;
      try {
        data = JSON.parse(trimmed);
      } catch {
        // ignore
      }
      resolve({ ok: true, bin, cmd: bin, args: fullArgs, stdout: trimmed, data, stderr: "" });
    });
  });
}

export function createDarwinSmcBackend(options = {}) {
  const env = options.env || process.env;
  const bin = options.bin || resolveDarwinBinary(env);

  return {
    id: "darwin-smc",
    platform: "darwin",
    binaryPath: bin,

    readStatus(callOptions = {}) {
      return runDarwinHelperSync(bin, ["status"], { ...callOptions, env, write: false });
    },

    readStatusAsync(callOptions = {}) {
      return runDarwinHelperAsync(bin, ["status"], { ...callOptions, env });
    },

    setPercent(percent, callOptions = {}) {
      const pct = Math.max(0, Math.min(100, Math.round(Number(percent))));
      const args = pct >= 100 ? ["max"] : ["pct", String(pct)];
      return runDarwinHelperSync(bin, args, { ...callOptions, env, write: true });
    },

    setAuto(callOptions = {}) {
      return runDarwinHelperSync(bin, ["auto"], { ...callOptions, env, write: true });
    },

    doctor() {
      const readRes = runDarwinHelperSync(bin, ["status"], { env, write: false });
      let writeReady = false;
      let writeNote = "";

      if (env.THERMOCAP_NO_SUDO === "1" || (typeof process.getuid === "function" && process.getuid() === 0)) {
        writeReady = true;
        writeNote = "running as root or THERMOCAP_NO_SUDO=1";
      } else {
        try {
          const out = execFileSync("/usr/bin/sudo", ["-n", "-l", bin], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
          writeReady = out.includes(bin);
          writeNote = writeReady ? "passwordless sudo configured" : "not listed in sudoers";
        } catch {
          writeReady = false;
          writeNote = `Not configured. Run: sudo thcap setup (or sudo "${path.join(PACKAGE_ROOT, "install.sh")}")`;
        }
      }

      return {
        ok: process.platform === "darwin" && readRes.ok && writeReady,
        backendId: "darwin-smc",
        backendBin: bin,
        helperVersion: readRes.data?.helperVersion || null,
        sensorsReadable: readRes.ok,
        writeReady,
        writeNote,
        fans: readRes.data?.fans || [],
        thermal: readRes.data?.thermal || null,
        error: readRes.ok ? null : readRes.stderr,
        hint:
          readRes.ok && writeReady
            ? "Ready! Keep Fan Control disabled inside Stats app (monitoring-only)."
            : readRes.hint || writeNote,
      };
    },
  };
}
