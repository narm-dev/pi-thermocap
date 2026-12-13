# Thermocap (`pi-thermocap`)

[English](./README.md)

**설정한 온도를 넘지 않도록(Thermo + Cap) 팬을 조절하는 [Pi 하네스](https://pi.dev) 플러그인**입니다. Pi 밖의 다른 에이전트나 터미널에서도 쓸 수 있도록 **초경량 CLI**(`thcap`)를 함께 제공합니다.

`ollama`, `mlx_lm`, `llama-server`, `vllm`, `splash`, `xcodebuild`, `cargo`, `docker` 실행 중 상한 온도(`pi --thermocap 80`, `/thcap 80`, `thcap 80`)만 지정해 두면, 평소엔 조용히 유지하다가 온도가 올라갈 때만 팬을 부드럽게 올려 발열 쓰로틀링을 막아줍니다.

---

## 주요 특징

- **오직 상한 온도(`55~95°C` / `131~203°F`)에만 집중**: `%`·RPM 수동 조절 없이 `T-6°C→15%` ~ `T→100%` 5% 단위 연속 램프 + EMA 스파이크 필터링으로 조용히 유지하고 식으면 OS `auto`로 복귀합니다.
- **상주 데몬 0개 · 외부 의존성 0개**: Apple Silicon M1~M6용 ~170KB 네이티브 Swift 헬퍼(`/Library/PrivilegedHelperTools/thermocap-smc`)를 로컬 컴파일하며 `exelban/stats`와 동일한 1초 CPU/GPU 평균 온도를 읽습니다.
- **Pi 네이티브 통합**: 하단 상태바(`◦ 0rpm | CPU 42°C·GPU 44°C | auto ≤80°C`), `/thcap` 커맨드, `pi --thermocap` 플래그(`--mode json` 무영향), LLM 툴·스킬, 무거운 `bash` 명령 자동 훅을 기본 제공합니다.
- **Pi 없이도 쓸 수 있는 독립 CLI (`thcap`)**: Pi를 쓰지 않더라도 Claude Code·Codex·셸 스크립트·일반 터미널에서 `thcap run 80 -- ...`(실행 중 TTL 자동 연장 및 종료 시 자동 해제)로 바로 활용할 수 있습니다.
- **안전장치 & 멀티 워커 안전**: 2중 고열 하한선(`80°C↑→70%`, `90°C↑/피크 98°C↑→100%`), OS `auto` 하한 가드(더 빠른 OS 냉각을 낮추지 않음), 원자적 리스 락, 크래시 안전 워치독.

---

## 빠른 시작

> **지원 환경:** 현재 macOS Apple Silicon · Xcode CLT · Node.js `>= 22` *(추후 Linux·Windows 확장 가능, 팬리스 MacBook Air는 모니터링 전용)*.

```bash
# 1. Pi 플러그인 설치
pi install npm:pi-thermocap

# 2. 최초 1회 macOS SMC 헬퍼 설정 (전역 CLI 없이도 바로 실행 가능)
sudo npx -y pi-thermocap setup

# 3. (선택) Pi 밖의 터미널·다른 에이전트용 전역 CLI 설치
npm install -g pi-thermocap
```

설치만 끝나면 모든 **Pi 에이전트** 세션에 **기본 `80°C` 상한이 자동으로 켜집니다** (`74°C`부터 개입). Pi 안에서 `/thcap`으로 상태를 확인하고, `/thcap 75`처럼 상한을 바꾸거나 `/thcap off`로 해당 세션 제어를 끌 수 있습니다. *(전역 CLI를 설치했다면 터미널에서 `thcap doctor`로도 확인할 수 있습니다.)*

---

## Pi 하네스 사용법

### 슬래시 커맨드 (`/thcap`)

| 명령어 | 설명 |
|---|---|
| `/thcap <상한온도>` (예: `/thcap 80`) | 설정한 온도 이하로 CPU/GPU 유지 (55~95°C / 131~203°F) |
| `/thcap off` (`--all`) | 현재 세션 상한·자동 훅·LLM 툴 끄기 (`--all`은 다른 워커 리스도 함께 초기화) |
| `/thcap` 또는 `/thcap status` | 팬 RPM, CPU/GPU 온도, 버전, 활성 제어 상태 확인 |
| `/thcap bar` (`on` \| `off`) | 하단 상태바 보이기/숨기기 토글 (설정 저장) |
| `/thcap unit` (`c` \| `f`) | 섭씨(`°C`) / 화씨(`°F`) 전환 (설정 저장) |
| `/thcap help` | 인자별 사용법 안내 |

### 실시간 상태바 표시

| 상태바 표시 | 의미 |
|---|---|
| `◦ 0rpm \| CPU 42°C·GPU 44°C \| auto ≤80°C` | 팬 정지(`◦`), OS 자동 제어, `≤80°C` 대기 중 |
| `⠋ 1400rpm \| CPU 47°C·GPU 50°C \| auto ≤80°C` | macOS 자체 판단으로 회전 중(브레일 스피너), thermocap 개입 없음 |
| `⠸ 3551rpm \| CPU 76°C·GPU 77°C \| cap(55%) ≤80°C` | thermocap이 `≤80°C` 유지를 위해 `55%`로 능동 냉각 중 |
| `◦ 0rpm \| CPU 42°C·GPU 44°C \| off` | 세션 상한 해제됨 (`/thcap off`) |

### 다른 LLM·스크립트에서 `pi` 호출 (`--thermocap`)

```bash
# 세션 한정 상한 온도 지정 (기본 80°C; `--mode json` 출력 무영향)
pi --provider splash --model unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL \
   --thermocap 80 --mode json -p "<프롬프트>"

# 이 세션의 상한·bash 자동 훅·LLM 툴(`aiControl`) 모두 끄기
pi --provider splash --model ... --thermocap off --mode json -p "<프롬프트>"
```

### 기본 동작 · 자동 훅 · LLM 툴

- **기본 `80°C` 상한 (설치 시 자동 ON)**: `74°C` 미만 무소음 → `74°C→15%` → `77°C→45%` → `80°C→100%` → 자동 복귀 `≤ 48°C` (임의 `<T>`: `T-6°C→15%`, `T-3°C→45%`, `T→100%`, 복귀 `min(48°C, T-10°C)`). CPU·GPU 중 하나라도 넘으면 시작(`OR`), 둘 다 식으면 복귀(`AND`). 기본 동작을 끄려면 `--thermocap off` / `/thcap off`, 환경변수 `THERMOCAP_THERMAL_AUTO=0`, 또는 `~/.pi/agent/thermocap.json`의 `"thermalAuto": { "enabled": false }`를 사용하세요.
- **무거운 `bash` 명령 자동 훅**: 8종 작업을 자동 감지해 실행 중 임시 상한을 겁니다(세션 상한보다 낮으면 더 엄격한 쪽 적용): 로컬 LLM·ML 학습(`ollama`, `mlx_lm`, `llama-server`, `vllm`, `train`) → `75°C`, 네이티브·Xcode·Docker·`ffmpeg` 빌드 → `80°C`, JS 빌드·테스트 → `85°C`. `"autoHook": false` 또는 `THERMOCAP_AUTO_HOOK=0`으로 끄거나 `commandRules`로 커스터마이즈할 수 있습니다.
- **LLM 툴 (`thermocap`)**: Pi 안의 모델이 `status`, `set` (`cap`), 세션 한정 `off`를 직접 호출 가능 (`~/.pi/agent/thermocap.json`의 `"aiControl": false`로 차단 가능).

---

## 독립 CLI (`thcap`)

다른 에이전트·터미널·셸 스크립트에서도 `thcap`을 직접 호출할 수 있습니다 (`npm install -g pi-thermocap`):

| 명령어 | 설명 |
|---|---|
| `thcap <상한온도> [옵션]` | 상한 온도 이하로 유지 (55~95°C; 기본 TTL `600초`) |
| `thcap run [<상한온도>] [실행 옵션] -- <명령어...>` | 명령 실행 중 상한 유지 (기본 `80°C`) + 실행 중 TTL 자동 연장 + 종료 시 자동 해제 |
| `thcap off [--json]` | 활성 리스 해제 및 OS `auto` 복귀 *(실행 중인 Pi 세션이 있으면 1초 뒤 다시 걸리므로 Pi는 `/thcap off` 사용)* |
| `thcap` 또는 `thcap status [--json]` | 실시간 팬 RPM, CPU/GPU 온도, 활성 상한 조회 (`sudo` 불필요) |
| `thcap doctor [--json]` | 백엔드, 센서, 네이티브 헬퍼 버전, 팬 쓰기 권한 자가진단 |
| `thcap version` (`-v`) | 설치된 `pi-thermocap` 버전 출력 |
| `sudo thcap setup` / `uninstall` | `thermocap-smc` 컴파일·설치 (또는 제거) 및 sudoers 관리 |

- **옵션:** `[--ttl <초>]` (`thcap <상한온도>`: 10~3600, 기본 `600`; `run`: 30~3600, 기본 `900`), `[--cooldown <초>]` (`run` 전용, 0~300, 기본 `30`), `[--reason <텍스트>]`, `[--owner-pid <pid>]`, `[--json]`

```bash
thcap run 80 --cooldown 45 -- ollama run qwen2.5:32b   # LLM 실행 감싸기 (TTL 자동 연장 & 종료 시 해제)
thcap run -- cargo build --release                     # 기본 80°C 상한으로 빌드 감싸기
thcap 80 --ttl 600 --reason "mlx_lm"                   # 단독 상한 설정 (TTL 후 자동 만료)
thcap --json                                           # 현재 상태 JSON 조회 (sudo 불필요)
thcap off                                              # 모든 상한 해제 및 OS auto 복귀
```

---

## 상세 설정 · 안전장치 · 문제 해결

<details>
<summary><strong>설정 파일 및 경로</strong> (<code>~/.pi/agent/thermocap.json</code>)</summary>

| 경로 | 역할 |
|---|---|
| `~/.pi/agent/thermocap.json` | 영구 환경설정 (`statusBar`, `tempUnit`, 선택적 커스텀 커브) |
| `~/Library/Caches/thermocap/state.json` | 사용자 전용(`0700`/`0600`) 공유 리스 상태 |
| `/Library/PrivilegedHelperTools/thermocap-smc` | 컴파일된 macOS AppleSMC 헬퍼 (`root:wheel`, `0755`) |
| `/etc/sudoers.d/thermocap-smc` | `thermocap-smc` 1개만 허용하는 비밀번호 패스 규칙 |

최소 `~/.pi/agent/thermocap.json` 예시 (냉각 커브는 `defaultCapC`에서 자동 계산됨):
```json
{
  "defaultCapC": 75,
  "tempUnit": "C",
  "statusBar": true
}
```

필요 시 같은 파일에 추가할 수 있는 고급 옵션:
- `"autoHook": false` — 무거운 `bash` 명령 자동 훅 끄기 (또는 `THERMOCAP_AUTO_HOOK=0`), `"commandRules": [{ "name": "...", "pattern": "...", "capC": 75, "cooldownSec": 30 }]`로 규칙 직접 지정
- `"aiControl": false` — `thermocap` LLM 툴 비활성화
- `"thermalAuto": { "enabled": false }` — Pi 기본 상한 감시 끄기 (또는 `THERMOCAP_THERMAL_AUTO=0`); 여기에 `gpuSteps` / `cpuSteps` / `autoRevertBelowC`를 직접 지정해 커브를 덮어쓸 수도 있음

*임시 세션 상한(`--thermocap 80`, `/thcap 80`)은 메모리에만 격리되어 유지되며 `~/.pi/agent/thermocap.json`을 덮어쓰지 않습니다.*

</details>

<details>
<summary><strong>안전장치 및 macOS 권한 모델</strong></summary>

1. **네이티브 쓰기 하한선 (`thermocap-smc`)**: 쓰기 직전 온도를 확인해 `80°C↑→최소 70%`, `90°C↑(피크 98°C↑)→강제 100%`를 적용하며, `writeRPM` 실패 시 즉시 `auto`로 롤백합니다.
2. **실행 중 비상 감시 (`thermocap.ts` + `thcap _watchdog`)**: `thermalAuto`를 꺼뒀더라도 활성 리스 중 `80°C`/`90°C`를 넘으면 자동으로 냉각 출력을 끌어올립니다.
3. **OS `auto` 하한 가드**: macOS `auto`가 이미 더 빠르게 팬을 돌리고 있을 땐 더 낮은 수동 `%`로 덮어쓰지 않고 `auto`에 맡겨두며, 목표 `%`가 현재 `auto` 속도를 넘을 때만 부드럽게 인계받습니다.
4. **최소 권한 설계**: `sudo npx -y pi-thermocap setup`은 `native/thermocap_smc.swift`를 로컬 컴파일하고 `/Library/PrivilegedHelperTools`의 `root` 소유권을 검증한 뒤, `visudo -cf`로 검증된 sudoers 규칙에 이 바이너리 1개만 허용합니다. 읽기 명령(`status`, `sensors`)은 `sudo`를 쓰지 않습니다.

</details>

<details>
<summary><strong>아키텍처 & 멀티 OS 백엔드</strong></summary>

하드웨어 제어는 `lib/backends/`의 5개 메서드 인터페이스(`readStatus`, `readStatusAsync`, `setPercent`, `setAuto`, `doctor`) 뒤에 격리되어 있습니다:
- **구현됨:** `lib/backends/darwin-smc.mjs` (macOS Apple Silicon `thermocap-smc`)
- **확장 예정:** `lib/backends/linux-hwmon.mjs` (`/sys/class/hwmon` + `nvidia-smi`), `lib/backends/windows-bridge.mjs` (`NVML` / LibreHardwareMonitor)

</details>

<details>
<summary><strong>문제 해결 & 업데이트 (FAQ)</strong></summary>

- **`exelban/stats` 앱과 함께 쓸 때**: Stats 설정에서 **Fan Control**(팬 제어)만 비활성화해 주세요. 메뉴바 온도·RPM 모니터링은 그대로 켜두셔도 충돌하지 않습니다.
- **80°C 상한인데 50°C에서도 팬이 돌고 있어요**: 상태바 끝이 `auto ≤80°C`라면 macOS(`thermalmonitord`)가 자체적으로 최소 회전수(~1300–1500rpm)를 유지 중인 것입니다. thermocap이 개입할 때는 `cap(35%) ≤80°C`처럼 표시됩니다.
- **`0 RPM (system)`에서 첫 기동에 5~12초 걸려요**: Apple Silicon M3/M4/M5 정상 동작입니다(`thermalmonitord`가 Mode 3 제어권을 넘기는 시간). 이후 속도 변경은 즉시 반영됩니다.
- **MacBook Air 등 팬리스 모델**: `thcap status`와 온도 모니터링은 정상 동작하며 팬 쓰기만 `FNum=0` 안내를 반환합니다.
- **새 버전 업데이트**: `pi update --extensions`(전역 CLI 사용 시 `npm install -g pi-thermocap@latest` 포함) 후 `/thcap` 또는 `thcap doctor`를 확인하세요. 구버전 헬퍼 경고가 뜨면 `sudo npx -y pi-thermocap setup`(또는 `sudo thcap setup`)으로 재컴파일하면 됩니다.
- **로컬 소스 수정 후 반영**: `extensions/thermocap.ts`는 Pi에서 `/reload`, `lib/*`는 Pi 재시작, `native/thermocap_smc.swift`는 `sudo ./install.sh`.

</details>

---

## 제거

```bash
sudo npx -y pi-thermocap uninstall   # 또는: sudo thcap uninstall
pi remove npm:pi-thermocap
```

팬을 즉시 OS 자동 제어로 복구한 뒤 `/Library/PrivilegedHelperTools/thermocap-smc`와 `/etc/sudoers.d/thermocap-smc`를 깔끔히 삭제합니다.

## 라이선스

MIT
