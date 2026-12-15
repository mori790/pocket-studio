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
    if (url.pathname === '/api/ev') return trackEvent(request, env, url);
    if (url.pathname === '/api/health') return json({ ok: true, events: !!env.EVENTS, sql: !!env.ANALYTICS_SQL, adminKey: !!env.ADMIN_KEY }, 200, { 'cache-control': 'no-store' });
    if (url.pathname === '/api/stats') return stats(request, env, url);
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

/* ---------- 計測 ----------
 * /api/ev   … アプリから匿名のイベントを受け取り、Workers Analytics Engine（データセット raplab_events）に記録
 *   blob1=イベント名 blob2=匿名ID（端末ごとのランダム値） blob3=流入元 blob4=国 blob5=日付(JST, YYYY-MM-DD)
 * /api/stats?key=… … 集計（ADMIN_KEY シークレットで保護）
 */
const EVENTS = new Set(['open', 'export_wav', 'export_video', 'share_tiktok', 'save_video', 'yt_search', 'record_vocal', 'ai_transcribe', 'song_new']);
const jstDay = (d = new Date()) => new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10);

async function trackEvent(request, env, url) {
  if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  if (!sameSite(request, url)) return new Response(null, { status: 204 });
  let b = {};
  try { b = JSON.parse((await request.text()).slice(0, 1000)); } catch (_) { return new Response(null, { status: 204 }); }
  const e = String(b.e || '');
  if (!EVENTS.has(e) || !env.EVENTS) return new Response(null, { status: 204 });
  const aid = String(b.a || '').replace(/[^\w-]/g, '').slice(0, 40) || 'anon';
  const ref = String(b.r || '').replace(/[^\w.:-]/g, '').slice(0, 60) || '(直接)';
  env.EVENTS.writeDataPoint({
    blobs: [e, aid, ref, String((request.cf && request.cf.country) || ''), jstDay()],
    doubles: [1],
    indexes: [e],
  });
  return new Response(null, { status: 204 });
}

async function stats(request, env, url) {
  if (!env.ADMIN_KEY) return json({ error: 'ADMIN_KEY が設定されていません（Cloudflareのシークレットに追加してください）' }, 500);
  if (url.searchParams.get('key') !== env.ADMIN_KEY) return json({ error: 'キーが違います' }, 403);
  const days = Math.min(90, Math.max(1, parseInt(url.searchParams.get('days') || '30', 10)));
  const since = jstDay(new Date(Date.now() - (days - 1) * 86400e3));
  const T = 'events.analyticsEngine.raplab_events';
  const start = new Date(since + 'T00:00:00+09:00').toISOString(), end = new Date(Date.now() + 3600e3).toISOString();
  const TR = 'timestamp >= $start AND timestamp < $end AND ';
  // 書き方の違いで通らないことがあるので、通るまで順に試す。結果は列の順番で読む
  const W1 = `WHERE ${TR}blob5 >= $since`, W2 = `WHERE ${TR}blob1 = 'open' AND blob5 >= $since`;
  const Q1 = [`SELECT blob5, blob1, COUNT(*) AS n, COUNT(DISTINCT blob2) AS u FROM ${T} ${W1} GROUP BY blob5, blob1`,
              `SELECT blob5, blob1, COUNT(*), COUNT(DISTINCT blob2) FROM ${T} ${W1} GROUP BY blob5, blob1`];
  const Q2 = [`SELECT blob3, COUNT(*) AS n FROM ${T} ${W2} GROUP BY blob3`, `SELECT blob3, COUNT(*) FROM ${T} ${W2} GROUP BY blob3`];
  const Q3 = [`SELECT COUNT(DISTINCT blob2) AS u FROM ${T} ${W2}`, `SELECT COUNT(DISTINCT blob2) FROM ${T} ${W2}`];
  try {
    let run;
    if (env.ANALYTICS_SQL) {
      run = q => env.ANALYTICS_SQL.query({ query: q, params: { since, start, end } }).then(r => r.data || []);
    } else if (env.CF_API_TOKEN && env.CF_ACCOUNT_ID) {
      // 予備：Workers Analytics Engine SQL API（APIトークン方式）
      run = async q => {
        const sql = q.replace(T, 'raplab_events').replace(TR, '').replace(/\$since/g, `'${since}'`).replace(/COUNT\(\*\)/g, 'SUM(_sample_interval)');
        const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`, {
          method: 'POST', headers: { Authorization: `Bearer ${env.CF_API_TOKEN}` }, body: sql + ' FORMAT JSON',
        });
        if (!r.ok) throw new Error(await r.text());
        return (await r.json()).data || [];
      };
    } else {
      return json({ error: '集計の設定がありません' }, 500);
    }
    const any = async qs => { let err; for (const q of qs) { try { return (await run(q)).map(r => Object.values(r)); } catch (e) { err = e; } } throw err; };
    const [r1, r2, r3] = await Promise.all([any(Q1), any(Q2), any(Q3)]);
    const rows = r1.map(v => ({ d: String(v[0]), e: String(v[1]), n: Number(v[2]) || 0, u: Number(v[3]) || 0 })).sort((a, b) => a.d < b.d ? -1 : 1);
    const refs = r2.map(v => ({ r: String(v[0] || '(直接)'), n: Number(v[1]) || 0 })).sort((a, b) => b.n - a.n).slice(0, 15);
    const total = [{ u: r3[0] ? Number(r3[0][0]) || 0 : 0 }];
    return json({ since, days, rows, refs, uniques: (total[0] || {}).u || 0 }, 200, { 'cache-control': 'no-store' });
  } catch (e) {
    return json({ error: '集計に失敗しました：' + String(e && e.message || e).slice(0, 200) }, 502);
  }
}
