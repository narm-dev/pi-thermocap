# Thermocap (`pi-thermocap`)

[한국어](./README.ko.md)

A **[Pi coding agent](https://pi.dev) plugin that adjusts your fans to keep CPU/GPU below the temperature you set** (Thermo + Cap). It also ships a **lightweight standalone CLI (`thcap`)** so any other agent or terminal can use it.

Built for local LLM serving (`ollama`, `mlx_lm`, `llama-server`, `vllm`, `splash`) and heavy builds (`xcodebuild`, `cargo`, `docker`) so you can simply declare a **temperature cap** (`pi --thermocap 80`, `/thcap 80`, `thcap 80`) — fans stay completely silent while cool and ramp automatically before thermal throttling hits.

---

## Features

- **Focused purely on temperature caps**: no manual fan percentages or RPM tweaking — just set your temperature cap (`pi --thermocap 80`, `/thcap 80`, `thcap 80`, `thcap run 80 -- ...`) and Thermocap smoothly glides cooling (`T-6°C→15%` to `T→100%` in 5% increments, with EMA spike filtering & ramp-down hold) and reverts to OS `auto` once cooled.
- **Zero background daemons, zero runtime dependencies**: on macOS, compiles a ~170 KB native Swift AppleSMC helper (`/Library/PrivilegedHelperTools/thermocap-smc`) locally using built-in `swiftc` + `IOKit`.
- **Pluggable hardware backend architecture**: OS-agnostic core (`lib/thermocap-core.mjs`) separated from platform drivers (`lib/backends/darwin-smc.mjs`), ready for future Linux (`hwmon`) and Windows (`NVML` / bridge) backends.
- **Apple Silicon M1–M6 (`Ftst` unlock)**: tested on MacBook Pro M4 Pro (`Mac16,7`), waking cleanly from 0 RPM `system` mode (Mode 3) and restoring native macOS control on exit/`auto`.
- **`exelban/stats`-aligned CPU & GPU temperatures**: auto-detects Apple Silicon generation (M1–M6) and reads matching per-core CPU & GPU averages every 1 second.
- **Native `pi --thermocap` CLI flag**: outer orchestrators (Claude Code, Codex, scripts) can pass a per-session temperature cap (`--thermocap 80` or `--thermocap off`) directly to `pi` without wrapping `pi` or polluting `--mode json` stdout.
- **Pi TUI live status bar**: `◦ 0rpm | CPU 42°C·GPU 44°C | auto ≤80°C` (Braille spinner `⠋⠙⠹⠸⠼⠴⠦⠧` + live RPM, `auto` vs active `cap(%)` + target cap, `°C`/`°F`), toggleable with `/thcap bar`.
- **2-layer hardware thermal safety guardrails + OS `auto` floor**: refuses to starve cooling at high temperatures (`>= 80°C` min 70%, `>= 90°C` / peak `>= 98°C` forced 100%), never slows down faster OS `auto` cooling, and rolls back automatically on write failures.
- **Multi-agent lease arbitration & crash-safe watchdog**: multiple concurrent agents/terminals share thermal cap leases safely via atomic lockfiles (`~/Library/Caches/thermocap/state.json`), and crashed/exited sessions revert cleanly to `auto`.
- **Coexists with `exelban/stats`**: keep Stats running for menu-bar monitoring (disable Fan Control inside Stats settings).

---

## Requirements (v0.1 — macOS)

- **macOS** on Apple Silicon (MacBook Pro / Mac Studio / Mac mini / iMac with fans; fanless MacBook Air models still support temperature monitoring via `status`).
- **Xcode Command Line Tools** (`/usr/bin/swiftc`, via Xcode or `xcode-select --install`).
- **Node.js >= 22**.

---

## Quick Start

### 1. Install the Pi plugin & `thcap` CLI
```bash
# Install into Pi coding agent
pi install npm:pi-thermocap

# Optional: install `thcap` CLI globally so any other model/agent/script can call it
npm install -g pi-thermocap
```

### 2. One-time macOS SMC setup
```bash
# Works with or without global CLI install
sudo npx -y pi-thermocap setup
# Or if installed globally: sudo thcap setup
# Or inside Pi: run `/thcap setup` to print the exact local script path
```

### 3. Verify (without `sudo`)
```bash
# Inside Pi: run `/thcap`
# Or in terminal (if CLI installed globally):
thcap doctor
```

> **`exelban/stats` users:** disable **Fan Control** inside Stats settings so only Thermocap writes to AppleSMC. Keeping Stats enabled for read-only temperature/RPM monitoring is completely safe.

---

## Usage in Pi Coding Agent

### Calling `pi` from Another LLM / Orchestrator (`--thermocap`)
`pi-thermocap` registers a native `--thermocap` flag on `pi` so outer orchestrators (e.g. Claude Code, Codex, automation scripts) can set a per-session temperature cap without touching global config or polluting `--mode json` stdout:

```bash
# Target temperature ceiling (55–95°C / 131–203°F in configured tempUnit; default 80°C)
pi --provider splash \
   --model unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL \
   --thinking high \
   --thermocap 80 \
   --mode json \
   -p "<prompt>"

# Disable session thermal cap control
pi --provider splash --model ... --thermocap off --mode json -p "<prompt>"
```

When `pi` exits, all leases owned by that session are released immediately (restoring `auto` if no other agent holds a lease).

### Cooling Curve (`55–95°C` / `131–203°F`, default `80°C`)

Every temperature cap `<T>` uses one unified smooth linear curve (`T-6°C→15%` → `T-3°C→45%` → `T→100%`, quantized in 5% increments with EMA spike filtering, 5°C hysteresis, 1°C downward deadband, `+10%/3s` ramp-up, `-5%/8s` ramp-down, and `15s` turn-off hold):

- **Default (`80°C`)**: silent below `74°C` → `74°C→15%` → `77°C→45%` → `80°C→100%` → auto-revert `≤ 48°C`
- **Any cap `<T>`**: `T-6°C→15%` → `T-3°C→45%` → `T→100%` → auto-revert `min(48°C, T-10°C)`
- *Cooling activates when **either** CPU or GPU crosses a threshold (`OR`), stays silent when cool, and auto-reverts only when **both** cool down (`AND`). For custom curves, edit `~/.pi/agent/thermocap.json`.*

### Interactive Slash Commands (`/thcap`)

| Command | Description |
|---|---|
| `/thcap <cap>` (e.g. `/thcap 80`) | Hold CPU & GPU below target temperature in current unit (55–95°C / 131–203°F) |
| `/thcap off` (`--all`) | Turn off this session's cap (multi-worker safe; `--all` clears all workers) |
| `/thcap` or `/thcap status` | Show live Fan RPM, CPU/GPU averages, active cap, and active control state (`active:`) |
| `/thcap bar` (`on` \| `off`) | Toggle bottom status bar on/off (saved) |
| `/thcap unit` (`c` \| `f`) | Toggle Celsius (`°C`) / Fahrenheit (`°F`) display (saved) |
| `/thcap help` | Show per-argument command reference |

### Live Status Bar

The Pi footer stays visible by default (toggle on/off with `/thcap bar`) so you can always see fan RPM, CPU/GPU temperatures, whether macOS (`auto`) or Thermocap (`cap(%)`) is driving the fans, and whether the session cap is active or `off`:

| Status bar | Meaning |
|---|---|
| `◦ 0rpm \| CPU 42°C·GPU 44°C \| auto ≤80°C` | Fans stopped (`◦`), macOS `auto`, watching `≤80°C` cap |
| `⠋ 1400rpm \| CPU 47°C·GPU 50°C \| auto ≤80°C` | Fans spinning (smooth Braille spinner `⠋⠙⠹⠸⠼⠴⠦⠧`) under macOS `auto` — Thermocap is not intervening |
| `⠸ 3551rpm \| CPU 76°C·GPU 77°C \| cap(55%) ≤80°C` | Thermocap actively cooling at `55%` to hold the `≤80°C` cap |
| `◦ 0rpm \| CPU 42°C·GPU 44°C \| off` | Session cap disabled (`/thcap off`) |

### LLM Tool (`thermocap`)
Models running inside Pi can call `thermocap` with actions: `status`, `set` (`cap`), `off` (session-scoped, multi-worker safe; disable via `"aiControl": false` in `~/.pi/agent/thermocap.json`).

---

## Standalone CLI Usage (`thcap`)

Any other model, agent, or shell script can call `thcap` directly:

| Command | Description |
|---|---|
| `thcap <cap> [opts]` | Hold CPU & GPU below target temperature (current unit, 55–95°C; default TTL `600s`) |
| `thcap run [<cap>] [run opts] -- <cmd...>` | Wrap a command with a temperature cap (default `80°C`), auto TTL heartbeat, and auto-release on exit |
| `thcap off [--json]` | Clear all active caps and return immediately to OS automatic control |
| `thcap` or `thcap status [--json]` | Read live Fan RPM, CPU/GPU temperatures, and active caps (no `sudo`) |
| `thcap doctor [--json]` | Run platform backend, sensor, helper version, and fan write permission diagnostics |
| `thcap version` (`-v`) | Print installed `pi-thermocap` version |
| `sudo thcap setup` / `uninstall` | Compile & install (or remove) `thermocap-smc` and `/etc/sudoers.d/thermocap-smc` |

- **Cap options (`[opts]`):** `[--ttl <sec>]` (10–3600, default `600`), `[--reason <text>]`, `[--owner-pid <pid>]`, `[--json]`
- **Run options (`[run opts]`):** `[--ttl <sec>]` (default `900`), `[--cooldown <sec>]` (0–300, default `30`), `[--reason <text>]`

```bash
# 1) Keep CPU & GPU below 80°C while running a local LLM (multi-worker safe, auto-releases on exit)
thcap run 80 --cooldown 45 -- ollama run qwen2.5:32b

# 2) Wrap a heavy build with the default 80°C cap
thcap run -- cargo build --release

# 3) Standalone temperature cap (stays silent until 74°C -> smooth 15%..100%, auto-expires after TTL)
thcap 80 --ttl 600 --reason "mlx_lm"

# 4) Live Fan RPM + CPU/GPU temperatures as JSON (read-only, no sudo)
thcap status --json

# 5) Clear all active caps and return immediately to OS automatic control
thcap off
```

---

## Configuration & File Paths

| Path | Purpose |
|---|---|
| `~/.pi/agent/thermocap.json` | Persistent user preferences (`statusBar`, `tempUnit`, optional overrides) |
| `~/Library/Caches/thermocap/state.json` | User-private (`0700`/`0600`) shared lease state (Linux: `~/.cache/thermocap/`, Windows: `%LOCALAPPDATA%/thermocap/`) |
| `/Library/PrivilegedHelperTools/thermocap-smc` | Compiled macOS AppleSMC helper (`root:wheel`, `0755`) |
| `/etc/sudoers.d/thermocap-smc` | Passwordless `sudo` rule scoped strictly to `thermocap-smc` |

Example `~/.pi/agent/thermocap.json`:
```json
{
  "autoHook": true,
  "aiControl": true,
  "statusBar": true,
  "tempUnit": "C",
  "defaultCapC": 80,
  "pollIntervalSec": 1,
  "defaultCooldownSec": 30,
  "defaultTtlSec": 600,
  "thermalAuto": {
    "enabled": true,
    "smooth": true,
    "stepPercent": 5,
    "hysteresisC": 5,
    "autoRevertBelowC": 48,
    "gpuSteps": [
      { "tempC": 74, "percent": 15 },
      { "tempC": 77, "percent": 45 },
      { "tempC": 80, "percent": 100 }
    ],
    "cpuSteps": [
      { "tempC": 74, "percent": 15 },
      { "tempC": 77, "percent": 45 },
      { "tempC": 80, "percent": 100 }
    ]
  }
}
```

*Temporary session caps (`--thermocap 80`, `/thcap 80`) are strictly isolated in memory and never overwrite `~/.pi/agent/thermocap.json`.*

---

## Architecture & Extending to Other Platforms

Thermocap isolates hardware access behind a 5-method backend interface in `lib/backends/`:

- `readStatus()` / `readStatusAsync()` — read live fans & CPU/GPU temperatures
- `setPercent(percent)` — internal duty cycle write (`1..100`) driven by the thermal curve
- `setAuto()` — restore OS/BIOS automatic control
- `doctor()` — verify platform driver & write permissions

Currently implemented:
- **`lib/backends/darwin-smc.mjs`** — macOS Apple Silicon (`thermocap-smc`)

Planned:
- `lib/backends/linux-hwmon.mjs` (`/sys/class/hwmon` + `nvidia-smi`)
- `lib/backends/windows-bridge.mjs` (`NVML` / LibreHardwareMonitor / FanControl)

---

## Safety & Security

### Hardware Thermal Guardrails (2 Layers + OS Auto Floor)
1. **Native SMC write floor (`thermocap-smc`)**: every write checks live temperatures and enforces a minimum floor (`>= 80°C` → min `70%`, `>= 90°C` or peak `>= 98°C` → forced `100%`). Any `writeRPM` error immediately rolls back to `auto`.
2. **Runtime monitor (`thermocap.ts` + `thcap _watchdog`)**: continuously watches active leases (even if `thermalAuto` is off) and bumps cooling if temperatures climb past `80°C` / `90°C`.
3. **OS `auto` floor guard**: when fans are currently spinning under macOS `auto`, Thermocap never overrides them with a lower manual percentage — it only takes over once its target exceeds what OS `auto` is already spinning.

### Privilege Model (macOS)
Writing AppleSMC fan keys requires `root`. Instead of a persistent root daemon, `sudo thcap setup`:
1. Compiles `native/thermocap_smc.swift` + `native/smc_types.h` locally (zero external packages).
2. Verifies `/` → `/Library` → `/Library/PrivilegedHelperTools` are all owned by `root` and not group/world writable (preventing binary-swap privilege escalation), then installs `/Library/PrivilegedHelperTools/thermocap-smc` (`root:wheel`, `0755`).
3. Writes `/etc/sudoers.d/thermocap-smc` validated with `visudo -cf`, allowing passwordless `sudo` **only** for `/Library/PrivilegedHelperTools/thermocap-smc`.

Read-only queries (`status`, `sensors`) never use `sudo`.

---

## Troubleshooting

- **Fans are spinning at ~1300–1500 RPM even though temperatures are well below the cap (e.g. 50°C with an 80°C cap)**: Check the status bar — `auto ≤80°C` means Thermocap is idle and macOS `thermalmonitord` is spinning the fans on its own (typically after a burst workload until the chassis cools down). Thermocap only takes over when it shows `cap(35%) ≤80°C`.
- **First spin-up from `0 RPM (system)` takes 5–12 seconds**: Normal on Apple Silicon M3/M4/M5. macOS `thermalmonitord` holds fans in System Mode (Mode 3) and takes several seconds to yield after `Ftst=1`. Subsequent speed changes apply immediately.
- **MacBook Air / fanless Macs**: `thcap status` and live CPU/GPU temperature monitoring work normally; fan write commands cleanly report `FNum=0`.
- **Updating to a new release**: run `pi update --extensions` (and `npm install -g pi-thermocap@latest` if using the global CLI). Check `/thcap` or `thcap doctor` — if it reports an outdated helper, re-run `sudo npx -y pi-thermocap setup` (or `sudo thcap setup`) to rebuild `thermocap-smc`.
- **Upgrading local source inside Pi**: `/reload` refreshes `extensions/thermocap.ts`, while changes to `lib/thermocap-core.mjs` or `lib/backends/*` require restarting `pi`. Changes to `native/thermocap_smc.swift` require re-running `sudo ./install.sh` (or `sudo thcap setup`).

---

## Uninstall

```bash
sudo npx -y pi-thermocap uninstall   # or: sudo thcap uninstall
pi remove npm:pi-thermocap
```
`uninstall` restores macOS automatic fan control and removes `/Library/PrivilegedHelperTools/thermocap-smc` and `/etc/sudoers.d/thermocap-smc`.

## License

MIT
