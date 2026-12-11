# Thermocap (`pi-thermocap`)

[English](./README.md)

로컬 LLM 서빙이나 무거운 빌드 시 **목표 상한 온도(Thermo + Cap)를 자동 방어**하는 초경량 CLI(`thcap`) + **[Pi 하네스](https://pi.dev) 플러그인(`pi-thermocap`)**입니다.

`ollama`, `mlx_lm`, `llama-server`, `vllm`, `splash`, `xcodebuild`, `cargo`, `docker` 실행 중 목표 상한 온도(`thcap 80`, `pi --thermocap 80`)만 지정해 두면, 평소엔 조용히 유지하다가 온도가 올라갈 때만 팬을 단계적으로 올려 발열 쓰로틀링을 막아줍니다.

---

## 주요 특징

- **오직 목표 상한 온도(Thermocap)에 집중**: 수동 `%` 속도나 RPM 설정 없이 목표 온도만 지정(`thcap 80`, `thcap run 80 -- ...`, `pi --thermocap 80`, `/thcap 80`)하면, EMA 스파이크 필터링과 5% 단위 부드러운 연속 램프(`T-6°C→15%` ~ `T→100%`)로 조용히 대응하고 식으면 OS `auto`로 복귀합니다.
- **상주 데몬 0개 · 외부 의존성 0개**: macOS에서는 포함된 Swift 소스(`native/thermocap_smc.swift`)를 로컬 맥에서 직접 컴파일(`/Library/PrivilegedHelperTools/thermocap-smc`, 약 170KB)하고 `/etc/sudoers.d/thermocap-smc` 1줄만 허용합니다.
- **크로스플랫폼 백엔드 추상화**: OS 무관 코어(`lib/thermocap-core.mjs`)와 하드웨어 드라이버(`lib/backends/darwin-smc.mjs`)를 분리해, 추후 Linux(`hwmon`)·Windows(`NVML`/브릿지) 백엔드를 쉽게 추가할 수 있는 구조입니다.
- **Apple Silicon M1~M6 (`Ftst` 언락)**: M4 Pro(`Mac16,7`) 실기기 검증 완료 — 0 RPM `system` 모드(Mode 3) 해제 및 종료/`auto` 시 macOS 기본 제어 복구.
- **`exelban/stats`와 동일한 CPU / GPU 온도**: 칩 세대(M1~M6)를 자동 감지해 `Stats`와 동일한 코어 평균 온도 및 **1초 갱신 주기**로 동작합니다.
- **Pi 네이티브 `--thermocap` 플래그**: 클로드(Claude Code)·Codex 같은 바깥 LLM이 `pi`를 호출할 때 글로벌 설정을 건드리지 않고 세션 한정 목표 온도·정책(`--thermocap 80`, `--thermocap llm-serve`, `--thermocap off`, JSON)을 바로 넘길 수 있습니다.
- **Pi 하단 상태바**: `◦ 0rpm | CPU 42°C·GPU 44°C | auto ≤80°C` (브레일 스피너 `⠋⠙⠹⠸⠼⠴⠦⠧` + 실시간 RPM, `auto` vs 개입 `cap(%)` + 상한 표시, 섭씨/화씨 전환 및 `/thcap bar` 토글 지원).
- **2중 하드웨어 고열 안전장치**: 고온에서 냉각이 부족해지는 사고를 원천 차단(`80°C↑→최소 70%`, `90°C↑/피크 98°C↑→강제 100%`)하고, 쓰기 실패 시 즉시 `auto`로 롤백합니다.
- **다중 에이전트 리스 중재 & 크래시 안전 워치독**: 여러 모델·터미널이 동시에 써도 원자적 파일 락(`~/Library/Caches/thermocap/state.json`)으로 안전하게 공유되며, Pi 종료·강제 종료 시 자동으로 `auto` 복귀합니다.
- **Stats 앱 공존**: `exelban/stats`는 메뉴바 모니터링 전용으로 그대로 함께 사용할 수 있습니다 (Stats 설정에서 Fan Control만 비활성화).

---

## 요구 사항 (v0.1 — macOS)

- **macOS** + Apple Silicon (팬이 있는 MacBook Pro / Mac Studio / Mac mini / iMac; 팬리스 MacBook Air는 온도 모니터링 전용으로 동작)
- **Xcode Command Line Tools** (`/usr/bin/swiftc`, Xcode 설치 또는 `xcode-select --install`)
- **Node.js >= 22**

---

## 빠른 시작 (2단계 설치)

### 1. Pi 플러그인 & `thcap` CLI 설치
```bash
# Pi 하네스에 플러그인 설치
pi install npm:pi-thermocap

# (선택) 다른 모델·터미널에서도 `thcap` CLI를 쓰려면 글로벌 설치
npm install -g pi-thermocap
```

### 2. 최초 1회 macOS SMC 설정
```bash
sudo thcap setup
# 글로벌 미설치 시: sudo npx pi-thermocap setup
# 또는 Pi 안에서 `/thcap setup` 입력 시 정확한 명령어 안내
```

### 3. 설치 확인 (`sudo` 없이)
```bash
thcap doctor
```

> **`exelban/stats` 사용 중이라면**: Stats 설정에서 **Fan Control(팬 제어)만 비활성화**해 주세요. 온도·RPM 모니터링은 그대로 켜두셔도 충돌하지 않습니다.

---

## Pi 하네스 사용법

### 다른 LLM(클로드 등)이 `pi`를 호출할 때 (`--thermocap`)
`pi` 자체에 네이티브 `--thermocap` 플래그가 등록되어 있어, 바깥 LLM이 `pi`를 호출할 때 `--mode json` 출력을 전혀 건드리지 않고 그 세션에만 적용할 목표 온도 상한을 지정할 수 있습니다:

```bash
# 숫자만 쓰면 설정된 기본 단위(°C / °F)의 목표 상한 온도로 자동 방어
pi --provider splash \
   --model unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL \
   --thinking high \
   --thermocap 80 \
   --mode json \
   -p "<프롬프트>"

# 온도 커브 정책 이름: silent | balanced | llm-serve | max-cool | off
pi --provider splash --model ... --thermocap llm-serve --mode json -p "<프롬프트>"

# 커스텀 JSON 온도 커브 인라인 지정
pi --provider splash --model ... --thermocap '{"gpu":"65:80,75:100","revert":48}' --mode json -p "<프롬프트>"
```

`pi` 세션이 종료되면 해당 세션이 소유한 리스만 즉시 해제되며, 다른 에이전트 리스가 없으면 바로 OS `auto`로 복귀합니다.

### 목표 상한 온도 및 내장 정책

모든 상한 온도와 내장 정책은 CPU·GPU 공통 부드러운 연속 커브(`T-6°C→15%` → `T-3°C→45%` → `T→100%`, 5% 단위, EMA 스파이크 필터링, `5°C` 히스테리시스, `1°C` 하강 데드밴드, 상향 `+10%/3초` · 하향 `-5%/8초` · 종료 대기 `15초`)로 통일되어 동작합니다:

| `--thermocap` / `/thcap` 값 | 목표 상한 | 부드러운 냉각 커브 (CPU · GPU 공통) | 자동 복귀 |
|---|---|---|---|
| `<T>` (55~95°C / 131~203°F) | `≤ T` | `T-6°C→15%`, `T-3°C→45%`, `T→100%` | `min(48°C, T-10°C)` |
| `silent` (`quiet`) | `≤ 90°C` | `84°C→15%`, `87°C→45%`, `90°C→100%` (`autoHook` 꺼짐) | ≤ 50°C |
| `balanced` (기본값) | `≤ 80°C` | `74°C→15%`, `77°C→45%`, `80°C→100%` | ≤ 48°C |
| `llm-serve` (`llm`) | `≤ 75°C` | `69°C→15%`, `72°C→45%`, `75°C→100%` | ≤ 48°C |
| `max-cool` (`max`) | `≤ 65°C` | `59°C→15%`, `62°C→45%`, `65°C→100%` | ≤ 48°C |
| `off` | OFF | OFF (세션 제어 끔) | — |

*냉각은 CPU·GPU **둘 중 하나라도** 기준을 넘으면 시작(`OR`), 평소 온도가 낮을 땐 무소음 유지, 자동 복귀는 **둘 다** 식었을 때만 실행(`AND`)됩니다.*

### Pi 내부 슬래시 커맨드 (`/thcap`)

| 명령어 | 설명 |
|---|---|
| `/thcap <상한온도>` (예: `/thcap 80`) | 현재 설정 단위 기준 목표 상한 온도 자동 방어 (55~95°C / 131~203°F) |
| `/thcap off` (`--all`) | 현재 세션 상한 끄기 (멀티 워커 안전; `--all`은 전체 워커 초기화) |
| `/thcap` 또는 `/thcap status` | 팬 RPM, CPU/GPU 평균 온도, 활성 상한 및 제어 상태(`active:`) 확인 |
| `/thcap bar` (`on` \| `off`) | 하단 상태바 보이기/숨기기 토글 (설정 저장) |
| `/thcap unit` (`c` \| `f`) | 섭씨(`°C`) / 화씨(`°F`) 표시 전환 (설정 저장) |
| `/thcap help` | 인자별 사용법 안내 출력 |

### 실시간 상태바 표시

Pi 하단 상태바는 기본적으로 항상 표시되며(`/thcap bar`로 켜고 끔), 팬 RPM·CPU/GPU 온도·제어 주체(`auto` vs `cap(%)`)·활성 상한 또는 `off` 상태를 한눈에 확인할 수 있습니다:

| 상태바 표시 | 의미 |
|---|---|
| `◦ 0rpm \| CPU 42°C·GPU 44°C \| auto ≤80°C` | 팬 정지(`◦`), OS 자동 제어, `≤80°C` 상한 대기 중 |
| `⠋ 1400rpm \| CPU 47°C·GPU 50°C \| auto ≤80°C` | macOS 자체 판단으로 팬 회전 중(브레일 스피너 `⠋⠙⠹⠸⠼⠴⠦⠧`), thermocap 개입 없음 |
| `⠸ 3551rpm \| CPU 76°C·GPU 77°C \| cap(55%) ≤80°C` | thermocap이 `≤80°C` 상한 방어를 위해 `55%`로 능동 냉각 중 |
| `◦ 0rpm \| CPU 42°C·GPU 44°C \| off` | 세션 상한 해제됨 (`/thcap off`) |

### LLM 툴 (`thermocap`)
Pi 안의 모델이 `thermocap` 툴(`status`, `set`, `off`)을 직접 호출할 수 있습니다 (`off`는 자기 세션만 안전하게 해제, `~/.pi/agent/thermocap.json`의 `"aiControl": false`로 차단 가능).

---

## 독립 CLI 사용법 (`thcap`)

다른 모델·에이전트·셸 스크립트에서도 `thcap`을 직접 호출할 수 있습니다:

| 명령어 | 설명 |
|---|---|
| `thcap <상한온도> [옵션]` | 목표 상한 온도 방어 (현재 단위 기준, 55~95°C; 기본 TTL `600초`) |
| `thcap run [<상한온도>] [실행 옵션] -- <명령어...>` | 명령 실행 중 목표 온도 상한 방어 (생략 시 기본 `80°C`) + 종료 시 자동 해제 |
| `thcap off [--json]` | 모든 활성 상한 해제 및 즉시 OS 자동 제어 복귀 |
| `thcap` 또는 `thcap status [--json]` | 팬 RPM, CPU/GPU 평균 온도, 활성 상한 조회 (읽기 전용, `sudo` 불필요) |
| `thcap doctor [--json]` | 플랫폼 백엔드, 센서, 네이티브 헬퍼 버전, 팬 쓰기 권한 자가진단 |
| `thcap version` (`-v`) | 설치된 `pi-thermocap` 버전 출력 |
| `sudo thcap setup` / `uninstall` | `thermocap-smc` 컴파일·설치 (또는 제거) 및 `/etc/sudoers.d/thermocap-smc` 관리 |

- **상한 옵션 (`[옵션]`):** `[--ttl <초>]` (10~3600, 기본 `600`), `[--reason <텍스트>]`, `[--owner-pid <pid>]`, `[--json]`
- **실행 옵션 (`[실행 옵션]`):** `[--ttl <초>]` (기본 `900`), `[--cooldown <초>]` (0~300, 기본 `30`), `[--reason <텍스트>]`

```bash
# 1) 로컬 LLM 실행 중 CPU/GPU 80°C 상한 방어 (멀티 워커 안전, 종료 후 자동 해제)
thcap run 80 --cooldown 45 -- ollama run qwen2.5:32b

# 2) 기본 상한 온도(80°C)로 무거운 빌드 감싸기
thcap run -- cargo build --release

# 3) 단독 목표 온도 상한 설정 (74°C 미만 무소음 → 15%~100% 부드러운 연속 램프, TTL 후 자동 만료)
thcap 80 --ttl 600 --reason "mlx_lm"

# 4) 현재 상태 + CPU/GPU 온도 JSON 조회 (읽기 전용, sudo 불필요)
thcap status --json

# 5) 모든 활성 상한 해제 및 즉시 OS 자동 제어 복귀
thcap off
```

---

## 설정 및 파일 경로

| 경로 | 역할 |
|---|---|
| `~/.pi/agent/thermocap.json` | 영구 사용자 환경설정 (`statusBar`, `tempUnit`, 선택적 커스텀 오버라이드) |
| `~/Library/Caches/thermocap/state.json` | 사용자 전용(`0700`/`0600`) 공유 리스 상태 (Linux: `~/.cache/thermocap/`, Windows: `%LOCALAPPDATA%/thermocap/`) |
| `/Library/PrivilegedHelperTools/thermocap-smc` | 컴파일된 macOS AppleSMC 헬퍼 (`root:wheel`, `0755`) |
| `/etc/sudoers.d/thermocap-smc` | `thermocap-smc` 1개만 허용하는 비밀번호 패스 설정 |

`~/.pi/agent/thermocap.json` 예시:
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

*임시 세션 정책(`--thermocap`, `/thcap 80`)은 메모리에만 격리되어 유지되며 `~/.pi/agent/thermocap.json`을 오염시키지 않습니다.*

---

## 아키텍처 & 멀티 OS 확장 구조

하드웨어 제어·센서 조회는 `lib/backends/`의 5개 메서드 인터페이스 뒤에 격리되어 있습니다:

- `readStatus()` / `readStatusAsync()` — 실시간 팬 RPM 및 CPU/GPU 온도 조회
- `setPercent(percent)` — 온도 커브에서 계산된 내부 팬 듀티 적용 (`1~100`)
- `setAuto()` — OS/BIOS 자동 제어 복귀
- `doctor()` — 플랫폼 드라이버 및 쓰기 권한 진단

현재 구현:
- **`lib/backends/darwin-smc.mjs`** — macOS Apple Silicon (`thermocap-smc`)

확장 예정:
- `lib/backends/linux-hwmon.mjs` (`/sys/class/hwmon` + `nvidia-smi`)
- `lib/backends/windows-bridge.mjs` (`NVML` / LibreHardwareMonitor / FanControl)

---

## 안전장치 & 보안

### 2중 하드웨어 고열 안전장치 + OS `auto` 하한 가드
1. **네이티브 쓰기 하한선 (`thermocap-smc`)**: 쓰기 직전 온도를 확인해 `80°C↑→최소 70%`, `90°C↑(피크 98°C↑)→강제 100%`를 강제합니다. `writeRPM` 실패 시 즉시 `auto`로 롤백합니다.
2. **실행 중 비상 감시 (`thermocap.ts` + `thcap _watchdog`)**: 수동 제어가 활성화된 동안(온도 커브를 꺼뒀더라도) `80°C` / `90°C`를 넘으면 자동으로 냉각 출력을 끌어올립니다.
3. **OS `auto` 하한 가드**: macOS `auto`가 이미 더 빠르게 팬을 돌리고 있을 때는 더 낮은 수동 `%`로 덮어쓰지 않고 `auto`에 맡겨두며, Thermocap 목표 `%`가 현재 `auto` 속도를 넘을 때만 부드럽게 인계받습니다.

### 권한 모델 (macOS)
AppleSMC 팬 키 쓰기는 macOS 구조상 `root` 권한이 필요합니다. `sudo thcap setup`은 상주 데몬 없이 아래 3가지만 수행합니다:
1. 포함된 Swift 소스(`native/thermocap_smc.swift`, 외부 라이브러리 0개)를 로컬 맥에서 직접 컴파일
2. `/` → `/Library` → `/Library/PrivilegedHelperTools` 모든 상위 디렉터리가 `root` 소유·비쓰기 권한인지 검증한 뒤 `/Library/PrivilegedHelperTools/thermocap-smc` (`root:wheel 0755`)에 설치
3. `visudo -cf`로 검증한 `/etc/sudoers.d/thermocap-smc`에 **오직 `/Library/PrivilegedHelperTools/thermocap-smc` 1개만** 허용

읽기 명령(`status`, `sensors`)은 `sudo`를 전혀 사용하지 않습니다.

---

## 문제 해결 (FAQ)

- **80°C 상한인데 50°C에서도 팬이 돌고 있어요**: 상태바 끝을 확인해 보세요. `auto ≤80°C`로 표시되면 thermocap은 개입하지 않은 상태이고 macOS(`thermalmonitord`)가 자체적으로 최소 회전수(~1300–1500rpm)를 유지 중인 것입니다. thermocap이 직접 팬을 제어할 때는 `cap(35%) ≤80°C`처럼 표시됩니다.
- **`0 RPM (system)`에서 처음 팬을 깨울 때 5~12초 걸려요**: Apple Silicon M3/M4/M5 정상 동작입니다. `thermalmonitord`가 Mode 3(System)에서 제어권을 넘기는 데 몇 초가 걸리며, 한 번 깨어난 뒤의 속도 변경은 즉시 반영됩니다.
- **MacBook Air 등 팬 없는 모델**: `thcap status`와 실시간 CPU/GPU 온도 모니터링은 정상 동작하며, 팬 쓰기 명령만 `FNum=0` 안내를 반환합니다.
- **새 버전 업데이트**: `pi update --extensions`와 `npm install -g pi-thermocap@latest` 실행 후 `thcap doctor`를 확인하세요. `Helper version: ... (OUTDATED)`가 뜨면 `sudo thcap setup`으로 `thermocap-smc`를 재컴파일하면 됩니다.
- **로컬 소스 수정 후 반영**: `extensions/thermocap.ts`만 바꿨을 땐 Pi에서 `/reload`, `lib/thermocap-core.mjs`·`lib/backends/*` 변경 시엔 Pi 재시작, `native/thermocap_smc.swift` 변경 시엔 `sudo thcap setup`을 실행하세요.

---

## 제거

```bash
sudo thcap uninstall
pi remove npm:pi-thermocap
```
`uninstall` 실행 시 팬을 즉시 `auto`로 복구한 뒤 `/Library/PrivilegedHelperTools/thermocap-smc`와 `/etc/sudoers.d/thermocap-smc`를 깔끔히 삭제합니다.

## 라이선스

MIT
