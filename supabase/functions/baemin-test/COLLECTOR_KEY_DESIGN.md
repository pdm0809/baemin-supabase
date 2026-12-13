# COLLECTOR_KEY_DESIGN: 수집기 쓰기 권한 분리 및 인증 강화 설계서

## 1. 현황 및 위협 모델 (Current State & Threat Model)
- **현황**: 프론트엔드가 GitHub Pages(`pdm0809.github.io/baemin-supabase-test`)에 정적 호스팅되어 `X-API-Key`가 소스에 공개 노출됨. Deno 핸들러는 `X-API-Key == BAEMIN_API_KEY`만 검증하므로, 공개 키만 획득하면 수집기 액션(`collectorIngest`)을 포함한 전 기능을 외부에서 호출 가능.
- **공격 시나리오**: 공격자가 공개 `X-API-Key`로 임의의 `collectorIngest` 페이로드를 POST 전송할 경우, 상황판 실시간 데이터(`BAEMIN_DATA` KV)가 덮어써지고 왜곡된 스냅샷(`saveDailySnapshot`)이 영구 저장됨.
- **P2-17 검증의 한계**: 입력 스키마 검증(P2-17)은 잘못된 데이터 형태(garbage type/field)를 차단할 뿐, 정상 스키마를 만족하는 악의적 조작 데이터(예: 전 라이더 배차 0건 위조) 주입은 방어할 수 없음.

## 2. 설계 목표 (Design Goals)
- **수집기 쓰기 권한 격리**: 수집기 전용 키(`X-Collector-Key`)를 분리하여 데이터 오버라이트 권한을 단말에만 한정.
- **프론트엔드 권한 축소**: 공개 `X-API-Key`는 읽기 및 사용자 일반 액션 전용으로 격리.
- **운영 안정성 보장**: 단말 인증 실패가 발생해도 기존 보드 데이터 서빙은 무중단 유지.
- **Non-Goals (v1)**: 프론트엔드 세션/로그인 체계 개편 제외, 기기별 개별 키 발급(per-device key) 미도입(단일 공용 수집기 키 운용).

## 3. 제안 설계 (Proposed Design)

### 3.1 환경변수 명칭 및 인프라 통합
- **권고 명칭**: `BAEMIN_COLLECTOR_KEY` 유지 (신규 명칭 `COLLECTOR_WRITE_KEY`로 분기하지 않고 단일 표준화).
- **사유**: 기존 코드에 `requireCollector_()`, `timingSafeEq_`, `body._collectorKey = req.headers.get('X-Collector-Key')` 인프라가 이미 구현되어 있으므로, 신규 변수 추가로 인한 코드 중복 및 설정 파편화를 방지함.

### 3.2 적용 대상 액션
- **신규 강제 (Collector Write Path)**: `collectorIngest`, `addMission`, `updateMissionRiders`
- **기존 유지 (Mission Meta Path)**: `saveMissionMeta`, `saveMissionSnapshot`, `getMissionSnapshot`

### 3.3 전송 프로토콜 및 검증 로직
- **헤더 규격**: `X-Collector-Key` 전송.
- **검증 방식**: 기존 `requireCollector_(p)` + 수작업 상수시간 비교 `timingSafeEq_`(TextEncoder+XOR 루프, 길이 선공개형)로 타이밍 공격 방지 검증. 별도 crypto API 불필요.

### 3.4 실패 처리 정책 (Failure Semantics)
- 서버는 검증 실패 시 기존 `KNOWN_ERRORS` 규격에 따라 `403 FORBIDDEN` 반환.
- 단말(`check_baemin.py`)은 `403` 수신 시 일시적 네트워크 장애와 구분하여 **재시도 루프(retry loop)를 즉시 중단**하고 치명적 인증 에러(`FATAL_AUTH`)로 로깅 및 관리자 알림 트리거.

### 3.5 키 배포 및 보관
- 수집 단말(`serverphone=Galaxy Z Flip3`, `note10+=Galaxy Note10+`)의 로컬 환경파일(Termux `~/.env` 또는 systemd 환경변수)에만 주입.
- Git 저장소 커밋 및 프론트엔드 코드 포함을 엄격히 금지.

### 3.6 무중단 키 로테이션 절차 (Zero-Downtime Rotation)
`BAEMIN_COLLECTOR_KEY`에 콤마 구분 다중 키(`KEY_NEW,KEY_OLD`) 매칭을 지원하여 다운타임 없이 교체.

```mermaid
sequenceDiagram
    autonumber
    actor Admin as 관리자(박동민)
    participant Edge as Supabase Edge Function
    participant Phones as Collector 단말(2대)

    Admin->>Edge: 1. Secret 업데이트 (BAEMIN_COLLECTOR_KEY="NEW_KEY,OLD_KEY")
    Admin->>Phones: 2. 단말 ~/.env 갱신 (X-Collector-Key = NEW_KEY) 및 프로세스 재시작
    Phones->>Edge: 3. collectorIngest 전송 (NEW_KEY 인증 성공)
    Admin->>Edge: 4. Secret 단일화 (BAEMIN_COLLECTOR_KEY="NEW_KEY", OLD_KEY 폐기)
```

### 3.7 롤백 및 장애 복구 계획
- **키 유실/불일치 시**: 엣지 함수 쓰기만 차단되며, 프론트엔드는 Supabase KV에 저장된 직전 정상 `BAEMIN_DATA`를 지속 표출(화면 먹통 방지).
- **복구 절차**: 단말 SSH 원격 접속(`serverphone` 래퍼 활용) 후 `~/.env`의 `X-Collector-Key`를 재주입하고 데몬 재시작.

### 3.8 거부 로깅 정책
- 인증 거부 시 원본 헤더 값(키 후보)은 절대 로그에 기록하지 않는다 (마스킹이 아닌 완전 제외 — 마스킹된 키도 오프라인 추측 재료가 됨).
- 접두사 `[COLLECTOR_AUTH_REJECT]`와 함께 `action`, `client_ip`, `timestamp`만 구조화 JSON으로 출력.

## 4. 마이그레이션 단계 (Migration Checklist)

| 단계 | 작업 내용 | 검증 기준 | Blast Radius |
| :--- | :--- | :--- | :--- |
| **Step 1** | Supabase Edge Function Secrets에 `BAEMIN_COLLECTOR_KEY` 설정 | Vault 값 적재 확인 | 영향 없음 (코드 미강제) |
| **Step 2** | 수집 단말 2대(Flip3, Note10+) `check_baemin.py`에 `X-Collector-Key` 헤더 추가 배포 | 기존 `200 OK` 정상 통신 유지 확인 | 영향 없음 (하위 호환) |
| **Step 3** | Edge Function `collectorIngest`, `addMission`, `updateMissionRiders`에 `requireCollector_` 강제 배포 | 단말 데이터 정상 수신 확인 | 중간 (수집기 쓰기 경로) |
| **Step 4** | 악의적 호출 시뮬레이션 검증 | 헤더 누락 호출 시 `403 FORBIDDEN` 반환 확인 | 영향 없음 |
| **Step 5** | 배포 모니터링 및 완료 보고 | 상황판 라이브 업데이트 정상 동작 확인 | 영향 없음 |

## 5. 남은 리스크와 한계 (Residual Risks & Limitations)
- **전송 구간 도청**: Supabase 전 구간 강제 HTTPS/TLS 통신이므로 패킷 스니핑 위험 없음.
- **물리적 단말 탈취**: 루팅된 안드로이드 단말의 파일시스템 탈취 시 로컬 키 노출 가능 (물리 보안 영역으로 v1 스코프 제외).
- **공개 프론트 키의 남용**: `X-API-Key`는 여전히 공개 상태이므로 읽기 쿼리 스팸 및 저위험 사용자 액션 남용 위험 잔존 (향후 IP/Action 단위 Rate Limiting 도입 필요).

## 6. 결정 필요 사항 (Open Questions for 박동민)
1. **환경변수 명칭 확정**: 기존 `BAEMIN_COLLECTOR_KEY` 유지 권고 승인 여부 (명칭 변경 불필요성 검토).
2. **키 인벤토리 보관처**: 단말 외 마스터 키 보관 위치 확정 (예: 박동민 Bitwarden/로컬 암호화 볼트).
3. **로테이션 주기**: 정기 로테이션 주기(예: 분기 1회) 도입 여부 vs 침해 사고 의심 시 수동 온디맨드 교체 방식 채택 여부.
