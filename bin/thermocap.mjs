#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CAP_C,
  DEFAULT_COOLDOWN_SEC,
  DEFAULT_TTL_SEC,
  PACKAGE_VERSION,
  clampNumber,
  computeEmergencySafetyFloor,
  createBackend,
  evaluateTempLeases,
  forceAuto,
  formatTemp,
  getDefaultStateFile,
  getStatus,
  loadConfig,
  loadState,
  reconcileState,
  releaseFan,
  runDoctor,
  saveState,
  setDutyLease,
  setTempCap,
  withStateLock,
} from "../lib/thermocap-core.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

function printHelp() {
  console.log(`thcap (pi-thermocap) — Lightweight CPU/GPU thermal cap CLI

Usage:
  thcap <cap> [--ttl <sec>] [--reason <text>] [--owner-pid <pid>] [--json]
  thcap run [<cap>] [--ttl <sec>] [--cooldown <sec>] [--reason <text>] -- <command...>
  thcap off [--json]
  thcap [status] [--json]
  thcap doctor [--json]
  thcap version
  thcap help
  sudo thcap setup | uninstall

Examples:
  thcap
  thcap 80 --ttl 600 --reason "ollama qwen"
  thcap run 80 --cooldown 45 -- ollama run qwen2.5:32b
  thcap run -- cargo build --release
  thcap status --json
  thcap off
`);
}

function parseFlags(argv) {
  const flags = {};
  const positionals = [];
  let passthrough = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      passthrough = argv.slice(i + 1);
      break;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals, passthrough };
}

function output(result, asJson, humanFormatter) {
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(humanFormatter(result));
}

function formatStatusHuman(res) {
  const lines = [];
  if (!res.ok) {
    lines.push(`[thermocap] Error: ${res.error || "hardware backend unavailable"}`);
    if (res.hint) lines.push(`Hint: ${res.hint}`);
  } else {
    const hwTag = res.ftst != null ? ` (Ftst=${res.ftst})` : res.backendId ? ` (${res.backendId})` : "";
    const verTag = res.version ? ` v${res.version}` : "";
    const smcTag = res.helperVersion ? ` | smc ${res.helperVersion}` : "";
    lines.push(`[thermocap${verTag}${smcTag}] Target: ${res.effectiveTarget}${hwTag}`);
    if (res.helperOutdated) {
      lines.push(
        `  Warning: thermocap-smc helper is outdated (expected ${res.expectedHelperVersion}) — run: sudo thcap setup`
      );
    }
    if (!res.fans || res.fans.length === 0) {
      lines.push("  Fans: none detected (fanless device — temperature monitoring only)");
    } else {
      for (const f of res.fans) {
        lines.push(
          `  Fan ${f.index}: ${f.currentRpm} RPM (${f.percent}%), target ${f.targetRpm} RPM, range ${f.minRpm}-${f.maxRpm} [${f.modeName}]`
        );
      }
    }
    if (res.thermal) {
      const t = res.thermal;
      const parts = [];
      if (t.cpuTempC != null) parts.push(`CPU ${t.cpuTempC}°C`);
      if (t.gpuTempC != null) parts.push(`GPU ${t.gpuTempC}°C`);
      if (t.socTempC != null) parts.push(`SoC ${t.socTempC}°C`);
      if (t.ssdTempC != null) parts.push(`SSD ${t.ssdTempC}°C`);
      if (parts.length) lines.push(`Thermal: ${parts.join(" | ")}`);
    }
  }
  if (res.activeLeases.length === 0) {
    lines.push("Active caps: none (OS auto)");
  } else {
    lines.push(`Active caps (${res.activeLeases.length}):`);
    for (const l of res.activeLeases) {
      const tag = l.cooldown ? "cooldown" : "active";
      const reason = l.reason ? ` — ${l.reason}` : "";
      lines.push(`  - ${l.id} [${l.mode}, ${tag}, ${l.remainingSec}s left]${reason}`);
    }
  }
  return lines.join("\n");
}

function formatMutationHuman(actionName, res) {
  const lines = [];
  if (!res.ok) {
    lines.push(`[thermocap] ${actionName} failed: ${res.backend?.stderr || "unknown error"}`);
    if (res.backend?.hint) lines.push(`Hint: ${res.backend.hint}`);
    return lines.join("\n");
  }
  lines.push(`[thermocap] ${actionName} OK -> effective target: ${res.target?.label || "auto"}`);
  if (res.leaseId) {
    lines.push(`Lease: ${res.leaseId} (TTL ${res.ttlSec}s)`);
  }
  if (res.hardware?.fans?.length) {
    const fText = res.hardware.fans
      .map((f) => `Fan${f.index}=${f.currentRpm}->${f.targetRpm}rpm(${f.modeName})`)
      .join(", ");
    lines.push(`Hardware: ${fText}`);
  }
  if (res.activeLeases && res.activeLeases.length > 0) {
    lines.push(
      `Active caps: ${res.activeLeases
        .map((l) => `${l.id}(${l.mode}, ${l.remainingSec}s)`)
        .join(", ")}`
    );
  } else {
    lines.push("Active caps: none (OS auto)");
  }
  return lines.join("\n");
}

function formatTempCapHuman(res) {
  const lines = [];
  if (!res.ok) {
    lines.push(`[thermocap] failed: ${res.backend?.stderr || "unknown error"}`);
    if (res.backend?.hint) lines.push(`Hint: ${res.backend.hint}`);
    return lines.join("\n");
  }
  const unit = res.unit || "C";
  const steps = (res.policy?.thermalAuto?.gpuSteps || [])
    .map((s) => `${formatTemp(s.tempC, unit, 0)}→${s.percent}%`)
    .join(", ");
  const revert = formatTemp(res.policy?.thermalAuto?.autoRevertBelowC ?? 48, unit, 0);
  lines.push(
    `[thermocap] Keep ≤${formatTemp(res.capC, unit, 0)} (CPU/GPU): ramps ${steps} | auto-revert ≤${revert}`
  );
  const t = res.thermal;
  const thermalStr = t
    ? ` | Current: CPU ${formatTemp(t.cpuTempC, unit, 1)} · GPU ${formatTemp(t.gpuTempC, unit, 1)}`
    : "";
  lines.push(
    `Lease: ${res.leaseId} (TTL ${res.ttlSec}s)${thermalStr} -> ${res.target?.label || "auto"}`
  );
  return lines.join("\n");
}

function runBundledScript(scriptName) {
  const scriptPath = path.join(REPO_ROOT, scriptName);
  const res = spawnSync("/bin/bash", [scriptPath], { stdio: "inherit" });
  process.exit(res.status ?? 1);
}

async function runWatchdogLoop() {
  const stateFile = getDefaultStateFile();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  try {
    withStateLock(stateFile, () => {
      const state = loadState(stateFile);
      state.watchdogPid = process.pid;
      saveState(state, stateFile);
    });
  } catch {
    // will retry on loop tick
  }

  const backend = createBackend();
  while (true) {
    let nextWakeMs = 2000;
    try {
      const hwRes = backend.readStatus();
      if (hwRes.ok && hwRes.data?.thermal) {
        evaluateTempLeases(hwRes.data.thermal, { stateFile, fans: hwRes.data.fans });
      }
      const res = reconcileState({ stateFile, disableWatchdog: true });
      if (res.activeLeases.length === 0) {
        return;
      }
      if (hwRes.ok && hwRes.data?.thermal) {
        const hasManualHardware =
          (hwRes.data?.fans || []).some((f) => f.mode === 1 || f.modeName === "manual") ||
          (res.target?.percent ?? 0) > 0;
        if (hasManualHardware) {
          const floor = computeEmergencySafetyFloor(hwRes.data.thermal);
          const currentPct = res.target?.percent ?? 0;
          if (floor.minPercent > 0 && currentPct < floor.minPercent) {
            setDutyLease(
              {
                percent: floor.minPercent,
                ttlSec: 30,
                leaseId: "safety-watchdog",
                reason: floor.reason || "thermal safety override",
              },
              { stateFile, disableWatchdog: true }
            );
          }
        }
      }
      const current = loadState(stateFile);
      if (current.watchdogPid && current.watchdogPid !== process.pid) {
        return;
      }
      const now = Date.now();
      for (const lease of Object.values(current.leases)) {
        const remaining = lease.expiresAt - now;
        if (remaining > 0 && remaining < nextWakeMs) {
          nextWakeMs = Math.max(250, remaining + 100);
        }
      }
    } catch {
      // Never let a transient error kill the safety watchdog; retry cleanly after 2s
      nextWakeMs = 2000;
    }
    await sleep(nextWakeMs);
  }
}

async function runWrappedCommand(flags, positionals, passthrough) {
  if (flags.pct !== undefined || flags.prewarm !== undefined) {
    console.error(
      "[thermocap] Error: Percentage fan mode (--pct / --prewarm) is not supported. Use a temperature cap instead: `thcap run 80 -- <command...>`"
    );
    process.exit(2);
  }
  if (flags.temp !== undefined) {
    console.error(
      "[thermocap] Error: --temp is no longer needed. Pass the cap directly: `thcap run 80 -- <command...>`"
    );
    process.exit(2);
  }

  let capArg = null;
  let cmdArgs = [];
  if (passthrough !== null) {
    cmdArgs = passthrough;
    if (positionals.length > 1) {
      console.error("Usage: thcap run [<cap>] [options] -- <command...>");
      process.exit(2);
    }
    if (positionals.length === 1) {
      capArg = positionals[0];
    }
  } else if (positionals.length >= 2 && /^\d{2,3}(?:\.\d+)?$/.test(positionals[0])) {
    capArg = positionals[0];
    cmdArgs = positionals.slice(1);
  } else {
    cmdArgs = positionals;
  }

  if (cmdArgs.length === 0) {
    console.error("Usage: thcap run [<cap>] [options] -- <command...>");
    process.exit(2);
  }

  const cfg = loadConfig();
  const displayUnit = cfg.tempUnit || "C";
  let capTemp;
  let capUnit;

  if (capArg !== null) {
    if (/^\d{1,3}%$/.test(capArg)) {
      console.error(
        `[thermocap] Error: Percentage fan speed ('${capArg}') is not supported. Use a target temperature, e.g. 'thcap run 80 -- <command...>'.`
      );
      process.exit(2);
    }
    if (!/^\d{2,3}(?:\.\d+)?$/.test(capArg)) {
      console.error(
        `[thermocap] Error: Invalid temperature cap '${capArg}'. Usage: thcap run [<cap>] [options] -- <command...>`
      );
      process.exit(2);
    }
    capTemp = Number(capArg);
    capUnit = displayUnit;
  } else {
    capTemp = Number(cfg.defaultCapC ?? DEFAULT_CAP_C);
    capUnit = "C";
  }

  const ttlSec = clampNumber(flags.ttl, 30, 3600, 900);
  const cooldownSec = clampNumber(flags.cooldown, 0, 300, DEFAULT_COOLDOWN_SEC);
  const leaseId = flags.lease || `run-${process.pid}-${Date.now()}`;
  const reason = flags.reason || cmdArgs.join(" ").slice(0, 80);

  const capParams = {
    cap: capTemp,
    unit: capUnit,
    ttlSec,
    leaseId,
    reason,
    ownerPid: process.pid,
  };
  const acquireRes = setTempCap(capParams);
  const renewLease = () => setTempCap(capParams, { forceApply: false });

  if (!acquireRes.ok) {
    console.error(
      `[thermocap] Warning: could not configure thermal cap (${acquireRes.backend?.stderr}). Running command anyway.`
    );
  }

  // Heartbeat keeps the lease alive for commands that outlive the initial TTL (no sudo calls on renewal)
  const heartbeatMs = Math.max(10_000, Math.floor((ttlSec * 1000) / 3));
  const heartbeat = setInterval(() => {
    try {
      renewLease();
    } catch {
      // ignore transient renewal errors
    }
  }, heartbeatMs);
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  let released = false;
  const cleanup = () => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    releaseFan({ leaseId, cooldownSec });
  };

  const child = spawn(cmdArgs[0], cmdArgs.slice(1), { stdio: "inherit" });

  const onSigint = () => {
    try {
      child.kill("SIGINT");
    } catch {
      // child already exited
    }
  };
  const onSigterm = () => {
    try {
      child.kill("SIGTERM");
    } catch {
      // child already exited
    }
  };
  const detachSignals = () => {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  };

  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  child.on("error", (err) => {
    detachSignals();
    cleanup();
    const code = err && err.code === "ENOENT" ? 127 : 1;
    console.error(`[thermocap] Failed to run '${cmdArgs[0]}': ${err.message}`);
    process.exit(code);
  });

  child.on("exit", (code, signal) => {
    detachSignals();
    cleanup();
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });
}

async function main() {
  const argv = process.argv.slice(2);
  let [subcmd, ...rest] = argv;
  if (!subcmd) {
    subcmd = "status";
    rest = [];
  } else if (subcmd === "--json") {
    subcmd = "status";
    rest = argv;
  }

  if (subcmd === "help" || subcmd === "--help" || subcmd === "-h") {
    printHelp();
    process.exit(0);
  }

  if (subcmd === "version" || subcmd === "--version" || subcmd === "-v") {
    console.log(`pi-thermocap ${PACKAGE_VERSION}`);
    process.exit(0);
  }

  if (subcmd === "_watchdog") {
    await runWatchdogLoop();
    process.exit(0);
  }

  if (subcmd === "setup" || subcmd === "install") {
    runBundledScript("install.sh");
    return;
  }

  if (subcmd === "uninstall") {
    runBundledScript("uninstall.sh");
    return;
  }

  const { flags, positionals, passthrough } = parseFlags(rest);
  if (flags.help) {
    printHelp();
    process.exit(0);
  }

  const asJson = Boolean(flags.json);

  try {
    switch (subcmd) {
      case "status": {
        const res = getStatus();
        output(res, asJson, formatStatusHuman);
        process.exit(res.ok ? 0 : 1);
      }

      case "doctor": {
        const res = runDoctor();
        output(res, asJson, (r) => {
          const helperStatus =
            r.backendId === "darwin-smc"
              ? r.helperOutdated
                ? `${r.helperVersion || "pre-0.1.2"} (OUTDATED — expected ${r.expectedHelperVersion}; run: sudo thcap setup)`
                : `${r.helperVersion || "unknown"} (up to date)`
              : "n/a";
          const lines = [
            `Version: pi-thermocap ${r.version}`,
            `Helper version: ${helperStatus}`,
            `Platform: ${r.platform}/${r.arch}`,
            `Backend: ${r.backendId}${r.backendBin ? ` (${r.backendBin})` : ""}`,
            `Sensors readable: ${r.sensorsReadable ? "YES" : "NO"}`,
            `Fan write ready: ${r.writeReady ? "YES" : "NO"} (${r.writeNote})`,
            `Config file: ${r.configFile}`,
            `State file: ${r.stateFile}`,
          ];
          if (r.fans.length > 0) {
            lines.push(
              `Fans: ${r.fans
                .map((f) => `Fan${f.index} ${f.currentRpm}rpm (${f.minRpm}-${f.maxRpm})`)
                .join(", ")}`
            );
          } else if (r.sensorsReadable) {
            lines.push("Fans: none detected (fanless device — temperature monitoring only)");
          }
          if (r.thermal) {
            lines.push(
              `Thermal: CPU ${r.thermal.cpuTempC ?? "?"}°C | GPU ${r.thermal.gpuTempC ?? "?"}°C`
            );
          }
          if (r.error) lines.push(`Error: ${r.error}`);
          if (r.hint) lines.push(`Note: ${r.hint}`);
          return lines.join("\n");
        });
        process.exit(res.ok ? 0 : 1);
      }

      case "off": {
        const res = forceAuto();
        output(res, asJson, (r) => formatMutationHuman("off", r));
        process.exit(res.ok ? 0 : 1);
      }

      case "run": {
        await runWrappedCommand(flags, positionals, passthrough);
        return;
      }

      default:
        if (/^\d{2,3}(?:\.\d+)?$/.test(subcmd)) {
          const unit = loadConfig().tempUnit || "C";
          const res = setTempCap({
            cap: Number(subcmd),
            unit,
            ttlSec: flags.ttl !== undefined ? Number(flags.ttl) : DEFAULT_TTL_SEC,
            leaseId: flags.lease,
            reason: flags.reason,
            ownerPid: flags["owner-pid"] !== undefined ? Number(flags["owner-pid"]) : undefined,
          });
          output(res, asJson, formatTempCapHuman);
          process.exit(res.ok ? 0 : 1);
        }
        if (subcmd === "auto") {
          console.error(
            "Use 'thcap off' to clear all active caps and return to OS automatic control."
          );
          process.exit(2);
        }
        if (subcmd === "release") {
          console.error(
            "The 'release' subcommand was removed. Use 'thcap run <cap> -- <command...>' for automatic per-command release, or 'thcap off' to clear all caps."
          );
          process.exit(2);
        }
        if (subcmd === "temp") {
          const hintCap = positionals[0] && /^\d{2,3}(?:\.\d+)?$/.test(positionals[0]) ? positionals[0] : "80";
          console.error(
            `The 'temp' subcommand is no longer needed. Pass the target temperature directly: 'thcap ${hintCap}'.`
          );
          process.exit(2);
        }
        if (/^\d{1,3}%$/.test(subcmd)) {
          console.error(
            `Percentage fan control ('${subcmd}') is not supported. Thermocap focuses on temperature caps — use e.g. 'thcap 80'.`
          );
          process.exit(2);
        }
        console.error(`Unknown subcommand: ${subcmd}`);
        printHelp();
        process.exit(2);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (asJson) {
      console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(`[thermocap] Error: ${message}`);
    }
    process.exit(1);
  }
}

main();
