# KR Report · Stock Monitor

![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-web--view-000000?logo=nextdotjs&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-local-003B57?logo=sqlite&logoColor=white)
![Windows](https://img.shields.io/badge/Windows-automation-0078D4)
![Research](https://img.shields.io/badge/Research-paper%20only-64748b)

국내 주식 리서치 리포트, 시장·수급 데이터, 종목별 관찰 근거를 한곳에서 확인하는 개인용 리서치 모니터입니다.

Python 수집기와 SQLite를 기반으로 데이터를 관리하고, Next.js 화면과 Telegram 알림을 통해 시장 흐름과 리포트 변화를 확인합니다. 별도의 Paper A/B 실험은 가상 주문과 성과 기록을 비교하며, 실제 계좌나 주문 실행에는 연결되지 않습니다.

## 주요 기능

| 영역 | 제공 기능 |
| --- | --- |
| 리서치 | Naver 국내종목 리서치 리포트 수집, 일별 요약, 종목별 상세, 목표가 변화 |
| 시장 한눈에 | 저장된 시장 지표, 거래대금 순위, ETF·시장 및 후보 종목 수급 |
| 관찰 후보 | 리포트 집중도, Main Top2, 후보별 근거와 부족한 정보 |
| 차트 | 일봉·보조지표 참고, 로컬 Chart Lab의 명시적 분봉 관찰 |
| 알림 | Telegram 일일 요약, 장중 신규 리포트, 운영 상태 및 장애 알림 |
| Paper A/B | 독립 가상 원장, 전략별 주문 동결·정산, 성과 비교, 별도 장애 감시 |

시장 참고값은 저장된 자료를 우선 사용하며, 수동 조회나 잠정 값은 구분합니다. 리포트와 가격·수급의 출처 및 관측 시각을 혼동하지 않도록 관리합니다.

## 아키텍처

```mermaid
flowchart LR
    NAVER["Naver research"] --> PY["Python collectors"]
    TOSS["Toss market data"] --> PY
    PY -->|"sole writer"| DB[("SQLite")]
    DB -->|"read-only"| WEB["Next.js web-view"]
    DB --> SUM["Python summaries"]
    SUM --> TG["Telegram"]
    DB --> OP["Local operator tools"]
    CL["Local Chart Lab"] -->|"event spool"| PY
    KRX["KRX daily data"] --> PAPER["Isolated Paper A/B"]
    KIND["Eligibility evidence"] --> PAPER
    PAPER --> LEDGER[("Separate local ledger")]
    LEDGER --> VIEW["Local Paper viewer"]
    PAPER --> WD["Independent watchdog"]
    WD --> TG
```

- **Python**: 수집, 검증, SQLite 쓰기, 운영 자동화 및 Telegram 발송.
- **Next.js**: SQLite 읽기 전용 조회 및 제한된 시장 참고값 조회. Chart Lab의 로컬 이벤트 파일은 일반 SQLite 쓰기 경로와 분리합니다.
- **SQLite**: 운영 데이터의 소유권을 Python에 유지합니다. 현재 소스의 운영 스키마는 14입니다. 마이그레이션은 별도 승인 및 백업 절차를 따릅니다.
- **Paper A/B**: KRX 일봉과 적격성 근거를 사용하며 운영 DB와 별도 원장으로 관리합니다.

Naver는 리포트 원천, Toss는 신규 web-view 시장 참고값 원천, KRX는 보관 시세 및 Paper 연구 원천입니다. 업종·테마는 프로젝트의 분류 및 표시 계층입니다.

## 화면과 실행 경계

| 화면 | 용도 | 접근 경계 |
| --- | --- | --- |
| web-view | 시장·리포트·후보 정보 | GET-only, SQLite read-only |
| Chart Lab | 로컬 차트 관찰 | Loopback, 명시적 조작 |
| admin-gui / operator-review | 운영 점검 및 근거 검토 | 로컬 운영자 전용 |
| Paper Viewer | 가상 원장·성과 조회 | Loopback, GET-only |
| Telegram | 요약 및 운영 알림 | 승인된 비공개 채널 |

**읽기 전용은 인증을 의미하지 않습니다.** Next.js web-view에는 자체 로그인 경로가 없으므로 외부 공유 시 Cloudflare Access 또는 동등한 접근 제어가 별도로 필요합니다. 운영 도구, Chart Lab 및 Paper Viewer는 외부에 공개하지 않습니다. 실제 외부 접근 정책은 배포 환경에서 확인해야 합니다.

## Paper A/B 연구

- **A — quality20-v1:** 위험조정 모멘텀 기반 가상 포트폴리오.
- **B — weekly-rev5-v1:** 단기 반전 기반 가상 포트폴리오.

두 전략은 독립 자금 및 원장을 사용합니다. 직전 거래일까지 확보한 자료와 후보 적격성 근거를 바탕으로 개장 전 판단을 동결하고, 공식 시세가 확보된 후 가상 체결·정산을 기록합니다. 자료가 없거나 정합성이 맞지 않으면 해당 판단 또는 정산을 보류합니다.

Paper 실행은 개발 환경에 격리하고 일반 운영 자동화와 혼용하지 않습니다. 실행 코드와 예시 설정은 [scripts/lab](scripts/lab)에 있으며 실제 설정·원장·인증정보는 저장소 밖에서 관리합니다. 독립 Watchdog은 실행 누락 및 장애를 감시합니다.

Paper는 연구용 모의실험입니다. 실제 주문, 증권 계좌 연결, 자동매매 또는 수익 보장을 제공하지 않습니다.

## 시작하기

**요구 환경:** Python 3.10+, Node.js 22.16+, PowerShell. 운영 예약은 Windows Task Scheduler를 사용할 수 있습니다.

프로젝트 루트에서 개발 환경을 준비합니다.

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e ".[dev]"
.\.venv\Scripts\python.exe -m playwright install chromium
.\.venv\Scripts\python.exe -m pytest
```

Next.js 의존성 설치 및 검증:

```powershell
Push-Location .\web
$venvScripts = (Resolve-Path ..\.venv\Scripts).Path
$env:PATH = "$venvScripts;$env:PATH"
npm ci
npm test
npm run typecheck
npm run build
Pop-Location
```

로컬 web-view를 실행합니다. 아래 포트는 개발 예시이며 운영 장비의 설정값이 아닙니다.

```powershell
.\scripts\start_next_web_view.ps1 -Port 3010
```

브라우저에서 `http://127.0.0.1:3010`을 열 수 있습니다. 기존 운영 DB가 없는 신규 개발 환경에는 데이터 준비가 별도로 필요합니다. 실행·복구·마이그레이션은 [운영 가이드](docs/codex/operating-guide.md)를 따릅니다.

### 설정과 보안

- [환경변수 예시](.env.example), [Toss OpenAPI 예시](.env.toss-openapi.example)는 빈 인증값을 포함한 템플릿입니다.
- 실제 환경변수, 인증정보, 운영 DB, 백업, 실행 로그 및 Paper 원장은 Git에 포함하지 않습니다.
- 비밀값을 브라우저 코드, 공개 문서, 스크린샷, 명령행이나 작업 보고서에 기록하지 않습니다.
- 외부 공유 범위와 접근 제어는 [보안 정책](SECURITY.md)을 확인합니다.

### 기본 점검 명령

```powershell
python -m stock_monitor db-verify --json
python -m stock_monitor candidate-evidence-readiness --recent-report-dates 5 --stock-limit 20 --json
python -m stock_monitor web-view-value-qa --recent-business-days 4 --stock-limit 20 --json
python -m stock_monitor web-view-browser-smoke --date latest --json
```

데이터 변경, 외부 API 호출, 실제 Telegram 발송, 예약 변경 및 DB 마이그레이션은 각 명령의 영향 범위와 관련 운영 계약을 확인한 뒤 실행합니다.

## 프로젝트 구조

```text
src/stock_monitor/   Python 수집기, 저장소, 알림, 운영 도구, Paper 모듈
web/                 Next.js UI 및 읽기 전용 데이터 조회
scripts/             실행·예약·복구 스크립트
scripts/lab/         분리된 실험 및 Paper 실행기
tests/               Python 테스트
docs/codex/          설계·운영 계약 및 문서
example/             화면 참고 자료
```

## 문서

- [문서 인덱스](docs/codex/documentation-index.md)
- [아키텍처](docs/codex/architecture-guide.md)
- [화면 계약](docs/codex/surface-guide.md)
- [데이터 관리 원칙](docs/codex/data-governance.md)
- [시장 데이터 가이드](docs/codex/market-data-runbook.md)
- [운영 가이드](docs/codex/operating-guide.md)
- [Mini PC 운영 가이드](docs/codex/mini-pc-runbook.md)
- [변경 이력](CHANGELOG.md)
- [보안 정책](SECURITY.md)

README는 프로젝트의 개요입니다. 현재 운영 상태, 배포 승인 및 검증 결과는 실제 실행 환경과 운영 기록을 기준으로 판단합니다.
