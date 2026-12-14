/**
 * RapLab Worker
 * - 静的ファイル（public/）は Cloudflare の assets がそのまま配信
 * - /api/yt?id=VIDEO_ID … YouTube の概要欄を取得する中継。APIキーはサーバー側のシークレット YT_API_KEY に置き、ブラウザには出さない
 */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/yt') return youtube(request, env, ctx, url);
    if (url.pathname === '/api/ytsearch') return ytsearch(request, env, ctx, url);
    if (url.pathname.startsWith('/api/')) return json({ error: 'not found' }, 404);
    return env.ASSETS.fetch(request);
  },
};

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', ...headers },
  });
}

function sameSite(request, url) {
  const origin = request.headers.get('origin');
  const referer = request.headers.get('referer');
  try {
    if (origin) return new URL(origin).host === url.host;
    if (referer) return new URL(referer).host === url.host;
  } catch (_) { return false; }
  return false; // Origin も Referer も無い（スクリプトからの直叩き等）は拒否
}

async function youtube(request, env, ctx, url) {
  if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);
  if (!sameSite(request, url)) return json({ error: 'forbidden' }, 403);
  const id = url.searchParams.get('id') || '';
  if (!/^[\w-]{11}$/.test(id)) return json({ error: '動画IDが正しくありません' }, 400);
  if (!env.YT_API_KEY) return json({ error: 'サーバーにAPIキーが設定されていません' }, 500);

  // 同じ動画は1日キャッシュ（YouTube APIの無料枠を節約）
  const cache = caches.default;
  const cacheKey = new Request(`https://${url.host}/__cache/yt/${id}`);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const api = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${id}&key=${env.YT_API_KEY}`;
  let data;
  try {
    const r = await fetch(api, { headers: { referer: `https://${url.host}/` } });
    data = await r.json();
  } catch (_) {
    return json({ error: 'YouTubeに接続できませんでした' }, 502);
  }
  if (data.error) {
    const quota = (data.error.errors || []).some(e => /quota/i.test(e.reason || ''));
    return json({ error: quota ? '今日の取得上限に達しました。明日また試してください' : '概要欄を取得できませんでした' }, quota ? 429 : 502);
  }
  const sn = data.items && data.items[0] && data.items[0].snippet;
  if (!sn) return json({ error: '動画が見つかりません' }, 404);

  const res = json(
    { title: sn.title, channelTitle: sn.channelTitle, description: sn.description },
    200,
    { 'cache-control': 'public, max-age=86400' },
  );
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#039;': "'" };
const unent = s => String(s || '').replace(/&(amp|lt|gt|quot|#0?39);/g, m => ENT[m] || m);

/**
 * /api/ytsearch?q=… … YouTube検索の中継（埋め込み可能な動画のみ、最大30件）
 * 検索はYouTube APIの無料枠を1回100単位使うので、同じ検索語は6時間キャッシュする
 */
async function ytsearch(request, env, ctx, url) {
  if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);
  if (!sameSite(request, url)) return json({ error: 'forbidden' }, 403);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (!q) return json({ error: '検索語を入れてください' }, 400);
  if (!env.YT_API_KEY) return json({ error: 'サーバーにAPIキーが設定されていません' }, 500);

  const cache = caches.default;
  const cacheKey = new Request(`https://${url.host}/__cache/ytsearch30/${encodeURIComponent(q.toLowerCase())}`);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const params = new URLSearchParams({
    part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '30',
    q, regionCode: 'JP', relevanceLanguage: 'ja', safeSearch: 'moderate', key: env.YT_API_KEY,
  });
  let data;
  try {
    const r = await fetch(`https://www.googleapis.com/youtube/v3/search?${params}`, { headers: { referer: `https://${url.host}/` } });
    data = await r.json();
  } catch (_) {
    return json({ error: 'YouTubeに接続できませんでした' }, 502);
  }
  if (data.error) {
    const quota = (data.error.errors || []).some(e => /quota/i.test(e.reason || ''));
    return json({ error: quota ? '今日の検索上限に達しました。URLを貼ると開けます' : '検索できませんでした' }, quota ? 429 : 502);
  }
  const items = (data.items || []).filter(it => it.id && it.id.videoId).map(it => ({
    id: it.id.videoId,
    title: unent(it.snippet.title),
    channel: unent(it.snippet.channelTitle),
    thumb: (it.snippet.thumbnails && (it.snippet.thumbnails.medium || it.snippet.thumbnails.default) || {}).url || '',
  }));
  const res = json({ items }, 200, { 'cache-control': 'public, max-age=21600' });
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}
