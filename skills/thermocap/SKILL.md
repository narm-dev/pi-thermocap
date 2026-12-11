---
name: thermocap
description: Use when the Mac runs hot or throttles, before long heavy workloads (local LLM, training, encoding), or when asked to cap/check CPU/GPU temps via thermocap/thcap — keeps temps under a cap via fan control.
---

# Thermocap — CPU/GPU Thermal Cap (`thcap` / `pi --thermocap`)

Use this skill to prevent thermal throttling during GPU/CPU-intensive workloads (local LLM serving, ML training, Xcode/Cargo/Docker builds) while staying completely silent when temperatures are cool.

## When to Apply a Thermal Cap
- Local LLM serving / inference (`ollama`, `mlx_lm`, `llama-server`, `llama-cli`, `vllm`, `splash`, `whisper`)
- Heavy native/container builds (`xcodebuild`, `swift build`, `cargo build`, `docker build`, `next build`, `cmake`)
- Large test suites (`pytest`, `playwright`, `vitest`, `jest`) or media encoding (`ffmpeg`)

## How to Invoke

### 1. When Calling `pi` from Another LLM / Orchestrator (`--thermocap`)
Pass `--thermocap` directly to `pi` (zero impact on `--mode json` stdout, multi-worker safe, auto-cleans on exit):
```bash
# Keep CPU & GPU below target temperature in configured display unit (e.g. 80 for °C, 176 for °F)
pi --provider splash --model ... --thermocap 80 --mode json -p "<prompt>"

# Named thermal curve policy: silent | balanced | llm-serve | max-cool | off
pi --provider splash --model ... --thermocap llm-serve --mode json -p "<prompt>"
```

### 2. Inside Pi (`thermocap` tool & `/thcap` command)
- **Check live RPM + CPU/GPU temperatures:** `{ "action": "status" }`
- **Set session temperature cap:** `{ "action": "set", "cap": 80 }`
- **Set named thermal policy:** `{ "action": "set", "policy": "llm-serve" }`
- **Turn off this session's cap (multi-worker safe):** `{ "action": "off" }`

### 3. From Any Other Agent / Shell (`thcap`)
`thcap` uses atomic lockfile lease arbitration, a crash-safe watchdog, and 2-layer hardware thermal safety floors.

```bash
# Wrap a heavy command with a temperature cap (multi-worker safe; auto-releases on exit)
thcap run 80 --cooldown 45 -- ollama run qwen2.5:32b
thcap run -- cargo build --release

# Standalone temperature cap (auto-reverts when cool or after TTL)
thcap 80 --ttl 600 --reason "llama-server"

# Read live Fan RPM + CPU/GPU temperatures as JSON (no sudo)
thcap status --json

# Clear all active caps and return to OS automatic control
thcap off
```
