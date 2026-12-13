// 배민 상황판 테스트 프론트엔드 서빙
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";

const HTML_URL = "https://saokvvmfdgybocpfamhl.supabase.co/storage/v1/object/public/baemin-test/index.html";

serve(async (req: Request) => {
  const url = new URL(req.url);
  
  // API 프록시 (선택사항, 직접 호출도 가능)
  if (url.pathname.endsWith('/api') && req.method === 'POST') {
    const body = await req.text();
    const res = await fetch('https://saokvvmfdgybocpfamhl.supabase.co/functions/v1/baemin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body,
    });
    const data = await res.text();
    return new Response(data, {
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
    });
  }
  
  // HTML 서빙
  const res = await fetch(HTML_URL);
  const html = await res.text();
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-cache',
    },
  });
});
