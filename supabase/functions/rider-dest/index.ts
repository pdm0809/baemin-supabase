// ============================================================
// rider-dest: 배달 목적지 중계 API (페어링 코드 격리)
// POST {code, address} → 해당 코드로 주소 저장
// GET ?code=XXXXXX → 해당 코드의 최신 주소 1건 {address, created_at} 또는 {address: null}
// 코드가 틀리면 아무것도 안 나옴. JWT 검증 없이 코드 자체가 비밀키.
// 배포: supabase functions deploy rider-dest --project-ref saokvvmfdgybocpfamhl --no-verify-jwt
// ============================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
);

const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
};

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

function cleanCode(c: unknown): string {
  return String(c || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

// 비번 자동수집 중단 스위치 (2026-12-01 박동민 지시: 오수집 반복으로 신규 수집 중단.
// 목적지 주소 중계(저장·조회)는 계속 동작하고, pw_texts 처리만 건너뜀)
const PW_COLLECT_ENABLED = false;

// ============================================================
// 고객 입력 공동현관 비번 자동수집 (2026-11-26 추가, POST pw_texts 있을 때만 동작)
// - 보수적 추출: 애매하면 저장하지 않고 console.log만 남긴다
// - 기존 행은 절대 수정·삭제하지 않는다. 공통비번(단지 전체)은 이미 있으면
//   추가 저장하지 않고, 그 외(동 공통·그 집 전용)는 서로 다른 비번 최대 2개까지
//   누적 허용한다 (2026-11-27 박동민 지시). 동+호수가 확인되면 라인으로 뭉뚱그리지
//   않고 그 집 전용 행으로 저장한다 (2026-11-27 박동민 지시)
// ============================================================

const PW_BTN_WORDS = ['열쇠', '경비', '호출', '엔터', '종'];

/** 전각 기호 → 반각, 이모지 버튼 → 단어 (비교·추출 공용 정규화) */
function pwSurface(s: string): string {
  return String(s || '')
    .replace(/＃/g, '#').replace(/＊/g, '*').replace(/﹟/g, '#')
    .replace(/🔑/g, '열쇠')
    .replace(/👮‍♂️/g, '경비').replace(/👮/g, '경비')
    .replace(/🔔/g, '종');
}

/** 중복 비교용 정규형: 공백 제거 + 표면 정규화 */
function canonPw(s: string): string {
  return pwSurface(s).replace(/\s+/g, '');
}

/** 전화번호 패턴을 공백으로 치환 (오추출 방지: 번호 조각이 비번 후보로 남지 않게) */
function stripPhones(s: string): string {
  return s
    .replace(/01[016789][-\s]?\d{3,4}[-\s]?\d{4}/g, ' ')
    .replace(/01[016789]\d{7,8}/g, ' ');
}

/**
 * 후보 줄 1개에서 비번 후보들을 추출한다. 결과는 Set (정규화된 비번).
 * 패턴: ① #/* 로 감싼 숫자 (##1866, #1493#) ② 버튼 단어+숫자 (열쇠1234, 경비열쇠1258)
 *       ③ 키워드 문맥의 단독 숫자 3~6자리 (동/호 접미 숫자·전화번호 제외)
 */
function extractFromLine(rawLine: string): Set<string> {
  const out = new Set<string>();
  const line = pwSurface(String(rawLine || ''));
  if (!line) return out;
  const noSpace = line.replace(/\s+/g, '');

  // ①-0 #호수#비번 복합형 (#2003#0000) — 단일형보다 먼저 통째로 잡는다
  const compRe = /([#*]{1,2})(\d{3,6})([#*])(\d{3,6})([#*]{0,2})/g;
  let m: RegExpExecArray | null;
  let compFound = false;
  while ((m = compRe.exec(noSpace)) !== null) {
    out.add(m[1] + m[2] + m[3] + m[4] + m[5]);
    compFound = true;
  }
  if (compFound) return out;

  // ① #/* 감싼 숫자
  const hashRe = /([#*]{1,2})(\d{3,6})([#*]{0,2})/g;
  let hashFound = false;
  while ((m = hashRe.exec(noSpace)) !== null) {
    out.add(m[1] + m[2] + m[3]);
    hashFound = true;
  }
  if (hashFound) return out;

  // ② 버튼 단어 + 숫자 결합 시퀀스 (앞에 '현관 비번' 같은 수식어가 붙어도 시퀀스만 추출)
  //    버튼 단어 1개 이상 + 숫자 3~6자리 1개 이상을 포함하고, 숫자 덩어리가
  //    더 긴 숫자열의 일부(전화번호 등)가 아닌 시퀀스만 후보로 삼는다
  const seqRe = new RegExp('(?:' + PW_BTN_WORDS.join('|') + '|\\d{3,6})+', 'g');
  let seqFound = false;
  while ((m = seqRe.exec(noSpace)) !== null) {
    const seq = m[0];
    if (!PW_BTN_WORDS.some((w) => seq.includes(w)) || !/\d{3,6}/.test(seq)) continue;
    const before = m.index > 0 ? noSpace[m.index - 1] : '';
    const after = noSpace[m.index + seq.length] || '';
    if (/\d/.test(before) || /\d/.test(after)) continue;   // 긴 숫자열의 부분 매칭 제외
    if (/01[016789]\d{7,8}/.test(seq)) continue;            // 전화번호 제외
    out.add(seq);
    seqFound = true;
  }
  if (seqFound) return out;

  // ③ 단독 숫자: 키워드가 있는 줄에서만, 전화번호를 먼저 제거하고 동/호 접미 숫자는 제외
  if (/(공동현관|비밀번호|비번|출입)/.test(line)) {
    const stripped = stripPhones(line);
    const digitRe = /\d{3,6}/g;
    while ((m = digitRe.exec(stripped)) !== null) {
      const run = m[0];
      const after = stripped.slice(m.index + run.length, m.index + run.length + 1);
      if (after === '동' || after === '호') continue;           // 동·호수 숫자 제외
      out.add(run);
    }
  }
  return out;
}

/** 후보 줄 전체에서 비번 확정: 서로 다른 후보가 정확히 1개일 때만 반환 */
function extractPassword(pwTexts: string[]): { pw: string | null; reason: string } {
  const all = new Set<string>();
  for (const t of pwTexts) {
    for (const p of extractFromLine(t)) all.add(p);
  }
  if (all.size === 0) return { pw: null, reason: 'no-pattern' };
  if (all.size > 1) return { pw: null, reason: 'multi-candidate:' + [...all].join(',') };
  return { pw: [...all][0], reason: 'ok' };
}

/** 업로드 주소에서 도로명 토큰·동·호수 추출 */
function parseDestAddress(address: string): { road: string; dong: string; hosu: string } {
  const a = String(address || '');
  const rm = a.match(/([가-힣0-9]+(?:로|길))\s*(\d+(?:-\d+)?)/);
  const road = rm ? rm[1] + ' ' + rm[2] : '';
  const dm = a.match(/(\d{1,3})동/);
  const dong = dm ? dm[1] : '';
  const hm = a.match(/(\d{3,4})호/);
  const hosu = hm ? hm[1] : '';
  return { road, dong, hosu };
}

/** 저장 키(dong_line) 결정: 동+호수 → 그 집 전용 "104동 2003호" (2026-11-27 박동민 지시),
 *  동만 → "104동" (기존 입력 양식 그대로 — 동 단위 행에 '공통'을 붙이지 않는다, 2026-11-27 박동민 지시),
 *  없음 → "공통" */
function targetDongLine(dong: string, hosu: string): string {
  if (!dong) return '공통';
  if (hosu) return dong + '동 ' + hosu + '호';
  return dong + '동';
}

interface ComplexRep { apt_name: string; address: string; lat: unknown; lng: unknown }

/** 단지 매칭: 도로명 토큰이 단지 주소에 포함되거나 단지명이 주소 문자열에 포함. 정확히 1개 단지일 때만 성공 */
async function matchComplex(address: string): Promise<{ rep: ComplexRep | null; reason: string }> {
  const { road } = parseDestAddress(address);
  const { data, error } = await supabase.from('apt_passwords_p')
    .select('apt_name, address, lat, lng').limit(3000);
  if (error || !data) return { rep: null, reason: 'db-read-failed' };
  const reps = new Map<string, ComplexRep>();
  for (const r of data as ComplexRep[]) {
    if (!reps.has(r.apt_name)) reps.set(r.apt_name, r);
  }
  const matched: ComplexRep[] = [];
  for (const rep of reps.values()) {
    const byRoad = road !== '' && String(rep.address || '').includes(road);
    const stripSp = (s: string) => s.replace(/\s+/g, '');
    const byName = rep.apt_name.length >= 2 && stripSp(address).includes(stripSp(rep.apt_name));
    if (byRoad || byName) matched.push(rep);
  }
  if (matched.length === 0) return { rep: null, reason: 'no-match' };
  if (matched.length > 1) return { rep: null, reason: 'multi-match:' + matched.map((r) => r.apt_name).join(',') };
  return { rep: matched[0], reason: 'ok' };
}

/** 저장 규칙 판단+실행 (기존 행 무수정):
 *  - 공통비번(dongLine='공통', 수동 '전동 공통' 포함): 이미 하나라도 있으면 추가 저장 안 함 (2026-11-27 박동민 지시)
 *  - 그 외(동 공통·그 집 전용 행): 종전대로 서로 다른 비번 최대 2개까지 누적 허용 */
async function savePwRow(rep: ComplexRep, dongLine: string, pw: string): Promise<Record<string, unknown>> {
  // 동 단위 중복 차단 (2026-11-27 박동민 지시): 같은 단지·같은 동 안에 같은 비번이
  // 다른 라벨(동 공통/라인/전용)로 이미 있으면 다시 저장하지 않는다.
  // 단지 공통('공통'·'전동 공통') 행의 비번과 같아도 마찬가지.
  {
    const dongOf = (dl: string): string => {
      const m = String(dl || '').match(/^(\d+)동/);
      return m ? m[1] : '';
    };
    const targetDong = dongOf(dongLine);
    const { data: allRows } = await supabase.from('apt_passwords_p')
      .select('password, dong_line').eq('apt_name', rep.apt_name);
    for (const r of (allRows || []) as { password: string; dong_line: string }[]) {
      if (canonPw(String(r.password || '')) !== canonPw(pw)) continue;
      const rowDong = dongOf(r.dong_line);
      if (rowDong === '' || targetDong === '' || rowDong === targetDong) {
        return { action: 'skip', reason: 'duplicate-same-dong', existing_dong_line: r.dong_line };
      }
    }
  }
  const isCommon = dongLine === '공통';
  let q = supabase.from('apt_passwords_p')
    .select('password').eq('apt_name', rep.apt_name);
  q = isCommon ? q.in('dong_line', ['공통', '전동 공통']) : q.eq('dong_line', dongLine);
  const { data: rows, error } = await q;
  if (error) return { action: 'skip', reason: 'db-read-failed' };
  const existing = (rows || [])
    .map((r: { password: string }) => String(r.password || '').trim())
    .filter((p: string) => p.length > 0);
  if (existing.some((p) => canonPw(p) === canonPw(pw))) {
    return { action: 'skip', reason: 'duplicate' };
  }
  const distinct = new Set(existing.map((p) => canonPw(p)));
  if (isCommon && distinct.size >= 1) return { action: 'skip', reason: 'already-exists', existing: [...distinct] };
  if (!isCommon && distinct.size >= 2) return { action: 'skip', reason: 'cap-2rows', existing: [...distinct] };
  const row = {
    apt_name: rep.apt_name,
    dong_line: dongLine,
    password: pw,
    address: rep.address,
    lat: rep.lat,
    lng: rep.lng,
    notes: '고객입력 자동수집',
  };
  const { error: insErr } = await supabase.from('apt_passwords_p').insert(row);
  if (insErr) return { action: 'skip', reason: 'insert-failed:' + insErr.message };
  return { action: 'insert', row };
}

/** pw_texts 처리 총괄. 어떤 경우에도 예외를 밖으로 던지지 않는다 */
async function processPwTexts(address: string, pwTexts: unknown): Promise<Record<string, unknown>> {
  const texts = (Array.isArray(pwTexts) ? pwTexts : [])
    .map((t) => String(t || '').slice(0, 200)).filter((t) => t.trim().length > 0).slice(0, 3);
  if (!texts.length) return { action: 'skip', reason: 'empty' };
  const ext = extractPassword(texts);
  if (!ext.pw) {
    console.log('rider-dest pw skip:', JSON.stringify({ reason: ext.reason, lines: texts, address }));
    return { action: 'skip', reason: ext.reason, lines: texts };
  }
  const mc = await matchComplex(address);
  if (!mc.rep) {
    console.log('rider-dest pw skip:', JSON.stringify({ reason: mc.reason, pw: ext.pw, lines: texts, address }));
    return { action: 'skip', reason: mc.reason, pw: ext.pw, lines: texts };
  }
  const { dong, hosu } = parseDestAddress(address);
  // 정확도 게이트 (2026-11-27 박동민 지시): 샾(#)이 있거나 호수가 같이 적힌 비번만 수집.
  // 숫자만 덜렁 있는 건(예: "0906") 수집하지 않는다.
  const pwDigits = ext.pw.replace(/\D/g, '');
  const hasSymbol = /[#*]/.test(ext.pw);
  const lineHasHosu = !!hosu && texts.some((t) => t.includes(hosu) && t.replace(/\D/g, '').includes(pwDigits));
  if (!hasSymbol && !lineHasHosu) {
    console.log('rider-dest pw skip:', JSON.stringify({ reason: 'bare-number', pw: ext.pw, lines: texts, address }));
    return { action: 'skip', reason: 'bare-number', pw: ext.pw, lines: texts };
  }
  const dongLine = targetDongLine(dong, hosu);
  const result = await savePwRow(mc.rep, dongLine, ext.pw);
  console.log('rider-dest pw:', JSON.stringify({ ...result, lines: texts, address, apt_name: mc.rep.apt_name, dong_line: dongLine, pw: ext.pw }));
  return { ...result, apt_name: mc.rep.apt_name, dong_line: dongLine, pw: ext.pw, lines: texts };
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    if (req.method === 'POST') {
      const { code, address, pw_texts } = await req.json();
      const c = cleanCode(code);
      const a = String(address || '').trim().slice(0, 300);
      if (c.length < 4 || !a) return json({ success: false, msg: 'code/address required' }, 400);
      const { error } = await supabase.from('rider_destinations').insert({ code: c, address: a });
      if (error) {
        console.log('rider-dest insert error:', error.message);
        return json({ success: false, msg: 'save failed' }, 500);
      }
      // 오래된 기록 정리: 코드당 최신 50건만 유지
      const { data: olds } = await supabase.from('rider_destinations')
        .select('id').eq('code', c).order('created_at', { ascending: false }).range(50, 500);
      if (olds && olds.length) {
        await supabase.from('rider_destinations').delete().in('id', olds.map((r: { id: string }) => r.id));
      }
      // 고객 입력 비번 자동수집 (pw_texts가 있을 때만; 실패해도 주소 저장 결과에 영향 없음)
      // 2026-12-01: PW_COLLECT_ENABLED=false 동안은 수집 자체를 하지 않음 (주소 저장은 정상)
      if (!PW_COLLECT_ENABLED && pw_texts !== undefined && pw_texts !== null) {
        return json({ success: true, pw: { action: 'skip', reason: 'collect-disabled' } });
      }
      if (pw_texts !== undefined && pw_texts !== null) {
        let pwResult: Record<string, unknown> = { action: 'skip', reason: 'not-run' };
        try {
          pwResult = await processPwTexts(a, pw_texts);
        } catch (e) {
          console.log('rider-dest pw error:', String(e));
          pwResult = { action: 'skip', reason: 'exception' };
        }
        return json({ success: true, pw: pwResult });
      }
      return json({ success: true });
    }
    if (req.method === 'GET') {
      const c = cleanCode(new URL(req.url).searchParams.get('code'));
      if (c.length < 4) return json({ address: null }, 400);
      const { data, error } = await supabase.from('rider_destinations')
        .select('address, created_at').eq('code', c)
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (error) {
        console.log('rider-dest read error:', error.message);
        return json({ address: null }, 500);
      }
      return json({ address: data ? data.address : null, created_at: data ? data.created_at : null });
    }
    return json({ success: false, msg: 'method not allowed' }, 405);
  } catch (e) {
    console.log('rider-dest error:', String(e));
    return json({ success: false, msg: 'error' }, 500);
  }
});
