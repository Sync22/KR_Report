# 공개 브리핑 파일 인계

현재 홈의 Main과 관찰 탭은 최신 보관 리포트 날짜를 유지합니다. 브리핑의 대상 KRX 거래일은 별도로 표시합니다. `/watch`는 현재 관찰 탭입니다. 날짜가 명시된 화면에서는 현지 기준 당일과 대상 거래일이 같은 경우에만 새 파일을 사용합니다.

웹 서버에서 `STOCK_MONITOR_PUBLIC_BRIEFING_PATH`를 승인된 로컬 디렉터리 안의 절대 JSON 경로로 설정합니다. 서버 환경이나 Git에 포함되지 않는 `web/.env.local`에서 지정할 수 있습니다. 경로를 최초로 설정하거나 변경할 때는 Next 서버를 다시 시작합니다. 이후 웹은 이 파일을 요청마다 읽습니다. 원문을 읽는 쪽에서 기사 출처와 시각, 짧은 공개용 내용만 골라 다음 구조의 JSON으로 전달합니다. 비공개 대화나 출처 URL, 본문 전체는 이 경계 앞에 둡니다.

| 필드 | 값 |
| --- | --- |
| `version` | 숫자 1 |
| `runId` | 실행별 고정 식별자. 영문자와 숫자, 하이픈, 밑줄 |
| `targetDate` | 기존 KRX 달력으로 검증하는 `YYYY-MM-DD` |
| `sourcePublishedAt`, `completedAt` | 원본 게시와 확인 완료 시각. 오프셋을 포함한 ISO 8601 |
| `watch` | 짧은 `question`과 `check` |
| `items` | 1~3개. 각 항목은 `title`, `summary`, `check`, `sourceUrl`, `publishedAt` |

공개 기사 주소는 MarketScreener 뉴스와 Fidelity Company News의 직접 링크만 승인합니다. 기사 시각은 이전 KRX 마감 후부터 원본 게시 시각까지입니다. 완료 시각이 관측된 뒤 대상 거래일 KST 자정까지 해당 브리핑을 표시합니다. 09:00은 접수 마감이 아닙니다.

같은 절대 경로를 환경변수로 설정한 인계 프로세스에서 `web` 디렉터리 기준으로 실행합니다.

```powershell
node --conditions=react-server --experimental-strip-types scripts/publish-session-briefing.mjs <prepared-public.json>
```

검증을 통과한 JSON만 잠금 아래 같은 디렉터리에서 원자적으로 교체합니다. 같은 실행 재처리는 `duplicate`로 종료합니다. 같은 ID에 다른 내용, 먼저 완료된 실행, 원본 시각이 뒤로 가는 실행은 거부합니다. 잘못된 파일을 직접 넣으면 화면은 기존 근거로 돌아갑니다. 기존 공개 파일 자체가 손상됐으면 검증된 복사본을 복구하거나 파일을 다른 위치로 보존한 뒤 다시 인계합니다. 잠금이 남았다면 인계 프로세스가 종료됐는지 확인하고 잠금만 정리합니다.

이 명령까지 공개 요약을 보내는 자동 연결은 별도입니다. 현재 원문 확인과 이 로컬 파일 인계 사이를 연결하는 공식 전달 경로는 확인되지 않았습니다.
