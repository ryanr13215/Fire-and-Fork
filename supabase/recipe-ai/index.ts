import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const MODEL = Deno.env.get("ANTHROPIC_MODEL") ?? "claude-sonnet-5-5";

const METHOD_LABEL: Record<string, string> = {
  blackstone: "Blackstone griddle / flat-top",
  smoker: "smoker (pellet, offset or electric)",
  grill: "outdoor grill (gas or charcoal)",
  oven: "oven (bake / roast / broil / sheet pan)",
  stovetop: "stovetop (skillet, pot, wok)",
  slowcooker: "slow cooker / Crock-Pot (set-it-and-forget-it dinners)",
  cottage: "any cooking method, as long as cottage cheese is a star ingredient (the viral cottage cheese trend: blended cottage cheese pasta sauces, cottage cheese flatbreads and wraps, high-protein bakes, bowls and casseroles). Every recipe MUST use cottage cheese as a main ingredient",
  xmas: "any cooking method, as long as it is a Christmas / holiday party appetizer (viral holiday apps: cranberry brie bites, Christmas tree charcuterie and pull-apart breads, festive dips, pinwheels, sliders, stuffed mushrooms, meatballs). Every recipe MUST be a Christmas or holiday appetizer",
  any: "any cooking method",
};

const RECIPE_SCHEMA = `Each recipe object:
{
  "title": string,
  "description": string (1 sentence),
  "method": one of "blackstone","smoker","grill","oven","stovetop","slowcooker","other",
  "source_url": string (the exact URL of a real page you saw in search results — prefer the full written recipe page; never guess or construct a URL; "" if none),
  "source_platform": one of "TikTok","Instagram","YouTube","Reddit","Pinterest","Web",
  "why_viral": string (short popularity proof the source shows, e.g. "4.2M views", "18k upvotes", "52k saves"; "" if the source shows none),
  "servings": integer,
  "total_time": string (e.g. "45 min"),
  "ingredients": [ { "qty": number or null (null when the source never gives an amount), "missing": boolean (true when the source never states an amount for this ingredient), "unit": string ("" if none; use lb, oz, cup, tbsp, tsp, clove, can, each, pinch), "item": string (plain grocery name, lowercase, no prep words — "yellow onion" not "diced onion"), "prep": string (e.g. "diced", "" if none), "aisle": one of "Produce","Meat & Seafood","Dairy & Eggs","Bakery","Pantry","Spices & Seasonings","Condiments & Sauces","Frozen","Other" } ],
  "steps": [ string ]
}
Convert fractions to decimals (1/2 -> 0.5). Never invent an amount: if the source does not state one (e.g. "some garlic", "a drizzle of oil", or the video never says), set "qty": null and "missing": true. "to taste" seasonings also get "missing": true. Count items stated as "2 onions" are qty 2 with unit "".`;

async function callClaude(key: string, system: string, user: string | unknown[], tools: unknown[]) {
  const messages: any[] = [{ role: "user", content: user }];
  for (let turn = 0; turn < 4; turn++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "web-fetch-2025-09-10",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: MODEL, max_tokens: 12000, system, messages, ...(tools.length ? { tools } : {}) }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message ?? `Anthropic error ${res.status}`);
    if (data.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: data.content });
      continue;
    }
    const text = (data.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    return text;
  }
  throw new Error("The recipe search took too long. Try again.");
}

async function parseOrRepair(key: string, text: string) {
  try { return extractJson(text); } catch {
    const fixed = await callClaude(key, "You repair malformed JSON. Return ONLY the corrected JSON inside <json></json> tags, keeping every value.", text.slice(0, 60000), []);
    return extractJson(fixed);
  }
}

function extractJson(text: string) {
  const tag = text.match(/<json>([\s\S]*?)<\/json>/);
  let raw = tag ? tag[1] : text;
  raw = raw.replace(/```json|```/g, "").trim();
  const start = raw.search(/[\[{]/);
  const end = Math.max(raw.lastIndexOf("]"), raw.lastIndexOf("}"));
  return JSON.parse(raw.slice(start, end + 1));
}

async function tiktokCaption(url: string) {
  try {
    const r = await fetch(`https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`);
    if (!r.ok) return null;
    const j = await r.json();
    return `TikTok by ${j.author_name ?? "unknown"}. Caption: ${j.title ?? ""}`;
  } catch { return null; }
}

const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

async function pageImage(url: string): Promise<{ image: string | null; dead: boolean }> {
  if (!url || !/^https?:\/\//.test(url)) return { image: null, dead: false };
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 7000);
  try {
    if (/tiktok\.com/.test(url)) {
      const r = await fetch(`https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`, { signal: ctl.signal });
      if (r.ok) { const j = await r.json(); return { image: j.thumbnail_url ?? null, dead: false }; }
    }
    const r = await fetch(url, { signal: ctl.signal, redirect: "follow", headers: { "user-agent": UA, accept: "text/html" } });
    if (r.status === 404 || r.status === 410) return { image: null, dead: true };
    if (!r.ok || !r.body) return { image: null, dead: false };
    const reader = r.body.getReader(); let html = ""; const dec = new TextDecoder();
    while (html.length < 300000) { const { done, value } = await reader.read(); if (done) break; html += dec.decode(value, { stream: true }); if (/<\/head>/i.test(html)) break; }
    reader.cancel().catch(() => {});
    const m = html.match(/<meta[^>]+(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image(?::src)?)["'][^>]*>/i);
    let img = m ? (m[0].match(/content=["']([^"']+)["']/i)?.[1] ?? null) : null;
    if (!img) { const ld = html.match(/"image"\s*:\s*(?:\[\s*)?(?:\{[^}]*?"url"\s*:\s*)?"(https?:[^"]+)"/i); img = ld?.[1] ?? null; }
    if (img) img = new URL(img.replace(/&amp;/g, "&"), r.url).toString();
    return { image: img, dead: false };
  } catch { return { image: null, dead: false }; } finally { clearTimeout(t); }
}

function platformOf(url: string, fallback = "Web") {
  const h = (() => { try { return new URL(url).hostname; } catch { return ""; } })();
  if (/tiktok\.com$/.test(h)) return "TikTok";
  if (/instagram\.com$/.test(h)) return "Instagram";
  if (/(youtube\.com|youtu\.be)$/.test(h)) return "YouTube";
  if (/reddit\.com$|redd\.it$/.test(h)) return "Reddit";
  if (/pinterest\.|pin\.it$/.test(h)) return "Pinterest";
  return h ? "Web" : fallback;
}

// list articles ("23 dinner recipes for December", "best Blackstone recipes") — their cover photo belongs to the article, not this recipe
function isRoundup(url: string) {
  if (platformOf(url) !== "Web") return false;
  let path = ""; try { path = new URL(url).pathname.toLowerCase(); } catch { return false; }
  return /\/\d+-[a-z]+-[a-z]|most-popular|-ideas\b|roundup|recipes-\d{4}|\/articles\/|-(dinners|recipes)\/?$/.test(path);
}
const JUNK_IMG = /(logo|sharegraphic|placeholder|default[-_]?(og|share|image)|favicon|avatar|sprite|\.svg(\?|$))/i;

// find the photo that sits next to this recipe's name inside a list article
async function roundupImage(url: string, title: string): Promise<string | null> {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 9000);
  try {
    const r = await fetch(url, { signal: ctl.signal, redirect: "follow", headers: { "user-agent": UA, accept: "text/html" } });
    if (!r.ok) return null;
    const html = (await r.text()).slice(0, 3_000_000);
    const low = html.toLowerCase();
    const words = title.toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9 &'-]/g, " ").split(/\s+/).filter(Boolean);
    let at = -1;
    for (let n = words.length; n >= Math.min(2, words.length) && at < 0; n--) {
      const phrase = words.slice(0, n).join(" ");
      const re = new RegExp(`>[^<]{0,40}${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i");
      const m = re.exec(low); if (m) at = m.index;
    }
    if (at < 0) return null;
    const pick = (chunk: string) => {
      for (const tag of chunk.match(/<img[^>]+>/gi) ?? []) {
        const src = tag.match(/(?:data-lazy-src|data-src|data-original)=["']([^"']+)["']/i)?.[1]
          ?? tag.match(/srcset=["']([^"' ]+)/i)?.[1] ?? tag.match(/\ssrc=["']([^"']+)["']/i)?.[1];
        if (!src || src.startsWith("data:") || JUNK_IMG.test(src) || /width=["']?([1-9]\d?)["'\s]/i.test(tag)) continue;
        return new URL(src.replace(/&amp;/g, "&"), r.url).toString();
      }
      return null;
    };
    return pick(html.slice(at, at + 8000)) ?? pick(html.slice(Math.max(0, at - 3000), at));
  } catch { return null; } finally { clearTimeout(t); }
}

async function enrich(recipes: any[]) {
  const out = await Promise.all(recipes.map(async (r) => {
    let image: string | null = r._img ?? null, dead = false;
    const verified = !!r._skipCheck;
    delete r._img; delete r._skipCheck;
    const yt = (r.source_url ?? "").match(/(?:youtube\.com\/(?:shorts\/|watch\?v=|embed\/)|youtu\.be\/)([\w-]{11})/);
    if (r.source_url && /tiktok\.com/.test(r.source_url)) {
      // keep only TikTok links that resolve to a real video; its thumbnail becomes the photo
      const o = await fetch(`https://www.tiktok.com/oembed?url=${encodeURIComponent(r.source_url)}`).then((x) => x.ok ? x.json() : null).catch(() => null);
      if (!o) r.source_url = "";
      else image = o.thumbnail_url ?? (await readVideo(r.source_url, true))?.thumbnail ?? null;
    } else if (yt && verified) {
      image = image ?? `https://i.ytimg.com/vi/${yt[1]}/hqdefault.jpg`;
    } else if (yt) {
      const thumb = `https://i.ytimg.com/vi/${yt[1]}/hqdefault.jpg`;
      const ok = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(r.source_url)}&format=json`).then((x) => x.ok).catch(() => false);
      if (!ok) r.source_url = ""; else image = thumb;
    } else if (!image && r.source_url && isRoundup(r.source_url)) {
      image = await roundupImage(r.source_url, r.title ?? "");
    } else if (!image) {
      ({ image, dead } = await pageImage(r.source_url));
    }
    if (image && JUNK_IMG.test(image)) image = null;
    if (dead) r.source_url = "";
    r.source_platform = r.source_url ? platformOf(r.source_url) : (r.source_platform || "Web");
    r.image_url = await persistRemote(image);
    return r;
  }));
  const seen = new Map<string, number>();
  for (const r of out) if (r.image_url) seen.set(r.image_url, (seen.get(r.image_url) ?? 0) + 1);
  for (const r of out) if (r.image_url && (seen.get(r.image_url) ?? 0) > 1 && !/i\.ytimg|redd\.it/.test(r.image_url)) r.image_url = null;
  return out;
}

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const env = (...names: string[]) => names.map((n) => Deno.env.get(n)).find((v) => v && v.trim())?.trim() ?? "";
const READER_URL = env("READER_URL", "Reader_URL", "reader_url").replace(/\/$/, "");
const READER_SECRET = env("READER_SECRET", "Reader_SECRET", "Reader_Secret", "reader_secret");
const VIDEO_RE = /(tiktok\.com|instagram\.com|youtube\.com\/(shorts|watch)|youtu\.be|facebook\.com|fb\.watch|pin\.it|pinterest\.)/i;
const EXPIRING_IMG = /(tiktokcdn|cdninstagram|fbcdn|ibyteimg|muscdn)/i;

const SVC = () => ({ apikey: SB_SERVICE, Authorization: `Bearer ${SB_SERVICE}`, "content-type": "application/json" });
async function feedGet(method: string, limit = 150): Promise<any[]> {
  if (!SB_URL || !SB_SERVICE) return [];
  const r = await fetch(`${SB_URL}/rest/v1/discover_feed?method=eq.${method}&select=recipe,added_at&order=added_at.desc&limit=${limit}`, { headers: SVC() });
  if (!r.ok) return [];
  return (await r.json()).map((row: any) => ({ ...row.recipe, added_at: row.added_at }));
}
async function feedAdd(method: string, recipes: unknown[]): Promise<number> {
  if (!SB_URL || !SB_SERVICE || !recipes.length) return 0;
  const r = await fetch(`${SB_URL}/rest/v1/rpc/add_to_feed`, { method: "POST", headers: SVC(), body: JSON.stringify({ p_method: method, p_recipes: recipes }) });
  return r.ok ? Number(await r.json()) || 0 : 0;
}
async function cronKey(): Promise<string> {
  const r = await fetch(`${SB_URL}/rest/v1/app_config?key=eq.cron_key&select=value`, { headers: SVC() });
  return r.ok ? ((await r.json())?.[0]?.value ?? "") : "";
}

// ---- Reddit via Arctic Shift (free community mirror of Reddit, no key; Reddit's own API is closed to new apps) ----
const SUBS: Record<string, string[]> = {
  blackstone: ["blackstonegriddle", "Griddling"],
  smoker: ["smoking", "Traeger", "pelletgrills"],
  grill: ["grilling", "BBQ", "webergrills"],
  oven: ["recipes", "Cooking", "EatCheapAndHealthy"],
  stovetop: ["castiron", "recipes", "Cooking"],
  slowcooker: ["slowcooking", "crockpot"],
  cottage: ["HighProteinFoods", "fitmeals", "EatCheapAndHealthy"],
  xmas: ["Appetizers", "recipes", "Cooking"],
};
const AS = "https://arctic-shift.photon-reddit.com/api";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function asGet(url: string) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { "user-agent": "fire-and-fork/1.0 (personal meal planner)" } });
      if (r.status === 422 || r.status === 429) { await sleep(2500); continue; }
      if (!r.ok) return null;
      return (await r.json())?.data ?? null;
    } catch { await sleep(1500); }
  }
  return null;
}
function redditImage(p: any): string | null {
  const mm = p.media_metadata ? (Object.values(p.media_metadata)[0] as any) : null;
  const g = mm?.s?.u ?? null;
  if (g) return g.replace(/&amp;/g, "&");
  if (/i\.redd\.it|i\.imgur\.com/.test(p.url ?? "")) return p.url;
  const pv = p.preview?.images?.[0]?.source?.url;
  return pv ? pv.replace(/&amp;/g, "&") : null;
}
async function redditCandidates(method: string, exclude: Set<string>, big = false) {
  const after = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  const posts: any[] = [];
  for (const sub of SUBS[method] ?? []) {
    const d = await asGet(`${AS}/posts/search?subreddit=${sub}&after=${after}&sort=desc&limit=100`);
    if (d) posts.push(...d);
    await sleep(1200);
  }
  const good = posts
    .filter((p) => !p.over_18 && p.score >= 15 && !/\?\s*$/.test(p.title) && redditImage(p) && !exclude.has((p.title ?? "").toLowerCase()))
    .sort((a, b) => b.score - a.score).slice(0, big ? 12 : 8);
  for (const p of good) {
    const c = await asGet(`${AS}/comments/search?link_id=${p.id}&author=${encodeURIComponent(p.author)}&limit=8&fields=body,score`);
    p._op = (c ?? []).map((x: any) => x.body).join("\n---\n").slice(0, 1500);
    await sleep(400);
  }
  return good;
}

// ---- YouTube Data API: most-viewed cooking Shorts of the last 2 weeks ----
const YT_KEY = (() => { for (const n of ["YOUTUBE_API_KEY", "Youtube_API_Key", "youtube_api_key"]) { const v = Deno.env.get(n); if (v && v.trim()) return v.trim(); } return ""; })();
const YT_QUERIES: Record<string, string[]> = {
  blackstone: ["blackstone dinner recipe", "griddle dinner recipe"],
  smoker: ["smoker recipe", "pellet grill dinner"],
  grill: ["grill dinner recipe", "grilling recipe"],
  oven: ["sheet pan dinner", "oven baked dinner recipe"],
  stovetop: ["skillet dinner recipe", "one pan dinner recipe"],
  slowcooker: ["crockpot dinner recipe", "slow cooker dinner recipe"],
  cottage: ["cottage cheese recipe", "cottage cheese dinner"],
  xmas: ["christmas appetizer", "holiday appetizer recipe"],
};
async function youtubeCandidates(method: string, exclude: Set<string>) {
  if (!YT_KEY) return [];
  const after = new Date(Date.now() - 14 * 864e5).toISOString();
  const ids = new Set<string>();
  for (const q of YT_QUERIES[method] ?? []) {
    const r = await fetch(`https://www.googleapis.com/youtube/v3/search?part=id&type=video&videoDuration=short&order=viewCount&publishedAfter=${after}&maxResults=15&regionCode=US&relevanceLanguage=en&q=${encodeURIComponent(q)}&key=${YT_KEY}`);
    if (!r.ok) continue;
    for (const it of (await r.json()).items ?? []) ids.add(it.id.videoId);
  }
  if (!ids.size) return [];
  const v = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&id=${[...ids].join(",")}&key=${YT_KEY}`);
  if (!v.ok) return [];
  return ((await v.json()).items ?? [])
    .map((i: any) => ({ id: i.id, title: i.snippet.title, channel: i.snippet.channelTitle, desc: (i.snippet.description ?? "").slice(0, 1500), views: +(i.statistics.viewCount ?? 0), thumb: i.snippet.thumbnails?.high?.url ?? i.snippet.thumbnails?.medium?.url ?? `https://i.ytimg.com/vi/${i.id}/hqdefault.jpg` }))
    .filter((c: any) => !exclude.has(c.title.toLowerCase()))
    .sort((a: any, b: any) => b.views - a.views).slice(0, 20);
}
const fmtViews = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, "")}M views` : n >= 1e3 ? `${Math.round(n / 1e3)}K views` : `${n} views`;

async function storeImage(bytes: Uint8Array, type = "image/jpeg"): Promise<string | null> {
  if (!SB_URL || !SB_SERVICE) return null;
  const ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : "jpg";
  const path = `${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}.${ext}`;
  const r = await fetch(`${SB_URL}/storage/v1/object/recipe-images/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SB_SERVICE}`, apikey: SB_SERVICE, "content-type": type, "x-upsert": "true" },
    body: bytes,
  });
  return r.ok ? `${SB_URL}/storage/v1/object/public/recipe-images/${path}` : null;
}

async function persistRemote(url: string | null): Promise<string | null> {
  if (!url || !EXPIRING_IMG.test(url)) return url;
  try {
    const r = await fetch(url, { headers: { "user-agent": UA } });
    if (!r.ok) return url;
    const type = (r.headers.get("content-type") ?? "image/jpeg").split(";")[0];
    if (!type.startsWith("image/")) return url;
    return (await storeImage(new Uint8Array(await r.arrayBuffer()), type === "image/heic" ? "image/jpeg" : type)) ?? url;
  } catch { return url; }
}

function b64ToBytes(b64: string) {
  const bin = atob(b64); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function readVideo(url: string, infoOnly = false): Promise<any | null> {
  if (!READER_URL || !READER_SECRET) return null;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), infoOnly ? 25000 : 90000);
  try {
    const r = await fetch(`${READER_URL}/read`, {
      method: "POST", signal: ctl.signal,
      headers: { "content-type": "application/json", "x-reader-secret": READER_SECRET },
      body: JSON.stringify({ url, info_only: infoOnly }),
    });
    if (!r.ok) return { error: (await r.json().catch(() => ({})))?.detail ?? `Video reader error ${r.status}` };
    return await r.json();
  } catch (e) { return { error: (e as Error).name === "AbortError" ? "The video took too long to read" : (e as Error).message }; }
  finally { clearTimeout(t); }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

  try {
    const key = env("ANTHROPIC_API_KEY", "supabase-kitchen", "SUPABASE_KITCHEN", "supabase_kitchen");
    if (!key) return json({ error: "AI isn't set up yet: add an ANTHROPIC_API_KEY secret to the Supabase project's Edge Functions." }, 500);

    const body = await req.json();
    const webSearch = { type: "web_search_20250305", name: "web_search", max_uses: 5 };
    const webFetch = { type: "web_fetch_20250910", name: "web_fetch", max_uses: 4 };

    const search = async (method: string, extra: string, exclude: string[], big = false) => {
      const kind = method === "xmas" ? "holiday appetizer" : "dinner";
      const avoid = exclude.length ? ` Do NOT include any of these recipes the user already has: ${exclude.slice(0, 150).join("; ")}.` : "";
      const lanes = [
        "SOURCE: TikTok only. Search TikTok cooking videos (site:tiktok.com) with high view counts. source_url must be the exact tiktok.com/@creator/video/... URL shown in results.",
        "SOURCE: YouTube Shorts only. Search site:youtube.com/shorts for popular recipe Shorts with high view counts. source_url must be the youtube.com/shorts/... URL itself.",
        "BIG SOURCE: TikTok only, everyday creators. Search TikTok recipe hashtags (#dinnerideas, #easydinner, #whatsfordinner and cooker-specific tags) from the last few weeks, skipping the most famous creators. source_url must be the exact tiktok.com/@creator/video/... URL shown in results.",
        "SOURCE: Instagram Reels only. Search site:instagram.com/reel and viral-recipe roundup articles that link specific Reels. source_url must be the instagram.com/reel/... or instagram.com/p/... URL itself. Return fewer than 4 rather than using another site.",
        "BIG SOURCE: Pinterest only. Search site:pinterest.com for popular recipe pins with lots of saves. source_url must be the pinterest.com/pin/... URL itself. Return fewer than 4 rather than using another site.",
        "SOURCE: this month's trend roundups. Use 'viral/trending recipes' lists from TODAY, Delish, Allrecipes, Food & Wine and Tasty. source_url must be the individual recipe's own page that the list links to (or the creator's post it credits), never the list article itself; leave it empty if you can't find it.",
        "BIG SOURCE: the most popular recipes on top cooking sites and cooker brands (Allrecipes, Food Network, Delish, Hey Grill Hey, Traeger, Blackstone, Kitchn, Budget Bytes, Half Baked Harvest). Pick recipes with many ratings or reviews. source_url must be that recipe's own page.",
      ];
      if (READER_URL) fetch(`${READER_URL}/health`).catch(() => {});
      let laneErr = "";
      const runLane = async (lane: string) => {
        const system = `You find ${kind} recipes that are popular right now. Today is ${new Date().toDateString()}. ${big ? "Include proven viral favorites from the last two years, not only this month's trends." : "Prefer recipes trending in the last few weeks."} Use web search to find real, specific recipes. Only use URLs that appeared in your search results. Return ONLY JSON inside <json></json> tags: an array of 4 recipe objects. If the named source has fewer than 4 good matches, return fewer rather than substituting another source.\n${RECIPE_SCHEMA}`;
        const user = `${lane}\nFind 4 ${kind} recipes cooked on: ${METHOD_LABEL[method]}.${extra ? ` The user is in the mood for: ${extra}.` : ""}${avoid} Mix proteins and styles. Include full ingredients and steps for each.`;
        try { const out = await parseOrRepair(key, await callClaude(key, system, user, [webSearch])); return Array.isArray(out) ? out : [out]; }
        catch (e) { laneErr = (e as Error).message; return []; }
      };
      const redditLane = async () => {
        if (extra) return [];
        try {
          const cands = await redditCandidates(method, new Set(exclude.map((t) => t.toLowerCase())), big);
          if (!cands.length) return [];
          const listing = cands.map((p, i) => `#${i} r/${p.subreddit} \u2014 ${p.score} upvotes \u2014 "${p.title}"\nPost: ${(p.selftext ?? "").slice(0, 800)}\nPoster's comments: ${p._op || "(none)"}`).join("\n\n");
          const system = `You turn popular Reddit cooking posts into recipes. Only use posts that show an actual ${kind} dish cooked on: ${METHOD_LABEL[method]}. Skip questions, equipment, cleaning, and non-${kind} posts. Base each recipe on what the poster said they did; fill normal ingredients and steps for that dish where the post is brief. Return ONLY JSON inside <json></json> tags: an array of up to ${big ? 6 : 4} recipe objects, each with an extra "post_index" (the # number). Leave source_url, source_platform and why_viral as "".\n${RECIPE_SCHEMA}`;
          const out = await parseOrRepair(key, await callClaude(key, system, listing, []));
          return (Array.isArray(out) ? out : [out]).filter((r) => cands[r?.post_index]).map((r) => {
            const p = cands[r.post_index];
            delete r.post_index;
            return { ...r, source_url: `https://www.reddit.com${p.permalink}`, source_platform: "Reddit", why_viral: `${p.score.toLocaleString()} upvotes on r/${p.subreddit}`, _img: redditImage(p) };
          });
        } catch (e) { laneErr = laneErr || (e as Error).message; return []; }
      };
      const youtubeLane = async () => {
        if (!YT_KEY) return [];
        try {
          const cands = await youtubeCandidates(method, new Set(exclude.map((t) => t.toLowerCase())));
          if (!cands.length) return [];
          const listing = cands.map((c: any, i: number) => `#${i} ${c.views} views \u2014 "${c.title}" by ${c.channel}\nDescription: ${c.desc || "(none)"}`).join("\n\n");
          const system = `You turn popular YouTube cooking Shorts into recipes. Only use videos that are clearly a specific ${kind} dish cooked on: ${METHOD_LABEL[method]}${extra ? `, matching: ${extra}` : ""}. Skip ${method === "xmas" ? "cookies, desserts, drinks" : "breakfast, desserts, snacks"}, vague titles and non-food videos. Use the description's recipe when it has one; otherwise write the standard ingredients and steps for the named dish. Return ONLY JSON inside <json></json> tags: an array of up to ${big ? 6 : 5} recipe objects, each with an extra "video_index" (the # number). Leave source_url, source_platform and why_viral as "".\n${RECIPE_SCHEMA}`;
          const out = await parseOrRepair(key, await callClaude(key, system, listing, []));
          return (Array.isArray(out) ? out : [out]).filter((r) => cands[r?.video_index]).map((r) => {
            const c = cands[r.video_index];
            delete r.video_index;
            return { ...r, source_url: `https://www.youtube.com/shorts/${c.id}`, source_platform: "YouTube", why_viral: fmtViews(c.views), _img: c.thumb, _skipCheck: true };
          });
        } catch (e) { laneErr = laneErr || (e as Error).message; return []; }
      };
      // weekly pulls use the core lanes; the one-time library fill ("big") adds the extra ones
      const activeLanes = lanes.filter((l) => (big || !l.startsWith("BIG ")) && !(YT_KEY && l.startsWith("SOURCE: YouTube"))).map((l) => l.replace(/^BIG /, ""));
      const results = (await Promise.all([...activeLanes.map(runLane), redditLane(), youtubeLane()])).flat();
      const seen = new Set(exclude.map((t) => t.toLowerCase()));
      const unique = results.filter((r) => r?.title && !seen.has(r.title.toLowerCase()) && seen.add(r.title.toLowerCase()))
        .map((r) => ({ ...r, method: ["cottage", "xmas"].includes(method) ? method : (METHOD_LABEL[r.method] && !["cottage", "xmas"].includes(r.method) ? r.method : method) }));
      if (!unique.length) throw new Error(laneErr || "No new recipes came back. Try again.");
      return await enrich(unique);
    };

    if (body.action === "discover") {
      // Cost control: the app only reads the saved feed. New recipes come from the Sunday job alone.
      const method = METHOD_LABEL[body.method] && body.method !== "any" ? body.method : "blackstone";
      if (body.more || body.query) return json({ error: "New recipes are added every Sunday." }, 403);
      return json({ recipes: await feedGet(method, 300) });
    }

    if (body.action === "refresh") {
      // weekly job: add new recipes on top of the cooker's feed, keep everything already there
      if (!body.cron_key || body.cron_key !== (await cronKey())) return json({ error: "Not allowed" }, 401);
      const method = METHOD_LABEL[body.method] && body.method !== "any" ? body.method : "";
      if (!method) return json({ error: "Unknown cooker" }, 400);
      const feed = await feedGet(method, 400);
      const fresh = await search(method, "", feed.map((r) => r.title), !!body.big);
      const added = await feedAdd(method, fresh);
      return json({ ok: true, method, added });
    }

    if (body.action === "fix_images") {
      // one-off repair: re-pick photos for feed recipes that came from list articles or got a logo / shared photo
      if (!body.cron_key || body.cron_key !== (await cronKey())) return json({ error: "Not allowed" }, 401);
      const rows: any[] = await (await fetch(`${SB_URL}/rest/v1/discover_feed?select=id,recipe`, { headers: SVC() })).json();
      const count = new Map<string, number>();
      for (const x of rows) { const i = x.recipe?.image_url; if (i) count.set(i, (count.get(i) ?? 0) + 1); }
      const bad = rows.filter((x) => { const rc = x.recipe ?? {}; const i = rc.image_url ?? "";
        return (rc.source_url && isRoundup(rc.source_url)) || (!i && rc.source_url) || (i && JUNK_IMG.test(i)) || (i && (count.get(i) ?? 0) > 1 && !/i\.ytimg|redd\.it/.test(i)); });
      const fixed: any[] = [];
      for (let k = 0; k < bad.length; k += 6) {
        await Promise.all(bad.slice(k, k + 6).map(async (x) => {
          const rc = x.recipe; let img: string | null = null;
          const yt = (rc.source_url ?? "").match(/(?:youtube\.com\/(?:shorts\/|watch\?v=|embed\/)|youtu\.be\/)([\w-]{11})/);
          if (yt) img = `https://i.ytimg.com/vi/${yt[1]}/hqdefault.jpg`;
          else if (rc.source_url && isRoundup(rc.source_url)) img = await roundupImage(rc.source_url, rc.title ?? "");
          else if (rc.source_url) img = (await pageImage(rc.source_url)).image;
          if (img && (JUNK_IMG.test(img) || ((count.get(img) ?? 0) > 1 && !yt))) img = null;
          img = img ? await persistRemote(img) : null;
          await fetch(`${SB_URL}/rest/v1/discover_feed?id=eq.${x.id}`, { method: "PATCH", headers: SVC(), body: JSON.stringify({ recipe: { ...rc, image_url: img } }) });
          fixed.push({ title: rc.title, image: img ? "found" : "none" });
        }));
      }
      return json({ checked: rows.length, fixed });
    }

    if (body.action === "wake") {
      if (READER_URL) fetch(`${READER_URL}/health`).catch(() => {});
      return json({ ok: true, video_reader: !!READER_URL });
    }

    if (body.action === "import" && VIDEO_RE.test((body.url ?? "").toString()) && READER_URL) {
      const url = (body.url ?? "").toString().trim();
      const pasted = (body.text ?? "").toString().slice(0, 8000);
      const v = await readVideo(url);
      if (v && !v.error && (v.frames?.length || v.transcript || v.subtitles || v.description)) {
        const frames: string[] = (v.frames ?? []).slice(0, 8);
        const linked = (v.description ?? "").match(/https?:\/\/[^\s)]+/g)?.filter((u: string) => !VIDEO_RE.test(u)).slice(0, 3) ?? [];
        const system = `You write a clean, complete dinner recipe from a cooking video. You get the post caption/description, the platform's subtitles, a speech transcript, and ${frames.length} frames from the video in order (numbered from 0). Read any ingredient lists, amounts or temperatures shown as on-screen text in the frames. Priority for amounts: (1) a written recipe the creator links in the description — use web_fetch on it, its exact amounts win; (2) amounts written in the caption or on screen; (3) amounts said out loud. Never invent amounts. Return ONLY JSON inside <json></json> tags: one recipe object, plus "photo_frame": the index of the frame that best shows the finished dish (or null if none is usable).\n${RECIPE_SCHEMA}`;
        const content: unknown[] = [{
          type: "text",
          text: [
            `Video link: ${v.webpage_url || url}`,
            `Platform: ${v.platform}. Creator: ${v.uploader}. Title: ${v.title}`,
            v.description && `Caption / description:\n${v.description.slice(0, 6000)}`,
            linked.length ? `Links in the description (may be the creator's written recipe): ${linked.join(" ")}` : "",
            v.subtitles && `Platform subtitles:\n${v.subtitles.slice(0, 8000)}`,
            v.transcript && `Speech transcript:\n${v.transcript.slice(0, 8000)}`,
            pasted && `Text the user pasted:\n${pasted}`,
            `Main cooking method hint: ${body.method ?? "detect it"}.`,
          ].filter(Boolean).join("\n\n"),
        }];
        frames.forEach((f, i) => {
          content.push({ type: "text", text: `Frame ${i}:` });
          content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: f } });
        });
        const tools = linked.length ? [webFetch] : [];
        const recipe = await parseOrRepair(key, await callClaude(key, system, content, tools));
        recipe.source_url = recipe.source_url || v.webpage_url || url;
        recipe.source_platform = recipe.source_platform || v.platform;
        let image: string | null = null;
        const idx = Number.isInteger(recipe.photo_frame) ? recipe.photo_frame : null;
        if (idx !== null && frames[idx]) image = await storeImage(b64ToBytes(frames[idx]));
        if (!image && v.thumbnail) image = await persistRemote(v.thumbnail) ?? v.thumbnail;
        recipe.image_url = image;
        delete recipe.photo_frame;
        recipe.read_from = ["video", v.transcript ? "speech" : "", frames.length ? "on-screen text" : ""].filter(Boolean).join(", ");
        return json({ recipe });
      }
      // fall through to the caption-based import below when the reader can't open the video
      body.reader_note = v?.error ?? "";
    }

    if (body.action === "import") {
      const url = (body.url ?? "").toString().trim();
      const pasted = (body.text ?? "").toString().slice(0, 8000);
      let context = "";
      if (url && /tiktok\.com/.test(url)) context = (await tiktokCaption(url)) ?? "";
      const system = `You turn a recipe link, social video, or pasted caption into a clean, complete recipe. Use web_fetch to read the URL. If the page is a TikTok/Instagram post with only a partial caption, use web search to find the full written recipe from the same creator or a faithful write-up. Return ONLY JSON inside <json></json> tags: a single recipe object.\n${RECIPE_SCHEMA}`;
      const user = [
        url && `Link: ${url}`,
        context && `Post info: ${context}`,
        pasted && `Pasted text from the user:\n${pasted}`,
        `Main cooking method hint: ${body.method ?? "detect it"}.`,
      ].filter(Boolean).join("\n\n");
      const text = await callClaude(key, system, user, [webFetch, webSearch]);
      const recipe = await parseOrRepair(key, text);
      if (url && !recipe.source_url) recipe.source_url = url;
      const [r2] = await enrich([recipe]);
      if (!r2.image_url && url && url !== r2.source_url) r2.image_url = (await pageImage(url)).image;
      if (!r2.source_url && url) r2.source_url = url;
      if (body.reader_note) r2.read_from = `caption only (${body.reader_note})`;
      return json({ recipe: r2 });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
