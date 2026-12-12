// Vercel Edge Function：/?id=xxxxxx → 立即 302 到 YouTube。
// - 目標網址只在伺服器端解析，訪客拿不到任何分類/標籤/備註。
// - 點擊紀錄用 context.waitUntil 背景送出，不阻塞轉址。
// - 機器人（IG/FB 預覽爬蟲等）在伺服器端以 UA 過濾，不計入點擊。
// - 去重指紋 = SHA-256(IP + 裝置類別 + id)，不含瀏覽器，因此 IG 內建 → 外部瀏覽器仍算同一人。
export const config = { runtime: 'edge' };

// - 瀏覽器/App 的「背景預載」（Sec-Purpose / Purpose / X-Purpose: prefetch|preview）照樣轉址，但不記點擊。
const TTL_MS = 60 * 60 * 1000; // 邊緣記憶體快取 1 小時（刪除影片後最多 1 小時內仍可能轉址）
const NEG_TTL_MS = 60 * 1000;
const memo = new Map(); // id -> { url, exp }

const BOT_RE = /bot|crawl|spider|slurp|facebookexternalhit|facebot|whatsapp|telegram|discord|preview|headless|curl|wget|python|go-http|java\//i;
const ID_RE = /^[A-Za-z0-9]{3,12}$/;
const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_HOST_RE = /^https:\/\/(www\.youtube\.com|youtu\.be)\//;

export default async function handler(req, ctx) {
  const GAS_URL = process.env.GAS_URL;
  const LOG_KEY = process.env.LOG_KEY;
  const id = (new URL(req.url).searchParams.get('id') || '').trim();
  if (!ID_RE.test(id) || !GAS_URL) return plain('Not found', 404);

  const target = await resolve(GAS_URL, id);
  if (target === null) return plain('目前無法取得連結，請稍後再試', 503);
  if (!target) return plain('Not found', 404);

  const ua = req.headers.get('user-agent') || '';
  if (LOG_KEY && req.method === 'GET' && ua && !BOT_RE.test(ua) && !isPrefetch(req.headers)) {
    const device = deviceOf(ua);
    const ip = (req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || '').split(',')[0].trim();
    const task = sha256(`${ip}|${deviceBase(device)}|${id}`).then((fp) =>
      fetch(GAS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'log', logKey: LOG_KEY, id, device, fp }),
      })
    ).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
  }

  return new Response(null, {
    status: 302,
    headers: { Location: target, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
}

// 查詢順序：邊緣記憶體 → KV（毫秒級）→ GAS（備援，KV 沒有或 KV 掛掉時）
async function kvLookup(id) {
  const base = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_READ_ONLY_TOKEN || process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!base || !token) return null;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1500);
    const res = await fetch(`${base}/get/l:${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${token}` }, signal: ac.signal });
    clearTimeout(timer);
    const data = await res.json();
    return typeof data.result === 'string' && YT_ID_RE.test(data.result) ? `https://www.youtube.com/watch?v=${data.result}` : null;
  } catch (_) {
    return null;
  }
}

async function resolve(gas, id) {
  const hit = memo.get(id);
  if (hit && hit.exp > Date.now()) return hit.url;
  const fromKv = await kvLookup(id);
  if (fromKv) {
    memo.set(id, { url: fromKv, exp: Date.now() + TTL_MS });
    return fromKv;
  }
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5000);
    const res = await fetch(`${gas}?action=resolve&id=${encodeURIComponent(id)}`, { signal: ac.signal });
    clearTimeout(timer);
    const data = await res.json();
    if (data && data.status === 'ok' && YT_HOST_RE.test(data.url || '')) {
      memo.set(id, { url: data.url, exp: Date.now() + TTL_MS });
      return data.url;
    }
    if (data && data.status === 'not_found') {
      memo.set(id, { url: '', exp: Date.now() + NEG_TTL_MS });
      return '';
    }
    return hit ? hit.url : null; // 後端異常：有舊快取就用舊的
  } catch (_) {
    return hit ? hit.url : null;
  }
}

function deviceOf(ua) {
  let d = '其他裝置';
  if (/iPhone/i.test(ua)) d = 'iPhone';
  else if (/Android/i.test(ua)) d = 'Android 手機';
  else if (/iPad/i.test(ua)) d = 'iPad';
  else if (/Macintosh|Windows/i.test(ua)) d = '電腦';
  if (/Instagram/i.test(ua)) d += ' (IG內建)';
  return d;
}
const deviceBase = (d) => d.replace(/ \(IG內建\)$/, '');

const PREFETCH_RE = /prefetch|preview|prerender/i;
function isPrefetch(h) {
  return ['sec-purpose', 'purpose', 'x-purpose', 'x-moz'].some((k) => PREFETCH_RE.test(h.get(k) || ''));
}

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

const plain = (msg, status) =>
  new Response(msg, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
