import path from "node:path";
import {
  DEFAULT_CAP_C,
  PACKAGE_ROOT,
  applyThermocapSpecToConfig,
  computeEmergencySafetyFloor,
  createThermalController,
  evaluateTempLeases,
  forceAuto,
  formatTemp,
  getStatus,
  getStatusAsync,
  isCooledBelowThreshold,
  loadConfig,
  matchCommandRule,
  normalizeStatusBarMode,
  parseThermocapSpec,
  reconcileState,
  releaseFan,
  setDutyLease,
  setTempCap,
  updateUserConfig,
} from "../lib/thermocap-core.mjs";

interface PiUI {
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
  setStatus?: (key: string, text: string | undefined) => void;
}

interface PiContext {
  hasUI?: boolean;
  ui?: PiUI;
}

interface AutocompleteItem {
  value: string;
  label: string;
  description?: string;
}

interface PiExtensionAPI {
  registerFlag?: (
    name: string,
    options: { type: "string" | "boolean"; default?: string | boolean; description?: string }
  ) => void;
  getFlag?: (name: string) => string | boolean | undefined;
  registerTool: (tool: {
    name: string;
    label?: string;
    description: string;
    parameters: Record<string, unknown>;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdateOrCtx?: unknown,
      maybeCtx?: PiContext
    ) => Promise<{
      content: Array<{ type: "text"; text: string }>;
      details?: Record<string, unknown>;
    }>;
  }) => void;
  registerCommand: (
    name: string,
    cmd: {
      description: string;
      getArgumentCompletions?: (prefix: string) => AutocompleteItem[] | null;
      handler: (args: string, ctx?: PiContext) => Promise<void> | void;
    }
  ) => void;
  on: (event: string, handler: (event: any, ctx?: PiContext) => Promise<void> | void) => void;
}

const SESSION_LEASE_PREFIX = `pi-session-${process.pid}`;
const THERMAL_LEASE_ID = `${SESSION_LEASE_PREFIX}-thermal`;
const SAFETY_LEASE_ID = `${SESSION_LEASE_PREFIX}-safety`;

function resolveCtx(onUpdateOrCtx: unknown, maybeCtx?: PiContext): PiContext | undefined {
  if (maybeCtx && typeof maybeCtx === "object") return maybeCtx;
  if (onUpdateOrCtx && typeof onUpdateOrCtx === "object" && "ui" in (onUpdateOrCtx as object)) {
    return onUpdateOrCtx as PiContext;
  }
  return undefined;
}

const BRAILLE_SPIN_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧"];
const FAN_BAR_WIDTH = 5;

function getAvgRpm(status: any): number {
  const fans = status?.fans || [];
  if (fans.length === 0) return 0;
  return Math.round(fans.reduce((acc: number, f: any) => acc + (f.currentRpm || 0), 0) / fans.length);
}

function formatFanBar(status: any, width = FAN_BAR_WIDTH): string {
  const fans = status?.fans || [];
  const avgRpm = getAvgRpm(status);
  if (fans.length === 0 || avgRpm <= 0) {
    return "░".repeat(width);
  }
  const maxRpms = fans.map((f: any) => Number(f.maxRpm || 0)).filter((v: number) => v > 0);
  const avgMaxRpm =
    maxRpms.length > 0
      ? maxRpms.reduce((acc: number, v: number) => acc + v, 0) / maxRpms.length
      : 5500;
  const ratio = Math.max(0, Math.min(1, avgRpm / avgMaxRpm));
  const filled = Math.max(1, Math.min(width, Math.round(ratio * width)));
  return "▓".repeat(filled) + "░".repeat(width - filled);
}

function formatCompactTempNum(celsius: unknown, unit = "C"): string {
  if (typeof celsius !== "number" || !Number.isFinite(celsius)) return "--";
  const isF = String(unit || "C").toUpperCase() === "F";
  const val = isF ? (celsius * 9) / 5 + 32 : celsius;
  return String(Math.round(val));
}

function formatCompactCapLabel(
  policyName: string | null,
  defaultCapC: number,
  tempUnit: string
): string {
  if (policyName) {
    const m = policyName.match(/^(?:<=|≤)(\d+)/);
    if (m) return `≤${m[1]}`;
    return policyName;
  }
  return `≤${formatCompactTempNum(defaultCapC, tempUnit)}`;
}

function formatModeBadge(
  effectiveTarget: string | undefined,
  policyName: string | null,
  defaultCapC: number,
  tempUnit: string,
  thermalEnabled: boolean
): string {
  if (policyName === "off" || (!policyName && !thermalEnabled)) {
    return "(off)";
  }
  const capLabel = formatCompactCapLabel(policyName, defaultCapC, tempUnit);
  const stateLabel = effectiveTarget && effectiveTarget !== "auto" ? effectiveTarget : "auto";
  return `(${stateLabel} ${capLabel})`;
}

function formatFooterText(
  status: any,
  tempUnit = "C",
  policyName: string | null = null,
  defaultCapC = DEFAULT_CAP_C,
  thermalEnabled = true,
  spinTick = 0
): string {
  if (!status?.ok) {
    return "× fan: offline";
  }
  const avgRpm = getAvgRpm(status);
  const icon = avgRpm > 0 ? BRAILLE_SPIN_FRAMES[spinTick % BRAILLE_SPIN_FRAMES.length] : "◦";
  const bar = formatFanBar(status);
  const cpuNum = formatCompactTempNum(status.thermal?.cpuTempC, tempUnit);
  const gpuWithUnit = formatTemp(status.thermal?.gpuTempC, tempUnit, 0);

  return `${icon} ${bar} CPU ${cpuNum} | GPU ${gpuWithUnit} ${formatModeBadge(status.effectiveTarget, policyName, defaultCapC, tempUnit, thermalEnabled)}`;
}

function shortLeaseLabel(id: string): string {
  if (id.endsWith("-llm")) return "ai";
  if (id.endsWith("-safety")) return "safety";
  if (id.endsWith("-thermal")) return "thermal";
  if (id.includes("-tool-")) return "bash";
  return id;
}

export default function thermocapExtension(pi: PiExtensionAPI) {
  // Register native Pi CLI flag: `pi --thermocap 80`, `pi --thermocap llm-serve`, or `pi --thermocap off`
  pi.registerFlag?.("thermocap", {
    type: "string",
    description:
      "Thermocap temperature cap for this session: <cap> in current unit (e.g. 80), thermal policy (silent, balanced, llm-serve, max-cool, off), or JSON",
  });

  // Keep persisted baseConfig strictly separate from temporary session policy overlays
  // so toggling `/thcap bar` or `/thcap unit` never writes a temporary `/thcap 80` curve to disk!
  let baseConfig = loadConfig();
  let config = structuredClone(baseConfig);
  if (process.env.THERMOCAP_AUTO_HOOK === "0") config.autoHook = false;
  if (process.env.THERMOCAP_THERMAL_AUTO === "0") config.thermalAuto.enabled = false;

  let latestCtx: PiContext | undefined;
  let latestStatus: any = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let spinTimer: ReturnType<typeof setInterval> | null = null;
  let spinTick = 0;
  let pollInFlight = false;
  let currentThermalPercent = 0;
  const thermalController = createThermalController({ alpha: 0.25 });
  let sessionFlagApplied = false;
  let activePolicyName: string | null = null;
  let activeParsedSpec: any | null = null;

  const activeToolLeases = new Map<string, { leaseId: string; cooldownSec: number }>();

  function formatActivePolicyLabel(parsed: any, unit: string): string | null {
    if (!parsed) return null;
    if (Number.isFinite(parsed.capC)) {
      return `<=${formatTemp(parsed.capC, unit, 0)}`;
    }
    return parsed.name || null;
  }

  function rebuildEffectiveConfig() {
    let next = structuredClone(baseConfig);
    if (process.env.THERMOCAP_AUTO_HOOK === "0") next.autoHook = false;
    if (process.env.THERMOCAP_THERMAL_AUTO === "0") next.thermalAuto.enabled = false;
    if (activeParsedSpec) {
      try {
        const applied = applyThermocapSpecToConfig(next, activeParsedSpec);
        next = applied.config;
        activePolicyName = formatActivePolicyLabel(activeParsedSpec, next.tempUnit || "C") || applied.label;
      } catch {
        // keep base
      }
    }
    config = next;
  }

  function applySessionSpec(rawSpec: string | undefined, ctx?: PiContext, source = "--thermocap") {
    if (!rawSpec) return { ok: false, error: "empty spec" };
    const parsed = parseThermocapSpec(rawSpec, baseConfig.tempUnit || "C");
    const applied = applyThermocapSpecToConfig(baseConfig, parsed);
    config = applied.config;
    activeParsedSpec = parsed;
    activePolicyName = applied.label;

    if (parsed?.kind === "off") {
      currentThermalPercent = 0;
      thermalController.reset();
      releaseFan({ ownerPid: process.pid, cooldownSec: 0 });
      ctx?.ui?.notify?.(`[thermocap] Session thermal cap: OFF (${source})`, "info");
      return { ok: true, label: "off" };
    }

    // Reset debounce timers on explicit policy change so new cap responds cleanly
    thermalController.reset();
    thermalController.syncCurrentPercent(currentThermalPercent);

    const unit = config.tempUnit || "C";
    const fmtSteps = (steps: any[] = []) =>
      steps.map((s) => `${formatTemp(s.tempC, unit, 0)}→${s.percent}%`).join(", ");
    const revertText = formatTemp(config.thermalAuto?.autoRevertBelowC ?? 48, unit, 0);

    const msg =
      parsed?.kind === "policy" && Number.isFinite(parsed.capC)
        ? `[thermocap] Keep ≤${formatTemp(parsed.capC, unit, 0)} (CPU/GPU): ramps ${fmtSteps(config.thermalAuto?.gpuSteps)} | auto-revert ≤${revertText}`
        : parsed?.kind === "policy" && config.thermalAuto?.enabled
          ? `[thermocap] Policy ${applied.label}: GPU ${fmtSteps(config.thermalAuto.gpuSteps)} | CPU ${fmtSteps(config.thermalAuto.cpuSteps)} | auto-revert ≤${revertText}`
          : `[thermocap] Applied ${source} policy: ${applied.label}`;
    ctx?.ui?.notify?.(msg, "info");
    return { ok: true, label: applied.label };
  }

  function initSessionFlagIfNeeded(ctx?: PiContext) {
    if (sessionFlagApplied) return;
    sessionFlagApplied = true;

    const flagVal = pi.getFlag?.("thermocap");
    const rawSpec =
      typeof flagVal === "string" && flagVal.trim()
        ? flagVal.trim()
        : process.env.THERMOCAP?.trim() || "";

    if (!rawSpec) return;
    try {
      applySessionSpec(rawSpec, ctx, flagVal ? "--thermocap" : "THERMOCAP");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx?.ui?.notify?.(`[thermocap] Invalid --thermocap value: ${msg}`, "warning");
    }
  }

  function stopSpinTimer() {
    if (spinTimer) {
      clearInterval(spinTimer);
      spinTimer = null;
    }
  }

  function isCapActive(status?: any): boolean {
    if (activePolicyName === "off") return false;
    if (config.thermalAuto?.enabled) return true;
    return Array.isArray(status?.activeLeases) && status.activeLeases.length > 0;
  }

  function shouldShowStatusBar(status?: any): boolean {
    const mode = normalizeStatusBarMode(config.statusBar);
    if (mode === "always") return true;
    if (mode === "off") return false;
    return isCapActive(status);
  }

  function paintFooter(targetCtx: PiContext | undefined, status: any) {
    if (!targetCtx?.ui) return;
    try {
      if (shouldShowStatusBar(status)) {
        targetCtx.ui.setStatus?.(
          "thermocap",
          formatFooterText(
            status,
            config.tempUnit,
            activePolicyName,
            Number(config.defaultCapC ?? DEFAULT_CAP_C),
            Boolean(config.thermalAuto?.enabled),
            spinTick
          )
        );
      } else {
        targetCtx.ui.setStatus?.("thermocap", undefined);
      }
    } catch {
      // ignore in headless mode
    }
  }

  function renderUI(ctx: PiContext | undefined, status: any) {
    if (ctx) latestCtx = ctx;
    latestStatus = status;
    const targetCtx = ctx || latestCtx;
    paintFooter(targetCtx, status);

    const shouldSpin = Boolean(
      shouldShowStatusBar(status) && status?.ok && getAvgRpm(status) > 0 && targetCtx?.ui
    );
    if (shouldSpin) {
      if (!spinTimer) {
        spinTimer = setInterval(() => {
          if (!shouldShowStatusBar(latestStatus) || !latestStatus?.ok || getAvgRpm(latestStatus) <= 0) {
            stopSpinTimer();
            return;
          }
          spinTick = (spinTick + 1) % BRAILLE_SPIN_FRAMES.length;
          paintFooter(latestCtx, latestStatus);
        }, 120);
        if (typeof (spinTimer as any).unref === "function") {
          (spinTimer as any).unref();
        }
      }
    } else {
      stopSpinTimer();
    }
  }

  function applyThermalPolicy(status: any, ctx?: PiContext) {
    if (!status?.ok || !status.thermal) return;

    // Evaluate any active temperature-cap leases (e.g. from auto-hook bash tools or CLI `thcap 80`)
    if ((status.activeLeases || []).some((l: any) => l.kind === "cap" || l.kind === "temp")) {
      const ev = evaluateTempLeases(status.thermal);
      if (ev.changed) {
        reconcileState();
      }
    }

    const hasManualHardware =
      (status.fans || []).some((f: any) => f.mode === 1 || f.modeName === "manual") ||
      (status.activeLeases || []).some((l: any) => Number(l.percent || 0) > 0);

    // Unconditional Layer-2 Thermal Safety Guardrail:
    // Never let a manual fan override starve cooling if the device gets hot (>= 80°C / 90°C).
    if (hasManualHardware) {
      const floor = computeEmergencySafetyFloor(status.thermal);
      const activeMaxPct = Math.max(
        0,
        ...(status.activeLeases || []).map((l: any) => Number(l.percent || 0))
      );
      if (floor.minPercent > 0 && activeMaxPct < floor.minPercent) {
        const res = setDutyLease({
          percent: floor.minPercent,
          ttlSec: Math.max(30, (config.pollIntervalSec || 1) * 15),
          leaseId: SAFETY_LEASE_ID,
          reason: floor.reason || "thermal safety override",
          ownerPid: process.pid,
        });
        if (res.ok) {
          const targetCtx = ctx || latestCtx;
          targetCtx?.ui?.notify?.(`[thermocap] ${floor.reason}`, "warning");
        }
        return;
      }
    }

    // Auto-revert ONLY this session's own leases once BOTH CPU & GPU cool down to <= autoRevertBelowC.
    // Never wipe another agent/process's active lease!
    const ownLeases = (status.activeLeases || []).filter(
      (l: any) => l.ownerPid === process.pid
    );
    const hasRunningBashTool = activeToolLeases.size > 0;

    if (
      ownLeases.length > 0 &&
      !hasRunningBashTool &&
      isCooledBelowThreshold(status.thermal, config.thermalAuto)
    ) {
      currentThermalPercent = 0;
      thermalController.reset();
      const res = releaseFan({ ownerPid: process.pid, cooldownSec: 0 });
      if (res.ok) {
        const targetCtx = ctx || latestCtx;
        const suffix =
          res.activeLeases.length === 0
            ? "-> auto"
            : `-> released own lease (kept ${res.target.label} for other agent)`;
        targetCtx?.ui?.notify?.(
          `[thermocap] Cooled <= ${formatTemp(config.thermalAuto.autoRevertBelowC, config.tempUnit, 0)} (CPU ${formatTemp(status.thermal.cpuTempC, config.tempUnit, 1)} / GPU ${formatTemp(status.thermal.gpuTempC, config.tempUnit, 1)}) ${suffix}`,
          "info"
        );
      }
      return;
    }

    if (!config.thermalAuto?.enabled) return;
    const { nextPercent: desired } = thermalController.step(
      status.thermal,
      config.thermalAuto,
      Date.now()
    );
    if (desired > 0) {
      const ttlSec = Math.max(30, (config.pollIntervalSec || 1) * 15);
      const existingThermal = (status.activeLeases || []).find(
        (l: any) => l.id === THERMAL_LEASE_ID
      );
      // Avoid calling setDutyLease every 1s when target hasn't changed and TTL still has >10s left
      const needsUpdate =
        desired !== currentThermalPercent ||
        !existingThermal ||
        (existingThermal.remainingSec ?? 0) <= 10;

      if (needsUpdate) {
        const res = setDutyLease(
          {
            percent: desired,
            ttlSec,
            leaseId: THERMAL_LEASE_ID,
            reason: `thermal(CPU ${status.thermal.cpuTempC ?? "?"}°C / GPU ${status.thermal.gpuTempC ?? "?"}°C)`,
            ownerPid: process.pid,
          },
          { forceApply: false }
        );
        if (res.ok) {
          currentThermalPercent = desired;
        }
      }
    } else if (currentThermalPercent > 0) {
      releaseFan({ leaseId: THERMAL_LEASE_ID, cooldownSec: 0 });
      currentThermalPercent = 0;
    }
  }

  function pollOnce(ctx?: PiContext) {
    if (ctx) latestCtx = ctx;
    try {
      const status = getStatus();
      applyThermalPolicy(status, ctx);
      renderUI(ctx, status);
    } catch {
      // never crash the polling loop
    }
  }

  async function pollOnceAsync() {
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      const merged = await getStatusAsync();
      applyThermalPolicy(merged);
      renderUI(undefined, merged);
    } catch {
      // ignore poll errors
    } finally {
      pollInFlight = false;
    }
  }

  function ensurePolling(ctx?: PiContext) {
    if (ctx) latestCtx = ctx;
    if (pollTimer) return;
    const intervalMs = Math.max(1000, Number(config.pollIntervalSec || 1) * 1000);
    pollOnce(ctx);
    pollTimer = setInterval(() => pollOnceAsync(), intervalMs);
    if (typeof (pollTimer as any).unref === "function") {
      (pollTimer as any).unref();
    }
  }

  function stopPolling() {
    stopSpinTimer();
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // Start status bar, apply --thermocap flag, & start thermal monitor when session starts
  pi.on("session_start", async (_event, ctx) => {
    sessionCleanedUp = false;
    baseConfig = loadConfig();
    activePolicyName = null;
    activeParsedSpec = null;
    currentThermalPercent = 0;
    thermalController.reset();
    rebuildEffectiveConfig();
    sessionFlagApplied = false;
    initSessionFlagIfNeeded(ctx);
    ensurePolling(ctx);
  });

  // Also ensure --thermocap flag & thermal polling run in headless `-p` / `--mode json` if session_start was skipped
  pi.on("agent_start", async (_event, ctx) => {
    initSessionFlagIfNeeded(ctx);
    ensurePolling(ctx);
  });

  // ---------------------------------------------------------------------------
  // 1. Custom Tool for LLM Models (`thermocap`)
  // ---------------------------------------------------------------------------
  pi.registerTool({
    name: "thermocap",
    label: "Thermocap Thermal Control",
    description:
      "Read live CPU/GPU temperatures & set a temperature cap (thermocap) to prevent thermal throttling " +
      "during LLM serving, builds, tests, Docker jobs, or video encoding. " +
      "Call with action='set' (cap in current unit, e.g. 80, or policy silent/balanced/llm-serve/max-cool) " +
      "to keep CPU & GPU below the target temperature automatically; fans stay silent when cool. " +
      "Call with action='off' to turn off this session's cap safely without affecting other workers.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: {
          type: "string",
          enum: ["status", "set", "off"],
          description:
            "'status' reads live Fan RPM + CPU/GPU temperatures; " +
            "'set' applies a session temperature cap or thermal policy; " +
            "'off' turns off this session's thermal cap and releases only this session's leases.",
        },
        cap: {
          type: "number",
          description:
            "Target maximum temperature cap in the configured display unit (e.g. 80 for °C, 176 for °F; clamped to 55-95°C) for action='set'.",
        },
        policy: {
          type: "string",
          description:
            "Thermal policy or target temperature string for action='set' (e.g. '80', 'silent', 'balanced', 'llm-serve', 'max-cool', 'off', or JSON).",
        },
      },
      required: ["action"],
    },
    async execute(_toolCallId, params, _signal, onUpdateOrCtx, maybeCtx) {
      const ctx = resolveCtx(onUpdateOrCtx, maybeCtx);
      if (ctx) latestCtx = ctx;
      const action = String(params.action || "status");

      if (action !== "status" && !config.aiControl) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: false,
                  error:
                    "AI thermal control is disabled in ~/.pi/agent/thermocap.json (`aiControl: false`) or via `--thermocap off`.",
                },
                null,
                2
              ),
            },
          ],
        };
      }

      try {
        if (action === "status") {
          const res = getStatus();
          renderUI(ctx, res);
          return {
            content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
            details: res,
          };
        }

        if (action === "set") {
          const spec =
            params.cap !== undefined
              ? String(params.cap)
              : params.policy
                ? String(params.policy)
                : "";
          const res = applySessionSpec(spec, ctx, "thermocap");
          pollOnce(ctx);
          return {
            content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
            details: res,
          };
        }

        if (action === "off") {
          const res = applySessionSpec("off", ctx, "thermocap");
          pollOnce(ctx);
          return {
            content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
            details: res,
          };
        }

        return { content: [{ type: "text", text: `Unknown action: ${action}` }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }, null, 2) }],
        };
      }
    },
  });

  // ---------------------------------------------------------------------------
  // 2. Per-Command Thermal Cap Hooks (`tool_call` + `tool_execution_end`)
  // ---------------------------------------------------------------------------
  pi.on("tool_call", async (event, ctx) => {
    if (ctx) ensurePolling(ctx);
    if (!config.autoHook) return;
    if (!event || event.toolName !== "bash") return;

    const command =
      event.input?.command ?? event.args?.command ?? event.params?.command ?? "";
    const rule = matchCommandRule(String(command), config.commandRules);
    if (!rule) return;

    const callId = String(event.toolCallId || `call-${Date.now()}`);
    const leaseId = `${SESSION_LEASE_PREFIX}-tool-${callId}`;
    const capC = Number(rule.capC ?? config.defaultCapC ?? DEFAULT_CAP_C);

    try {
      const res = setTempCap({
        cap: capC,
        unit: "C",
        ttlSec: config.defaultTtlSec ?? 600,
        leaseId,
        reason: `auto(${rule.name}): ${String(command).slice(0, 60)}`,
        ownerPid: process.pid,
      });
      if (res.ok) {
        activeToolLeases.set(callId, {
          leaseId,
          cooldownSec: rule.cooldownSec ?? config.defaultCooldownSec ?? 30,
        });
        ctx?.ui?.notify?.(
          `[thermocap] Capping <=${formatTemp(capC, config.tempUnit, 0)} for [${rule.name}]`,
          "info"
        );
        pollOnce(ctx);
      }
    } catch {
      // never block bash execution
    }
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    if (ctx) latestCtx = ctx;
    const callId = event?.toolCallId ? String(event.toolCallId) : null;
    if (!callId) return;
    const tracked = activeToolLeases.get(callId);
    if (!tracked) return;
    activeToolLeases.delete(callId);

    try {
      releaseFan({ leaseId: tracked.leaseId, cooldownSec: tracked.cooldownSec });
      pollOnce(ctx);
    } catch {
      // ignore
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Slash Command (`/thcap`)
  // ---------------------------------------------------------------------------
  function formatCommandGuide(): string {
    const isF = String(config.tempUnit || "C").toUpperCase() === "F";
    const range = isF ? "131-203" : "55-95";
    const sample = isF ? "176" : "80";
    return (
      `Commands:\n` +
      `  /thcap <${range}>  Set CPU/GPU temperature cap (e.g. /thcap ${sample})\n` +
      `  /thcap off       Turn off cap for this session (add --all for all workers)\n` +
      `  /thcap status    Show live Fan RPM, CPU/GPU temps, and active cap\n` +
      `  /thcap bar       Toggle status bar: active-only (default) / always / off\n` +
      `  /thcap unit      Switch display unit (°C / °F)\n` +
      `  /thcap help      Show this command reference`
    );
  }

  pi.registerCommand("thcap", {
    description:
      "Keep CPU/GPU below a target temperature (auto fan control): /thcap <55-95> | off | status | bar | unit | help",
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
      const isF = String(config.tempUnit || "C").toUpperCase() === "F";
      const trimmedLeft = (prefix || "").trimStart();
      const lower = trimmedLeft.toLowerCase();

      if (lower.startsWith("bar ")) {
        const subPrefix = lower.slice(4).trim();
        const opts: AutocompleteItem[] = [
          { value: "bar always", label: "bar always", description: "Always show status bar (even when cap is off)" },
          { value: "bar active", label: "bar active", description: "Show status bar only when cap is active (default)" },
          { value: "bar off", label: "bar off", description: "Hide status bar completely" },
        ];
        const matched = opts.filter((o) => o.value.slice(4).startsWith(subPrefix));
        return matched.length > 0 ? matched : null;
      }

      if (lower.startsWith("unit ")) {
        const subPrefix = lower.slice(5).trim();
        const opts: AutocompleteItem[] = [
          { value: "unit c", label: "unit c", description: "Display temperatures in Celsius (°C)" },
          { value: "unit f", label: "unit f", description: "Display temperatures in Fahrenheit (°F)" },
        ];
        const matched = opts.filter((o) => o.value.slice(5).startsWith(subPrefix));
        return matched.length > 0 ? matched : null;
      }

      if (lower.startsWith("off ")) {
        const subPrefix = lower.slice(4).trim();
        const opts: AutocompleteItem[] = [
          {
            value: "off --all",
            label: "off --all",
            description: "Clear all workers' caps and restore OS auto control",
          },
        ];
        const matched = opts.filter((o) => o.value.slice(4).startsWith(subPrefix));
        return matched.length > 0 ? matched : null;
      }

      const items: AutocompleteItem[] = isF
        ? [
            { value: "176", label: "176", description: "Set balanced temperature cap (176°F / 80°C)" },
            { value: "167", label: "167", description: "Set cooler cap for sustained LLM serving (167°F / 75°C)" },
            { value: "off", label: "off", description: "Turn off this session's cap (OS auto fan control)" },
            { value: "status", label: "status", description: "Show live Fan RPM, CPU/GPU temps, and active cap" },
            { value: "bar", label: "bar", description: "Toggle status bar always-on vs cap-active only" },
            { value: "unit", label: "unit", description: "Switch temperature unit (°C / °F)" },
            { value: "help", label: "help", description: "Show per-argument usage guide" },
          ]
        : [
            { value: "80", label: "80", description: "Set balanced temperature cap (55-95°C, default 80°C)" },
            { value: "75", label: "75", description: "Set cooler cap for sustained LLM serving (75°C)" },
            { value: "off", label: "off", description: "Turn off this session's cap (OS auto fan control)" },
            { value: "status", label: "status", description: "Show live Fan RPM, CPU/GPU temps, and active cap" },
            { value: "bar", label: "bar", description: "Toggle status bar always-on vs cap-active only" },
            { value: "unit", label: "unit", description: "Switch temperature unit (°C / °F)" },
            { value: "help", label: "help", description: "Show per-argument usage guide" },
          ];

      const matched = items.filter((item) => item.value.toLowerCase().startsWith(lower));
      return matched.length > 0 ? matched : null;
    },
    handler: async (rawArgs, ctx) => {
      if (ctx) ensurePolling(ctx);
      const tokens = (rawArgs || "").trim().split(/\s+/).filter(Boolean);
      const sub = (tokens[0] || "status").toLowerCase();

      const notify = (msg: string, level: "info" | "warning" | "error" = "info") => {
        if (ctx?.ui?.notify) {
          ctx.ui.notify(msg, level);
        } else {
          console.log(msg);
        }
      };

      if (sub === "help" || sub === "-h" || sub === "--help") {
        notify(`[thermocap] Keep CPU/GPU below a target temperature.\n${formatCommandGuide()}`);
        return;
      }

      if (sub === "setup") {
        const installPath = path.join(PACKAGE_ROOT, "install.sh");
        const uninstallPath = path.join(PACKAGE_ROOT, "uninstall.sh");
        notify(
          `[thermocap] One-time macOS SMC setup (run in your terminal):\n` +
            `  sudo "${installPath}"\n` +
            `  (or if installed globally: sudo thcap setup)\n` +
            `To uninstall later:\n` +
            `  sudo "${uninstallPath}"`
        );
        return;
      }

      if (sub === "unit") {
        const arg = (tokens[1] || "").trim().toUpperCase().replace("°", "");
        const nextUnit =
          arg === "C" || arg === "F"
            ? arg
            : String(baseConfig.tempUnit || "C").toUpperCase() === "F"
              ? "C"
              : "F";
        baseConfig.tempUnit = nextUnit;
        updateUserConfig({ tempUnit: nextUnit });
        rebuildEffectiveConfig();
        pollOnce(ctx);
        notify(`[thermocap] Temperature display unit: °${nextUnit} (saved)`);
        return;
      }

      if (sub === "bar") {
        const currentMode = normalizeStatusBarMode(baseConfig.statusBar);
        const arg = (tokens[1] || "").toLowerCase();
        const nextMode =
          arg === "always" || arg === "on" || arg === "true"
            ? "always"
            : arg === "active" || arg === "auto"
              ? "active"
              : arg === "off" || arg === "false"
                ? "off"
                : !arg
                  ? currentMode === "always"
                    ? "active"
                    : "always"
                  : null;
        if (nextMode === null) {
          notify(
            `[thermocap] bar is currently "${currentMode}". Use /thcap bar [always|active|off]`
          );
          return;
        }
        baseConfig.statusBar = nextMode;
        updateUserConfig({ statusBar: nextMode });
        rebuildEffectiveConfig();
        pollOnce(ctx);
        const desc =
          nextMode === "always"
            ? "always (always visible)"
            : nextMode === "active"
              ? "active (visible only when cap is ON)"
              : "off (hidden)";
        notify(`[thermocap] bar: ${desc} (saved)`);
        return;
      }

      if (sub === "status") {
        const res = getStatus();
        renderUI(ctx, res);
        if (!res.ok) {
          notify(`[thermocap] ${res.error || "thermocap backend unavailable"}\n${res.hint || ""}`, "warning");
          return;
        }
        const fanLines = (res.fans || [])
          .map((f: any) => `Fan${f.index}: ${f.currentRpm}rpm (${f.percent}%, ${f.modeName})`)
          .join(" | ");
        const t = res.thermal || {};
        const activeItems = (res.activeLeases || [])
          .map((l: any) => `${shortLeaseLabel(l.id)} ${l.mode} (${l.remainingSec}s)`)
          .join(", ");
        const capLabel = activePolicyName || `<=${formatTemp(config.defaultCapC ?? DEFAULT_CAP_C, config.tempUnit, 0)}`;
        notify(
          `[thermocap] cap=${capLabel} | target=${res.effectiveTarget} | CPU ${formatTemp(t.cpuTempC, config.tempUnit, 1)} | GPU ${formatTemp(t.gpuTempC, config.tempUnit, 1)}\n` +
            `  ${fanLines}\n` +
            `  active: ${activeItems || "none (OS auto)"}`
        );
        return;
      }

      if (sub === "off") {
        const clearAll = tokens.includes("--all") || tokens.includes("all");
        if (clearAll) {
          applySessionSpec("off", undefined, "/thcap off --all");
          const res = forceAuto();
          pollOnce(ctx);
          notify(
            res.ok
              ? "[thermocap] Cleared all active caps and returned fans to OS automatic control."
              : `[thermocap] Failed: ${res.backend?.stderr}`,
            res.ok ? "info" : "error"
          );
          return;
        }
        applySessionSpec("off", ctx, "/thcap");
        pollOnce(ctx);
        return;
      }

      if (sub === "auto") {
        notify(
          "[thermocap] Use '/thcap off' to disable this session's cap (or '/thcap off --all' to clear all workers).",
          "warning"
        );
        return;
      }

      // Target temperature cap: `/thcap 80` (uses configured display unit °C/°F)
      if (/^\d{2,3}(?:\.\d+)?$/.test(sub)) {
        try {
          const res = applySessionSpec(sub, ctx, "/thcap");
          pollOnce(ctx);
          if (!res.ok) {
            notify(`[thermocap] Failed: ${res.error}`, "error");
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          notify(`[thermocap] ${msg}`, "warning");
        }
        return;
      }

      if (sub === "temp") {
        const hintCap = tokens[1] && /^\d{2,3}(?:\.\d+)?$/.test(tokens[1]) ? tokens[1] : "80";
        notify(`[thermocap] No 'temp' needed — just run '/thcap ${hintCap}'.`, "warning");
        return;
      }

      if (
        /^\d{1,3}%$/.test(sub) ||
        sub === "pct" ||
        sub === "max" ||
        sub === "high" ||
        sub === "mid" ||
        sub === "quiet"
      ) {
        notify(
          "[thermocap] Percentage/preset fan overrides are not supported. Set a temperature cap instead, e.g. '/thcap 80'.",
          "warning"
        );
        return;
      }

      notify(`[thermocap] Unknown option '${sub}'.\n${formatCommandGuide()}`, "warning");
    },
  });

  let sessionCleanedUp = false;

  function cleanupSessionLeases(ctx?: PiContext) {
    if (sessionCleanedUp) return;
    sessionCleanedUp = true;
    stopPolling();
    activeToolLeases.clear();
    currentThermalPercent = 0;
    thermalController.reset();
    activePolicyName = null;
    activeParsedSpec = null;
    try {
      // Immediately release all leases owned by this Pi process (cooldown 0 -> instant `auto` if no other caller)
      releaseFan({ ownerPid: process.pid, cooldownSec: 0 });
    } catch {
      // ignore
    }
    const targetCtx = ctx || latestCtx;
    targetCtx?.ui?.setStatus?.("thermocap", undefined);
  }

  // Synchronous exit safety net (never register SIGTERM/SIGHUP here so we never prevent Pi from terminating;
  // forced signal exits are recovered within <=2s by the detached watchdog checking dead ownerPid).
  const onProcessExit = () => cleanupSessionLeases();
  process.once("exit", onProcessExit);

  // ---------------------------------------------------------------------------
  // 4. Clean Shutdown: Stop Polling & Immediately Restore Auto
  // ---------------------------------------------------------------------------
  pi.on("session_shutdown", async (_event, ctx) => {
    cleanupSessionLeases(ctx);
    process.removeListener("exit", onProcessExit);
  });
}
