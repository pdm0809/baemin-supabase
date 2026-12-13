// ============================================================
// apt-admin: 빠름빠름 전용앱(아파트 비번) GitHub Pages판 관리자 삭제 API
// GAS deleteRow()의 관리자 비번 검증과 동일한 역할.
// POST {password, id} → ADMIN_PW 시크릿과 비교 → 일치 시 해당 id 행 삭제
// 응답: {success:true, msg} / {success:false, msg}
// 배포: supabase functions deploy apt-admin --project-ref saokvvmfdgybocpfamhl --no-verify-jwt
// 시크릿: supabase secrets set ADMIN_PW=<값> --project-ref saokvvmfdgybocpfamhl
// ============================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const ADMIN_PW = Deno.env.get('ADMIN_PW') || '';
const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
);

const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ success: false, msg: 'POST only' }, 405);
  try {
    const { password, id } = await req.json();
    if (!ADMIN_PW) {
      return json({ success: false, msg: '관리자 비밀번호가 설정되지 않았습니다.' });
    }
    if (String(password) !== ADMIN_PW) {
      return json({ success: false, msg: '비밀번호가 일치하지 않습니다.' });
    }
    if (!id) {
      return json({ success: false, msg: '삭제할 대상을 찾을 수 없습니다.' });
    }
    const { error } = await supabase.from('apt_passwords_p').delete().eq('id', id);
    if (error) {
      console.log('delete error:', error.message);
      return json({ success: false, msg: '삭제 중 오류가 발생했습니다.' });
    }
    return json({ success: true, msg: '성공적으로 삭제되었습니다.' });
  } catch (e) {
    console.log('apt-admin error:', String(e));
    return json({ success: false, msg: '요청을 처리할 수 없습니다.' });
  }
});
