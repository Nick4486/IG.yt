// Vercel Edge Function：/api/site → 觀眾頁的公開資料（專區、分類、影片，不含點擊數）。
// 內容由 Apps Script 產生並放進 KV；KV 沒有或掛掉時退回直接問 Apps Script。
// 觀眾頁關閉時內容是 { status: 'closed' }。
export const config = { runtime: 'edge' };

const KEY = 'site:v1';

export default async function handler() {
  const body = (await fromKv()) || (await fromGas());
  if (!body) return reply('{"status":"error"}', 503, 'no-store');
  return reply(body, 200, 'public, max-age=0, s-maxage=20, stale-while-revalidate=120');
}

async function getJson(url, ms, headers) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const res = await fetch(url, { headers, signal: ac.signal });
    return await res.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fromKv() {
  const base = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_READ_ONLY_TOKEN || process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!base || !token) return null;
  const d = await getJson(`${base}/get/${KEY}`, 2000, { Authorization: `Bearer ${token}` });
  return d && typeof d.result === 'string' && d.result.startsWith('{"status":') ? d.result : null;
}

async function fromGas() {
  if (!process.env.GAS_URL) return null;
  const d = await getJson(`${process.env.GAS_URL}?action=site`, 12000);
  return d && (d.status === 'ok' || d.status === 'closed') ? JSON.stringify(d) : null;
}

const reply = (body, status, cache) =>
  new Response(body, { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cache } });
