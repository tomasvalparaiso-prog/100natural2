// Buscador de música (YouTube) para «Mi música» de 100% Natural.
// GET ?q=artista → hasta 20 videos de música que se pueden reproducir dentro de la página.
// La clave de YouTube Data API se guarda como secreto YT_KEY en Supabase (nunca en la página).
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "authorization, apikey, content-type" };
const json = (d: unknown, st = 200) => new Response(JSON.stringify(d), { status: st, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" } });
const cache = new Map<string, { t: number; d: unknown }>();
const deco = (s: string) => String(s || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const q = (new URL(req.url).searchParams.get("q") || "").trim().slice(0, 80);
  if (q.length < 2) return json({ items: [] });
  /* La clave pegada puede traer espacios o comillas: se limpian. */
  const key = String(Deno.env.get("YT_KEY") || "").replace(/[\s"'`]/g, "");
  if (!key) return json({ error: "sin_clave", items: [] });
  const k = q.toLowerCase(), c = cache.get(k);
  if (c && Date.now() - c.t < 6 * 3600e3) return json(c.d);
  const u = new URL("https://www.googleapis.com/youtube/v3/search");
  Object.entries({ part: "snippet", type: "video", videoCategoryId: "10", videoEmbeddable: "true", maxResults: "20", regionCode: "CL", relevanceLanguage: "es", safeSearch: "moderate", q, key }).forEach(([a, b]) => u.searchParams.set(a, b));
  try {
    const r = await fetch(u);
    const j = await r.json();
    if (!r.ok) { const why = String(j?.error?.errors?.[0]?.reason || j?.error?.status || r.status); console.warn("youtube", r.status, why, j?.error?.message); return json({ error: why === "quotaExceeded" ? "cuota" : "youtube", motivo: why, items: [] }); }
    const d = { items: (j.items || []).filter((x: any) => x?.id?.videoId).map((x: any) => ({ id: x.id.videoId, t: deco(x.snippet?.title), c: deco(x.snippet?.channelTitle), img: x.snippet?.thumbnails?.medium?.url || x.snippet?.thumbnails?.default?.url || "" })) };
    cache.set(k, { t: Date.now(), d });
    if (cache.size > 300) cache.delete(cache.keys().next().value!);
    return json(d);
  } catch (_) {
    return json({ error: "red", items: [] });
  }
});
