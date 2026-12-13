import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONFIG,
  EXPECTED_HELPER_VERSION,
  PACKAGE_VERSION,
  advanceSmoothThermalState,
  applyThermocapSpecToConfig,
  buildTempCapPolicy,
  computeEmergencySafetyFloor,
  createBackend,
  createThermalController,
  evaluateTempLeases,
  evaluateThermalTarget,
  forceAuto,
  getDefaultStateFile,
  getStatus,
  getStatusAsync,
  isCooledBelowThreshold,
  loadConfig,
  matchCommandRule,
  normalizeDutyTarget,
  parseThermocapSpec,
  reconcileState,
  releaseFan,
  runDoctor,
  setDutyLease,
  setTempCap,
  withStateLock,
} from "./thermocap-core.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = path.resolve(__dirname, "../bin/thermocap.mjs");

function createMockBackendBin(tmpDir, temps = { cpu: 43.0, gpu: 51.0 }, helperVersion = EXPECTED_HELPER_VERSION) {
  const logFile = path.join(tmpDir, "smc-calls.log");
  const scriptPath = path.join(tmpDir, "mock-thermocap-smc.sh");
  const helperLine = helperVersion ? `  "helperVersion": "${helperVersion}",\n` : "";
  const script = `#!/bin/sh
echo "$*" >> "${logFile}"
cat <<'JSON'
{
  "ok": true,
${helperLine}  "action": "$1",
  "fanCount": 2,
  "ftst": 0,
  "fans": [
    { "index": 0, "currentRpm": 1400, "targetRpm": 1400, "minRpm": 1350, "maxRpm": 5777, "percent": 1, "mode": 0, "modeName": "auto" },
    { "index": 1, "currentRpm": 1450, "targetRpm": 1450, "minRpm": 1350, "maxRpm": 5777, "percent": 2, "mode": 0, "modeName": "auto" }
  ],
  "thermal": {
    "cpuTempC": ${temps.cpu},
    "cpuPeakC": ${temps.cpu + 5},
    "gpuTempC": ${temps.gpu},
    "gpuPeakC": ${temps.gpu + 2},
    "socTempC": 50.0,
    "ssdTempC": 31.0,
    "batteryTempC": 30.5
  }
}
JSON
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return {
    bin: scriptPath,
    readCalls() {
      if (!fs.existsSync(logFile)) return [];
      return fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
    },
  };
}

test("matchCommandRule assigns thermal capC for LLM serving & builds, avoiding argument false positives", () => {
  const llm = matchCommandRule("ollama run qwen2.5:32b");
  assert.equal(llm?.name, "local-llm");
  assert.equal(llm?.capC, 75);

  const cargo = matchCommandRule("cargo build --release");
  assert.equal(cargo?.name, "native-build");
  assert.equal(cargo?.capC, 80);

  const web = matchCommandRule("cd app && pnpm run build");
  assert.equal(web?.name, "js-build");
  assert.equal(web?.capC, 85);

  assert.equal(matchCommandRule("npx tsc --noEmit")?.name, "js-build");
  assert.equal(matchCommandRule("npx jest --runInBand")?.name, "test-runner");
  assert.equal(matchCommandRule("ninja -C build")?.name, "native-build");

  // Must NOT false-trigger on mentions inside arguments or filenames
  assert.equal(matchCommandRule("npm i -D jest"), null);
  assert.equal(matchCommandRule("cat tsc.log"), null);
  assert.equal(matchCommandRule("git commit -m 'fix ninja build'"), null);
  assert.equal(matchCommandRule("grep pytest README.md"), null);
  assert.equal(matchCommandRule("tsc --version"), null);
  assert.equal(matchCommandRule("git status"), null);
  assert.equal(matchCommandRule("ls -la"), null);
});

test("evaluateThermalTarget uses smooth 5%-step linear 80°C cap curve (74/77/80°C) with 5°C hysteresis", () => {
  const curve = DEFAULT_CONFIG.thermalAuto;
  assert.deepEqual(curve, buildTempCapPolicy(80).thermalAuto);

  // Idle / below T-6 (43C CPU, 73C GPU) -> 0% (silent)
  assert.equal(evaluateThermalTarget({ cpuTempC: 43, gpuTempC: 73 }, curve, 0), 0);

  // GPU reaches 74C (T-6) -> whisper-quiet 15%
  assert.equal(evaluateThermalTarget({ cpuTempC: 52, gpuTempC: 74 }, curve, 0), 15);

  // Smooth 5% interpolation: 75C -> 25%, 77C -> 45%, 78C -> 65%, 80C -> 100%
  assert.equal(evaluateThermalTarget({ cpuTempC: 52, gpuTempC: 75 }, curve, 15), 25);
  assert.equal(evaluateThermalTarget({ cpuTempC: 52, gpuTempC: 77 }, curve, 25), 45);
  assert.equal(evaluateThermalTarget({ cpuTempC: 52, gpuTempC: 78 }, curve, 45), 65);
  assert.equal(evaluateThermalTarget({ cpuTempC: 60, gpuTempC: 80 }, curve, 65), 100);

  // Downward 1°C deadband suppresses small ±0.5°C wobbles without pinning fan way above curve
  assert.equal(evaluateThermalTarget({ cpuTempC: 55, gpuTempC: 76.5 }, curve, 45), 45);
  assert.equal(evaluateThermalTarget({ cpuTempC: 55, gpuTempC: 74.5 }, curve, 45), 30);

  // Hysteresis (5°C) keeps gentle 15% floor down to 69C (74 - 5), turns off below 69C
  assert.equal(evaluateThermalTarget({ cpuTempC: 50, gpuTempC: 70 }, curve, 15), 15);
  assert.equal(evaluateThermalTarget({ cpuTempC: 50, gpuTempC: 68.5 }, curve, 15), 0);

  // CPU compile spike at 80C while GPU cool -> 100%
  assert.equal(evaluateThermalTarget({ cpuTempC: 80, gpuTempC: 55 }, curve, 0), 100);

  // Auto-revert threshold (default <= 48C requires BOTH CPU and GPU <= 48C)
  assert.equal(isCooledBelowThreshold({ cpuTempC: 47.5, gpuTempC: 48.0 }, curve), true);
  assert.equal(isCooledBelowThreshold({ cpuTempC: 45.0, gpuTempC: 50.0 }, curve), false);
  assert.equal(isCooledBelowThreshold({ cpuTempC: 49.0, gpuTempC: 45.0 }, curve), false);

  // loadConfig derives thermalAuto curve automatically from user's defaultCapC (unless explicitly overridden)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thermocap-cfg-"));
  const cfgPath = path.join(tmpDir, "thermocap.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ defaultCapC: 75 }), "utf8");
  const loaded75 = loadConfig(cfgPath);
  assert.equal(loaded75.defaultCapC, 75);
  assert.deepEqual(loaded75.thermalAuto.gpuSteps, [
    { tempC: 69, percent: 15 },
    { tempC: 72, percent: 45 },
    { tempC: 75, percent: 100 },
  ]);
  assert.deepEqual(loaded75.thermalAuto.cpuSteps, loaded75.thermalAuto.gpuSteps);

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ defaultCapC: 75, thermalAuto: { enabled: false } }),
    "utf8"
  );
  const loadedDisabled = loadConfig(cfgPath);
  assert.equal(loadedDisabled.thermalAuto.enabled, false);
  assert.equal(loadedDisabled.thermalAuto.gpuSteps[2].tempC, 75);
});

test("createThermalController smooths micro-spikes (EMA + 3s debounce) and glides gently up/down with hold", () => {
  const curve = buildTempCapPolicy(80).thermalAuto;
  const ctrl = createThermalController({ alpha: 0.25 });
  const t0 = 1_700_000_000_000;

  // 1. Cool idle baseline
  assert.equal(ctrl.step({ cpuTempC: 50, gpuTempC: 50 }, curve, t0).nextPercent, 0);

  // 2. Brief 2-second 78°C micro-spike -> EMA stays cool, fan stays completely silent (0%)!
  assert.equal(ctrl.step({ cpuTempC: 52, gpuTempC: 78 }, curve, t0 + 1000).nextPercent, 0);
  assert.equal(ctrl.step({ cpuTempC: 52, gpuTempC: 78 }, curve, t0 + 2000).nextPercent, 0);
  assert.equal(ctrl.step({ cpuTempC: 50, gpuTempC: 52 }, curve, t0 + 3000).nextPercent, 0);

  // 3. Sustained 78°C load -> warms EMA past 74°C, waits 3s debounce, starts softly (<=30%), then glides +10%/3s
  let lastPct = 0;
  const seen = [];
  for (let sec = 4; sec <= 28; sec += 1) {
    const { nextPercent } = ctrl.step({ cpuTempC: 60, gpuTempC: 78 }, curve, t0 + sec * 1000);
    if (nextPercent !== lastPct) {
      assert.ok(nextPercent - lastPct <= 30, `initial wake-up must be gentle, jumped ${lastPct}->${nextPercent}`);
      if (lastPct > 0) {
        assert.ok(nextPercent - lastPct <= 10, `ramp-up step must be <=10%, jumped ${lastPct}->${nextPercent}`);
      }
      seen.push(nextPercent);
      lastPct = nextPercent;
    }
  }
  assert.ok(seen.length >= 3, `expected smooth multi-step ramp-up, saw ${JSON.stringify(seen)}`);
  assert.ok(seen[0] <= 30, `first spin-up should be <=30%, got ${seen[0]}`);
  assert.ok(lastPct >= 55, `sustained 78°C should glide up to >=55%, got ${lastPct}`);

  // 4. Cool down to 55°C -> glides down gently (-5% per 8s), holds 15s at 15% before turning off to 0%
  const downSteps = [];
  let prev = lastPct;
  for (let sec = 29; sec <= 180; sec += 1) {
    const { nextPercent } = ctrl.step({ cpuTempC: 55, gpuTempC: 55 }, curve, t0 + sec * 1000);
    if (nextPercent !== prev) {
      if (nextPercent > 0) {
        assert.equal(prev - nextPercent, 5, `ramp-down must step by -5%, got ${prev}->${nextPercent}`);
      }
      downSteps.push({ sec, from: prev, to: nextPercent });
      prev = nextPercent;
    }
  }
  assert.ok(downSteps.length >= 4, `expected gentle multi-step cool-down, got ${JSON.stringify(downSteps)}`);
  assert.equal(prev, 0, "should eventually turn off to auto after 15s hold at 15%");

  // 5. OS auto floor guard: never override OS auto with a slower manual fan speed
  const autoGuardCtrl = createThermalController({ alpha: 1 });
  const autoFans40 = [
    { index: 0, currentRpm: 3100, minRpm: 1350, maxRpm: 5777, percent: 40, mode: 0, modeName: "auto" },
  ];
  // At 75°C (desired 25%) and 76°C (desired 35%), OS auto is already faster (40%) -> stay in auto (0)
  assert.equal(
    autoGuardCtrl.step({ cpuTempC: 60, gpuTempC: 75 }, curve, t0, { fans: autoFans40 }).nextPercent,
    0
  );
  assert.equal(
    autoGuardCtrl.step({ cpuTempC: 60, gpuTempC: 76 }, curve, t0 + 5000, { fans: autoFans40 }).nextPercent,
    0
  );
  // At 78°C (desired 65% > 40%), takes over cleanly ABOVE 40% (at 50%, never dipping to 30%)
  const wakeAboveAuto = autoGuardCtrl.step({ cpuTempC: 60, gpuTempC: 78 }, curve, t0 + 10_000, {
    fans: autoFans40,
  }).nextPercent;
  assert.equal(wakeAboveAuto, 50);
});

test("multi-agent lease arbitration keeps highest cooling demand until all leases release", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thermocap-arb-"));
  const stateFile = path.join(tmpDir, "state.json");
  const mock = createMockBackendBin(tmpDir, { cpu: 77.0, gpu: 77.0 });
  process.env.THERMOCAP_NO_SUDO = "1";
  const opts = { stateFile, bin: mock.bin, disableWatchdog: true };
  const t0 = 1_700_000_000_000;

  // Agent A caps at 75°C while GPU=77°C -> requires 100% (max)
  const r1 = setTempCap(
    { cap: 75, unit: "C", ttlSec: 300, leaseId: "llm-serve", reason: "ollama" },
    { ...opts, now: t0 }
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.target.label, "max(100%)");

  // Agent B caps at 80°C while GPU=77°C -> requires 45%, winner stays max(100%)
  const r2 = setTempCap(
    { cap: 80, unit: "C", ttlSec: 300, leaseId: "build-b", reason: "pnpm build" },
    { ...opts, now: t0 + 1000 }
  );
  assert.equal(r2.ok, true);
  assert.equal(r2.target.label, "max(100%)");
  assert.equal(r2.activeLeases.length, 2);

  // Agent A releases immediately -> drops gracefully to Agent B's 45%
  const r3 = releaseFan({ leaseId: "llm-serve", cooldownSec: 0 }, { ...opts, now: t0 + 2000 });
  assert.equal(r3.ok, true);
  assert.equal(r3.target.label, "45%");

  // Agent B releases with 30s cooldown -> stays 45% during cooldown, then auto
  releaseFan({ leaseId: "build-b", cooldownSec: 30 }, { ...opts, now: t0 + 3000 });
  const r5 = reconcileState({ ...opts, now: t0 + 34_000 });
  assert.equal(r5.target.label, "auto");
  assert.equal(r5.activeLeases.length, 0);

  const calls = mock.readCalls();
  assert.ok(calls.some((c) => c.startsWith("max")));
  assert.ok(calls.some((c) => c.startsWith("pct 45")));
  assert.ok(calls.at(-1).startsWith("auto"));
});

test("CLI supports `thermocap 80`, `run 80 -- cmd`, `run -- cmd`, `status --json`, and rejects `temp` / `%`", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thermocap-cli-"));
  const stateFile = path.join(tmpDir, "state.json");
  const configFile = path.join(tmpDir, "thermocap.json");
  const mock = createMockBackendBin(tmpDir, { cpu: 43.0, gpu: 51.0 });
  const env = {
    ...process.env,
    THERMOCAP_STATE_FILE: stateFile,
    THERMOCAP_CONFIG_FILE: configFile,
    THERMOCAP_BACKEND_BIN: mock.bin,
    THERMOCAP_NO_WATCHDOG: "1",
    THERMOCAP_NO_SUDO: "1",
  };

  // 1. `thermocap 80` directly sets temperature cap (cool -> zero SMC write!)
  const capOut = execFileSync(
    process.execPath,
    [CLI_PATH, "80", "--lease", "cli-cap", "--ttl", "600"],
    { env, encoding: "utf8" }
  );
  assert.match(capOut, /Keep ≤80°C \(CPU\/GPU\): ramps 74°C→15%, 77°C→45%, 80°C→100% \| auto-revert ≤48°C/);
  assert.equal(
    mock.readCalls().filter((c) => !c.startsWith("status")).length,
    0,
    "cool `thermocap 80` must NOT trigger any SMC write"
  );

  // 2. Bare `thcap`, `thcap --json`, `thcap doctor`, and `status --json` report version, helperVersion, live temps & cap lease
  const bareOut = execFileSync(process.execPath, [CLI_PATH], {
    env,
    encoding: "utf8",
  });
  assert.match(bareOut, new RegExp(`v${PACKAGE_VERSION.replace(/\./g, "\\.")} \\| smc ${EXPECTED_HELPER_VERSION.replace(/\./g, "\\.")}`));
  assert.match(bareOut, /Thermal:\s+CPU 43°C \| GPU 51°C/);
  const bareJsonOut = execFileSync(process.execPath, [CLI_PATH, "--json"], {
    env,
    encoding: "utf8",
  });
  const bareJson = JSON.parse(bareJsonOut);
  assert.equal(bareJson.ok, true);
  assert.equal(bareJson.version, PACKAGE_VERSION);
  assert.equal(bareJson.helperVersion, EXPECTED_HELPER_VERSION);
  assert.equal(bareJson.helperOutdated, false);

  const doctorOut = execFileSync(process.execPath, [CLI_PATH, "doctor"], {
    env,
    encoding: "utf8",
  });
  assert.match(doctorOut, /Helper version: .*up to date/);

  // Outdated helper (pre-0.1.2 without helperVersion) is flagged by both status & doctor
  const oldMock = createMockBackendBin(fs.mkdtempSync(path.join(os.tmpdir(), "thermocap-old-")), { cpu: 43, gpu: 51 }, null);
  const oldDoctor = runDoctor({ bin: oldMock.bin, env: { ...env, THERMOCAP_BIN: oldMock.bin } });
  assert.equal(oldDoctor.helperVersion, null);
  assert.equal(oldDoctor.helperOutdated, true);
  assert.match(oldDoctor.hint, /sudo thcap setup/);

  const helpOut = execFileSync(process.execPath, [CLI_PATH, "--help"], {
    env,
    encoding: "utf8",
  });
  assert.match(helpOut, /Usage:/);

  const statusOut = execFileSync(process.execPath, [CLI_PATH, "status", "--json"], {
    env,
    encoding: "utf8",
  });
  const statusJson = JSON.parse(statusOut);
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.thermal.cpuTempC, 43);
  assert.equal(statusJson.thermal.gpuTempC, 51);
  assert.equal(statusJson.activeLeases.length, 1);
  assert.equal(statusJson.activeLeases[0].kind, "cap");
  assert.equal(statusJson.activeLeases[0].capC, 80);
  assert.equal(statusJson.activeLeases[0].mode, "<=80°C (idle)");

  // 3. Sustained GPU heat (78°C over watchdog ticks) smoothly wakes fan & ramps up via evaluateTempLeases
  let baseNow = Date.now() + 1000;
  let becameActive = false;
  for (let i = 0; i < 8; i += 1) {
    const ev = evaluateTempLeases({ cpuTempC: 60, gpuTempC: 78 }, { stateFile, now: baseNow + i * 2000 });
    if (ev.changed) becameActive = true;
  }
  assert.equal(becameActive, true);
  const recHot = reconcileState({ stateFile, bin: mock.bin, disableWatchdog: true, now: baseNow + 16000 });
  assert.ok(recHot.target.percent >= 20, `expected smooth ramp >= 20%, got ${recHot.target.label}`);
  assert.ok(mock.readCalls().some((c) => c.startsWith("pct ")));

  // 4. When both cool below 48°C, evaluateTempLeases + reconcileState reverts to auto while keeping lease watching
  const evCool = evaluateTempLeases({ cpuTempC: 44, gpuTempC: 45 }, { stateFile, now: baseNow + 20000 });
  assert.equal(evCool.changed, true);
  const recCool = reconcileState({ stateFile, bin: mock.bin, disableWatchdog: true, now: baseNow + 20000 });
  assert.equal(recCool.target.label, "auto");
  assert.equal(recCool.activeLeases.length, 1);

  // 5. `off --json` clears all leases
  const offOut = execFileSync(process.execPath, [CLI_PATH, "off", "--json"], {
    env,
    encoding: "utf8",
  });
  assert.equal(JSON.parse(offOut).target.label, "auto");
  assert.equal(getStatus({ stateFile, bin: mock.bin }).activeLeases.length, 0);

  // 6. `thermocap run 80 -- <cmd>` and `thermocap run -- <cmd>` (default 80°C) work cleanly
  const runCap = spawnSync(
    process.execPath,
    [CLI_PATH, "run", "80", "--cooldown", "0", "--", process.execPath, "-e", "process.exit(0)"],
    { env, encoding: "utf8" }
  );
  assert.equal(runCap.status, 0);
  assert.equal(getStatus({ stateFile, bin: mock.bin }).activeLeases.length, 0);

  const runDefault = spawnSync(
    process.execPath,
    [CLI_PATH, "run", "--cooldown", "0", "--", process.execPath, "-e", "process.exit(0)"],
    { env, encoding: "utf8" }
  );
  assert.equal(runDefault.status, 0);
  assert.equal(getStatus({ stateFile, bin: mock.bin }).activeLeases.length, 0);

  // 7. Removed/unsupported syntax exits 2 with clear guidance
  const oldAuto = spawnSync(process.execPath, [CLI_PATH, "auto"], { env, encoding: "utf8" });
  assert.equal(oldAuto.status, 2);
  assert.match(oldAuto.stderr, /thcap off/);

  const oldRelease = spawnSync(process.execPath, [CLI_PATH, "release"], { env, encoding: "utf8" });
  assert.equal(oldRelease.status, 2);
  assert.match(oldRelease.stderr, /thcap off/);

  const oldTemp = spawnSync(process.execPath, [CLI_PATH, "temp", "80"], { env, encoding: "utf8" });
  assert.equal(oldTemp.status, 2);
  assert.match(oldTemp.stderr, /thcap 80/);

  const pctArg = spawnSync(process.execPath, [CLI_PATH, "75%"], { env, encoding: "utf8" });
  assert.equal(pctArg.status, 2);
  assert.match(pctArg.stderr, /not supported/);

  const runPct = spawnSync(
    process.execPath,
    [CLI_PATH, "run", "--pct", "80", "--", "echo", "hi"],
    { env, encoding: "utf8" }
  );
  assert.equal(runPct.status, 2);
  assert.match(runPct.stderr, /not supported/);

  const runTemp = spawnSync(
    process.execPath,
    [CLI_PATH, "run", "--temp", "80", "--", "echo", "hi"],
    { env, encoding: "utf8" }
  );
  assert.equal(runTemp.status, 2);
  assert.match(runTemp.stderr, /thcap run 80/);

  const removedBoost = spawnSync(process.execPath, [CLI_PATH, "boost"], { env, encoding: "utf8" });
  assert.equal(removedBoost.status, 2);
});

test("Pi extension renders footer status, thermal curve, /thcap commands, and tool_call capC hook", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thermocap-ext-"));
  const stateFile = path.join(tmpDir, "state.json");
  const configFile = path.join(tmpDir, "thermocap.json");
  const mock = createMockBackendBin(tmpDir, { cpu: 45.0, gpu: 74.0 }); // GPU=74C (80-6) triggers 45% under default 80°C cap

  process.env.THERMOCAP_STATE_FILE = stateFile;
  process.env.THERMOCAP_CONFIG_FILE = configFile;
  process.env.THERMOCAP_BACKEND_BIN = mock.bin;
  process.env.THERMOCAP_NO_WATCHDOG = "1";
  process.env.THERMOCAP_NO_SUDO = "1";

  const { default: thermocapExtension } = await import("../extensions/thermocap.ts");

  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const notifications = [];
  const statuses = [];

  const fakePi = {
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, cmd) {
      commands.set(name, cmd);
    },
    on(event, fn) {
      handlers.set(event, fn);
    },
  };
  const fakeCtx = {
    ui: {
      notify: (msg, level) => notifications.push({ msg, level }),
      setStatus: (key, val) => statuses.push({ key, val }),
    },
  };

  thermocapExtension(fakePi);

  // 1. session_start polls hardware -> sees GPU 74C (15% desired) -> wakes quietly at 15% + renders compact Braille + RPM footer
  await handlers.get("session_start")({}, fakeCtx);
  assert.ok(
    statuses.some(
      (s) =>
        s.val &&
        /[⠋⠙⠹⠸⠼⠴⠦⠧] \d+rpm \| CPU 45°C·GPU 74°C \| auto ≤80°C/.test(s.val)
    ),
    `Unexpected status bar format: ${statuses.map((s) => s.val).join(" | ")}`
  );
  assert.ok(mock.readCalls().some((c) => c.startsWith("pct 15")));

  // 2. `/thcap` shows clean status, `/thcap help` shows per-argument guide, and argument completions expose descriptions
  await commands.get("thcap").handler("", fakeCtx);
  assert.match(notifications.at(-1).msg, /cap=<=/);
  assert.ok(!notifications.at(-1).msg.includes("Commands:"));
  await commands.get("thcap").handler("help", fakeCtx);
  assert.match(notifications.at(-1).msg, /Commands:/);
  assert.match(notifications.at(-1).msg, /\/thcap off/);
  const completions = commands.get("thcap").getArgumentCompletions("");
  assert.ok(Array.isArray(completions) && completions.some((c) => c.value === "80" && c.description));
  assert.ok(completions.some((c) => c.value === "help" && c.description));

  // 2b. `/thcap 80%` and `/thcap max` warn and do NOT write fixed % fan speeds
  const callsBeforeReject = mock.readCalls().length;
  await commands.get("thcap").handler("80%", fakeCtx);
  assert.match(notifications.at(-1).msg, /not supported/);
  await commands.get("thcap").handler("max", fakeCtx);
  assert.match(notifications.at(-1).msg, /not supported/);
  await commands.get("thcap").handler("temp 80", fakeCtx);
  assert.match(notifications.at(-1).msg, /\/thcap 80/);
  assert.equal(mock.readCalls().length, callsBeforeReject);

  // 3. `/thcap bar` toggles footer status bar ON ↔ OFF, and `/thcap bar on|off` sets it explicitly
  await commands.get("thcap").handler("bar", fakeCtx);
  assert.equal(statuses.at(-1).val, undefined);
  await commands.get("thcap").handler("bar", fakeCtx);
  assert.ok(statuses.at(-1).val && statuses.at(-1).val.includes("CPU 45°C·GPU 74°C"));
  await commands.get("thcap").handler("bar off", fakeCtx);
  assert.equal(statuses.at(-1).val, undefined);
  await commands.get("thcap").handler("bar on", fakeCtx);
  assert.ok(statuses.at(-1).val && statuses.at(-1).val.includes("CPU 45°C·GPU 74°C"));

  // 4. `/thcap unit f` switches display to Fahrenheit (`45°C == 113°F`), `/thcap unit c` restores Celsius
  await commands.get("thcap").handler("unit f", fakeCtx);
  assert.ok(statuses.at(-1).val && statuses.at(-1).val.includes("CPU 113°F·GPU 165°F"));
  await commands.get("thcap").handler("unit c", fakeCtx);
  assert.ok(statuses.at(-1).val && statuses.at(-1).val.includes("CPU 45°C·GPU 74°C"));

  // 5. `/thcap 70` shows `cap(<N>%) ≤70°C` in footer status bar when actively cooling; toggling `/thcap bar` saves ONLY prefs (never freezes curves to disk)
  await commands.get("thcap").handler("70", fakeCtx);
  assert.match(statuses.at(-1).val, /\| cap\(\d{1,3}%\) ≤70°C$/);
  await commands.get("thcap").handler("bar", fakeCtx);
  assert.equal(statuses.at(-1).val, undefined);
  await commands.get("thcap").handler("bar", fakeCtx);
  assert.match(statuses.at(-1).val, /\| cap\(\d{1,3}%\) ≤70°C$/);
  const savedDisk = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(
    savedDisk.thermalAuto,
    undefined,
    "toggling /thcap bar must NEVER freeze thermalAuto curves onto disk"
  );
  assert.equal(savedDisk.statusBar, true);
  assert.equal(savedDisk.tempUnit, "C");
  await commands.get("thcap").handler("off --all", fakeCtx);
  assert.ok(statuses.at(-1).val && statuses.at(-1).val.endsWith("| off"));
  await commands.get("thcap").handler("80", fakeCtx);

  // 6. `tool_call` bash hook for `ollama run` sets a capC=75 lease (no fixed-% prewarm)
  await handlers.get("tool_call")(
    { toolName: "bash", toolCallId: "call-1", input: { command: "ollama run qwen2.5:32b" } },
    fakeCtx
  );
  const afterHook = getStatus({ stateFile, bin: mock.bin });
  assert.ok(afterHook.activeLeases.some((l) => l.kind === "cap" && l.capC === 75));
  await handlers.get("tool_execution_end")({ toolCallId: "call-1" }, fakeCtx);

  // 7. LLM tool `thermocap` supports `set` + `off` (session-scoped); `/thcap off` disables session AI writes
  const setRes = await tools
    .get("thermocap")
    .execute("tc-0", { action: "set", cap: 75 }, undefined, undefined, fakeCtx);
  assert.equal(JSON.parse(setRes.content[0].text).ok, true);
  assert.equal(JSON.parse(setRes.content[0].text).label, "<=75°C");

  const offRes = await tools
    .get("thermocap")
    .execute("tc-off", { action: "off" }, undefined, undefined, fakeCtx);
  assert.equal(JSON.parse(offRes.content[0].text).ok, true);
  assert.equal(JSON.parse(offRes.content[0].text).label, "off");

  const blockedRes = await tools
    .get("thermocap")
    .execute("tc-1", { action: "set", cap: 70 }, undefined, undefined, fakeCtx);
  assert.equal(JSON.parse(blockedRes.content[0].text).ok, false);

  // 8. session_shutdown cleans up status bar
  await handlers.get("session_shutdown")({}, fakeCtx);
  assert.equal(statuses.at(-1).val, undefined);
});

test("parseThermocapSpec and pi --thermocap CLI flag accept temperature caps and off, rejecting % / presets / JSON", async () => {
  // Unit checks for parseThermocapSpec
  assert.deepEqual(parseThermocapSpec("off"), { kind: "off", name: "off" });
  assert.throws(() => parseThermocapSpec("80%"), /not supported/);
  assert.throws(() => parseThermocapSpec("0%"), /not supported/);
  assert.throws(() => parseThermocapSpec("llm-serve"), /Unknown --thermocap value/);
  assert.throws(() => parseThermocapSpec('{"cap":75}'), /Unknown --thermocap value/);
  assert.throws(() => parseThermocapSpec('{"start":60}'), /Unknown --thermocap value/);

  // Target temperature caps: bare number uses configured default tempUnit (C or F), clamped to 55..95°C
  const capC = parseThermocapSpec("80", "C");
  assert.equal(capC.kind, "cap");
  assert.equal(capC.capC, 80);
  assert.equal(capC.name, "<=80°C");
  assert.deepEqual(capC.policy.thermalAuto.gpuSteps, [
    { tempC: 74, percent: 15 },
    { tempC: 77, percent: 45 },
    { tempC: 80, percent: 100 },
  ]);

  const capF = parseThermocapSpec("176", "F");
  assert.equal(capF.kind, "cap");
  assert.equal(capF.capC, 80);
  assert.equal(capF.name, "<=176°F");
  assert.deepEqual(capF.policy.thermalAuto.cpuSteps, capC.policy.thermalAuto.cpuSteps);

  // Explicit c/f suffixes are rejected; only bare numbers in current unit are accepted
  assert.throws(() => parseThermocapSpec("80c"), /Unknown --thermocap value/);
  assert.throws(() => parseThermocapSpec("176f"), /Unknown --thermocap value/);

  const capLow = parseThermocapSpec("44", "C");
  assert.equal(capLow.capC, 55);
  assert.equal(capLow.name, "<=55°C");
  assert.equal(capLow.policy.thermalAuto.autoRevertBelowC, 45);

  const capHigh = parseThermocapSpec("100", "C");
  assert.equal(capHigh.capC, 95);
  assert.equal(capHigh.name, "<=95°C");
  assert.deepEqual(capHigh.policy.thermalAuto.gpuSteps, [
    { tempC: 89, percent: 15 },
    { tempC: 92, percent: 45 },
    { tempC: 95, percent: 100 },
  ]);

  const capHighF = parseThermocapSpec("203", "F");
  assert.equal(capHighF.capC, 95);
  assert.equal(capHighF.name, "<=203°F");

  // Emergency thermal safety floor prevents cooling starvation at high temps
  assert.equal(computeEmergencySafetyFloor({ cpuTempC: 65, gpuTempC: 68 }).minPercent, 0);
  assert.equal(computeEmergencySafetyFloor({ cpuTempC: 65, gpuTempC: 82 }).minPercent, 70);
  assert.equal(computeEmergencySafetyFloor({ cpuTempC: 91, gpuTempC: 70 }).minPercent, 100);
  assert.equal(computeEmergencySafetyFloor({ cpuTempC: 70, gpuTempC: 70, gpuPeakC: 99 }).minPercent, 100);

  // Prototype-key injection guard
  assert.throws(() => parseThermocapSpec("__proto__"), /Unknown --thermocap/);
  assert.throws(() => parseThermocapSpec("toString"), /Unknown --thermocap/);

  const appliedOff = applyThermocapSpecToConfig(DEFAULT_CONFIG, parseThermocapSpec("off"));
  assert.equal(appliedOff.config.thermalAuto.enabled, false);
  assert.equal(appliedOff.config.autoHook, false);

  // Integration check with Pi extension registerFlag / getFlag (`pi --thermocap 80` in headless mode when hot)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thermocap-flag-"));
  const stateFile = path.join(tmpDir, "state.json");
  const configFile = path.join(tmpDir, "thermocap.json");
  const mock = createMockBackendBin(tmpDir, { cpu: 65.0, gpu: 78.0 });

  process.env.THERMOCAP_STATE_FILE = stateFile;
  process.env.THERMOCAP_CONFIG_FILE = configFile;
  process.env.THERMOCAP_BACKEND_BIN = mock.bin;
  process.env.THERMOCAP_NO_WATCHDOG = "1";
  process.env.THERMOCAP_NO_SUDO = "1";

  const { default: thermocapExtension } = await import("../extensions/thermocap.ts");

  const registeredFlags = new Map();
  const handlers = new Map();
  const fakePi = {
    registerFlag(name, opts) {
      registeredFlags.set(name, opts);
    },
    getFlag(name) {
      return name === "thermocap" ? "80" : undefined;
    },
    registerTool() {},
    registerCommand() {},
    on(event, fn) {
      handlers.set(event, fn);
    },
  };

  thermocapExtension(fakePi);
  assert.ok(registeredFlags.has("thermocap"), "should register --thermocap CLI flag");

  // Headless `--mode json -p` invocation (no UI ctx): GPU=78°C with cap=80°C wakes smoothly at 30%
  await handlers.get("agent_start")({}, undefined);
  assert.ok(mock.readCalls().some((c) => c.startsWith("pct 30")), "headless --thermocap 80 must wake smoothly at 78°C");

  await handlers.get("session_shutdown")({}, undefined);
  assert.ok(
    mock.readCalls().at(-1).startsWith("auto"),
    "session_shutdown must immediately restore OS auto control"
  );
});

test("Pi session cool-down auto-revert releases ONLY its own lease and preserves other agents' leases", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thermocap-multiagent-"));
  const stateFile = path.join(tmpDir, "state.json");
  const configFile = path.join(tmpDir, "thermocap.json");
  // Cool Mac (42C CPU / 43C GPU <= 48C autoRevertBelowC)
  const mock = createMockBackendBin(tmpDir, { cpu: 42.0, gpu: 43.0 });

  process.env.THERMOCAP_STATE_FILE = stateFile;
  process.env.THERMOCAP_CONFIG_FILE = configFile;
  process.env.THERMOCAP_BACKEND_BIN = mock.bin;
  process.env.THERMOCAP_NO_WATCHDOG = "1";
  process.env.THERMOCAP_NO_SUDO = "1";

  // External Agent B holds an active thermal lease (different ownerPid / no ownerPid)
  const extLease = setDutyLease(
    { percent: 70, ttlSec: 300, leaseId: "claude-agent-b", reason: "qwen35b thermal" },
    { stateFile, bin: mock.bin, disableWatchdog: true }
  );
  assert.equal(extLease.ok, true);
  assert.equal(extLease.target.label, "70%");

  // Idle Pi Session A starts up and polls while Mac is cool (42C/43C <= 48C)
  const { default: thermocapExtension } = await import("../extensions/thermocap.ts");
  const handlers = new Map();
  const fakePi = {
    registerFlag() {},
    getFlag() {
      return undefined;
    },
    registerTool() {},
    registerCommand() {},
    on(event, fn) {
      handlers.set(event, fn);
    },
  };
  thermocapExtension(fakePi);

  await handlers.get("session_start")({}, { ui: { setStatus() {}, notify() {} } });

  // External Agent B's lease MUST still be intact!
  const statusAfter = getStatus({ stateFile, bin: mock.bin });
  assert.equal(statusAfter.activeLeases.length, 1);
  assert.equal(statusAfter.activeLeases[0].id, "claude-agent-b");
  assert.equal(statusAfter.effectiveTarget, "70%");
  assert.ok(!mock.readCalls().some((c) => c.startsWith("auto")), "idle Pi must NOT call auto while another agent holds a lease");

  await handlers.get("session_shutdown")({}, undefined);
});

test("regression: same-target TTL renewal skips SMC write, stale lock recovers, and default state is private", () => {
  // Default state file must not live in world-writable /tmp
  const prevEnv = process.env.THERMOCAP_STATE_FILE;
  delete process.env.THERMOCAP_STATE_FILE;
  try {
    const defPath = getDefaultStateFile();
    assert.ok(!defPath.startsWith("/tmp/"), `default state file must not be in /tmp: ${defPath}`);
    assert.ok(defPath.includes("Library/Caches/thermocap/state.json"));
  } finally {
    if (prevEnv !== undefined) process.env.THERMOCAP_STATE_FILE = prevEnv;
  }

  // Renewing an active lease at the same target must NOT trigger another SMC write
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thermocap-hardening-"));
  const stateFile = path.join(tmpDir, "state.json");
  const mock = createMockBackendBin(tmpDir);
  process.env.THERMOCAP_NO_SUDO = "1";
  const opts = { stateFile, bin: mock.bin, disableWatchdog: true };
  const t0 = 1_700_000_000_000;

  setDutyLease({ percent: 70, ttlSec: 60, leaseId: "thermal-1" }, { ...opts, now: t0 });
  const callsAfterFirst = mock.readCalls().length;
  assert.equal(callsAfterFirst, 1);

  // Renew same target 10s later -> 0 additional SMC writes!
  const renew = setDutyLease({ percent: 70, ttlSec: 60, leaseId: "thermal-1" }, { ...opts, now: t0 + 10_000 });
  assert.equal(renew.ok, true);
  assert.equal(renew.backend.skipped, true);
  assert.equal(mock.readCalls().length, 1, "same-target TTL renewal must skip redundant SMC write");

  // Stale lock left behind by a dead PID is cleanly reclaimed by withStateLock
  const lockDir = `${stateFile}.lock`;
  fs.mkdirSync(lockDir, { mode: 0o700 });
  fs.writeFileSync(path.join(lockDir, "pid"), "99999999");
  let ranInsideLock = false;
  withStateLock(stateFile, () => {
    ranInsideLock = true;
  });
  assert.equal(ranInsideLock, true);
  assert.equal(fs.existsSync(lockDir), false, "lock directory must be cleaned up after release");

  // Scoring: max(100%) must outrank any percentage < 100%
  const maxTarget = normalizeDutyTarget(100);
  const pct99 = normalizeDutyTarget(99);
  assert.ok(maxTarget.score > pct99.score, `max (${maxTarget.score}) must outrank 99% (${pct99.score})`);
  assert.throws(() => normalizeDutyTarget("not-a-number"), /Invalid internal fan duty/);

  // `thermocap run` with missing binary exits cleanly with code 127 (ENOENT) and releases lease
  forceAuto({ stateFile, bin: mock.bin });
  const missingRes = spawnSync(
    process.execPath,
    [CLI_PATH, "run", "80", "--cooldown", "0", "--", "__thermocap_nonexistent_cmd__"],
    {
      env: {
        ...process.env,
        THERMOCAP_STATE_FILE: stateFile,
        THERMOCAP_BACKEND_BIN: mock.bin,
        THERMOCAP_NO_WATCHDOG: "1",
        THERMOCAP_NO_SUDO: "1",
      },
      encoding: "utf8",
    }
  );
  assert.equal(missingRes.status, 127, "missing command must exit 127 without crashing");
  assert.match(missingRes.stderr, /Failed to run/);
  assert.equal(
    getStatus({ stateFile, bin: mock.bin }).activeLeases.length,
    0,
    "run lease must be cleanly removed on ENOENT"
  );

  // Internal releaseFan still requires leaseId / ownerPid / all so workers never wipe each other implicitly
  setTempCap({ cap: 80, unit: "C", ttlSec: 300, leaseId: "agent-x" }, { stateFile, bin: mock.bin, disableWatchdog: true });
  assert.throws(() => releaseFan({}, { stateFile, bin: mock.bin, disableWatchdog: true }), /requires leaseId/);
  assert.equal(
    getStatus({ stateFile, bin: mock.bin }).activeLeases.length,
    1,
    "other agent's lease must remain intact"
  );
});

test("regression: switching /thcap unit C -> F preserves active Celsius cap without re-parsing bare number as Fahrenheit", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thermocap-unit-"));
  const stateFile = path.join(tmpDir, "state.json");
  const configFile = path.join(tmpDir, "thermocap.json");
  // Warm Mac (55C CPU / 56C GPU) — well below 80C cap, but ABOVE 55C minimum cap if 80 were misread as 80F (26.7C -> clamped 55C)
  const mock = createMockBackendBin(tmpDir, { cpu: 55.0, gpu: 56.0 });

  process.env.THERMOCAP_STATE_FILE = stateFile;
  process.env.THERMOCAP_CONFIG_FILE = configFile;
  process.env.THERMOCAP_BACKEND_BIN = mock.bin;
  process.env.THERMOCAP_NO_WATCHDOG = "1";
  process.env.THERMOCAP_NO_SUDO = "1";

  const { default: thermocapExtension } = await import("../extensions/thermocap.ts");
  const handlers = new Map();
  let thcapCmd = null;
  let lastStatus = "";
  const notifications = [];
  const fakePi = {
    registerFlag() {},
    getFlag() {
      return undefined;
    },
    registerTool() {},
    registerCommand(name, def) {
      if (name === "thcap") thcapCmd = def;
    },
    on(event, fn) {
      handlers.set(event, fn);
    },
  };
  const fakeCtx = {
    ui: {
      setStatus(_key, text) {
        if (text) lastStatus = text;
      },
      notify(msg) {
        notifications.push(msg);
      },
    },
  };

  thermocapExtension(fakePi);
  await handlers.get("session_start")({}, fakeCtx);

  // Set bare `80` in Celsius mode (80°C cap)
  await thcapCmd.handler("80", fakeCtx);
  assert.match(lastStatus, /\| auto ≤80°C$/);
  assert.ok(
    notifications.some((m) =>
      m.includes("Keep ≤80°C (CPU/GPU): ramps 74°C→15%, 77°C→45%, 80°C→100% | auto-revert ≤48°C")
    ),
    `Expected detailed ramp notification, got: ${notifications.join(" | ")}`
  );
  assert.equal(getStatus({ stateFile, bin: mock.bin }).activeLeases.length, 0);

  // Switch display unit to Fahrenheit -> must stay 80°C (176°F), NOT re-parse "80" as 80°F!
  await thcapCmd.handler("unit f", fakeCtx);
  assert.match(lastStatus, /°F \| auto ≤176°F$/);
  assert.equal(
    getStatus({ stateFile, bin: mock.bin }).activeLeases.length,
    0,
    "fan must NOT spin up when switching unit C->F after `/thcap 80`"
  );
  assert.ok(!mock.readCalls().some((c) => c.startsWith("pct ") || c.startsWith("max")));

  // Switching back to Celsius restores ≤80°C label
  await thcapCmd.handler("unit c", fakeCtx);
  assert.match(lastStatus, /°C \| auto ≤80°C$/);

  await handlers.get("session_shutdown")({}, fakeCtx);
});

test("backend abstraction: custom JS backend works end-to-end and unsupported OSes report clean diagnostics", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thermocap-backend-"));
  const stateFile = path.join(tmpDir, "state.json");
  const calls = [];

  const mockJsBackend = {
    id: "mock-hwmon",
    platform: "linux",
    binaryPath: null,
    readStatus() {
      calls.push("readStatus");
      return {
        ok: true,
        bin: null,
        data: {
          fans: [{ index: 0, currentRpm: 2200, targetRpm: 2200, minRpm: 1000, maxRpm: 4000, percent: 40, mode: 1, modeName: "manual" }],
          thermal: { cpuTempC: 61.5, gpuTempC: 77.5 },
        },
      };
    },
    async readStatusAsync() {
      calls.push("readStatusAsync");
      return this.readStatus();
    },
    setPercent(pct) {
      calls.push(`setPercent:${pct}`);
      return { ok: true, bin: null, data: { fans: [], thermal: { cpuTempC: 61.5, gpuTempC: 77.5 } } };
    },
    setAuto() {
      calls.push("setAuto");
      return { ok: true, bin: null, data: { fans: [], thermal: { cpuTempC: 61.5, gpuTempC: 77.5 } } };
    },
    doctor() {
      return {
        ok: true,
        backendId: "mock-hwmon",
        backendBin: null,
        sensorsReadable: true,
        writeReady: true,
        writeNote: "mock ready",
        fans: [],
        thermal: { cpuTempC: 61.5, gpuTempC: 77.5 },
      };
    },
  };

  // GPU=77.5°C with cap=80°C triggers 55% (linear 74->15%..77->45%..80->100%) cooling via custom backend
  const capRes = setTempCap(
    { cap: 80, unit: "C", ttlSec: 120, leaseId: "linux-test" },
    { stateFile, backend: mockJsBackend, disableWatchdog: true }
  );
  assert.equal(capRes.ok, true);
  assert.deepEqual(calls, ["readStatus", "setPercent:55"]);

  const asyncStatus = await getStatusAsync({ stateFile, backend: mockJsBackend });
  assert.equal(asyncStatus.ok, true);
  assert.equal(asyncStatus.backendId, "mock-hwmon");
  assert.equal(asyncStatus.thermal.gpuTempC, 77.5);

  const autoRes = forceAuto({ stateFile, backend: mockJsBackend });
  assert.equal(autoRes.ok, true);
  assert.ok(calls.includes("setAuto"));

  // Unsupported platforms fail cleanly with helpful roadmap hint
  const linuxDiag = runDoctor({ platform: "linux" });
  assert.equal(linuxDiag.ok, false);
  assert.equal(linuxDiag.backendId, "unsupported-linux");
  assert.match(linuxDiag.hint, /linux-hwmon/);

  const winDiag = runDoctor({ platform: "win32" });
  assert.equal(winDiag.ok, false);
  assert.equal(winDiag.backendId, "unsupported-win32");
  assert.match(winDiag.hint, /windows-bridge/);

  // OS-aware default state paths
  assert.match(getDefaultStateFile("darwin", {}), /Library\/Caches\/thermocap\/state\.json$/);
  assert.match(getDefaultStateFile("linux", { XDG_CACHE_HOME: "/home/u/.cache" }), /\/home\/u\/\.cache\/thermocap\/state\.json$/);
  assert.match(getDefaultStateFile("win32", { LOCALAPPDATA: "C:/Users/u/AppData/Local" }), /thermocap\/state\.json$/);

  assert.equal(createBackend({ platform: "darwin" }).id, "darwin-smc");
});
