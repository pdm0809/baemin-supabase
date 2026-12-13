// ============================================================
// 대광허브 쿠팡 상품 검색 프록시 — Supabase Edge Function (Deno)
// GET ?keyword=&limit= → 쿠팡 파트너스 Open API 검색 → 딥링크 변환 → JSON
// GET ?mode=link&keyword= → 쿠팡 전체 검색 결과 URL을 제휴 딥링크로 변환 → {"url": ...}
// 키는 함수 환경변수(COUPANG_ACCESS_KEY / COUPANG_SECRET_KEY)에만 존재한다.
// 배포: --no-verify-jwt (공개 검색용, CORS 전체 허용)
// ============================================================

const ACCESS_KEY = Deno.env.get("COUPANG_ACCESS_KEY") || "";
const SECRET_KEY = Deno.env.get("COUPANG_SECRET_KEY") || "";
const API_HOST = "https://api-gateway.coupang.com";
const SEARCH_PATH =
  "/v2/providers/affiliate_open_api/apis/openapi/products/search";
const DEEPLINK_PATH =
  "/v2/providers/affiliate_open_api/apis/openapi/v1/deeplink";
const SUB_ID = "daegwang";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

/* signed-date: yyMMdd'T'HHmmss'Z' (GMT) */
function signedDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    String(d.getUTCFullYear()).slice(2) +
    p(d.getUTCMonth() + 1) +
    p(d.getUTCDate()) +
    "T" +
    p(d.getUTCHours()) +
    p(d.getUTCMinutes()) +
    p(d.getUTCSeconds()) +
    "Z"
  );
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message),
  );
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function authHeader(
  method: string,
  path: string,
  query = "",
): Promise<string> {
  const date = signedDate();
  // 공식 파트너스 가이드 샘플 기준: 서명 문자열은 datetime+method+path+query ("?" 없이 연결)
  const message = date + method + path + query;
  const signature = await hmacHex(SECRET_KEY, message);
  return `CEA algorithm=HmacSHA256, access-key=${ACCESS_KEY}, signed-date=${date}, signature=${signature}`;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS });
  }
  if (req.method !== "GET") {
    return json({ error: "method_not_allowed" }, 405);
  }
  if (!ACCESS_KEY || !SECRET_KEY) {
    return json({ error: "server_not_configured" }, 503);
  }

  const url = new URL(req.url);
  const keyword = (url.searchParams.get("keyword") || "").trim();
  if (keyword.length < 2 || keyword.length > 100) {
    return json({ error: "keyword must be 2-100 characters" }, 400);
  }

  // 링크 모드: 쿠팡 전체 검색 결과 페이지를 제휴 딥링크로 변환해 반환 (허브 검색 이동용)
  const mode = (url.searchParams.get("mode") || "").trim();
  if (mode === "link") {
    const coupangSearchUrl =
      `https://www.coupang.com/np/search?q=${encodeURIComponent(keyword)}`;
    try {
      const dlRes = await fetch(`${API_HOST}${DEEPLINK_PATH}`, {
        method: "POST",
        headers: {
          Authorization: await authHeader("POST", DEEPLINK_PATH),
          "Content-Type": "application/json;charset=UTF-8",
        },
        body: JSON.stringify({ coupangUrls: [coupangSearchUrl], subId: SUB_ID }),
      });
      const dlJson = await dlRes.json().catch(() => null);
      const first = Array.isArray(dlJson?.data) ? dlJson.data[0] : null;
      const link = String(first?.shortenUrl || first?.landingUrl || "");
      if (dlRes.ok && dlJson?.rCode === "0" && link) {
        return json({ url: link });
      }
      return json(
        {
          error: "coupang_link_failed",
          status: dlRes.status,
          rCode: dlJson?.rCode ?? null,
          rMessage: dlJson?.rMessage ?? null,
        },
        502,
      );
    } catch (e) {
      return json({ error: "upstream_unavailable", detail: String(e) }, 502);
    }
  }

  let limit = parseInt(url.searchParams.get("limit") || "10", 10);
  if (Number.isNaN(limit)) limit = 10;
  limit = Math.min(20, Math.max(1, limit));

  try {
    // 1) 상품 검색
    const query = new URLSearchParams({
      keyword,
      limit: String(limit),
    }).toString();
    const searchRes = await fetch(`${API_HOST}${SEARCH_PATH}?${query}`, {
      method: "GET",
      headers: {
        Authorization: await authHeader("GET", SEARCH_PATH, query),
        "Content-Type": "application/json;charset=UTF-8",
      },
    });
    const searchText = await searchRes.text();
    let searchJson: Record<string, unknown> | null = null;
    try {
      searchJson = JSON.parse(searchText);
    } catch {
      searchJson = null;
    }
    if (!searchRes.ok || !searchJson || searchJson.rCode !== "0") {
      return json(
        {
          error: "coupang_search_failed",
          status: searchRes.status,
          rCode: searchJson?.rCode ?? null,
          rMessage: searchJson?.rMessage ?? null,
          upstream: searchText.slice(0, 500),
        },
        502,
      );
    }
    const raw: Record<string, unknown>[] =
      searchJson?.data?.productData ??
      searchJson?.data?.data ??
      searchJson?.data ??
      [];
    const products = Array.isArray(raw) ? raw : [];
    if (products.length === 0) {
      return json({ items: [] });
    }

    // 2) 딥링크 변환 (실패 시 원본 URL 폴백)
    const productUrls = products.map((p) => String(p.productUrl ?? ""));
    const linkMap = new Map<string, string>();
    try {
      const dlRes = await fetch(`${API_HOST}${DEEPLINK_PATH}`, {
        method: "POST",
        headers: {
          Authorization: await authHeader("POST", DEEPLINK_PATH),
          "Content-Type": "application/json;charset=UTF-8",
        },
        body: JSON.stringify({ coupangUrls: productUrls, subId: SUB_ID }),
      });
      const dlJson = await dlRes.json().catch(() => null);
      if (dlRes.ok && dlJson?.rCode === "0" && Array.isArray(dlJson.data)) {
        for (const d of dlJson.data as Record<string, unknown>[]) {
          const orig = String(d.originalUrl ?? "");
          const link = String(d.shortenUrl || d.landingUrl || "");
          if (orig && link) linkMap.set(orig, link);
        }
      }
    } catch {
      // 딥링크 실패는 원본 URL로 폴백
    }

    const items = products.map((p) => {
      const original = String(p.productUrl ?? "");
      return {
        productId: p.productId ?? null,
        productName: String(p.productName ?? ""),
        productPrice: p.productPrice ?? null,
        productImage: String(p.productImage ?? ""),
        affiliateUrl: linkMap.get(original) || original,
        isRocket: Boolean(p.isRocket),
        isFreeShipping: Boolean(p.isFreeShipping),
        productRating: p.productRating ?? null,
        reviewCount: p.reviewCount ?? null,
      };
    });
    return json({ items });
  } catch (e) {
    return json({ error: "upstream_unavailable", detail: String(e) }, 502);
  }
});
