import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBackend, resolveDarwinBinary } from "./backends/index.mjs";

export { createBackend, resolveDarwinBinary };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PACKAGE_ROOT = path.resolve(__dirname, "..");

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const PACKAGE_VERSION = readPackageVersion();
export const EXPECTED_HELPER_VERSION = "0.1.2";

export function getDefaultStateFile(platform = process.platform, env = process.env) {
  if (env.THERMOCAP_STATE_FILE) {
    return env.THERMOCAP_STATE_FILE;
  }
  if (platform === "darwin") {
    return path.join(os.homedir(), "Library", "Caches", "thermocap", "state.json");
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "thermocap", "state.json");
  }
  const xdgCache = env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(xdgCache, "thermocap", "state.json");
}

export function getDefaultConfigFile(env = process.env) {
  return env.THERMOCAP_CONFIG_FILE || path.join(os.homedir(), ".pi", "agent", "thermocap.json");
}

export const MIN_CAP_C = 55;
export const MAX_CAP_C = 95;
export const DEFAULT_CAP_C = 80;
export const DEFAULT_TTL_SEC = 600;
export const MIN_TTL_SEC = 10;
export const MAX_TTL_SEC = 3600;
export const DEFAULT_COOLDOWN_SEC = 30;
export const MAX_COOLDOWN_SEC = 300;

/**
 * Build a smooth, quiet fan curve to hold CPU & GPU below `capC` (°C).
 * Stays completely silent (auto) until `capC - 6°C`, then smoothly glides
 * from 15% -> 45% -> 100% in 5% increments with 5°C hysteresis.
 * Clamped safely to 55°C..95°C.
 */
export function buildTempCapPolicy(rawCapC, overrides = {}) {
  const capC = clampNumber(rawCapC, MIN_CAP_C, MAX_CAP_C, DEFAULT_CAP_C);
  const steps = [
    { tempC: capC - 6, percent: 15 },
    { tempC: capC - 3, percent: 45 },
    { tempC: capC, percent: 100 },
  ];
  return {
    autoHook: overrides.autoHook ?? true,
    targetCapC: capC,
    thermalAuto: {
      enabled: true,
      smooth: true,
      stepPercent: 5,
      hysteresisC: 5,
      autoRevertBelowC: overrides.autoRevertBelowC ?? Math.min(48, capC - 10),
      gpuSteps: steps.map((s) => ({ ...s })),
      cpuSteps: steps.map((s) => ({ ...s })),
    },
  };
}

export const POLICY_PRESETS = {
  silent: buildTempCapPolicy(90, { autoHook: false, autoRevertBelowC: 50 }),
  balanced: buildTempCapPolicy(DEFAULT_CAP_C),
  "llm-serve": buildTempCapPolicy(75),
  "max-cool": buildTempCapPolicy(65),
};

const POLICY_ALIASES = {
  llm: "llm-serve",
  serve: "llm-serve",
  max: "max-cool",
  performance: "max-cool",
  quiet: "silent",
};

export function parseStepsSpec(spec) {
  if (Array.isArray(spec)) {
    return spec
      .filter((s) => s && Number.isFinite(Number(s.tempC)) && Number.isFinite(Number(s.percent)))
      .map((s) => ({ tempC: Number(s.tempC), percent: clampNumber(s.percent, 0, 100, 75) }));
  }
  if (typeof spec !== "string" || !spec.trim()) return null;
  const steps = [];
  for (const part of spec.split(",")) {
    const [tRaw, pRaw] = part.split(":").map((s) => s.trim());
    const tempC = Number(tRaw);
    const percent = Number(String(pRaw || "").replace("%", ""));
    if (Number.isFinite(tempC) && Number.isFinite(percent)) {
      steps.push({ tempC, percent: clampNumber(percent, 0, 100, 75) });
    }
  }
  return steps.length > 0 ? steps : null;
}

/**
 * Unconditional hardware safety floor for Layer-2 runtime monitoring (Pi + watchdog).
 * Prevents a low manual setting (e.g. 10%) from starving cooling when the Mac heats up.
 */
export function computeEmergencySafetyFloor(thermal) {
  if (!thermal) return { minPercent: 0, reason: null };
  const avgHot = Math.max(
    typeof thermal.cpuTempC === "number" ? thermal.cpuTempC : 0,
    typeof thermal.gpuTempC === "number" ? thermal.gpuTempC : 0
  );
  const peakHot = Math.max(
    typeof thermal.cpuPeakC === "number" ? thermal.cpuPeakC : 0,
    typeof thermal.gpuPeakC === "number" ? thermal.gpuPeakC : 0
  );

  if (avgHot >= 90 || peakHot >= 98) {
    return {
      minPercent: 100,
      reason: `emergency safety override (avg ${avgHot.toFixed(1)}°C / peak ${peakHot.toFixed(1)}°C -> 100%)`,
    };
  }
  if (avgHot >= 80) {
    return {
      minPercent: 70,
      reason: `thermal safety floor (${avgHot.toFixed(1)}°C >= 80°C -> min 70%)`,
    };
  }
  return { minPercent: 0, reason: null };
}

/**
 * Parse `--thermocap <value>` / `/thcap` specification:
 * - Bare number (e.g. `80` when tempUnit='C', `176` when tempUnit='F') -> target max temp in defaultUnit
 * - `off` / `none` -> disable automatic thermal cap control for this session
 * - Policy preset name (`silent`, `balanced`, `llm-serve`, `max-cool`, aliases `llm`, `max`, `quiet`)
 * - Inline JSON object (e.g. `{"gpu":"65:80,75:100","revert":48}` or `{"cap":75}`)
 */
export function parseThermocapSpec(raw, defaultUnit = "C") {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  if (lower === "off" || lower === "none") {
    return { kind: "off", name: "off" };
  }

  if (/^\d{1,3}%$/.test(trimmed)) {
    throw new Error(
      `Percentage fan speed "${trimmed}" is not supported. Thermocap focuses on temperature caps — use a target temperature (e.g. 80) or policy (silent, balanced, llm-serve, max-cool, off).`
    );
  }

  // Target temperature ceiling: bare number `80` (°C) or `176` (°F), interpreted in defaultUnit
  const tempMatch = trimmed.match(/^(\d{2,3}(?:\.\d+)?)$/);
  if (tempMatch) {
    const val = Number(tempMatch[1]);
    if (val < 300) {
      const unit = String(defaultUnit || "C").toLowerCase();
      const rawC = unit === "f" ? ((val - 32) * 5) / 9 : val;
      const policy = buildTempCapPolicy(rawC);
      const label =
        unit === "f"
          ? `<=${Math.round((policy.targetCapC * 9) / 5 + 32)}°F`
          : `<=${policy.targetCapC}°C`;
      return {
        kind: "policy",
        name: label,
        capC: policy.targetCapC,
        policy,
      };
    }
  }

  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Custom --thermocap JSON policy must be a JSON object.");
    }
    if (parsed.start !== undefined) {
      throw new Error(
        'Fixed fan speed ("start") is not supported in --thermocap JSON policy. Use "cap" or "gpu"/"cpu" temperature steps instead.'
      );
    }
    const rawPreset =
      typeof parsed.preset === "string" ? parsed.preset.trim().toLowerCase() : "balanced";
    const resolvedPreset = Object.hasOwn(POLICY_ALIASES, rawPreset)
      ? POLICY_ALIASES[rawPreset]
      : rawPreset;
    if (parsed.preset !== undefined && !Object.hasOwn(POLICY_PRESETS, resolvedPreset)) {
      throw new Error(`Unknown preset "${parsed.preset}" in --thermocap JSON policy.`);
    }

    let base;
    let capC;
    if (parsed.cap !== undefined) {
      const val = Number(parsed.cap);
      if (!Number.isFinite(val) || val <= 0 || val >= 300) {
        throw new Error(`Invalid "cap" value "${parsed.cap}" in --thermocap JSON policy.`);
      }
      const unit = String(defaultUnit || "C").toLowerCase();
      const rawC = unit === "f" ? ((val - 32) * 5) / 9 : val;
      base = buildTempCapPolicy(rawC);
      capC = base.targetCapC;
    } else {
      base = structuredClone(
        Object.hasOwn(POLICY_PRESETS, resolvedPreset)
          ? POLICY_PRESETS[resolvedPreset]
          : POLICY_PRESETS.balanced
      );
    }

    if (parsed.autoHook !== undefined) {
      base.autoHook = Boolean(parsed.autoHook);
    }
    if (parsed.aiControl !== undefined) {
      base.aiControl = Boolean(parsed.aiControl);
    }
    if (parsed.revert !== undefined || parsed.autoRevertBelowC !== undefined) {
      base.thermalAuto.autoRevertBelowC = clampNumber(
        parsed.revert ?? parsed.autoRevertBelowC,
        0,
        95,
        base.thermalAuto.autoRevertBelowC
      );
    }
    const gpuSteps = parseStepsSpec(parsed.gpu ?? parsed.gpuSteps);
    if (gpuSteps) base.thermalAuto.gpuSteps = gpuSteps;
    const cpuSteps = parseStepsSpec(parsed.cpu ?? parsed.cpuSteps);
    if (cpuSteps) base.thermalAuto.cpuSteps = cpuSteps;
    if (parsed.thermal !== undefined) {
      base.thermalAuto.enabled = Boolean(parsed.thermal);
    }
    return { kind: "policy", name: capC ? `<=${formatTemp(capC, defaultUnit, 0)}` : "custom", ...(capC ? { capC } : {}), policy: base };
  }

  const resolvedName = Object.hasOwn(POLICY_ALIASES, lower) ? POLICY_ALIASES[lower] : lower;
  if (Object.hasOwn(POLICY_PRESETS, resolvedName)) {
    return {
      kind: "policy",
      name: resolvedName,
      policy: structuredClone(POLICY_PRESETS[resolvedName]),
    };
  }

  throw new Error(
    `Unknown --thermocap value "${trimmed}". Use a target temperature (e.g. 80), a policy (silent, balanced, llm-serve, max-cool, off), or JSON.`
  );
}

export function applyThermocapSpecToConfig(baseConfig, parsedSpec) {
  const next = structuredClone(baseConfig);
  if (!parsedSpec) return { config: next, label: null };

  if (parsedSpec.kind === "off") {
    next.autoHook = false;
    next.aiControl = false;
    next.thermalAuto.enabled = false;
    return { config: next, label: "off" };
  }

  if (parsedSpec.kind === "policy" && parsedSpec.policy) {
    const p = parsedSpec.policy;
    if (p.autoHook !== undefined) next.autoHook = p.autoHook;
    if (p.aiControl !== undefined) next.aiControl = p.aiControl;
    if (p.thermalAuto) {
      next.thermalAuto = {
        ...next.thermalAuto,
        ...p.thermalAuto,
      };
    }
    return {
      config: next,
      label: parsedSpec.name,
    };
  }

  return { config: next, label: null };
}

// Anchor prefix: matches only at command invocation position (start of shell segment or runner prefix)
// so arguments like `npm i -D jest`, `cat tsc.log`, or `git commit -m "ninja"` do NOT false-trigger.
const CMD_POS =
  "(?:^|[;&|]\\s*(?:\\(\\s*)?)(?:(?:[A-Z_][A-Z0-9_]*=\\S+\\s+)*(?:sudo|env|time|nohup|nice|npx|pnpx|bunx|uv\\s+run|poetry\\s+run)\\s+)*";

export const DEFAULT_CONFIG = {
  autoHook: true,
  aiControl: true,
  statusBar: true,
  tempUnit: "C",
  defaultCapC: DEFAULT_CAP_C,
  pollIntervalSec: 1,
  defaultCooldownSec: 30,
  defaultTtlSec: 600,
  thermalAuto: structuredClone(POLICY_PRESETS.balanced.thermalAuto),
  commandRules: [
    {
      name: "local-llm",
      pattern: `${CMD_POS}(?:ollama\\s+run|llama-cli|llama-server|mlx_lm(?:\\.\\w+)?|vllm|whisper)(?:\\s|$)`,
      capC: 75,
      cooldownSec: 45,
    },
    {
      name: "ml-train",
      pattern: `${CMD_POS}python3?\\s+[^;&|]*\\b(?:train|finetune|eval|benchmark)\\b`,
      capC: 75,
      cooldownSec: 45,
    },
    {
      name: "xcodebuild",
      pattern: `${CMD_POS}xcodebuild(?:\\s|$)`,
      capC: 80,
      cooldownSec: 40,
    },
    {
      name: "docker-build",
      pattern: `${CMD_POS}docker(?:\\s+compose)?\\s+(?:build|bake|up\\s+[^;&|]*--build)\\b`,
      capC: 80,
      cooldownSec: 35,
    },
    {
      name: "native-build",
      pattern: `${CMD_POS}(?:swift\\s+(?:build|test)|cargo\\s+(?:build|test|bench|run\\s+[^;&|]*--release)|cmake\\s+--build|ninja(?:\\s|$)|bazel\\s+(?:build|test)|(?:\\.\\/)?gradle\\w*\\s+(?:build|assemble|test)|mvn\\s+(?:package|install|test)|make\\b(?:\\s+[^;&|]*-j|\\s+(?:all|build|release)))`,
      capC: 80,
      cooldownSec: 30,
    },
    {
      name: "js-build",
      pattern: `${CMD_POS}(?:(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:build|typecheck|test:e2e|compile)\\b|(?:next|vite|nuxt|astro|turbo|nx|esbuild|webpack|rollup|rspack)\\s+build\\b|tsc(?:\\s+(?!--version)|$))`,
      capC: 85,
      cooldownSec: 20,
    },
    {
      name: "test-runner",
      pattern: `${CMD_POS}(?:pytest|playwright\\s+test|vitest\\s+run|jest(?:\\s|$)|go\\s+test\\s+\\.\\.\\.)`,
      capC: 85,
      cooldownSec: 20,
    },
    {
      name: "media-encode",
      pattern: `${CMD_POS}(?:ffmpeg|handbrakecli)(?:\\s|$)`,
      capC: 80,
      cooldownSec: 30,
    },
  ],
};

export function loadConfig(configFile = getDefaultConfigFile()) {
  try {
    const raw = fs.readFileSync(configFile, "utf8");
    const user = JSON.parse(raw);
    const rawBar = user.statusBar ?? DEFAULT_CONFIG.statusBar;
    const statusBar = rawBar !== false && String(rawBar).trim().toLowerCase() !== "off";
    return {
      ...DEFAULT_CONFIG,
      ...user,
      statusBar,
      thermalAuto: {
        ...DEFAULT_CONFIG.thermalAuto,
        ...(user.thermalAuto || {}),
      },
      commandRules: Array.isArray(user.commandRules) ? user.commandRules : DEFAULT_CONFIG.commandRules,
    };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

export function saveConfig(config, configFile = getDefaultConfigFile()) {
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + "\n", "utf8");
  return configFile;
}

/**
 * Persist only the specified user preference keys (e.g. `statusBar`, `tempUnit`)
 * without freezing default curves or command rules onto disk.
 */
export function updateUserConfig(patch, configFile = getDefaultConfigFile()) {
  let existing = {};
  try {
    const raw = fs.readFileSync(configFile, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      existing = parsed;
    }
  } catch {
    // new config file
  }
  const next = { ...existing, ...patch };
  return saveConfig(next, configFile);
}

export function matchCommandRule(command, rules = DEFAULT_CONFIG.commandRules) {
  if (typeof command !== "string" || !command.trim()) return null;
  for (const rule of rules) {
    try {
      const re = new RegExp(rule.pattern, "i");
      if (re.test(command)) {
        return rule;
      }
    } catch {
      // ignore invalid user regex
    }
  }
  return null;
}

function quantizePercent(raw, step = 5) {
  const s = Math.max(1, Number(step) || 5);
  return Math.max(0, Math.min(100, Math.round(raw / s) * s));
}

function interpolateSteps(tempC, sorted) {
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (tempC <= first.tempC) return first.percent;
  if (tempC >= last.tempC) return last.percent;
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (tempC >= a.tempC && tempC <= b.tempC) {
      const span = b.tempC - a.tempC;
      if (span <= 0) return b.percent;
      const ratio = (tempC - a.tempC) / span;
      return a.percent + ratio * (b.percent - a.percent);
    }
  }
  return last.percent;
}

export function evaluateThermalTarget(thermal, thermalAuto, currentThermalPercent = 0) {
  if (!thermalAuto?.enabled || !thermal) return 0;
  const hyst = Number(thermalAuto.hysteresisC ?? 5);
  const useSmooth = thermalAuto.smooth !== false;
  const stepPct = Number(thermalAuto.stepPercent ?? 5);

  const evalAxis = (tempC, steps) => {
    if (typeof tempC !== "number" || !Array.isArray(steps) || steps.length === 0) return 0;
    const sorted = [...steps].sort((a, b) => a.tempC - b.tempC);

    if (useSmooth && sorted.length >= 2) {
      const first = sorted[0];
      if (currentThermalPercent <= 0) {
        if (tempC < first.tempC) return 0;
        return quantizePercent(interpolateSteps(tempC, sorted), stepPct);
      }
      // Already spinning: stay active until temp cools below (start - hysteresis)
      if (tempC < first.tempC - hyst) return 0;
      if (tempC < first.tempC) return quantizePercent(first.percent, stepPct);

      const direct = quantizePercent(interpolateSteps(tempC, sorted), stepPct);
      if (direct < currentThermalPercent) {
        // 1°C downward deadband suppresses ±0.5°C sensor wobbles without over-cooling
        const deadbandC = Math.min(hyst, 1);
        const damped = quantizePercent(interpolateSteps(tempC + deadbandC, sorted), stepPct);
        return Math.min(currentThermalPercent, damped);
      }
      return direct;
    }

    // Discrete step mode (when user explicitly sets smooth: false)
    let desired = 0;
    for (const step of sorted) {
      const threshold = currentThermalPercent >= step.percent ? step.tempC - hyst : step.tempC;
      if (tempC >= threshold) {
        desired = Math.max(desired, step.percent);
      }
    }
    return desired;
  };

  const gpuDesired = evalAxis(thermal.gpuTempC, thermalAuto.gpuSteps);
  const cpuDesired = evalAxis(thermal.cpuTempC, thermalAuto.cpuSteps);
  return Math.max(gpuDesired, cpuDesired);
}

/**
 * Estimate the current OS automatic fan duty percentage (0..100) while fans are under
 * OS `auto` control. Returns 0 when fans are already in manual mode or stopped.
 */
export function getHardwareAutoPercent(fans) {
  if (!Array.isArray(fans) || fans.length === 0) return 0;
  const anyManual = fans.some((f) => f && (f.mode === 1 || f.modeName === "manual"));
  if (anyManual) return 0;
  const active = fans
    .filter((f) => f && Number(f.currentRpm || 0) > 0)
    .map((f) => {
      const pct = Number(f.percent);
      if (Number.isFinite(pct) && pct > 0) return pct;
      const cur = Number(f.currentRpm || 0);
      const min = Number(f.minRpm || 0);
      const max = Number(f.maxRpm || 0);
      if (max > min && cur > min) {
        return Math.round(((cur - min) / (max - min)) * 100);
      }
      return 0;
    });
  if (active.length === 0) return 0;
  return Math.max(0, Math.min(100, Math.round(active.reduce((a, b) => a + b, 0) / active.length)));
}

/**
 * Pure smooth thermal state machine:
 * - EMA temperature smoothing (ignores 1–2s micro-spikes)
 * - 3s sustained start debounce when waking from silent idle
 * - Never overrides OS `auto` with a slower manual fan speed (`autoFanPercent` floor guard)
 * - Slew-rate limited ramp-up (+10% / 3s, faster at cap) and gentle ramp-down (-5% / 8s)
 * - 15s cool-down hold before releasing back to OS auto (avoids Apple Silicon Ftst spin-up loops)
 */
export function advanceSmoothThermalState(prevState, rawThermal, thermalAuto, now = Date.now(), options = {}) {
  const alpha = options.alpha ?? 0.25;
  const upDebounceMs = options.upDebounceMs ?? 3000;
  const rampUpIntervalMs = options.rampUpIntervalMs ?? 3000;
  const rampDownIntervalMs = options.rampDownIntervalMs ?? 8000;
  const offHoldMs = options.offHoldMs ?? 15000;
  const rampUpMaxStep = options.rampUpMaxStep ?? 10;
  const rampDownMaxStep = options.rampDownMaxStep ?? 5;
  const startMaxPercent = options.startMaxPercent ?? 30;

  const state = {
    emaCpuC: prevState?.emaCpuC ?? null,
    emaGpuC: prevState?.emaGpuC ?? null,
    currentPercent: Number(prevState?.currentPercent ?? 0),
    lastChangeAt: prevState?.lastChangeAt ?? null,
    upCandidateSince: prevState?.upCandidateSince ?? null,
    offCandidateSince: prevState?.offCandidateSince ?? null,
    sawCoolSample: Boolean(prevState?.sawCoolSample),
  };

  if (!rawThermal || !thermalAuto?.enabled) {
    return {
      nextPercent: 0,
      state: { ...state, currentPercent: 0, upCandidateSince: null, offCandidateSince: null },
    };
  }

  const rawCpu = typeof rawThermal.cpuTempC === "number" ? rawThermal.cpuTempC : null;
  const rawGpu = typeof rawThermal.gpuTempC === "number" ? rawThermal.gpuTempC : null;

  if (rawCpu !== null) {
    state.emaCpuC = state.emaCpuC === null ? rawCpu : alpha * rawCpu + (1 - alpha) * state.emaCpuC;
  }
  if (rawGpu !== null) {
    state.emaGpuC = state.emaGpuC === null ? rawGpu : alpha * rawGpu + (1 - alpha) * state.emaGpuC;
  }

  const smoothedThermal = {
    ...rawThermal,
    cpuTempC: state.emaCpuC ?? rawCpu,
    gpuTempC: state.emaGpuC ?? rawGpu,
  };

  const allSteps = [...(thermalAuto.gpuSteps || []), ...(thermalAuto.cpuSteps || [])];
  const capC = allSteps.length > 0 ? Math.max(...allSteps.map((s) => Number(s.tempC) || 80)) : DEFAULT_CAP_C;
  const minFloorPct =
    allSteps.length > 0 ? Math.min(...allSteps.map((s) => Number(s.percent) || 20)) : 20;
  const rawMaxTemp = Math.max(rawCpu ?? 0, rawGpu ?? 0);
  const atCap = rawMaxTemp >= capC;

  const desired = evaluateThermalTarget(smoothedThermal, thermalAuto, state.currentPercent);
  const cur = state.currentPercent;

  // Case 1: Idle and staying idle
  if (cur <= 0 && desired <= 0) {
    state.sawCoolSample = true;
    state.upCandidateSince = null;
    state.offCandidateSince = null;
    return { nextPercent: 0, state, smoothedThermal };
  }

  // Case 2: Waking up from idle / OS auto (0% -> gentle start, never slower than current OS auto)
  if (cur <= 0 && desired > 0) {
    const autoFanPct = Math.max(
      0,
      Math.min(
        100,
        options.autoFanPercent !== undefined && Number.isFinite(Number(options.autoFanPercent))
          ? Number(options.autoFanPercent)
          : getHardwareAutoPercent(options.fans)
      )
    );
    if (autoFanPct > 0 && desired <= autoFanPct) {
      state.upCandidateSince = null;
      state.offCandidateSince = null;
      return { nextPercent: 0, state, smoothedThermal };
    }

    state.offCandidateSince = null;
    if (state.sawCoolSample && !atCap) {
      if (state.upCandidateSince === null) {
        state.upCandidateSince = now;
      }
      if (now - state.upCandidateSince < upDebounceMs) {
        return { nextPercent: 0, state, smoothedThermal };
      }
    }
    const baseInit = atCap ? Math.max(startMaxPercent, 50) : startMaxPercent;
    const maxInit = autoFanPct > 0 ? Math.max(baseInit, autoFanPct + rampUpMaxStep) : baseInit;
    const next = Math.min(desired, maxInit);
    state.currentPercent = next;
    state.lastChangeAt = now;
    state.upCandidateSince = null;
    return { nextPercent: next, state, smoothedThermal };
  }

  // Case 3: Already spinning and need MORE cooling
  if (desired > cur) {
    state.offCandidateSince = null;
    state.upCandidateSince = null;
    const minInterval = atCap ? Math.min(rampUpIntervalMs, 1500) : rampUpIntervalMs;
    if (state.lastChangeAt !== null && now - state.lastChangeAt < minInterval) {
      return { nextPercent: cur, state, smoothedThermal };
    }
    const maxStep = atCap ? Math.max(rampUpMaxStep * 2, 20) : rampUpMaxStep;
    const next = Math.min(desired, cur + maxStep);
    if (next !== cur) {
      state.currentPercent = next;
      state.lastChangeAt = now;
    }
    return { nextPercent: state.currentPercent, state, smoothedThermal };
  }

  // Case 4: Already spinning and target is steady
  if (desired === cur) {
    state.offCandidateSince = null;
    state.upCandidateSince = null;
    return { nextPercent: cur, state, smoothedThermal };
  }

  // Case 5: Already spinning and target is LOWER (but > 0) -> dwell 8s, step down gently by -5%
  if (desired > 0 && desired < cur) {
    state.offCandidateSince = null;
    if (state.lastChangeAt !== null && now - state.lastChangeAt < rampDownIntervalMs) {
      return { nextPercent: cur, state, smoothedThermal };
    }
    const next = Math.max(desired, cur - rampDownMaxStep);
    if (next !== cur) {
      state.currentPercent = next;
      state.lastChangeAt = now;
    }
    return { nextPercent: state.currentPercent, state, smoothedThermal };
  }

  // Case 6: Already spinning and target dropped to 0 -> glide down to min floor, then hold 15s before off
  if (cur > minFloorPct) {
    state.offCandidateSince = null;
    if (state.lastChangeAt !== null && now - state.lastChangeAt < rampDownIntervalMs) {
      return { nextPercent: cur, state, smoothedThermal };
    }
    const next = Math.max(minFloorPct, cur - rampDownMaxStep);
    state.currentPercent = next;
    state.lastChangeAt = now;
    return { nextPercent: next, state, smoothedThermal };
  }

  if (state.offCandidateSince === null) {
    state.offCandidateSince = now;
  }
  if (now - state.offCandidateSince < offHoldMs) {
    return { nextPercent: cur, state, smoothedThermal };
  }

  state.currentPercent = 0;
  state.lastChangeAt = now;
  state.offCandidateSince = null;
  state.sawCoolSample = true;
  return { nextPercent: 0, state, smoothedThermal };
}

export function createThermalController(options = {}) {
  let state = null;
  return {
    step(rawThermal, thermalAuto, now = Date.now(), stepOptions = {}) {
      const res = advanceSmoothThermalState(state, rawThermal, thermalAuto, now, {
        ...options,
        ...stepOptions,
      });
      state = res.state;
      return res;
    },
    getCurrentPercent() {
      return state?.currentPercent ?? 0;
    },
    syncCurrentPercent(pct) {
      if (state) state.currentPercent = Number(pct) || 0;
    },
    reset() {
      state = null;
    },
  };
}

export function isCooledBelowThreshold(thermal, thermalAuto) {
  const threshold = Number(thermalAuto?.autoRevertBelowC);
  if (!Number.isFinite(threshold) || threshold <= 0 || !thermal) return false;
  const temps = [thermal.cpuTempC, thermal.gpuTempC].filter((v) => typeof v === "number");
  if (temps.length === 0) return false;
  return Math.max(...temps) <= threshold;
}

function applyTargetToBackend(target, backend) {
  if (!target || target.kind === "auto" || (target.percent ?? 0) <= 0) {
    return backend.setAuto();
  }
  return backend.setPercent(target.percent);
}

export function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

export function formatTemp(celsius, unit = "C", decimals = 1) {
  if (typeof celsius !== "number" || !Number.isFinite(celsius)) return "--";
  const isF = String(unit || "C").toUpperCase() === "F";
  const val = isF ? (celsius * 9) / 5 + 32 : celsius;
  const suffix = isF ? "°F" : "°C";
  return decimals === 0 ? `${Math.round(val)}${suffix}` : `${val.toFixed(decimals)}${suffix}`;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "EPERM") return true;
    return false;
  }
}

export function loadState(stateFile = getDefaultStateFile()) {
  try {
    const raw = fs.readFileSync(stateFile, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.leases && typeof parsed.leases === "object") {
      return {
        version: 2,
        watchdogPid: parsed.watchdogPid ?? null,
        lastApplied: parsed.lastApplied ?? null,
        leases: parsed.leases,
      };
    }
  } catch {
    // fresh state
  }
  return {
    version: 2,
    watchdogPid: null,
    lastApplied: null,
    leases: {},
  };
}

const LOCK_SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  try {
    Atomics.wait(LOCK_SLEEP_ARR, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback
    }
  }
}

export function withStateLock(stateFile, fn, timeoutMs = 2000) {
  const dir = path.dirname(stateFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockDir = `${stateFile}.lock`;
  const pidFile = path.join(lockDir, "pid");
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (true) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      try {
        fs.writeFileSync(pidFile, String(process.pid), { mode: 0o600 });
      } catch {
        // ignore metadata write errors
      }
      acquired = true;
      break;
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;

      // Reclaim stale lock if holder died or lock is older than 5s
      let stale = false;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > 5000) {
          stale = true;
        } else {
          const holderPid = Number(fs.readFileSync(pidFile, "utf8").trim());
          if (Number.isInteger(holderPid) && holderPid > 0 && !isProcessAlive(holderPid)) {
            stale = true;
          }
        }
      } catch {
        // lock may have just been released; retry
      }

      if (stale) {
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        } catch {
          // ignore race
        }
      }

      if (Date.now() >= deadline) {
        // Best-effort proceed rather than hanging user/watchdog forever
        break;
      }
      sleepSyncMs(15);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

export function saveState(state, stateFile = getDefaultStateFile()) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  const tmpFile = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmpFile, stateFile);
}

export function pruneLeases(state, now = Date.now()) {
  const removed = [];
  for (const [id, lease] of Object.entries(state.leases)) {
    const expired = !lease || typeof lease.expiresAt !== "number" || lease.expiresAt <= now;
    const ownerDead =
      lease &&
      !lease.cooldown &&
      Number.isInteger(lease.ownerPid) &&
      !isProcessAlive(lease.ownerPid);
    if (expired || ownerDead) {
      removed.push({ id, reason: expired ? "expired" : "owner_exited" });
      delete state.leases[id];
    }
  }
  return removed;
}

export function normalizeDutyTarget(percent) {
  const num = Number(percent);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid internal fan duty percent: "${percent}"`);
  }
  const pct = clampNumber(num, 0, 100, 0);
  if (pct <= 0) {
    return { kind: "auto", percent: 0, score: 0, label: "auto", backendArgs: ["auto"] };
  }
  if (pct >= 100) {
    return { kind: "max", percent: 100, score: 100_000, label: "max(100%)", backendArgs: ["max"] };
  }
  return {
    kind: "pct",
    percent: pct,
    score: pct * 100,
    label: `${pct}%`,
    backendArgs: ["pct", String(pct)],
  };
}

export function selectWinningTarget(leases) {
  const entries = Object.values(leases);
  if (entries.length === 0) {
    return { kind: "auto", percent: 0, score: 0, label: "auto", backendArgs: ["auto"] };
  }
  let winner = null;
  for (const lease of entries) {
    const target = lease.target;
    if (!target) continue;
    if (!winner || (target.score ?? 0) > (winner.score ?? 0)) {
      winner = target;
    }
  }
  return winner || { kind: "auto", percent: 0, score: 0, label: "auto", backendArgs: ["auto"] };
}

export function ensureWatchdog(state, options = {}) {
  if (options.disableWatchdog || process.env.THERMOCAP_NO_WATCHDOG === "1") {
    return null;
  }
  if (Object.keys(state.leases).length === 0) {
    return null;
  }
  if (Number.isInteger(state.watchdogPid) && isProcessAlive(state.watchdogPid)) {
    return state.watchdogPid;
  }

  const cliPath = path.resolve(__dirname, "../bin/thermocap.mjs");
  const child = spawn(process.execPath, [cliPath, "_watchdog"], {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      THERMOCAP_STATE_FILE: options.stateFile || getDefaultStateFile(),
      ...(options.bin ? { THERMOCAP_BACKEND_BIN: options.bin } : {}),
    },
  });
  child.unref();
  state.watchdogPid = child.pid;
  return child.pid;
}

export function formatLeases(leases, now = Date.now()) {
  return Object.entries(leases).map(([id, lease]) => {
    const isCap = lease.kind === "cap" || lease.kind === "temp";
    const pct = lease.target?.percent ?? 0;
    const mode = isCap
      ? pct > 0
        ? `<=${lease.capC}°C (${lease.target?.label || `${pct}%`})`
        : `<=${lease.capC}°C (idle)`
      : lease.target?.label || "unknown";
    return {
      id,
      kind: isCap ? "cap" : "duty",
      capC: isCap ? lease.capC : null,
      mode,
      percent: lease.target?.percent ?? null,
      reason: lease.reason || "",
      cooldown: Boolean(lease.cooldown),
      ownerPid: lease.ownerPid ?? null,
      remainingSec: Math.max(0, Math.ceil((lease.expiresAt - now) / 1000)),
      expiresAt: new Date(lease.expiresAt).toISOString(),
    };
  });
}

export function reconcileState(options = {}) {
  const stateFile = options.stateFile || getDefaultStateFile();
  const now = options.now ?? Date.now();

  // Phase 1 (<1ms under lock): prune expired leases, determine target, ensure watchdog
  const phase1 = withStateLock(stateFile, () => {
    const state = loadState(stateFile);
    const pruned = pruneLeases(state, now);
    const winner = selectWinningTarget(state.leases);
    const alreadyIdleAuto = !state.lastApplied && winner.kind === "auto";
    const shouldApply =
      Boolean(options.forceApply) ||
      (!alreadyIdleAuto && (!state.lastApplied || state.lastApplied.label !== winner.label));

    if (Object.keys(state.leases).length > 0) {
      ensureWatchdog(state, options);
    } else {
      state.watchdogPid = null;
    }

    saveState(state, stateFile);
    return {
      pruned,
      winner,
      shouldApply,
      activeLeases: formatLeases(state.leases, now),
    };
  });

  // Phase 2 (outside lock): execute potentially slow hardware write via platform backend
  const backend = createBackend(options);
  let backendResult = { ok: true, skipped: true, args: phase1.winner.backendArgs };
  if (phase1.shouldApply) {
    backendResult = applyTargetToBackend(phase1.winner, backend);
  }

  // Phase 3 (<1ms under lock): record lastApplied against fresh on-disk state
  const latestLeases = withStateLock(stateFile, () => {
    const fresh = loadState(stateFile);
    if (phase1.shouldApply && backendResult.ok) {
      const currentWinner = selectWinningTarget(fresh.leases);
      if (currentWinner.label === phase1.winner.label) {
        fresh.lastApplied = {
          label: phase1.winner.label,
          args: phase1.winner.backendArgs,
          appliedAt: now,
        };
        saveState(fresh, stateFile);
      }
    }
    return formatLeases(fresh.leases, now);
  });

  return {
    ok: backendResult.ok,
    target: phase1.winner,
    activeLeases: latestLeases,
    pruned: phase1.pruned,
    hardware: backendResult.data || null,
    backend: backendResult,
  };
}

/**
 * Internal helper used by the thermal controller & safety floor watchdog to arbitrate
 * computed fan duty cycles across concurrent sessions/agents.
 */
export function setDutyLease(params = {}, options = {}) {
  const stateFile = options.stateFile || getDefaultStateFile();
  const now = options.now ?? Date.now();
  const ttlSec = clampNumber(params.ttlSec, MIN_TTL_SEC, MAX_TTL_SEC, DEFAULT_TTL_SEC);
  const leaseId =
    params.leaseId && String(params.leaseId).trim()
      ? String(params.leaseId).trim()
      : `lease-${process.pid}-${Date.now()}`;

  const target = normalizeDutyTarget(params.percent);

  const previousLease = withStateLock(stateFile, () => {
    const state = loadState(stateFile);
    pruneLeases(state, now);
    const prev = state.leases[leaseId] ?? null;

    state.leases[leaseId] = {
      id: leaseId,
      kind: "duty",
      target,
      reason: params.reason ? String(params.reason).slice(0, 160) : "",
      ownerPid: Number.isInteger(params.ownerPid) ? params.ownerPid : null,
      cooldown: false,
      createdAt: prev?.createdAt || now,
      updatedAt: now,
      expiresAt: now + ttlSec * 1000,
    };

    saveState(state, stateFile);
    return prev;
  });

  // Only invoke hardware write if winning target actually changed (unless caller explicitly requested forceApply)
  const reconciled = reconcileState({
    ...options,
    stateFile,
    now,
    forceApply: Boolean(options.forceApply),
  });

  if (!reconciled.ok) {
    const rolledBackLeases = withStateLock(stateFile, () => {
      const rollback = loadState(stateFile);
      if (previousLease) {
        rollback.leases[leaseId] = previousLease;
      } else {
        delete rollback.leases[leaseId];
      }
      saveState(rollback, stateFile);
      return formatLeases(rollback.leases, now);
    });
    return {
      ...reconciled,
      activeLeases: rolledBackLeases,
      leaseId,
      ttlSec,
    };
  }
  return {
    ...reconciled,
    leaseId,
    ttlSec,
  };
}

export function setTempCap(params = {}, options = {}) {
  const stateFile = options.stateFile || getDefaultStateFile();
  const now = options.now ?? Date.now();
  const ttlSec = clampNumber(params.ttlSec, MIN_TTL_SEC, MAX_TTL_SEC, DEFAULT_TTL_SEC);
  const leaseId =
    params.leaseId && String(params.leaseId).trim()
      ? String(params.leaseId).trim()
      : `cap-${process.pid}-${Date.now()}`;

  const inputVal = params.cap !== undefined ? params.cap : params.temp;
  const rawTemp = Number(inputVal);
  if (!Number.isFinite(rawTemp) || rawTemp <= 0 || rawTemp >= 300) {
    throw new Error(
      `Invalid target temperature "${inputVal}". Provide a number (e.g. 80 for °C or 176 for °F).`
    );
  }
  const unit = String(params.unit || loadConfig().tempUnit || "C").toUpperCase() === "F" ? "F" : "C";
  const rawC = unit === "F" ? ((rawTemp - 32) * 5) / 9 : rawTemp;
  const policy = buildTempCapPolicy(rawC);

  // Read live temperatures (read-only, no privilege escalation) via platform backend
  const backend = createBackend(options);
  const hwRes = backend.readStatus();
  const thermal = hwRes.ok ? hwRes.data?.thermal || null : null;
  const hwFans = hwRes.ok ? hwRes.data?.fans || [] : [];

  const previousLease = withStateLock(stateFile, () => {
    const state = loadState(stateFile);
    pruneLeases(state, now);
    const prev = state.leases[leaseId] ?? null;
    const isSameCapRenewal =
      (prev?.kind === "cap" || prev?.kind === "temp") && prev.capC === policy.targetCapC;

    let desiredPct = 0;
    let smoothState = isSameCapRenewal ? prev.smoothState || null : null;

    if (isSameCapRenewal) {
      desiredPct = Number(prev.currentPercent || 0);
    } else if (thermal && !isCooledBelowThreshold(thermal, policy.thermalAuto)) {
      const evalRes = advanceSmoothThermalState(null, thermal, policy.thermalAuto, now, {
        startMaxPercent: 100,
        fans: hwFans,
      });
      desiredPct = evalRes.nextPercent;
      smoothState = evalRes.state;
    } else if (thermal) {
      smoothState = {
        emaCpuC: typeof thermal.cpuTempC === "number" ? thermal.cpuTempC : null,
        emaGpuC: typeof thermal.gpuTempC === "number" ? thermal.gpuTempC : null,
        currentPercent: 0,
        lastChangeAt: null,
        upCandidateSince: null,
        offCandidateSince: null,
        sawCoolSample: true,
      };
    }
    const target = normalizeDutyTarget(desiredPct);

    state.leases[leaseId] = {
      id: leaseId,
      kind: "cap",
      capC: policy.targetCapC,
      thermalAuto: policy.thermalAuto,
      currentPercent: desiredPct,
      smoothState,
      target,
      reason: params.reason ? String(params.reason).slice(0, 160) : `cap <= ${policy.targetCapC}°C`,
      ownerPid: Number.isInteger(params.ownerPid) ? params.ownerPid : null,
      cooldown: false,
      createdAt: prev?.createdAt || now,
      updatedAt: now,
      expiresAt: now + ttlSec * 1000,
    };

    saveState(state, stateFile);
    return prev;
  });

  const reconciled = reconcileState({
    ...options,
    stateFile,
    now,
    forceApply: Boolean(options.forceApply),
  });

  if (!reconciled.ok) {
    const rolledBackLeases = withStateLock(stateFile, () => {
      const rollback = loadState(stateFile);
      if (previousLease) {
        rollback.leases[leaseId] = previousLease;
      } else {
        delete rollback.leases[leaseId];
      }
      saveState(rollback, stateFile);
      return formatLeases(rollback.leases, now);
    });
    return {
      ...reconciled,
      capC: policy.targetCapC,
      unit,
      policy,
      thermal,
      activeLeases: rolledBackLeases,
      leaseId,
      ttlSec,
    };
  }

  return {
    ...reconciled,
    capC: policy.targetCapC,
    unit,
    policy,
    thermal,
    leaseId,
    ttlSec,
  };
}

export function evaluateTempLeases(thermal, options = {}) {
  const stateFile = options.stateFile || getDefaultStateFile();
  const now = options.now ?? Date.now();
  if (!thermal) return { changed: false, hasTempLeases: false };

  return withStateLock(stateFile, () => {
    const state = loadState(stateFile);
    pruneLeases(state, now);
    let changed = false;
    let stateMutated = false;
    let hasTempLeases = false;

    for (const lease of Object.values(state.leases)) {
      if ((lease.kind !== "cap" && lease.kind !== "temp") || !lease.thermalAuto || lease.cooldown) continue;
      hasTempLeases = true;
      const prevPct = Number(lease.currentPercent || 0);
      let desired = prevPct;

      if (isCooledBelowThreshold(thermal, lease.thermalAuto)) {
        desired = 0;
        lease.smoothState = {
          emaCpuC: typeof thermal.cpuTempC === "number" ? thermal.cpuTempC : null,
          emaGpuC: typeof thermal.gpuTempC === "number" ? thermal.gpuTempC : null,
          currentPercent: 0,
          lastChangeAt: now,
          upCandidateSince: null,
          offCandidateSince: null,
          sawCoolSample: true,
        };
        stateMutated = true;
      } else {
        const res = advanceSmoothThermalState(
          lease.smoothState || { currentPercent: prevPct },
          thermal,
          lease.thermalAuto,
          now,
          { alpha: options.alpha ?? 0.35, fans: options.fans }
        );
        desired = res.nextPercent;
        lease.smoothState = res.state;
        stateMutated = true;
      }

      if (desired !== prevPct) {
        lease.currentPercent = desired;
        lease.target = normalizeDutyTarget(desired);
        lease.updatedAt = now;
        changed = true;
      }
    }

    if (changed || stateMutated) saveState(state, stateFile);
    return { changed, hasTempLeases };
  });
}

export function releaseFan(params = {}, options = {}) {
  const stateFile = options.stateFile || getDefaultStateFile();
  const now = options.now ?? Date.now();
  const cooldownSec = clampNumber(params.cooldownSec, 0, MAX_COOLDOWN_SEC, DEFAULT_COOLDOWN_SEC);

  const leaseId = params.leaseId ? String(params.leaseId).trim() : null;
  const hasOwnerPid = Number.isInteger(params.ownerPid) && params.ownerPid > 0;
  if (!leaseId && !hasOwnerPid && !params.all) {
    throw new Error(
      "releaseFan requires leaseId, ownerPid, or { all: true } (refusing to release other agents' leases implicitly)."
    );
  }

  const released = withStateLock(stateFile, () => {
    const state = loadState(stateFile);
    pruneLeases(state, now);

    const list = [];

    const idsToRelease = leaseId
      ? state.leases[leaseId]
        ? [leaseId]
        : []
      : hasOwnerPid
        ? Object.keys(state.leases).filter((id) => state.leases[id].ownerPid === params.ownerPid)
        : Object.keys(state.leases);

    for (const id of idsToRelease) {
      const existing = state.leases[id];
      if (!existing) continue;
      if (cooldownSec > 0 && !existing.cooldown) {
        state.leases[id] = {
          ...existing,
          cooldown: true,
          ownerPid: null,
          reason: existing.reason ? `${existing.reason} (cooldown)` : "cooldown",
          updatedAt: now,
          expiresAt: Math.min(existing.expiresAt, now + cooldownSec * 1000),
        };
        list.push({ id, action: "cooldown", cooldownSec });
      } else {
        delete state.leases[id];
        list.push({ id, action: "removed" });
      }
    }

    saveState(state, stateFile);
    return list;
  });

  const reconciled = reconcileState({
    ...options,
    stateFile,
    now,
    forceApply: Boolean(options.forceApply),
  });
  return {
    ...reconciled,
    released,
  };
}

export function forceAuto(options = {}) {
  const stateFile = options.stateFile || getDefaultStateFile();
  const now = options.now ?? Date.now();

  const clearedCount = withStateLock(stateFile, () => {
    const state = loadState(stateFile);
    const count = Object.keys(state.leases).length;
    state.leases = {};
    state.watchdogPid = null;
    saveState(state, stateFile);
    return count;
  });

  const backendImpl = createBackend(options);
  const backend = backendImpl.setAuto();

  withStateLock(stateFile, () => {
    if (backend.ok) {
      const fresh = loadState(stateFile);
      if (Object.keys(fresh.leases).length === 0) {
        fresh.lastApplied = {
          label: "auto",
          args: ["auto"],
          appliedAt: now,
        };
        saveState(fresh, stateFile);
      }
    }
  });

  return {
    ok: backend.ok,
    clearedCount,
    target: { kind: "auto", percent: 0, score: 0, label: "auto", backendArgs: ["auto"] },
    activeLeases: [],
    hardware: backend.data || null,
    backend,
  };
}

export function getLeaseSnapshot(options = {}) {
  const stateFile = options.stateFile || getDefaultStateFile();
  const now = options.now ?? Date.now();
  return withStateLock(stateFile, () => {
    const state = loadState(stateFile);
    const pruned = pruneLeases(state, now);
    if (pruned.length > 0) {
      saveState(state, stateFile);
    }
    const winner = selectWinningTarget(state.leases);
    return {
      effectiveTarget: winner.label,
      activeLeases: formatLeases(state.leases, now),
    };
  });
}

function isHelperOutdated(backendId, helperVersion, sensorsReadable) {
  return backendId === "darwin-smc" && Boolean(sensorsReadable) && helperVersion !== EXPECTED_HELPER_VERSION;
}

function formatStatusResponse(res, snapshot, backend) {
  const helperVersion = res.data?.helperVersion || null;
  const helperOutdated = isHelperOutdated(backend.id, helperVersion, res.ok);
  return {
    ok: res.ok,
    version: PACKAGE_VERSION,
    helperVersion,
    expectedHelperVersion: backend.id === "darwin-smc" ? EXPECTED_HELPER_VERSION : null,
    helperOutdated,
    backendId: backend.id,
    backendBin: res.bin ?? backend.binaryPath ?? null,
    effectiveTarget: snapshot.effectiveTarget,
    activeLeases: snapshot.activeLeases,
    fans: res.data?.fans || [],
    ftst: res.data?.ftst ?? null,
    thermal: res.data?.thermal || null,
    error: res.ok ? null : res.stderr,
    hint: res.ok ? null : res.hint,
  };
}

export function getStatus(options = {}) {
  const snapshot = getLeaseSnapshot(options);
  const backend = createBackend(options);
  const res = backend.readStatus();
  return formatStatusResponse(res, snapshot, backend);
}

export async function getStatusAsync(options = {}) {
  const snapshot = getLeaseSnapshot(options);
  const backend = createBackend(options);
  const res = await backend.readStatusAsync();
  return formatStatusResponse(res, snapshot, backend);
}

export function runDoctor(options = {}) {
  const backend = createBackend(options);
  const diag = backend.doctor();
  const backendId = diag.backendId || backend.id;
  const helperVersion = diag.helperVersion || null;
  const sensorsReadable = Boolean(diag.sensorsReadable);
  const helperOutdated = isHelperOutdated(backendId, helperVersion, sensorsReadable);
  const baseHint = diag.hint || "";
  const hint = helperOutdated
    ? `Native helper thermocap-smc is outdated (found ${helperVersion || "pre-0.1.2"}, expected ${EXPECTED_HELPER_VERSION}). Run: sudo thcap setup`
    : baseHint;
  return {
    ok: diag.ok,
    version: PACKAGE_VERSION,
    helperVersion,
    expectedHelperVersion: backendId === "darwin-smc" ? EXPECTED_HELPER_VERSION : null,
    helperOutdated,
    platform: options.platform || process.platform,
    arch: process.arch,
    backendId,
    backendBin: diag.backendBin ?? backend.binaryPath ?? null,
    sensorsReadable,
    writeReady: Boolean(diag.writeReady),
    writeNote: diag.writeNote || "",
    fans: diag.fans || [],
    thermal: diag.thermal || null,
    configFile: getDefaultConfigFile(),
    stateFile: getDefaultStateFile(),
    error: diag.error || null,
    hint,
  };
}
