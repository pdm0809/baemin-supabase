// ============================================================
// 배민 상황판 API — Supabase Edge Function (Deno)
// GAS code.js (v324) 서버 함수 25개 포팅. DB는 기존 구글 스프레드시트 그대로 사용.
// OAuth refresh token으로 Sheets API v4 호출.
// KV 저장소: baemin_kv_test 테이블 (PropertiesService 대체)
// 배포: --no-verify-jwt (JWT 검증 없음, X-API-Key 인증 사용)
// 라우팅: POST /functions/v1/baemin, body {action: "...", ...params}
// 응답: {ok: true, result: ...} / {ok: false, error: "..."}
// ============================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SHEET_ID = Deno.env.get("BAEMIN_SHEET_ID")!;
const SA_JSON = Deno.env.get("GOOGLE_SERVICE_ACCOUNT") || '';
const OAUTH_CLIENT_ID = Deno.env.get("GOOGLE_OAUTH_CLIENT_ID") || '';
const OAUTH_CLIENT_SECRET = Deno.env.get("GOOGLE_OAUTH_CLIENT_SECRET") || '';
const OAUTH_REFRESH_TOKEN = Deno.env.get("GOOGLE_OAUTH_REFRESH_TOKEN") || '';
const BAEMIN_API_KEY = Deno.env.get("BAEMIN_API_KEY") || '';
// 수집기 전용 쓰기 키 (프론트 X-API-Key는 HTML에 노출되므로 쓰기 액션 인증에 사용 금지)
const BAEMIN_COLLECTOR_KEY = Deno.env.get('BAEMIN_COLLECTOR_KEY') || '';

/* ---------------- Supabase 클라이언트 (KV 테이블용) ---------------- */
const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
);

/* ---------------- 상수 (code.js 원본 그대로) ---------------- */
const TARGETS: Record<string, number[]> = {
  morning:   [19, 19, 19, 19, 21, 27, 29],
  afternoon: [18, 18, 18, 18, 21, 22, 22],
  evening:   [30, 30, 30, 30, 32, 36, 35],
  night:     [23, 23, 23, 23, 26, 25, 24],
};
const DAY_NAMES = ["월", "화", "수", "목", "금", "토", "일"];

const BAEMIN_HEADERS: Record<string, string[]> = {
  daily: ['date', 'name', 'status', 'complete', 'reject', 'cancel', 'morning', 'afternoon', 'evening', 'night', 'userId', 'riderFault'],
  status_log: ['timestamp', 'date', 'name', 'old_status', 'new_status'],
  missions: ['riderName', 'targetCount', 'reward', 'missionDate', 'startTime', 'endTime', 'notes', 'missionId'],
  mission_riders: ['missionId', 'riderId', 'riderName', 'riderPhone', 'progress', 'goal', 'statusCode', 'statusText', 'updatedAt', 'isCompleted'],
  mission_snapshots: ['snapshotDate', 'missionId', 'riderId', 'riderName', 'riderPhone', 'progress', 'goal', 'statusCode', 'statusText', 'isCompleted', 'kind', 'snapshotAt'],
};
// daily 시트 실제 헤더 (K열은 빈 헤더 — 수집기가 userId를 씀)
const DAILY_HEADER_RAW = ['date', 'name', 'status', 'complete', 'reject', 'cancel', 'morning', 'afternoon', 'evening', 'night', '', 'riderFault'];
function headerFor_(name: string): string[] {
  return name === 'daily' ? DAILY_HEADER_RAW : BAEMIN_HEADERS[name];
}

/* ---------------- KST 날짜 헬퍼 ---------------- */
function kstParts(): { date: string; time: string; datetime: string; hour: number } {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  const iso = d.toISOString(); // shift된 시각의 UTC = KST wall clock
  return {
    date: iso.slice(0, 10),
    time: iso.slice(11, 16),
    datetime: iso.slice(0, 19).replace('T', ' '),
    hour: d.getUTCHours(),
  };
}
// 논리일: 03시 이전은 전날로 계산 (saveDailySnapshot, getWeeklyStats 등)
function logicalDate(): string {
  const k = kstParts();
  if (k.hour < 3) {
    const d = new Date(k.date + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  }
  return k.date;
}
// 수요일~다음주 화요일 주간 범위 (주간 완료율 기준)
function weekRangeKST(): { start: string; end: string } {
  const ld = logicalDate();
  const d = new Date(ld + 'T12:00:00Z');
  const dow = d.getUTCDay(); // 0=일..6=토
  const diffToWed = dow >= 3 ? dow - 3 : dow + 4;
  const ws = new Date(d); ws.setUTCDate(d.getUTCDate() - diffToWed);
  const we = new Date(ws); we.setUTCDate(ws.getUTCDate() + 6);
  return { start: ws.toISOString().slice(0, 10), end: we.toISOString().slice(0, 10) };
}

// 임의 날짜가 속한 수~화 주간 범위 (과거 주간 조회용). 유효하지 않으면 현재 주간.
function weekRangeFor(dateStr: string): { start: string; end: string } {
  const d = new Date(dateStr + 'T12:00:00Z');
  if (isNaN(d.getTime())) return weekRangeKST();
  const dow = d.getUTCDay(); // 0=일..6=토
  const diffToWed = dow >= 3 ? dow - 3 : dow + 4;
  const ws = new Date(d); ws.setUTCDate(d.getUTCDate() - diffToWed);
  const we = new Date(ws); we.setUTCDate(ws.getUTCDate() + 6);
  return { start: ws.toISOString().slice(0, 10), end: we.toISOString().slice(0, 10) };
}
function dayIdxMon0(dateStr: string): number {
  const dow = new Date(dateStr + 'T12:00:00Z').getUTCDay();
  return (dow + 6) % 7; // 월=0
}
// Sheets serial → yyyy-MM-dd (KST)
function serialToYMD(v: number): string {
  const ms = Math.round((v - 25569) * 86400 * 1000);
  return new Date(ms).toISOString().slice(0, 10);
}
// Sheets serial → "yyyy-MM-dd HH:mm:ss" (KST)
function serialToKSTDateTime(v: number): string {
  const ms = Math.round((v - 25569) * 86400 * 1000);
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}
// Sheets serial → "HH:mm" (KST)
function serialToKSTTime(v: number): string {
  if (v < 1) {
    // 시간만 단독 저장된 경우 (Google Sheets 자동 변환, 예: 0.75 → 18:00)
    const totalMin = Math.round(v * 24 * 60);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return String(h).padStart(2,'0') + ':' + String(m).padStart(2,'0');
  }
  const ms = Math.round((v - 25569) * 86400 * 1000);
  return new Date(ms).toISOString().slice(11, 16);
}
function dateStr_(v: unknown): string {
  if (v === '' || v == null) return '';
  if (typeof v === 'number') return serialToYMD(v);
  return String(v).slice(0, 10);
}
function tsStr_(v: unknown): string {
  if (v === '' || v == null) return '';
  if (typeof v === 'number') return serialToKSTDateTime(v);
  return String(v).substring(0, 19);
}

/* ---------------- KV 저장소 (baemin_kv_test 테이블, PropertiesService 대체) ---------------- */
async function getProp(key: string): Promise<string | null> {
  try {
    const { data, error } = await supabase
      .from('baemin_kv_test')
      .select('value')
      .eq('key', key)
      .single();
    if (error || !data) return null;
    return data.value as string;
  } catch {
    return null;
  }
}
// 히스토리는 운영·테스트 공용 실데이터라 운영 KV를 폴백으로 읽는다 (2026-10-21)
async function getPropProd(key: string): Promise<string | null> {
  try {
    const { data, error } = await supabase
      .from('baemin_kv')
      .select('value')
      .eq('key', key)
      .single();
    if (error || !data) return null;
    return data.value as string;
  } catch {
    return null;
  }
}
async function setProp(key: string, val: string): Promise<void> {
  try {
    await supabase
      .from('baemin_kv_test')
      .upsert({ key, value: val, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  } catch { /* ignore */ }
}
async function delProp(key: string): Promise<void> {
  try {
    await supabase.from('baemin_kv_test').delete().eq('key', key);
  } catch { /* ignore */ }
}


interface UserRow {
  id: string;
  password_hash: string;
  name: string;
  status: string;
  is_admin: boolean;
}

async function getUser(id: string): Promise<UserRow | null> {
  try {
    const { data, error } = await supabase
      .from('baemin_users_test')
      .select('id, password_hash, name, status, is_admin')
      .eq('id', id)
      .single();
    if (error || !data) return null;
    return data as UserRow;
  } catch {
    return null;
  }
}

const SESSION_TTL_MS = 86400000; // 24시간
const SUPER_ADMIN_ID = 'kakao_5131859981'; // 총관리자 (박동민)

// Telegram 승인 알림 (2026-10-12 추가)
/* ---------------- 외부 fetch 타임아웃 (P1-9, 2026-10-12) ----------------
   "무조건 멈추면 안 되는 앱": 외부 API 무응답 시 무한 대기 방지를 위해 모든 외부 fetch에
   AbortController 타임아웃 적용. 타임아웃은 명시적으로 로그하고, 호출자 기존의
   graceful degradation(try/catch·에러 매핑)은 그대로 유지. */
const FETCH_TIMEOUT_MS = 10_000;
async function fetchWithTimeout_(url: string, init: RequestInit = {}, timeoutMs: number = FETCH_TIMEOUT_MS): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      console.error('FETCH_TIMEOUT ' + timeoutMs + 'ms ' + String(url).slice(0, 160));
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
// 미션 알림 전용 발송 (2026-10-13 추가): 새 미션 확인 시 '미션 알림' 그룹으로
// 새 미션 감지 (2026-10-13 추가): 수집기가 미션 목록 보고 → 신규 ID만 알림
// 비즈 데이터 그대로 사용 (상태 재계산 없음)
async function checkNewMissions(missions: any[], seedOnly = false): Promise<string[]> {
  let known: Record<string, number> = {};
  try {
    const raw = await getProp('mission_known_ids');
    if (raw) known = JSON.parse(raw);
  } catch {}
  const now = Date.now();
  const fresh: string[] = [];
  for (const m of missions) {
    const id = String(m.id || '');
    if (!id || known[id]) continue;
    known[id] = now;
    fresh.push(id);
    const title = m.title || m.name || id;
    const status = m.status || '';
    const period = [m.startAt, m.endAt].filter(Boolean).join(' ~ ');
    // 새 미션 알림 발송 (2026-10-13 재활성화, 2026-10-18 박동민 지정 형식으로 변경)
    try {
      const amount = Number(m.rewardAmount ?? m.reward ?? 0) || 0;
      const orgLabel = String(m.channel || '').includes('협력사') ? '빠름' : '본사';
      const startMs = toKstMs_(m.startAt);
      const endMs = toKstMs_(m.endAt);
      let msg: string;
      if (!isNaN(startMs) && !isNaN(endMs)) {
        const startYmd = ymdKst_(startMs);
        const todayYmd = ymdKst_(now);
        const tomorrowYmd = ymdKst_(now + 24 * 3600 * 1000);
        const dayLabel = startYmd === todayYmd ? '금일'
          : startYmd === tomorrowYmd ? '명일'
          : `${parseInt(startYmd.slice(5, 7), 10)}월${parseInt(startYmd.slice(8, 10), 10)}일`;
        const fmtHm = (ms: number) => {
          const [h, mi] = hmKst_(ms).split(':');
          return `${parseInt(h, 10)}시${mi}분`;
        };
        msg = `${dayLabel} ${fmtHm(startMs)}부터 ${fmtHm(endMs)}까지 ${title} ${amount}원 ${orgLabel} 미션있습니다. 많은참여 바랍니다.`;
      } else {
        // 시간 파싱 실패 시: 원본 값으로 plain text 알림
        msg = `새 미션 ${title} ${amount}원 ${orgLabel} 미션있습니다.${period ? ` (기간: ${period})` : ''}${status ? ` [${status}]` : ''} 많은참여 바랍니다.`;
      }
      await notifySessionTelegram(msg);
    } catch (e) { /* 알림 실패는 무시 */ }
  }
  if (fresh.length) await setProp('mission_known_ids', JSON.stringify(known));
  return fresh;
}

// 세션카드 마일스톤 알림 체크 (2026-10-12 23:20 재작성 — 박동민 지정 조건)
// - 아침점심(morning): 잔량 30→20→10, 달성완료 시 "오전컷!"
// - 오후논피크(afternoon): 잔량 30→20→10, 달성완료 시 "오후컷!"
// - 심야(night): 잔량 50→40→30→20→10, 달성완료 시 "심야컷! 오늘 하루도 고생하셨습니다. 안녕히 주무세요 ^^"
const SESSION_ALERT_CONFIG = [
  { id: 'morning', name: '아침점심', totalKey: 'totalMorningCompleted', milestones: [30, 20, 10], doneMsg: '오전컷!' },
  { id: 'afternoon', name: '오후논피크', totalKey: 'totalLunchCompleted', milestones: [30, 20, 10], doneMsg: '오후컷!' },
  { id: 'night', name: '심야', totalKey: 'totalNightCompleted', milestones: [50, 40, 30, 20, 10], doneMsg: '심야컷! 오늘 하루도 고생하셨습니다. 안녕히 주무세요 ^^' },
];
async function checkSessionAlerts(): Promise<void> {
  try {
    // 중복 방지: 10초 이내에 이미 체크했으면 스킵 (수집기 2대 중복 대응)
    const lastCheck = await getProp('session_alert_lastcheck');
    const now = Date.now();
    if (lastCheck && (now - parseInt(lastCheck)) < 10000) {
      return;
    }
    await setProp('session_alert_lastcheck', String(now));

    const data = await getDataJson();
    if (!data || !data.targets || !data.total) return;

    // 잔량 알림은 자기 세션 시간대 안에서, 그 세션 완료가 1건이라도 나온 뒤에만 보낸다
    // (2026-12-04 복원: 09:00에 전 세션 잔량이 한꺼번에 나가던 현상 제거 — 빠름 시절 동작)
    const tms: any = (data as any).times || {};
    const mEnd = typeof tms.morning_end === 'number' ? tms.morning_end : 13;
    const aEnd = typeof tms.afternoon_end === 'number' ? tms.afternoon_end : 17;
    const eEnd = typeof tms.evening_end === 'number' ? tms.evening_end : 20;
    const ALERT_WINDOWS: Record<string, [number, number]> = { morning: [9, mEnd], afternoon: [mEnd, aEnd], night: [eEnd, 24] };
    let kstHour = new Date(Date.now() + 9 * 3600 * 1000).getUTCHours();
    const tstr = typeof (data as any).time === 'string' ? (data as any).time : '';
    const hm = / (\d{2}):/.exec(tstr);
    if (hm) kstHour = parseInt(hm[1]);

    const today = new Date().toISOString().split('T')[0];
    const stateKey = `session_alert_v2_${today}`;
    let todayState: Record<string, number> = {};
    try {
      const raw = await getProp(stateKey);
      if (raw) todayState = JSON.parse(raw);
    } catch {}

    let changed = false;
    for (const cfg of SESSION_ALERT_CONFIG) {
      const target = typeof data.targets[cfg.id] === 'object' ? data.targets[cfg.id][data.dayIdx] : data.targets[cfg.id];
      const done = data.total[cfg.totalKey] || 0;
      const remain = Math.max(target - done, 0);
      const isDone = done >= target;

      // 달성완료 체크
      if (isDone && todayState[cfg.id] !== -1) {
        // 중복 발송 방지: 이미 발송된 상태인지 다시 확인
        const verifyState = await getProp(stateKey);
        const vs = verifyState ? JSON.parse(verifyState) : {};
        if (vs[cfg.id] === -1) continue;
        await notifySessionTelegram(cfg.doneMsg);
        todayState[cfg.id] = -1;
        await setProp(stateKey, JSON.stringify(todayState));
        changed = true;
        continue;
      }

      // 마일스톤 체크 (2026-10-12 박동민 지정: 10단위 경계 통과 시 1건 발송, 문구는 실제 남은량)
      // 예: 30 알림 후 다음 수집값이 19면 "19개 남았습니다."로 발송
      const firstMilestone = cfg.milestones[0];
      const win = ALERT_WINDOWS[cfg.id];
      const inWindow = win ? (kstHour >= win[0] && kstHour < win[1]) : true;
      if (!isDone && remain <= firstMilestone && inWindow && done > 0) {
        const prev = todayState[cfg.id] || 999;
        const crossed = cfg.milestones.filter(m => remain <= m && prev > m);
        if (crossed.length > 0) {
          const m = Math.min(...crossed); // 현재 구간 기준 마일스톤 (중복 방지용)
          // 발송 직전 상태 재확인 (race condition 방지)
          const verifyState = await getProp(stateKey);
          const vs = verifyState ? JSON.parse(verifyState) : {};
          const vsPrev = vs[cfg.id] || 999;
          if (vsPrev > m) { // 아직 발송 안 됨
            await notifySessionTelegram(`${cfg.name} ${remain}개 남았습니다.`); // 실제 남은량으로 발송
            todayState[cfg.id] = m;
            await setProp(stateKey, JSON.stringify(todayState));
          }
        }
        changed = true;
      }
    }

    if (changed) {
      await setProp(stateKey, JSON.stringify(todayState));
    }
  } catch (e) {
    // 알림 체크 실패는 무시
  }
}

// [REBUILD 2026-10-13] Telegram 가입 승인 알림 (봇: @baemin_approval_pdm0809_bot)
// - 환경변수(TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID)만 사용, 하드코딩 금지
// - 실패 시 반드시 console.error로 로그 (조용히 무시 금지)
// - fetchWithTimeout_ 사용 (외부 API 무응답 시 무한 대기 방지)
function escapeHtml_(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
async function notifyTelegram(text: string): Promise<void> {
  const token = Deno.env.get('TELEGRAM_BOT_TOKEN');
  const chatId = Deno.env.get('TELEGRAM_CHAT_ID');
  if (!token || !chatId) {
    console.error('TELEGRAM_CONFIG_MISSING bot_token=' + (token ? 'set' : 'missing') + ' chat_id=' + (chatId ? 'set' : 'missing'));
    return;
  }
  const t0 = Date.now();
  try {
    const res = await fetchWithTimeout_(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
    const raw = await res.text();
    let tgOk = false; let msgId: number | null = null;
    try {
      const j = JSON.parse(raw);
      tgOk = !!(j && j.ok === true);
      msgId = (j && j.result && typeof j.result.message_id === 'number') ? j.result.message_id : null;
    } catch { /* JSON 파싱 실패도 전송 실패로 취급 */ }
    if (res.ok && tgOk) {
      console.log(`TELEGRAM_SEND_OK message_id=${msgId} elapsed_ms=${Date.now() - t0}`);
    } else {
      console.error(`TELEGRAM_SEND_FAIL http=${res.status} tg_ok=${tgOk} message_id=${msgId} body=${raw.slice(0, 300)}`);
    }
  } catch (e) {
    console.error('TELEGRAM_ERROR ' + String(e instanceof Error ? e.name + ':' + e.message : e).slice(0, 300));
  }
}

// 세션 알림 전용 발송 (2026-10-13): TELEGRAM_SESSION_* 시크릿 사용 ("빠름알림" 방)
async function notifySessionTelegram(text: string): Promise<void> {
  const token = Deno.env.get('TELEGRAM_SESSION_BOT_TOKEN') || Deno.env.get('TELEGRAM_BOT_TOKEN');
  const chatId = Deno.env.get('TELEGRAM_SESSION_CHAT_ID') || Deno.env.get('TELEGRAM_CHAT_ID');
  if (!token || !chatId) {
    console.error('TELEGRAM_SESSION_CONFIG_MISSING');
    return;
  }
  try {
    const res = await fetchWithTimeout_(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
    const raw = await res.text();
    console.log(`TELEGRAM_SESSION_SEND http=${res.status} body=${raw.slice(0, 200)}`);
  } catch (e) {
    console.error('TELEGRAM_SESSION_ERROR ' + String(e instanceof Error ? e.name + ':' + e.message : e).slice(0, 300));
  }
}

// 카카오 로그인 (테스트용)
const KAKAO_REST_API_KEY = 'e490cc3acce1987e8d64fb4a3c063e99';
const KAKAO_REDIRECT_URI = 'https://pdm0809.github.io/baemin-supabase-test/';

async function createSession(userId: string, isAdmin: boolean): Promise<string> {
  const token = crypto.randomUUID();
  const exp = Date.now() + SESSION_TTL_MS;
  const isSuperAdmin = userId === SUPER_ADMIN_ID;
  await setProp('session_' + token, JSON.stringify({ userId, isAdmin, isSuperAdmin, exp }));
  return token;
}

async function verifySession(token: string): Promise<{ userId: string; isAdmin: boolean; isSuperAdmin: boolean } | null> {
  if (!token) return null;
  const raw = await getProp('session_' + token);
  if (!raw) return null;
  try {
    const s = JSON.parse(raw);
    if (!s || typeof s.exp !== 'number' || s.exp < Date.now()) {
      await delProp('session_' + token);
      return null;
    }
    const userId = String(s.userId);
    // [FIX 2026-10-12] 구 세션 backfill: 총관리자 ID면 isSuperAdmin 강제 true
    const isSuperAdmin = userId === SUPER_ADMIN_ID ? true : !!s.isSuperAdmin;
    const isAdmin = isSuperAdmin ? true : !!s.isAdmin;
    return { userId, isAdmin, isSuperAdmin };
  } catch {
    return null;
  }
}

// 총관리자 보호: 총관리자가 아닌 사람이 총관리자를 대상으로 관리 작업을 시도하면 차단
function assertNotSuperAdminTarget(sess: { isSuperAdmin: boolean }, targetId: string): void {
  if (targetId === SUPER_ADMIN_ID && !sess.isSuperAdmin) {
    throw new Error('FORBIDDEN_SUPER_ADMIN');
  }
}

/* ---------------- 캐시 (CacheService 대체, 인메모리 + TTL) ---------------- */
const cache = new Map<string, { val: string; exp: number }>();
function getCache(key: string): string | null {
  const e = cache.get(key);
  if (!e) return null;
  if (e.exp < Date.now()) { cache.delete(key); return null; }
  return e.val;
}
function setCache(key: string, val: string, ttlSec: number): void {
  cache.set(key, { val, exp: Date.now() + ttlSec * 1000 });
}

/* ---------------- Google 인증 (참조 구현 패턴) ---------------- */
let tokenCache: { token: string; exp: number } | null = null;
function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function pemToDer(pem: string): ArrayBuffer {
  const b64 = pem.replace(/-----BEGIN PRIVATE KEY-----/, '').replace(/-----END PRIVATE KEY-----/, '').replace(/\s/g, '');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}
async function getAccessToken(): Promise<string> {
  const now = Date.now();
  if (tokenCache && tokenCache.exp > now + 300000) return tokenCache.token;
  // OAuth refresh token 방식 (우선)
  if (OAUTH_REFRESH_TOKEN) {
    const res = await fetchWithTimeout_('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=refresh_token'
        + '&client_id=' + encodeURIComponent(OAUTH_CLIENT_ID)
        + '&client_secret=' + encodeURIComponent(OAUTH_CLIENT_SECRET)
        + '&refresh_token=' + encodeURIComponent(OAUTH_REFRESH_TOKEN),
    });
    const j = await res.json();
    if (!j.access_token) throw new Error('GOOGLE_OAUTH_FAIL ' + JSON.stringify(j).slice(0, 200));
    tokenCache = { token: j.access_token, exp: now + (j.expires_in || 3600) * 1000 };
    return tokenCache.token;
  }
  // Service Account 방식 (fallback)
  const sa = JSON.parse(SA_JSON);
  const key = await crypto.subtle.importKey(
    'pkcs8', pemToDer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']
  );
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive',
    aud: 'https://oauth2.googleapis.com/token',
    exp: Math.floor(now / 1000) + 3600,
    iat: Math.floor(now / 1000),
  }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(header + '.' + claim));
  const jwt = header + '.' + claim + '.' + b64url(new Uint8Array(sig));
  const res = await fetchWithTimeout_('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=' + jwt,
  });
  const j = await res.json();
  if (!j.access_token) throw new Error('GOOGLE_AUTH_FAIL');
  tokenCache = { token: j.access_token, exp: now + (j.expires_in || 3600) * 1000 };
  return tokenCache.token;
}
async function gfetch(path: string, init?: RequestInit): Promise<any> {
  const token = await getAccessToken();
  const res = await fetchWithTimeout_('https://sheets.googleapis.com/v4/spreadsheets/' + SHEET_ID + path, {
    ...init,
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error('SHEETS_API_FAIL ' + res.status + ' ' + t.slice(0, 200));
  }
  return res.json();
}

/* ---------------- 시트 읽기 (batchGet 1회) ---------------- */
type Row = Record<string, any> & { _row: number };

async function batchGetValues_(specs: Array<{name: string; range: string}>): Promise<Record<string, any[][]>> {
  const ranges = specs.map((s) => 'ranges=' + encodeURIComponent(s.name) + '!' + s.range).join('&');
  const j = await gfetch('/values:batchGet?' + ranges + '&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER');
  const out: Record<string, any[][]> = {};
  const vrs = j.valueRanges || [];
  specs.forEach((s, idx) => { out[s.name] = (vrs[idx] && vrs[idx].values) || []; });
  return out;
}
async function getValues_(name: string, range: string): Promise<any[][]> {
  const j = await gfetch('/values/' + encodeURIComponent(name) + '!' + range + '?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER');
  return (j.values as any[][]) || [];
}
// daily 시트 읽기 (위치 기반 매핑 — K열 헤더가 비어있으므로)
// [PREVENTION 2026-11-02 후보 v3] (date, 이름, 계정ID) 중복 행 제거 — 같은 키는 마지막 행(최신 스냅샷) 우선.
// K열은 값이 문자 포함일 때만 계정 식별자로 쓴다: GAS 시절 행의 K열에는 세션 합계 숫자도 섞여 있어
// 숫자를 키로 쓰면 같은 날짜·같은 합계 기사들이 뭉개지고(2026-11-02 실측), 반대로 이름만 쓰면
// 동명이인의 서로 다른 계정(예: 박유정 blessbom/pjy25890)이 합쳐진다. 전수 데이터로 검증한 결과
// 이 키의 충돌은 실제 중복(2026-10-31 두 벌) 122쌍뿐이고 나머지는 전부 유일하다.
// 중복이 없는 정상 데이터에서는 입력과 완전히 동일한 행 목록·순서를 반환한다
// (키가 전부 유일하면 승자 = 유일 행, _row 오름차순 정렬 = 원순서).
// 날짜가 비었거나 이름이 없는 행은 중복 판정에서 제외하고 원본 그대로 통과시킨다.
async function readDaily(): Promise<Row[]> {
  const vals = await getValues_('daily', 'A1:L50000');
  const out: Row[] = [];
  const H = BAEMIN_HEADERS.daily;
  const winner = new Map<string, Row>();
  const passthrough: Row[] = [];
  for (let i = 1; i < vals.length; i++) {
    const r = vals[i];
    const o: Row = { _row: i + 1 };
    H.forEach((h, c) => {
      let v: any = c < r.length ? r[c] : '';
      if (c === 0) v = dateStr_(v);
      o[h] = v;
    });
    const nm = String(o.name || '').trim();
    const kVal = String(o.userId || '').trim();
    if (!o.date || !nm) { passthrough.push(o); continue; }
    // K열은 문자 포함 값일 때만 계정 식별자로 신뢰한다 (숫자만이면 GAS 시절 세션 합계 잔재라 제외).
    const idKey = nm + (kVal && !/^\d+$/.test(kVal) ? '|' + kVal : '');
    winner.set(o.date + '|' + idKey, o); // 뒤 행이 앞 행을 덮음 = 마지막 행 우선
  }
  const kept = [...winner.values()].sort((a, b) => a._row - b._row);
  out.push(...passthrough, ...kept);
  out.sort((a, b) => a._row - b._row);
  return out;
}

/* ---------------- 시트 쓰기 ---------------- */
function colLetter(idx0: number): string {
  let s = '', n = idx0;
  do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return s;
}
async function getSheetIdMap(): Promise<Record<string, number>> {
  const j = await gfetch('?fields=sheets.properties.title,sheets.properties.sheetId');
  const m: Record<string, number> = {};
  for (const s of j.sheets || []) m[s.properties.title] = s.properties.sheetId;
  return m;
}
async function ensureSheet_(name: string): Promise<void> {
  const ids = await getSheetIdMap();
  if (ids[name] != null) return;
  await gfetch(':batchUpdate', {
    method: 'POST',
    body: JSON.stringify({ requests: [{ addSheet: { properties: { title: name } } }] }),
  });
  await gfetch('/values/' + encodeURIComponent(name) + '!A1:Z1?valueInputOption=RAW', {
    method: 'PUT', body: JSON.stringify({ values: [headerFor_(name)] }),
  });
}
async function appendRows_(name: string, rows: any[][]): Promise<void> {
  if (!rows.length) return;
  const body = rows.map((r) => r.map((v) => {
    if (v === undefined || v === null) return '';
    if (v instanceof Date) return v.toISOString();
    return v;
  }));
  await gfetch('/values/' + encodeURIComponent(name) + '!A:Z:append?valueInputOption=RAW', {
    method: 'POST', body: JSON.stringify({ values: body }),
  });
}
async function clearSheet_(name: string): Promise<void> {
  await gfetch('/values/' + encodeURIComponent(name) + '!A1:Z:clear', {
    method: 'POST', body: JSON.stringify({}),
  });
}
// 행번호 배열을 내림차순으로 일괄 삭제
async function deleteRows_(name: string, rowNums: number[]): Promise<void> {
  if (!rowNums.length) return;
  const ids = await getSheetIdMap();
  const sid = ids[name];
  if (sid == null) throw new Error('NO_SHEET');
  const sorted = [...rowNums].sort((a, b) => b - a);
  await gfetch(':batchUpdate', {
    method: 'POST',
    body: JSON.stringify({
      requests: sorted.map((r) => ({
        deleteDimension: { range: { sheetId: sid, dimension: 'ROWS', startIndex: r - 1, endIndex: r } },
      })),
    }),
  });
}

/* ---------------- 내부 함수 (code.js 포팅) ---------------- */
async function bumpDailyVersion(): Promise<void> {
  try {
    const v = parseInt((await getProp('DAILY_VERSION')) || '0', 10) + 1;
    await setProp('DAILY_VERSION', String(v));
  } catch { /* ignore */ }
}


async function saveDailySnapshot(payload: any): Promise<void> {
  if (!payload || !payload.riderList || payload.riderList.length === 0) return;
  const nowMs = Date.now();
  // status_log는 GAS가 단일 writer로 담당 (레이스 컨디션 방지)
  // Supabase에서는 기록하지 않음
  try { await cleanupStatusLog(); } catch { /* ignore */ }
  const lastWrite = await getProp('LAST_DAILY_WRITE');
  if (lastWrite && nowMs - parseInt(lastWrite, 10) < 10 * 60 * 1000) return;
  await setProp('LAST_DAILY_WRITE', String(nowMs));
  const dateStr = logicalDate();
  await ensureSheet_('daily');
  const rows = await getValues_('daily', 'A1:L50000');
  const del: number[] = [];
  for (let i = 1; i < rows.length; i++) {
    if (dateStr_(rows[i][0]) === dateStr) del.push(i + 1);
  }
  // [P2-12 원자성] 삭제 전 당일 행을 메모리에 백업 (행번호는 1-based이므로 rows[n-1])
  const backupRows: any[][] = del.map((n) => rows[n - 1].slice());
  if (del.length > 0) await deleteRows_('daily', del);
  const newRows = payload.riderList.map((r: any) => [
    dateStr, r.name || '', r.status || '', r.complete || 0, r.reject || 0, r.cancel || 0,
    r.morning || 0, r.afternoon || 0, r.evening || 0, r.night || 0, '', r.riderFault || 0,
  ]);
  if (newRows.length > 0) {
    try {
      await appendRows_('daily', newRows);
    } catch (appendErr) {
      console.error('DAILY_SNAPSHOT_APPEND_FAIL, restoring backup: ' + String((appendErr as Error)?.message || appendErr));
      try {
        if (backupRows.length > 0) await appendRows_('daily', backupRows);
        console.error('DAILY_SNAPSHOT_BACKUP_RESTORED rows=' + backupRows.length);
      } catch (restoreErr) {
        console.error('DAILY_SNAPSHOT_RESTORE_FAIL: ' + String((restoreErr as Error)?.message || restoreErr));
      }
      throw appendErr;
    }
    // [PREVENTION 2026-11-02 후보] 쓰기 후 검증·자기 치유: 동시 실행 레이스로 같은 날짜 블록이
    // 중복으로 남았으면(행 수 > 방금 쓴 행 수) 최신 블록만 남기고 초과분을 삭제한다.
    // 실패해도 스냅샷 자체는 성공한 것으로 취급한다(예외를 밖으로 던지지 않음).
    await healDailyDuplicates_(dateStr, newRows.length);
    await bumpDailyVersion();
  }
}

// [PREVENTION 2026-11-02 후보] 지정 날짜의 행이 expected 개를 초과하면 마지막 expected 개만 남기고
// 앞쪽 초과분을 삭제한다. readDaily의 중복 제거를 거치지 않은 원시 행(행번호 포함)으로 판정한다.
async function healDailyDuplicates_(dateStr: string, expected: number): Promise<void> {
  try {
    if (expected <= 0) return;
    const rows = await getValues_('daily', 'A1:L50000');
    const mine: number[] = [];
    for (let i = 1; i < rows.length; i++) {
      if (dateStr_(rows[i][0]) === dateStr) mine.push(i + 1);
    }
    if (mine.length <= expected) return;
    const excess = mine.slice(0, mine.length - expected);
    console.error('DAILY_SNAPSHOT_HEAL date=' + dateStr + ' rows=' + mine.length + ' expected=' + expected + ' removing=' + excess.length);
    await deleteRows_('daily', excess);
  } catch (healErr) {
    console.error('DAILY_SNAPSHOT_HEAL_FAIL date=' + dateStr + ': ' + String((healErr as Error)?.message || healErr));
  }
}

async function cleanupStatusLog(): Promise<void> {
  const last = await getProp('LAST_LOG_CLEANUP');
  const nowMs = Date.now();
  if (last && nowMs - parseInt(last, 10) < 24 * 60 * 60 * 1000) return;
  await setProp('LAST_LOG_CLEANUP', String(nowMs));
  const cutoff = new Date(nowMs + 9 * 3600 * 1000);
  cutoff.setUTCDate(cutoff.getUTCDate() - 365);
  const cutoffStr = cutoff.toISOString().slice(0, 10);
  const targets = [
    { name: 'status_log', range: 'B2:B50000' },        // date 컬럼
    { name: 'daily', range: 'A2:A50000' },             // date 컬럼
    { name: 'mission_snapshots', range: 'A2:A50000' }, // snapshotDate 컬럼
  ];
  for (const t of targets) {
    try {
      const vals = await getValues_(t.name, t.range);
      let del = 0;
      for (let i = 0; i < vals.length; i++) {
        const d = dateStr_(vals[i][0]);
        if (d < cutoffStr) del++;
        else break;
      }
      if (del > 0) {
        const ids = await getSheetIdMap();
        const sid = ids[t.name];
        if (sid == null) continue;
        await gfetch(':batchUpdate', {
          method: 'POST',
          body: JSON.stringify({
            requests: [{ deleteDimension: { range: { sheetId: sid, dimension: 'ROWS', startIndex: 1, endIndex: 1 + del } } }],
          }),
        });
      }
    } catch { /* ignore */ }
  }
}

/* ---------------- 읽기 API 함수 ---------------- */

async function updateCustomSettings(settings: any): Promise<void> {
  if (!settings) {
    await delProp('CUSTOM_SETTINGS');
  } else {
    const clean = { ...settings };
    delete clean.targets; // 목표는 요일표 전용 — 고정 목표 저장 금지 (2026-12-06)
    await setProp('CUSTOM_SETTINGS', JSON.stringify(clean));
  }
}

async function getDataJson(): Promise<any> {
  const rawData = await getProp('BAEMIN_DATA');
  const customRaw = await getProp('CUSTOM_SETTINGS');
  const data = rawData ? JSON.parse(rawData) : null;
  const custom = customRaw ? JSON.parse(customRaw) : null;
  const k = kstParts();
  const hour = k.hour;
  const ld = logicalDate();
  const dayIdx = dayIdxMon0(ld);
  const isWeekend = dayIdx === 5 || dayIdx === 6;
  // 시간 종료시각: 아침 종료만 평일 13시/주말 14시로 요일에 따라 달라진다.
  // 저장된 custom.times는 저장 당일 값 하나만 담고 있어, 한 번 저장하면 요일이 바뀌어도 그 값이 그대로 적용되는 구조적 결함이 있었다
  // (2026-12-12 토요일: 12-10 목요일에 세트 2로 저장한 morning_end=13이 토요일에도 적용돼 세션카드가 9-13시로 표시됨).
  // 아침 종료는 항상 요일에서 계산하고, 오후/저녁 종료만 사용자가 바꾼 값이 있으면 그 값을 쓴다.
  const times = {
    morning_end: isWeekend ? 14 : 13,
    afternoon_end: custom && custom.times && typeof custom.times.afternoon_end === 'number' ? custom.times.afternoon_end : 17,
    evening_end: custom && custom.times && typeof custom.times.evening_end === 'number' ? custom.times.evening_end : 20,
  };
  let activeSlot: string;
  if (hour >= 6 && hour < times.morning_end) activeSlot = 'morning';
  else if (hour >= times.morning_end && hour < times.afternoon_end) activeSlot = 'afternoon';
  else if (hour >= times.afternoon_end && hour < times.evening_end) activeSlot = 'evening';
  else activeSlot = 'night';
  const setCount = custom && custom.setCount ? custom.setCount : 1;
  const defaultTargets = {
    morning: TARGETS.morning[dayIdx] * setCount,
    afternoon: TARGETS.afternoon[dayIdx] * setCount,
    evening: TARGETS.evening[dayIdx] * setCount,
    night: TARGETS.night[dayIdx] * setCount,
  };
  const targets = defaultTargets; // 목표는 항상 요일표×세트수 (저장된 고정 목표는 무시 — 2026-12-06 박동민 지시)
  const total = data ? (data.total || {}) : {};
  return {
    dayName: DAY_NAMES[dayIdx],
    dayIdx,
    activeSlot,
    updatedAt: data ? data.time : '-',
    total,
    targets,
    times,
    ridingCount: data ? (data.ridingCount || 0) : 0,
    riderList: data ? (data.riderList || []) : [],
    isCustom: !!custom,
    baseTargets: TARGETS,
    setCount,
  };
}

async function getDailyData(dateStr: string): Promise<any> {
  const emptySums = { complete: 0, reject: 0, cancel: 0, riderFault: 0, morning: 0, afternoon: 0, evening: 0, night: 0 };
  try {
    const rows = await readDaily();
    const riderList: any[] = [];
    const sums = { ...emptySums };
    for (const r of rows) {
      if (r.date !== dateStr) continue;
      const o = {
        name: r.name, status: r.status,
        complete: Number(r.complete) || 0, reject: Number(r.reject) || 0, cancel: Number(r.cancel) || 0,
        morning: Number(r.morning) || 0, afternoon: Number(r.afternoon) || 0,
        evening: Number(r.evening) || 0, night: Number(r.night) || 0,
        riderFault: Number(r.riderFault) || 0,
      };
      riderList.push(o);
      sums.complete += o.complete; sums.reject += o.reject; sums.cancel += o.cancel;
      sums.riderFault += o.riderFault;
      sums.morning += o.morning; sums.afternoon += o.afternoon;
      sums.evening += o.evening; sums.night += o.night;
    }
    return { date: dateStr, riderList, sums };
  } catch { return { date: dateStr, riderList: [], sums: emptySums }; }
}

async function getDailyDataRange(fromDate: string, toDate: string): Promise<any> {
  try {
    const rows = await readDaily();
    const map: Record<string, any> = {};
    const daySet: Record<string, boolean> = {};
    for (const r of rows) {
      const rd = r.date;
      if (rd >= fromDate && rd <= toDate) {
        daySet[rd] = true;
        const nm = String(r.name || '').trim();
        if (!nm) continue;
        if (!map[nm]) map[nm] = { name: nm, status: r.status, complete: 0, reject: 0, cancel: 0, riderFault: 0, morning: 0, afternoon: 0, evening: 0, night: 0 };
        const o = map[nm];
        o.complete += Number(r.complete) || 0; o.reject += Number(r.reject) || 0;
        o.cancel += Number(r.cancel) || 0; o.riderFault += Number(r.riderFault) || 0;
        o.morning += Number(r.morning) || 0; o.afternoon += Number(r.afternoon) || 0;
        o.evening += Number(r.evening) || 0; o.night += Number(r.night) || 0;
        if (r.status) o.status = r.status;
      }
    }
    const riderList = Object.keys(map).map((k) => map[k]);
    return { from: fromDate, to: toDate, dayCount: Object.keys(daySet).length, riderList };
  } catch { return { from: fromDate, to: toDate, dayCount: 0, riderList: [] }; }
}

async function getAttendanceData(fromDate: string, toDate: string): Promise<any> {
  try {
    const rows = await readDaily();
    const map: Record<string, Record<string, number>> = {};
    for (const r of rows) {
      const nm = String(r.name || '').trim();
      if (!nm) continue;
      if (!map[nm]) map[nm] = {};
      const rd = r.date;
      if (rd >= fromDate && rd <= toDate) {
        const cnt = Number(r.complete) || 0;
        if (cnt > 0) map[nm][rd] = cnt;
      }
    }
    const riders: any[] = [];
    for (const k of Object.keys(map)) {
      const ds = Object.keys(map[k]).map((d) => ({ d, n: map[k][d] }));
      ds.sort((a, b) => (a.d < b.d ? -1 : 1));
      riders.push({ name: k, days: ds, count: ds.length });
    }
    riders.sort((a, b) => a.name.localeCompare(b.name));
    return { from: fromDate, to: toDate, riders };
  } catch { return { from: fromDate, to: toDate, riders: [] }; }
}

async function getStatusLog(dateStr: string): Promise<any> {
  try {
    // 세션 기준: dateStr 06:00 ~ 다음날 03:00 (03:00~06:00 휴식구간은 어느 세션에도 속하지 않음)
    const dp = String(dateStr).split('-');
    const ed = new Date(Date.UTC(Number(dp[0]), Number(dp[1]) - 1, Number(dp[2])) + 86400000);
    const edStr = ed.toISOString().slice(0, 10);
    const winStart = dateStr + ' 06:00:00';
    const winEnd = edStr + ' 03:00:00';
    const vals = await getValues_('status_log', 'A1:E50000');
    const map: Record<string, any[]> = {};
    for (let i = 1; i < vals.length; i++) {
      const tsFull = tsStr_(vals[i][0]);
      if (tsFull < winStart || tsFull >= winEnd) continue;
      const nm = String(vals[i][2] || '').trim();
      if (!nm) continue;
      const ts = tsFull.substring(11, 19);
      if (!map[nm]) map[nm] = [];
      map[nm].push({ ts: tsFull, t: String(ts), from: String(vals[i][3] || ''), to: String(vals[i][4] || '') });
    }
    const riders: any[] = [];
    for (const k of Object.keys(map)) {
      const evs = map[k];
      evs.sort((a, b) => (a.ts < b.ts ? -1 : (a.ts > b.ts ? 1 : 0)));
      // 기준점(from='') 제외 - 실제 상태 전환만으로 계산
      const realEvs = evs.filter((e) => e.from !== '');
      let lastTo = '', lastTime = '';
      if (realEvs.length > 0) {
        lastTo = realEvs[realEvs.length - 1].to;
        lastTime = realEvs[realEvs.length - 1].t;
      }
      // 출근: 세션 내 첫 (종료/미상 -> 운행) 전환
      let clockIn = '';
      for (const e of realEvs) {
        if (e.to === 'DELIVERING' && e.from !== 'DELIVERING') { clockIn = e.t; break; }
      }
      // 퇴근: 마지막 (운행 -> 대기) 전환. 대기중(READY)이 곧 종료 상태.
      // 종료 기록이 생길 때마다 갱신, 세션 최종 종료시간이 최종 퇴근시간.
      let clockOut = '';
      if (lastTo !== 'DELIVERING') {
        for (let e2 = realEvs.length - 1; e2 >= 0; e2--) {
          if (realEvs[e2].from === 'DELIVERING' && realEvs[e2].to !== 'DELIVERING') { clockOut = realEvs[e2].t; break; }
        }
      }
      const trans = realEvs;
      riders.push({ name: k, events: trans, clockIn, clockOut, curStatus: lastTo, curTime: lastTime });
    }
    riders.sort((a, b) => a.name.localeCompare(b.name));
    return { date: dateStr, riders };
  } catch { return { date: dateStr, riders: [] }; }
}

// [FIX 2026-10-29 B안] 스냅샷 교체 순간(삭제→추가 사이)에는 오늘 행이 잠깐 비어 보인다.
// 오늘 행이 0인데 수집 데이터(KV)에는 오늘 라이더가 있으면 '교체 중'으로 판단해 1회 재읽기한다.
async function snapshotSwapSuspected(rows: Row[]): Promise<boolean> {
  const today = logicalDate();
  if (rows.some((r) => r.date === today)) return false;
  try {
    const raw = await getProp('BAEMIN_DATA');
    if (!raw) return false;
    const d = JSON.parse(raw);
    return Array.isArray(d.riderList) && d.riderList.length > 0;
  } catch { return false; }
}

async function getRiderHistory(name: string, fromDate: string, toDate: string): Promise<any> {
  const empty = { complete: 0, reject: 0, cancel: 0, riderFault: 0, morning: 0, afternoon: 0, evening: 0, night: 0 };
  try {
    let rows = await readDaily();
    if (fromDate <= logicalDate() && logicalDate() <= toDate && await snapshotSwapSuspected(rows)) {
      await new Promise((res) => setTimeout(res, 1500));
      rows = await readDaily();
    }
    const t = { ...empty };
    const days: Record<string, number> = {};
    const userIds: Record<string, boolean> = {};
    for (const r of rows) {
      const rd = r.date;
      if (rd >= fromDate && rd <= toDate && r.name === name) {
        const cp = Number(r.complete) || 0;
        t.complete += cp; t.reject += Number(r.reject) || 0; t.cancel += Number(r.cancel) || 0;
        t.riderFault += Number(r.riderFault) || 0;
        t.morning += Number(r.morning) || 0; t.afternoon += Number(r.afternoon) || 0;
        t.evening += Number(r.evening) || 0; t.night += Number(r.night) || 0;
        if (cp > 0) days[rd] = (days[rd] || 0) + cp;
        if (r.userId) userIds[String(r.userId)] = true;
      }
    }
    const dayArr = Object.keys(days).map((k) => ({ d: k, n: days[k] }));
    dayArr.sort((a, b) => (a.d < b.d ? -1 : 1));
    return { name, from: fromDate, to: toDate, dayCount: dayArr.length, duplicate: Object.keys(userIds).length > 1, total: t, days: dayArr };
  } catch { return { name, from: fromDate, to: toDate, dayCount: 0, duplicate: false, total: empty, days: [] }; }
}

async function getWeeklyStats(): Promise<any> {
  try {
    const wr = weekRangeKST();
    const startStr = wr.start, endStr = wr.end;
    const dver = (await getProp('DAILY_VERSION')) || '0';
    const ckey = 'weekly_' + startStr + '_' + dver;
    const cached = getCache(ckey);
    if (cached) return JSON.parse(cached);
    const rows = await readDaily();
    const dailySums: Record<string, { sess: number; reject: number; cancel: number; fault: number }> = {};
    for (const r of rows) {
      const rd = r.date;
      if (rd >= startStr && rd <= endStr) {
        if (!dailySums[rd]) dailySums[rd] = { sess: 0, reject: 0, cancel: 0, fault: 0 };
        dailySums[rd].sess += (Number(r.morning) || 0) + (Number(r.afternoon) || 0) + (Number(r.evening) || 0) + (Number(r.night) || 0);
        dailySums[rd].reject += Number(r.reject) || 0;
        dailySums[rd].cancel += Number(r.cancel) || 0;
        dailySums[rd].fault += Number(r.riderFault) || 0;
      }
    }
    // 주간 완료율 = 합산식 (일별 퍼센트 평균이 아님)
    let wSess = 0, wBad = 0, dayCount = 0;
    for (const ds of Object.keys(dailySums)) {
      const s = dailySums[ds];
      if (s.sess > 0) { wSess += s.sess; wBad += s.reject + s.cancel + s.fault; dayCount++; }
    }
    const avgRate = wSess > 0 ? ((wSess - wBad) / wSess * 100).toFixed(1) : null;
    let todayRate: string | null = null;
    const todayKey = logicalDate();
    if (dailySums[todayKey] && dailySums[todayKey].sess > 0) {
      const ts = dailySums[todayKey];
      todayRate = ((ts.sess - (ts.reject + ts.cancel + ts.fault)) / ts.sess * 100).toFixed(1);
    }
    const out = { weekStart: startStr, weekEnd: endStr, avgRate, dayCount, todayRate };
    try { setCache(ckey, JSON.stringify(out), 300); } catch { /* ignore */ }
    return out;
  } catch { return { weekStart: '', weekEnd: '', avgRate: '0.0', dayCount: 0 }; }
}

async function getDateDetail(dateStr: string): Promise<any> {
  const out: any = { date: dateStr || '', riders: 0, sessions: { morning: 0, afternoon: 0, evening: 0, night: 0 }, complete: 0, reject: 0, cancel: 0, riderFault: 0, rate: '-' };
  try {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return out;
    let rows = await readDaily();
    if (dateStr === logicalDate() && await snapshotSwapSuspected(rows)) {
      await new Promise((res) => setTimeout(res, 1500));
      rows = await readDaily();
    }
    let sm = 0, sa = 0, se = 0, sn = 0, tc = 0, tr = 0, tca = 0, tf = 0, n = 0;
    for (const r of rows) {
      if (r.date !== dateStr) continue;
      n++;
      tc += Number(r.complete) || 0; tr += Number(r.reject) || 0;
      tca += Number(r.cancel) || 0; tf += Number(r.riderFault) || 0;
      sm += Number(r.morning) || 0; sa += Number(r.afternoon) || 0;
      se += Number(r.evening) || 0; sn += Number(r.night) || 0;
    }
    out.riders = n;
    out.sessions = { morning: sm, afternoon: sa, evening: se, night: sn };
    out.complete = tc; out.reject = tr; out.cancel = tca; out.riderFault = tf;
    // 완료율 분모는 시간대합(sess). complete 컬럼이 아님 (2026-10-10 박동민 확정)
    const sess = sm + sa + se + sn;
    if (sess > 0) out.rate = ((sess - (tr + tca + tf)) / sess * 100).toFixed(1);
  } catch { /* ignore */ }
  return out;
}

async function getAvailableDates(): Promise<string[]> {
  try {
    const dver = (await getProp('DAILY_VERSION')) || '0';
    const ckey = 'availDates_' + dver;
    const cached = getCache(ckey);
    if (cached) return JSON.parse(cached);
    const vals = await getValues_('daily', 'A2:A50000');
    const set: Record<string, boolean> = {};
    for (const v of vals) {
      const rd = dateStr_(v[0]);
      if (/^\d{4}-\d{2}-\d{2}$/.test(rd)) set[rd] = true;
    }
    const arr = Object.keys(set).sort().reverse();
    try { setCache(ckey, JSON.stringify(arr), 300); } catch { /* ignore */ }
    return arr;
  } catch { return []; }
}


async function getMissionDates(): Promise<Record<string, number>> {
  try {
    // missions 시트의 missionDate(4열) 기준으로 공지된 미션 개수 집계
    const vals = await getValues_('missions', 'D2:D50000');
    const counts: Record<string, number> = {};
    for (const v of vals) {
      const rd = dateStr_(v[0]);
      if (/^\d{4}-\d{2}-\d{2}$/.test(rd)) {
        counts[rd] = (counts[rd] || 0) + 1;
      }
    }
    return counts;
  } catch { return {}; }
}

async function getMissionHistoryDates(): Promise<Record<string, number>> {
  // 운영 KV를 기본으로 읽고 테스트 KV를 겹친다 (히스토리는 공용 실데이터, 2026-10-21)
  const counts: Record<string, number> = {};
  for (const table of ['baemin_kv', 'baemin_kv_test']) {
    const { data } = await supabase.from(table).select('key, value').like('key', 'mission_history_%');
    for (const row of (data || [])) {
      const date = String((row as any).key).replace('mission_history_', '');
      try {
        const arr = JSON.parse(String((row as any).value));
        if (Array.isArray(arr)) counts[date] = arr.length;
      } catch { /* 손상 행 무시 */ }
    }
  }
  return counts;
}

async function getWeeklyRiderRates(p?: any): Promise<any> {
  try {
    const wr = (p && typeof p.weekStart === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.weekStart))
      ? weekRangeFor(p.weekStart) : weekRangeKST();
    const startStr = wr.start, endStr = wr.end;
    const dver = (await getProp('DAILY_VERSION')) || '0';
    const ckey = 'riderRates_' + startStr + '_' + dver;
    const cached = getCache(ckey);
    if (cached) return JSON.parse(cached);
    const rows = await readDaily();
    const map: Record<string, { sess: number; complete: number; reject: number; cancel: number; fault: number }> = {};
    for (const r of rows) {
      const rd = r.date;
      if (rd < startStr || rd > endStr) continue;
      const nm = String(r.name || '').trim();
      if (!nm) continue;
      if (!map[nm]) map[nm] = { sess: 0, complete: 0, reject: 0, cancel: 0, fault: 0 };
      map[nm].sess += (Number(r.morning) || 0) + (Number(r.afternoon) || 0) + (Number(r.evening) || 0) + (Number(r.night) || 0);
      map[nm].complete += Number(r.complete) || 0;
      map[nm].reject += Number(r.reject) || 0;
      map[nm].cancel += Number(r.cancel) || 0;
      map[nm].fault += Number(r.riderFault) || 0;
    }
    const arr: any[] = [];
    for (const k of Object.keys(map)) {
      const s = map[k];
      // 완료율 분모는 시간대합(sess). complete 컬럼이 아님 (2026-10-10 박동민 확정)
      if (s.sess > 0) {
        const _r = (s.sess - s.reject - s.cancel - s.fault) / s.sess * 100;
        if (_r > 0) arr.push({ name: k, complete: s.complete, sess: s.sess, reject: s.reject, cancel: s.cancel, fault: s.fault, rate: _r });
      }
    }
    arr.sort((a, b) => a.rate - b.rate);
    const out = arr.map((x, j) => ({
      rank: j + 1, name: x.name, complete: x.complete, ack: x.sess,
      reject: x.reject, cancel: x.cancel, fault: x.fault, rate: x.rate.toFixed(1),
    }));
    const res = { weekStart: startStr, weekEnd: endStr, riders: out };
    try { setCache(ckey, JSON.stringify(res), 300); } catch { /* ignore */ }
    return res;
  } catch { return { weekStart: '', weekEnd: '', riders: [] }; }
}

/* ---------------- 미션 API 함수 ---------------- */

/* ---------------- (B) 공통 헬퍼 ---------------- */
const MISSION_KST_MS = 9 * 3600 * 1000;
const MISSION_FINAL_GRACE_MS = 10 * 60 * 1000;   // 종료 후 이 시간까지 도착한 final 만 인정
const MISSION_FINAL_WINDOW_MS = 10 * 60 * 1000;
const SHEETS_VALUES_SEG = 'values';

// Sheets values API 경로 조립 (gfetch 는 SHEET_ID 까지 붙여주므로 이후 경로만 만든다)
function valuesUrl_(sheet: string, range: string, suffix = ''): string {
  return '/' + SHEETS_VALUES_SEG + '/' + encodeURIComponent(sheet) + '!' + range + suffix;
}

function ymdKst_(ms: number): string { return new Date(ms + MISSION_KST_MS).toISOString().slice(0, 10); }
function hmKst_(ms: number): string { return new Date(ms + MISSION_KST_MS).toISOString().slice(11, 16); }
function hmsKst_(ms: number): string { return new Date(ms + MISSION_KST_MS).toISOString().slice(11, 19); }
function logicalDayKst_(ms: number): string { return ymdKst_(ms - 3 * 3600 * 1000); }
function truthy_(v: unknown): boolean { return v === true || v === 'true' || v === 'TRUE' || v === 1 || v === '1'; }
function cellHm_(v: unknown): string { return typeof v === 'number' ? serialToKSTTime(v) : String(v || '').substring(0, 5); }

// 문자열/epoch → epoch ms. 오프셋 없는 문자열은 KST 로 해석 (Edge 런타임은 UTC 이므로 new Date(naive) 금지).
// 'Z' 는 기본적으로 진짜 UTC. 수집기가 KST 벽시계에 'Z' 를 잘못 붙이는 것이 payload 로 확인된 경우에만 zIsKst=true.
// 시트 시리얼(숫자) 등 해석 불가 입력은 추측하지 않고 NaN.
function toKstMs_(v: unknown, zIsKst = false): number {
  if (v === null || v === undefined || v === '') return NaN;
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') {
    if (v >= 1e11) return v;
    if (v >= 1e9) return v * 1000;
    return NaN;
  }
  const s = String(v).trim();
  if (!s) return NaN;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (!m) { const t = Date.parse(s); return isNaN(t) ? NaN : t; }
  const base = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  const tz = m[7];
  let off: number;
  if (!tz) off = MISSION_KST_MS;
  else if (/^z$/i.test(tz)) off = zIsKst ? MISSION_KST_MS : 0;
  else {
    const sign = tz.charAt(0) === '-' ? -1 : 1;
    const dg = tz.replace(/[^0-9]/g, '');
    off = sign * ((+dg.substring(0, 2)) * 60 + (+dg.substring(2, 4))) * 60000;
  }
  return base - off;
}

// --- 인증: 수집기 전용 쓰기 ---
function timingSafeEq_(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  const n = Math.max(ea.length, eb.length);
  for (let i = 0; i < n; i++) diff |= (ea[i] || 0) ^ (eb[i] || 0);
  return diff === 0;
}
function requireCollector_(p: any): void {
  if (!BAEMIN_COLLECTOR_KEY) throw new Error('COLLECTOR_KEY_NOT_CONFIGURED');
  if (!timingSafeEq_(String(p?._collectorKey || ''), BAEMIN_COLLECTOR_KEY)) throw new Error('FORBIDDEN'); // 라우터가 403 으로 변환
}
function invalidateMissionCache_(): void {
  for (const k of Array.from(cache.keys())) if (k.startsWith('missionStatus_')) cache.delete(k);
}
function validMissionId_(v: unknown): string {
  const id = String(v ?? '').trim();
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) throw new Error('INVALID_MISSION_ID');
  return id;
}

// 한 번의 getSheetIdMap 으로 여러 시트 보장 (ensureSheet_ 는 시트마다 1회 호출)
async function ensureSheets_(names: string[]): Promise<void> {
  const ids = await getSheetIdMap();
  const missing = names.filter((n) => ids[n] == null);
  if (!missing.length) return;
  await gfetch(':batchUpdate', {
    method: 'POST',
    body: JSON.stringify({ requests: missing.map((n) => ({ addSheet: { properties: { title: n } } })) }),
  });
  for (const n of missing) {
    await gfetch(valuesUrl_(n, 'A1:Z1', '?valueInputOption=RAW'), {
      method: 'PUT', body: JSON.stringify({ values: [headerFor_(n)] }),
    });
  }
}
async function batchUpdateValues_(data: Array<{ range: string; values: any[][] }>): Promise<void> {
  if (!data.length) return;
  await gfetch('/' + SHEETS_VALUES_SEG + ':batchUpdate', {
    method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data }),
  });
}

// 헤더 이름 → 열 인덱스. 누락된 필수 열은 뒤에 추가한다 (기존 열 순서는 절대 바꾸지 않음).
async function ensureHeaderCols_(sheet: string, required: string[], rows: any[][]): Promise<{ idx: Record<string, number>; width: number }> {
  const header: string[] = rows.length ? rows[0].map((v: any) => String(v).trim()) : [];
  let changed = false;
  for (const c of required) if (!header.includes(c)) { header.push(c); changed = true; }
  if (changed) {
    await gfetch(valuesUrl_(sheet, 'A1:' + colLetter(header.length - 1) + '1', '?valueInputOption=RAW'), {
      method: 'PUT', body: JSON.stringify({ values: [header] }),
    });
  }
  const idx: Record<string, number> = {};
  header.forEach((h, i) => { if (h && idx[h] === undefined) idx[h] = i; });
  return { idx, width: header.length };
}



/* ---------------- 액션 구현 ---------------- */


async function getMissionStatus(dateStr?: string, isAdmin?: boolean, historyDate?: string): Promise<any> {
  try {
    // History 날짜 조회: KV에 저장된 history 데이터 반환 (2026-10-14 추가)
    if (historyDate && /^\d{4}-\d{2}-\d{2}$/.test(historyDate)) {
      const raw = (await getProp(`mission_history_${historyDate}`)) || (await getPropProd(`mission_history_${historyDate}`));
      if (raw) {
        const missions = JSON.parse(raw);
        return { ok: true, date: historyDate, missions: missions, isHistory: true };
      }
      return { ok: false, error: 'NO_HISTORY_DATA', date: historyDate };
    }
    const k = kstParts();
    const realToday = k.date;
    const qDate = dateStr || realToday;
    const sheets = await batchGetValues_([{name:'mission_list',range:'A1:L'},{name:'mission_riders',range:'A1:J'}]);
    const mrows = sheets['mission_list'] || [];
    const mrdata: any[][] = sheets['mission_riders'] || [];
    const riderByMid: Record<string, any[]> = {};
    for (let j = 1; j < mrdata.length; j++) {
      const rmid = String(mrdata[j][0] || '').trim();
      if (!rmid) continue;
      if (!riderByMid[rmid]) riderByMid[rmid] = [];
      riderByMid[rmid].push({
        riderId: mrdata[j][1], riderName: mrdata[j][2], name: mrdata[j][2],
        riderPhone: mrdata[j][3], progress: mrdata[j][4], goal: mrdata[j][5],
        statusCode: mrdata[j][6], statusText: mrdata[j][7],
        isCompleted: mrdata[j][9]
      });
    }
    const missions: any[] = [];
    for (let i = 1; i < mrows.length; i++) {
      const mid = String(mrows[i][0] || '').trim();
      if (!mid) continue;
      // 날짜 필터 제거: 시트에 있는 미션은 현재 미션이므로 전체 반환
      const riders = riderByMid[mid] || [];
      let inprog = 0, done = 0;
      for (const r of riders) {
        const sc = String(r.statusCode || '').toUpperCase();
        if (sc === 'ACHIEVED' || r.isCompleted) done++;
        else if (sc === 'IN_PROGRESS') inprog++;
      }
      const bizSt = String(mrows[i][2] || '');
      missions.push({
        missionId: mid,
        title: String(mrows[i][1] || ''),
        bizStatus: bizSt,
        status: bizSt,
        startAt: String(mrows[i][3] || ''),
        endAt: String(mrows[i][4] || ''),
        updatedAt: String(mrows[i][5] || ''),
        target: Number(mrows[i][6] || 0),
        reward: String(mrows[i][7] || ''),
        participatingCount: Number(mrows[i][8] || 0),
        totalCount: Number(mrows[i][9] || riders.length),
        promotionType: String(mrows[i][10] || ''),
        channel: String(mrows[i][11] || ''),
        riders: riders,
        inProgressCount: inprog,
        achievedCount: done
      });
    }
    return { ok: true, date: qDate, missions: missions };
  } catch (e) {
    return { ok: false, error: String(e && (e as Error).message || e) };
  }
}


/* ---------------- 수집기 진입점 (doPost 수집기 경로) ---------------- */
async function collectorIngest(body: any): Promise<string> {
  // [P2-17 입력 검증] 빈 payload나 필수 필드 누락 시 BAEMIN_DATA를 덮어쓰지 않고 거부
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    console.error('COLLECTOR_INGEST_REJECT: body is not an object');
    throw new Error('INVALID_COLLECTOR_PAYLOAD');
  }
  // [FIX 2026-10-12] action과 _collectorKey를 제외한 실제 데이터만 저장
  const { action, _collectorKey, ...data } = body;
  if (!Array.isArray(data.riderList)) {
    console.error('COLLECTOR_INGEST_REJECT: riderList missing or not an array');
    throw new Error('INVALID_COLLECTOR_PAYLOAD');
  }
  await setProp('BAEMIN_DATA', JSON.stringify(data));
  await setProp('LAST_SIGNAL', String(Date.now()));
  // [FIX 2026-10-29 B안] 테스트 함수는 운영과 같은 시트를 공유하므로 스냅샷 기록을 하지 않는다 (daily writer는 운영 함수 하나로 단일화)
  // try { await saveDailySnapshot(data); } catch { /* ignore */ }
  // 전재현 출근/퇴근 알림 (2026-10-14 박동민 요청)
  // [2026-10-14 중복 방지] 테스트 환경에서는 발송하지 않음 (운영에서만 발송)
  // 수집기가 운영/테스트 양쪽에 푸시하므로 양쪽 다 발송하면 중복됨
  // 세션카드 마일스톤 알림 체크 (비동기, 실패 무시)
  try { await checkSessionAlerts(); } catch { /* ignore */ }
  return 'OK';
}

/* ---------------- 디스패치 + 서빙 ---------------- */
const ACTIONS: Record<string, (p: any) => Promise<any>> = {
  getFrontendData: async (p) => { const s = await verifySession(String(p.token||'')); if(!s) throw new Error('UNAUTHORIZED'); return getDataJson(); },
  getDailyData: async (p) => { const s = await verifySession(String(p.token||'')); if(!s) throw new Error('UNAUTHORIZED'); return getDailyData(p.dateStr); },
  getDailyDataRange: async (p) => { const s = await verifySession(String(p.token||'')); if(!s) throw new Error('UNAUTHORIZED'); return getDailyDataRange(p.fromDate, p.toDate); },
  getAttendanceData: async (p) => { const s = await verifySession(String(p.token||'')); if(!s) throw new Error('UNAUTHORIZED'); return getAttendanceData(p.fromDate, p.toDate); },
  getStatusLog: async (p) => { const s = await verifySession(String(p.token||'')); if(!s) throw new Error('UNAUTHORIZED'); return getStatusLog(p.dateStr); },
  getRiderHistory: async (p) => { const s = await verifySession(String(p.token||'')); if(!s) throw new Error('UNAUTHORIZED'); const qname = String(p.name||''); return getRiderHistory(qname, p.fromDate, p.toDate); }, // [FIX 2026-10-29 박동민 승인 A안] 이름 대조 검사 제거 — 등록 이름(카카오 닉네임)과 라이더 실명이 달라 일반회원이 본인 기록도 못 보던 문제. GAS판과 동일하게 로그인 세션만으로 허용
  getWeeklyStats: async (p) => { const s = await verifySession(String(p.token||'')); if(!s) throw new Error('UNAUTHORIZED'); return getWeeklyStats(); },
  getDateDetail: async (p) => { const s = await verifySession(String(p.token||'')); if(!s) throw new Error('UNAUTHORIZED'); return getDateDetail(p.dateStr); },
  getAvailableDates: async (p) => { const s = await verifySession(String(p.token||'')); if(!s) throw new Error('UNAUTHORIZED'); return getAvailableDates(); },
  getMissionDates: async (p) => { const s = await verifySession(String(p.token||'')); if(!s) throw new Error('UNAUTHORIZED'); return getMissionDates(); },
  getMissionHistoryDates: async (p) => { const s = await verifySession(String(p.token||'')); if(!s) throw new Error('UNAUTHORIZED'); return getMissionHistoryDates(); },
  getWeeklyRiderRates: async (p) => { const s = await verifySession(String(p.token||'')); if(!s) throw new Error('UNAUTHORIZED'); return getWeeklyRiderRates(p); },
  getMissionStatus: async (p) => { const s = await verifySession(String(p.token||'')); if(!s) throw new Error('UNAUTHORIZED'); return getMissionStatus(p.dateStr, s.isAdmin, p.historyDate); },
  updateCustomSettings: async (p) => {
    const sess = await verifySession(String(p.token || ''));
    if (!sess) throw new Error('UNAUTHORIZED');
    if (!sess.isAdmin) throw new Error('FORBIDDEN');
    await updateCustomSettings(p.settings);
    return {ok: true};
  },
  reportMissions: async (p) => {
    // 수집기가 미션 목록 보고 → 신규 미션만 알림 (인증 불필요, 내부용)
    const missions = Array.isArray(p.missions) ? p.missions : [];
    const fresh = await checkNewMissions(missions, !!p.seed);
    return {ok: true, new: fresh};
  },
  collectorIngest: async (p) => { return collectorIngest(p); },

  // [TEST ONLY] 테스트용 관리자 직접 로그인 (운영 절대 금지)
  testAdminLogin: async (p) => {
    // [2026-10-12 박동민 지시] 운영에서도 유지 (코드 수정 시 필요)
    // [2026-10-12 보안 강화] 테스트 키를 환경변수로 관리 (하드코딩 제거)
    const testKey = String(p.testKey || '');
    const expectedKey = Deno.env.get('TEST_ADMIN_KEY') || '';
    if (!expectedKey || testKey !== expectedKey) throw new Error('INVALID_TEST_KEY');
    const user = await getUser('kakao_5131859981');
    if (!user) throw new Error('ADMIN_NOT_FOUND');
    const token = await createSession(user.id, true);
    return { ok: true, result: { token, userId: user.id, name: user.name || '박동민', isAdmin: true, isSuperAdmin: true } };
  },
  kakao_login: async (p) => {
    const code = String(p.code || '').trim();
    if (!code) throw new Error('INVALID_INPUT');
    const deviceId = String(p.deviceId || '').trim();
    if (!deviceId) throw new Error('DEVICE_REQUIRED');
    // 1. 카카오 토큰 교환
    let tokenJson: any = null;
    try {
      const tokenRes = await fetchWithTimeout_('https://kauth.kakao.com/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: KAKAO_REST_API_KEY,
          redirect_uri: KAKAO_REDIRECT_URI,
          code: code,
        }).toString(),
      });
      tokenJson = await tokenRes.json().catch(() => null);
      if (!tokenRes.ok || !tokenJson || !tokenJson.access_token) throw new Error('KAKAO_TOKEN_FAIL');
    } catch (e) {
      if (e instanceof Error && e.message === 'KAKAO_TOKEN_FAIL') throw e;
      throw new Error('KAKAO_TOKEN_FAIL');
    }
    const accessToken = String(tokenJson.access_token);
    // 2. 카카오 사용자 정보 조회
    let meJson: any = null;
    try {
      const meRes = await fetchWithTimeout_('https://kapi.kakao.com/v2/user/me', {
        headers: { Authorization: 'Bearer ' + accessToken },
      });
      meJson = await meRes.json().catch(() => null);
      if (!meRes.ok || !meJson || !meJson.id) throw new Error('KAKAO_USER_FAIL');
    } catch (e) {
      if (e instanceof Error && e.message === 'KAKAO_USER_FAIL') throw e;
      throw new Error('KAKAO_USER_FAIL');
    }
    const kakaoId = 'kakao_' + String(meJson.id);
    let kakaoName = kakaoId;
    try {
      const props = meJson.properties || {};
      const kaccount = meJson.kakao_account || {};
      const profile = kaccount.profile || {};
      kakaoName = String(props.nickname || profile.nickname || kakaoId).slice(0, 50);
    } catch { /* ignore */ }
    // 3. 기존 사용자 매칭 또는 신규 생성 (신규는 승인 대기)
    let user = await getUser(kakaoId);
    // [FIX 2026-10-12] 기존 가입자 중 이름이 kakaoId(번호)로 저장된 경우, 닉네임으로 보정
    if (user && user.name === kakaoId && kakaoName !== kakaoId) {
      try {
        await supabase.from('baemin_users_test').update({ name: kakaoName }).eq('id', kakaoId);
        user.name = kakaoName;
      } catch { /* ignore */ }
    }
    if (!user) {
      // H4 fix: device 체크를 INSERT 이전으로 이동 (유령 계정 방지)
      const did = deviceId;
      if (did) {
        const existingUser = await getProp('devuser_' + did);
        if (existingUser && existingUser !== kakaoId) {
          throw new Error('DEVICE_ALREADY_USED');
        }
      }
      const { error } = await supabase
        .from('baemin_users_test')
        .insert({ id: kakaoId, password_hash: 'kakao_oauth', name: kakaoName, status: 'pending', is_admin: false });
      if (error) throw new Error('REGISTER_FAIL');
      // Telegram 승인 알림 (실패해도 가입 흐름은 계속 — 실패 로그는 notifyTelegram 내부에서 남김)
      const displayName = (kakaoName && kakaoName !== kakaoId) ? escapeHtml_(kakaoName) : '(닉네임 미제공)';
      await notifyTelegram(`🔔 <b>새 승인 요청</b>\n이름: ${displayName}\nID: ${escapeHtml_(kakaoId)}`);
      if (did) {
        try {
          await setProp('device_' + kakaoId, did);
          await setProp('devuser_' + did, kakaoId);
        } catch { /* ignore */ }
      }
      throw new Error('PENDING_APPROVAL');
    }
    if (user.status === 'pending' && user.id !== SUPER_ADMIN_ID) throw new Error('PENDING_APPROVAL');
    if (user.status === 'rejected' && user.id !== SUPER_ADMIN_ID) throw new Error('REJECTED');
    if (user.status === 'blocked' && user.id !== SUPER_ADMIN_ID) throw new Error('BLOCKED');
    // 기기 바인딩 (login과 동일)
    const boundDevice = await getProp('device_' + user.id);
    if (boundDevice) {
      if (boundDevice !== deviceId) {
        try { await delProp('devuser_' + boundDevice); } catch { /* ignore */ }
        await setProp('device_' + user.id, deviceId);
        await setProp('devuser_' + deviceId, user.id);
      }
    } else {
      await setProp('device_' + user.id, deviceId);
      await setProp('devuser_' + deviceId, user.id);
    }
    const token = await createSession(user.id, user.is_admin);
    const isSuperAdminCheck = user.id === SUPER_ADMIN_ID;
    return { token, userId: user.id, name: user.name, isAdmin: user.is_admin, isSuperAdmin: isSuperAdminCheck };
  },
  approveUser: async (p) => {
    const sess = await verifySession(String(p.token || ''));
    if (!sess) throw new Error('UNAUTHORIZED');
    if (!sess.isAdmin) throw new Error('FORBIDDEN');
    const id = String(p.id || '').trim();
    if (!id) throw new Error('INVALID_INPUT');
    assertNotSuperAdminTarget(sess, id);
    const { error } = await supabase
      .from('baemin_users_test')
      .update({ status: 'approved' })
      .eq('id', id);
    if (error) throw new Error('UPDATE_FAIL');
    return 'OK';
  },
  rejectUser: async (p) => {
    const sess = await verifySession(String(p.token || ''));
    if (!sess) throw new Error('UNAUTHORIZED');
    if (!sess.isAdmin) throw new Error('FORBIDDEN');
    const id = String(p.id || '').trim();
    if (!id) throw new Error('INVALID_INPUT');
    assertNotSuperAdminTarget(sess, id);
    const { error } = await supabase
      .from('baemin_users_test')
      .update({ status: 'rejected' })
      .eq('id', id);
    if (error) throw new Error('UPDATE_FAIL');
    return 'OK';
  },
  blockUser: async (p) => {
    const sess = await verifySession(String(p.token || ''));
    if (!sess) throw new Error('UNAUTHORIZED');
    if (!sess.isAdmin) throw new Error('FORBIDDEN');
    const id = String(p.id || '').trim();
    if (!id) throw new Error('INVALID_INPUT');
    assertNotSuperAdminTarget(sess, id);
    const { error } = await supabase
      .from('baemin_users_test')
      .update({ status: 'blocked' })
      .eq('id', id);
    if (error) throw new Error('UPDATE_FAIL');
    // 차단 즉시 효력: 해당 사용자의 세션 전부 삭제 (2026-10-11 추가)
    try {
      const { data: rows } = await supabase.from('baemin_kv_test').select('key, value').like('key', 'session_%');
      if (rows) {
        for (const r of rows as Array<{ key: string; value: string }>) {
          try {
            const s = JSON.parse(r.value);
            if (s && String(s.userId) === id) await delProp(r.key);
          } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    return 'OK';
  },
  unblockUser: async (p) => {
    const sess = await verifySession(String(p.token || ''));
    if (!sess) throw new Error('UNAUTHORIZED');
    if (!sess.isAdmin) throw new Error('FORBIDDEN');
    const id = String(p.id || '').trim();
    if (!id) throw new Error('INVALID_INPUT');
    assertNotSuperAdminTarget(sess, id);
    const { error } = await supabase
      .from('baemin_users_test')
      .update({ status: 'approved' })
      .eq('id', id);
    if (error) throw new Error('UPDATE_FAIL');
    return 'OK';
  },
  deleteUser: async (p) => {
    const sess = await verifySession(String(p.token || ''));
    if (!sess) throw new Error('UNAUTHORIZED');
    if (!sess.isAdmin) throw new Error('FORBIDDEN');
    const id = String(p.id || '').trim();
    if (!id) throw new Error('INVALID_INPUT');
    assertNotSuperAdminTarget(sess, id);
    // 지문/패스키 등록 삭제
    try { await supabase.from('user_credentials_test').delete().eq('user_id', id); } catch { /* ignore */ }
    // 기기 바인딩 삭제
    try {
      const dev = await getProp('device_' + id);
      await delProp('device_' + id);
      if (dev) await delProp('devuser_' + dev);
    } catch { /* ignore */ }
    // 해당 사용자의 세션 전부 삭제 (로그아웃)
    try {
      const { data: rows } = await supabase.from('baemin_kv_test').select('key, value').like('key', 'session_%');
      if (rows) {
        for (const r of rows as Array<{ key: string; value: string }>) {
          try {
            const s = JSON.parse(r.value);
            if (s && String(s.userId) === id) await delProp(r.key);
          } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    // 사용자 레코드 삭제
    const { error } = await supabase
      .from('baemin_users_test')
      .delete()
      .eq('id', id);
    if (error) throw new Error('DELETE_FAIL');
    return 'OK';
  },
  listAllUsers: async (p) => {
    const sess = await verifySession(String(p.token || ''));
    if (!sess) throw new Error('UNAUTHORIZED');
    if (!sess.isAdmin) throw new Error('FORBIDDEN');
    const statusFilter = String(p.status || '').trim();
    const search = String(p.search || '').trim().toLowerCase();
    let query = supabase
      .from('baemin_users_test')
      .select('id, name, status, is_admin, created_at')
      .order('created_at', { ascending: true });
    if (statusFilter && ['pending','approved','blocked','rejected'].includes(statusFilter)) {
      query = query.eq('status', statusFilter);
    }
    const { data, error } = await query;
    if (error) throw new Error('QUERY_FAIL');
    let list = data || [];
    // 검색 필터 (이름 또는 아이디)
    if (search) {
      list = list.filter((u: any) =>
        String(u.name || '').toLowerCase().includes(search) ||
        String(u.id || '').toLowerCase().includes(search)
      );
    }
    // 기기 바인딩 여부 추가
    for (const u of list) {
      try {
        const dev = await getProp('device_' + u.id);
        (u as any).has_device = !!dev;
      } catch { (u as any).has_device = false; }
    }
    return list;
  },
  getPendingCount: async (p) => {
    const sess = await verifySession(String(p.token || ''));
    if (!sess) throw new Error('UNAUTHORIZED');
    if (!sess.isAdmin) throw new Error('FORBIDDEN');
    const { count, error } = await supabase
      .from('baemin_users_test')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'pending');
    if (error) throw new Error('QUERY_FAIL');
    return { pending: count || 0 };
  },
  bulkUserAction: async (p) => {
    const sess = await verifySession(String(p.token || ''));
    if (!sess) throw new Error('UNAUTHORIZED');
    if (!sess.isAdmin) throw new Error('FORBIDDEN');
    const ids = Array.isArray(p.ids) ? p.ids.map((x: any) => String(x).trim()).filter(Boolean) : [];
    const action = String(p.op || p.action || '').trim();
    if (!ids.length) throw new Error('INVALID_INPUT');
    if (!['approve','reject','block','unblock','delete'].includes(action)) throw new Error('INVALID_ACTION');
    // 일괄 삭제 (2026-10-11 추가): 총관리자 보호, deleteUser와 동일한 정리 수행
    if (action === 'delete') {
      const targetIds = ids.filter((id: string) => {
        if (id === SUPER_ADMIN_ID && !sess.isSuperAdmin) return false;
        return true;
      });
      if (!targetIds.length) throw new Error('INVALID_INPUT');
      let deleted = 0;
      for (const uid of targetIds) {
        try { await supabase.from('user_credentials_test').delete().eq('user_id', uid); } catch { /* ignore */ }
        try {
          const dev = await getProp('device_' + uid);
          await delProp('device_' + uid);
          if (dev) await delProp('devuser_' + dev);
        } catch { /* ignore */ }
        try {
          const { data: rows } = await supabase.from('baemin_kv_test').select('key, value').like('key', 'session_%');
          if (rows) {
            for (const r of rows as Array<{ key: string; value: string }>) {
              try {
                const s = JSON.parse(r.value);
                if (s && String(s.userId) === uid) await delProp(r.key);
              } catch { /* ignore */ }
            }
          }
        } catch { /* ignore */ }
        try {
          const { error: delErr } = await supabase.from('baemin_users_test').delete().eq('id', uid);
          if (!delErr) deleted++;
        } catch { /* ignore */ }
      }
      return { ok: true, count: deleted };
    }
    const statusMap: Record<string, string> = {
      approve: 'approved', reject: 'rejected', block: 'blocked', unblock: 'approved'
    };
    const newStatus = statusMap[action];
    // 총관리자는 block·reject 불가
    const filteredIds = (action === 'block' || action === 'reject')
      ? ids.filter((id: string) => !(id === SUPER_ADMIN_ID && !sess.isSuperAdmin))
      : ids;
    if (!filteredIds.length) throw new Error('INVALID_INPUT');
    const { error } = await supabase
      .from('baemin_users_test')
      .update({ status: newStatus })
      .in('id', filteredIds);
    if (error) throw new Error('UPDATE_FAIL');
    return { ok: true, count: filteredIds.length };
  },
  setAdmin: async (p) => {
    const sess = await verifySession(String(p.token || ''));
    if (!sess) throw new Error('UNAUTHORIZED');
    if (!sess.isAdmin) throw new Error('FORBIDDEN');
    const id = String(p.id || '').trim();
    const makeAdmin = !!p.makeAdmin;
    if (!id) throw new Error('INVALID_INPUT');
    // 관리자 임명/해임은 총관리자만 가능
    if (!sess.isSuperAdmin) throw new Error('FORBIDDEN_SUPER_ADMIN_ONLY');
    // 총관리자는 해임 불가 (총관리자 본인 제외)
    if (!makeAdmin) assertNotSuperAdminTarget(sess, id);
    // 본인 강등 방지
    if (sess.userId === id && !makeAdmin) throw new Error('CANNOT_DEMOTE_SELF');
    const { error } = await supabase
      .from('baemin_users_test')
      .update({ is_admin: makeAdmin })
      .eq('id', id);
    if (error) throw new Error('UPDATE_FAIL');
    // 강등 시 즉시 효력: 해당 사용자의 세션 전부 삭제 (2026-10-12 추가)
    if (!makeAdmin) {
      try {
        const { data: rows } = await supabase.from('baemin_kv_test').select('key, value').like('key', 'session_%');
        if (rows) {
          for (const r of rows as Array<{ key: string; value: string }>) {
            try {
              const s = JSON.parse(r.value);
              if (s && String(s.userId) === id) await delProp(r.key);
            } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
    }
    return 'OK';
  },
  resetDevice: async (p) => {
    const sess = await verifySession(String(p.token || ''));
    if (!sess) throw new Error('UNAUTHORIZED');
    if (!sess.isAdmin) throw new Error('FORBIDDEN');
    const id = String(p.id || '').trim();
    if (!id) throw new Error('INVALID_INPUT');
    assertNotSuperAdminTarget(sess, id);
    try {
      const dev = await getProp('device_' + id);
      await delProp('device_' + id);
      if (dev) await delProp('devuser_' + dev);
    } catch { /* ignore */ }
    return 'OK';
  },
  health: async () => {
    const checks: Record<string, string> = {};
    // 1. Google Sheets OAuth 토큰 테스트
    try {
      await getAccessToken();
      checks.sheets_auth = 'OK';
    } catch (e) {
      checks.sheets_auth = 'FAIL: ' + String((e as Error)?.message || e).slice(0, 100);
    }
    // 2. KV 테이블 테스트
    try {
      await setProp('_health_check', String(Date.now()));
      const v = await getProp('_health_check');
      await delProp('_health_check');
      checks.kv_table = v ? 'OK' : 'FAIL: readback null';
    } catch (e) {
      checks.kv_table = 'FAIL: ' + String((e as Error)?.message || e).slice(0, 100);
    }
    // 3. 시트 읽기 테스트
    try {
      const dates = await getAvailableDates();
      checks.sheets_read = dates.length > 0 ? 'OK (' + dates.length + ' dates)' : 'FAIL: empty';
    } catch (e) {
      checks.sheets_read = 'FAIL: ' + String((e as Error)?.message || e).slice(0, 100);
    }
    const allOk = Object.values(checks).every(v => v.startsWith('OK'));
    return { healthy: allOk, checks, timestamp: new Date().toISOString() };
  },
  // 강제 로그아웃: 특정 사용자 세션 삭제 (2026-10-11 추가, 관리자 전용)
  forceLogoutUser: async (p) => {
    const sess = await verifySession(String(p.token || ''));
    if (!sess) throw new Error('UNAUTHORIZED');
    if (!sess.isAdmin) throw new Error('FORBIDDEN');
    const id = String(p.id || '').trim();
    if (!id) throw new Error('INVALID_INPUT');
    assertNotSuperAdminTarget(sess, id);
    let count = 0;
    try {
      const { data: rows } = await supabase.from('baemin_kv_test').select('key, value').like('key', 'session_%');
      if (rows) {
        for (const r of rows as Array<{ key: string; value: string }>) {
          try {
            const s = JSON.parse(r.value);
            if (s && String(s.userId) === id) { await delProp(r.key); count++; }
          } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    return { ok: true, count };
  },
  // 강제 로그아웃: 전체 세션 삭제 (2026-10-11 추가, 관리자 전용)
  forceLogoutAll: async (p) => {
    const sess = await verifySession(String(p.token || ''));
    if (!sess) throw new Error('UNAUTHORIZED');
    if (!sess.isAdmin) throw new Error('FORBIDDEN');
    let count = 0;
    try {
      const { data: rows } = await supabase.from('baemin_kv_test').select('key').like('key', 'session_%');
      if (rows) {
        for (const r of rows as Array<{ key: string }>) {
          try {
            // 총관리자 세션은 제외
            const sessionStr = await getProp(r.key);
            if (sessionStr) {
              try {
                const sessionData = JSON.parse(sessionStr);
                if (sessionData && sessionData.userId === SUPER_ADMIN_ID) continue;
              } catch { /* 파싱 실패 시 삭제 진행 */ }
            }
            await delProp(r.key); count++;
          } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    return { ok: true, count };
  },
  // 로그아웃: 본인 세션 삭제 (2026-10-11 추가)
  logout: async (p) => {
    const token = String(p.token || '').trim();
    if (token) {
      try { await delProp('session_' + token); } catch { /* ignore */ }
    }
    return { ok: true };
  },
};

function cors(res: Response): Response {
  res.headers.set('Access-Control-Allow-Origin', 'https://pdm0809.github.io');
  res.headers.set('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key');
  return res;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return cors(new Response('ok'));
  // API 키 인증 (X-API-Key 헤더)
  if (BAEMIN_API_KEY) {
    const provided = req.headers.get('X-API-Key');
    if (provided !== BAEMIN_API_KEY) {
      return cors(Response.json({ ok: false, error: 'unauthorized' }, { status: 401 }));
    }
  }
  try {
    const body = await req.json();
    body._collectorKey = req.headers.get('X-Collector-Key') || ''; // 수집기 쓰기 액션 인증용
    const fn = ACTIONS[body.action];
    if (!fn) return cors(Response.json({ ok: false, error: 'UNKNOWN_ACTION' }));
    // shim.js가 args 배열로 보내면 이름 필드로 변환
    if (Array.isArray(body.args)) {
      const a = body.args;
      const m: Record<string, string[]> = {
        getDailyData: ['dateStr'],
        getDailyDataRange: ['fromDate', 'toDate'],
        getAttendanceData: ['fromDate', 'toDate'],
        getStatusLog: ['dateStr'],
        getRiderHistory: ['name', 'fromDate', 'toDate'],
        getDateDetail: ['dateStr'],
        getMissionStatus: ['dateStr'],
        getWeeklyRiderRates: ['weekStart'],
        updateCustomSettings: ['settings'],
      };
      const names = m[body.action];
      if (names) {
        for (let i = 0; i < names.length && i < a.length; i++) {
          if (body[names[i]] === undefined) body[names[i]] = a[i];
        }
      }
    }
    const result = await fn(body);
    return cors(Response.json({ ok: true, result }));
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    // H6: 알려진 에러 코드만 클라이언트에 전달, 내부는 로그로
    const KNOWN_ERRORS = ['FORBIDDEN', 'UNAUTHORIZED', 'INVALID_INPUT', 'INVALID_TEST_KEY', 'PENDING_APPROVAL', 'REJECTED', 'BLOCKED', 'DEVICE_REQUIRED', 'DEVICE_ALREADY_USED', 'REGISTER_FAIL', 'KAKAO_USER_FAIL', 'ADMIN_NOT_FOUND', 'UPDATE_FAIL', 'NOT_FOUND', 'FORBIDDEN_SUPER_ADMIN_ONLY', 'CANNOT_DEMOTE_SELF', 'INVALID_MISSION_ID', 'INVALID_TIME', 'INVALID_RANGE', 'COLLECTOR_KEY_NOT_CONFIGURED', 'UNKNOWN_ACTION', 'INVALID_COLLECTOR_PAYLOAD'];
    if (msg === 'FORBIDDEN') {
      return cors(Response.json({ ok: false, error: 'FORBIDDEN' }, { status: 403 }));
    }
    if (KNOWN_ERRORS.includes(msg) || KNOWN_ERRORS.some(k => msg.startsWith(k + ':'))) {
      return cors(Response.json({ ok: false, error: msg }));
    }
    console.error('Internal error:', msg);
    return cors(Response.json({ ok: false, error: 'INTERNAL_ERROR' }));
  }
});
