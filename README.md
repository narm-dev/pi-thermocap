# Thermocap (`pi-thermocap`)

[한국어](./README.ko.md)

A **[Pi coding agent](https://pi.dev) plugin that adjusts your fans to keep CPU/GPU below the temperature you set** (Thermo + Cap). It also ships a **lightweight standalone CLI (`thcap`)** so any other agent or terminal can use it.

Built for local LLM serving (`ollama`, `mlx_lm`, `llama-server`, `vllm`, `splash`) and heavy builds (`xcodebuild`, `cargo`, `docker`) — just declare a **temperature cap** (`pi --thermocap 80`, `/thcap 80`, `thcap 80`) and fans stay silent while cool, ramping smoothly only when needed.

---

## Features

- **Pure temperature caps (`55–95°C` / `131–203°F`)**: no manual `%` or RPM tuning — smoothly glides `T-6°C→15%` to `T→100%` in 5% steps with EMA spike filtering and reverts to OS `auto` when cool.
- **Zero daemons, zero dependencies**: compiles a ~170 KB local Swift AppleSMC helper (`/Library/PrivilegedHelperTools/thermocap-smc`) for Apple Silicon M1–M6 with `exelban/stats`-aligned 1s CPU/GPU averages.
- **Native Pi integration**: live footer bar (`◦ 0rpm | CPU 42°C·GPU 44°C | auto ≤80°C`), `/thcap` slash commands, `pi --thermocap` flag (clean with `--mode json`), LLM tool & skill, and heavy-command `bash` auto-hook.
- **Standalone CLI (`thcap`) — works without Pi**: use it directly from Claude Code, Codex, shell scripts, or any terminal (`thcap run 80 -- ...` with automatic TTL renewal and exit cleanup).
- **Safety-first & multi-worker safe**: 2-layer thermal floors (`≥80°C→70%`, `≥90°C/peak ≥98°C→100%`), OS `auto` floor guard (never slows faster OS cooling), atomic lease locks, and crash-safe watchdog.

---

## Quick Start

> **Requirements:** macOS Apple Silicon · Xcode CLT · Node.js `>= 22` *(extensible to Linux & Windows; fanless MacBook Air is monitoring-only)*.

```bash
# 1. Install the Pi plugin
pi install npm:pi-thermocap

# 2. One-time macOS SMC helper setup (works with or without global CLI)
sudo npx -y pi-thermocap setup

# 3. (Optional) Install standalone `thcap` CLI globally for terminals / other agents
npm install -g pi-thermocap
```

Once installed, every **Pi** session **automatically enforces an `80°C` cap by default** (starting at `74°C`). Run `/thcap` inside Pi to check live status, `/thcap 75` to change the cap, or `/thcap off` to disable it for the session. *(If you installed the global CLI, you can also run `thcap doctor` in your terminal.)*

---

## Usage in Pi Coding Agent

### Slash Commands (`/thcap`)

| Command | Description |
|---|---|
| `/thcap <cap>` (e.g. `/thcap 80`) | Hold CPU & GPU below target temperature (55–95°C / 131–203°F) |
| `/thcap off` (`--all`) | Disable cap, bash auto-hook, and LLM tool for this session (`--all` also clears other workers) |
| `/thcap` or `/thcap status` | Show live Fan RPM, CPU/GPU temps, version, and active state |
| `/thcap bar` (`on` \| `off`) | Toggle bottom status bar on/off (saved) |
| `/thcap unit` (`c` \| `f`) | Switch display unit `°C` / `°F` (saved) |
| `/thcap help` | Show per-argument command reference |

### Live Status Bar

| Status bar | Meaning |
|---|---|
| `◦ 0rpm \| CPU 42°C·GPU 44°C \| auto ≤80°C` | Fans stopped (`◦`), macOS `auto`, watching `≤80°C` cap |
| `⠋ 1400rpm \| CPU 47°C·GPU 50°C \| auto ≤80°C` | Fans spinning (Braille spinner) under macOS `auto` — Thermocap idle |
| `⠸ 3551rpm \| CPU 76°C·GPU 77°C \| cap(55%) ≤80°C` | Thermocap actively cooling at `55%` to hold `≤80°C` |
| `◦ 0rpm \| CPU 42°C·GPU 44°C \| off` | Session cap disabled (`/thcap off`) |

### Calling `pi` from Another LLM / Orchestrator (`--thermocap`)

```bash
# Per-session temperature cap (default 80°C; zero impact on `--mode json` stdout)
pi --provider splash --model unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL \
   --thermocap 80 --mode json -p "<prompt>"

# Disable session cap, bash auto-hook, and LLM tool (`aiControl`)
pi --provider splash --model ... --thermocap off --mode json -p "<prompt>"
```

### Defaults, Auto-Hook & LLM Tool

- **Default `80°C` cap (enabled automatically)**: silent `< 74°C` → `74°C→15%` → `77°C→45%` → `80°C→100%` → auto-revert `≤ 48°C` (any cap `<T>`: `T-6°C→15%`, `T-3°C→45%`, `T→100%`, revert `min(48°C, T-10°C)`). Activates on `CPU OR GPU`, reverts on `CPU AND GPU`. To disable by default: `--thermocap off` / `/thcap off`, env `THERMOCAP_THERMAL_AUTO=0`, or `"thermalAuto": { "enabled": false }` in `~/.pi/agent/thermocap.json`.
- **Heavy `bash` command auto-hook**: automatically detects 8 workload classes and applies a temporary lease (even if stricter than the session cap): local LLM / ML training (`ollama`, `mlx_lm`, `llama-server`, `vllm`, `train`) → `75°C`; native / Xcode / Docker / `ffmpeg` builds → `80°C`; JS builds & test runners → `85°C`. Disable with `"autoHook": false` or `THERMOCAP_AUTO_HOOK=0`, or customize via `commandRules` in `~/.pi/agent/thermocap.json`.
- **LLM tool (`thermocap`)**: models inside Pi can call `status`, `set` (`cap`), and session-scoped `off` (disable via `"aiControl": false` in `~/.pi/agent/thermocap.json`).

---

## Standalone CLI (`thcap`)

Any other agent, script, or terminal can call `thcap` directly (install via `npm install -g pi-thermocap`):

| Command | Description |
|---|---|
| `thcap <cap> [opts]` | Hold CPU & GPU below cap (55–95°C; default TTL `600s`) |
| `thcap run [<cap>] [run opts] -- <cmd...>` | Wrap a command with a cap (default `80°C`), auto TTL heartbeat, and auto-release on exit |
| `thcap off [--json]` | Clear active leases & restore OS `auto` *(running Pi sessions re-apply on next 1s poll unless `/thcap off`)* |
| `thcap` or `thcap status [--json]` | Read live Fan RPM, CPU/GPU temps, and active caps (no `sudo`) |
| `thcap doctor [--json]` | Check backend, sensors, helper version, and fan write permissions |
| `thcap version` (`-v`) | Print installed `pi-thermocap` version |
| `sudo thcap setup` / `uninstall` | Compile & install (or remove) `thermocap-smc` and sudoers rule |

- **Options:** `[--ttl <sec>]` (`thcap <cap>`: 10–3600, default `600`; `run`: 30–3600, default `900`), `[--cooldown <sec>]` (`run` only, 0–300, default `30`), `[--reason <text>]`, `[--owner-pid <pid>]`, `[--json]`

```bash
thcap run 80 --cooldown 45 -- ollama run qwen2.5:32b   # wrap LLM run (auto TTL renewal & release)
thcap run -- cargo build --release                     # wrap build with default 80°C cap
thcap 80 --ttl 600 --reason "mlx_lm"                   # standalone cap (auto-expires after TTL)
thcap --json                                           # live status as JSON (no sudo)
thcap off                                              # clear all caps & return to OS auto
```

---

## Details & Reference

<details>
<summary><strong>Configuration & File Paths</strong> (<code>~/.pi/agent/thermocap.json</code>)</summary>

| Path | Purpose |
|---|---|
| `~/.pi/agent/thermocap.json` | Persistent preferences (`statusBar`, `tempUnit`, optional curve overrides) |
| `~/Library/Caches/thermocap/state.json` | User-private (`0700`/`0600`) shared lease state |
| `/Library/PrivilegedHelperTools/thermocap-smc` | Compiled macOS AppleSMC helper (`root:wheel`, `0755`) |
| `/etc/sudoers.d/thermocap-smc` | Passwordless `sudo` scoped strictly to `thermocap-smc` |

Minimal `~/.pi/agent/thermocap.json` (the cooling curve derives automatically from `defaultCapC`):
```json
{
  "defaultCapC": 75,
  "tempUnit": "C",
  "statusBar": true
}
```

Optional overrides you can add to the same file:
- `"autoHook": false` — disable automatic caps on heavy `bash` commands (or pass `THERMOCAP_AUTO_HOOK=0`), or override `"commandRules": [{ "name": "...", "pattern": "...", "capC": 75, "cooldownSec": 30 }]`
- `"aiControl": false` — disable the `thermocap` LLM tool
- `"thermalAuto": { "enabled": false }` — turn off Pi's default background cap (or pass `THERMOCAP_THERMAL_AUTO=0`); you can also pass custom `gpuSteps` / `cpuSteps` / `autoRevertBelowC` here

*Temporary session caps (`--thermocap 80`, `/thcap 80`) stay strictly in memory and never overwrite `~/.pi/agent/thermocap.json`.*

</details>

<details>
<summary><strong>Safety Guardrails & macOS Privilege Model</strong></summary>

1. **Native SMC write floor (`thermocap-smc`)**: every write enforces `>= 80°C → min 70%` and `>= 90°C / peak >= 98°C → 100%`, rolling back to `auto` on any `writeRPM` error.
2. **Runtime monitor (`thermocap.ts` + `thcap _watchdog`)**: watches active leases and enforces emergency floors even if `thermalAuto` is disabled.
3. **OS `auto` floor guard**: when fans are spinning under macOS `auto`, Thermocap never overrides them with a lower manual `%` — it takes over only once its target exceeds current OS `auto` speed.
4. **Least-privilege setup**: `sudo npx -y pi-thermocap setup` compiles `native/thermocap_smc.swift` locally, verifies root-only ownership on `/Library/PrivilegedHelperTools`, and writes a `visudo -cf`-validated sudoers rule strictly for that single binary. Read-only queries (`status`, `sensors`) never use `sudo`.

</details>

<details>
<summary><strong>Architecture & Multi-OS Backends</strong></summary>

Hardware access is isolated behind a 5-method backend interface in `lib/backends/` (`readStatus`, `readStatusAsync`, `setPercent`, `setAuto`, `doctor`):
- **Implemented:** `lib/backends/darwin-smc.mjs` (macOS Apple Silicon `thermocap-smc`)
- **Planned:** `lib/backends/linux-hwmon.mjs` (`/sys/class/hwmon` + `nvidia-smi`), `lib/backends/windows-bridge.mjs` (`NVML` / LibreHardwareMonitor)

</details>

<details>
<summary><strong>Troubleshooting & Updating</strong></summary>

- **Using `exelban/stats` alongside Thermocap**: disable **Fan Control** in Stats settings so only Thermocap writes to AppleSMC (keeping Stats menu-bar monitoring enabled is completely safe).
- **Fans spinning around 1300–1500 RPM at 50°C with an 80°C cap**: Check the status bar — `auto ≤80°C` means macOS `thermalmonitord` is spinning the fans on its own; Thermocap intervenes only when it shows `cap(N%) ≤80°C`.
- **First spin-up from `0 RPM (system)` takes 5–12s**: Normal on Apple Silicon M3/M4/M5 as `thermalmonitord` yields Mode 3 after `Ftst=1`. Subsequent updates are immediate.
- **MacBook Air / fanless Macs**: `thcap status` and CPU/GPU monitoring work normally; fan writes cleanly report `FNum=0`.
- **Updating to a new release**: run `pi update --extensions` (and `npm install -g pi-thermocap@latest` if using the global CLI). Check `/thcap` or `thcap doctor` — if it reports an outdated helper, re-run `sudo npx -y pi-thermocap setup` (or `sudo thcap setup`).
- **Local source edits inside Pi**: `/reload` refreshes `extensions/thermocap.ts`; edits to `lib/*` require restarting `pi`; edits to `native/thermocap_smc.swift` require `sudo ./install.sh`.

</details>

---

## Uninstall

```bash
sudo npx -y pi-thermocap uninstall   # or: sudo thcap uninstall
pi remove npm:pi-thermocap
```

Restores macOS automatic fan control and removes `/Library/PrivilegedHelperTools/thermocap-smc` and `/etc/sudoers.d/thermocap-smc`.

## License

MIT
