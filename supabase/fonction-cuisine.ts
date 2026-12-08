// Fonction Supabase « Cuisine » : recettes de l'IA, photos des plats et rappel du congélateur.
// Secrets à renseigner dans Supabase > Edge Functions > Secrets :
//   ANTHROPIC_API_KEY (recettes)  ·  PEXELS_API_KEY (photos, facultatif : sans elle, Openverse puis Wikimedia Commons)
// Les clés du rappel se créent toutes seules au premier usage (table privée cuisine_push_config).
import webpush from "npm:web-push@3.6.7";
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 3 });
const SUPA = Deno.env.get("SUPABASE_URL")!;
const MODEL = "claude-sonnet-5-5";
const VISION_MODEL = "claude-haiku-5-5";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function who(req: Request): Promise<string | null> {
  const r = await fetch(SUPA + "/auth/v1/user", {
    headers: { apikey: req.headers.get("apikey") || Deno.env.get("SUPABASE_ANON_KEY") || "", Authorization: req.headers.get("authorization") || "" },
  });
  const u = r.ok ? await r.json() : null;
  return u?.id || null;
}

/* ---------- IA : recettes ---------- */
async function askClaude(prompt: string) {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) throw new Error("Clé Anthropic manquante dans les secrets Supabase");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 3000, messages: [{ role: "user", content: prompt.slice(0, 12000) }] }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error("IA : " + (j?.error?.message || r.status));
  return (j.content || []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("");
}

/* ---------- Photos : recherche (Pexels si clé, Openverse, Wikimedia Commons), puis l'IA garde celles qui montrent vraiment le plat ---------- */
const UA = { "User-Agent": "CuisineApp/1.0 (https://jorissou.github.io/Cuisine/)" };
type Ph = { url: string; thumb: string; author: string; link: string; source: string };
async function getJson(u: string, headers: Record<string, string>) {
  try { const r = await fetch(u, { headers, signal: AbortSignal.timeout(8000) }); return r.ok ? await r.json() : null; } catch { return null; }
}
async function pexels(q: string): Promise<Ph[]> {
  const key = Deno.env.get("PEXELS_API_KEY");
  if (!key) return [];
  const j = await getJson("https://api.pexels.com/v1/search?per_page=8&orientation=landscape&query=" + encodeURIComponent(q), { Authorization: key });
  return (j?.photos || []).map((p: any) => ({ url: p.src?.large || p.src?.medium, thumb: p.src?.small || p.src?.medium, author: p.photographer || "", link: p.url || "", source: "Pexels" }));
}
async function openverse(q: string): Promise<Ph[]> {
  const j = await getJson("https://api.openverse.org/v1/images/?page_size=8&mature=false&category=photograph&q=" + encodeURIComponent(q), UA);
  return (j?.results || []).filter((p: any) => p.url && /^https:/.test(p.url))
    .map((p: any) => ({ url: p.url, thumb: p.provider === "flickr" ? String(p.url).replace(/_b\.jpg$/, "_n.jpg") : (p.thumbnail || p.url), author: p.creator || "", link: p.foreign_landing_url || "", source: p.provider === "flickr" ? "Flickr" : "Openverse" }));
}
async function commons(q: string): Promise<Ph[]> {
  const j = await getJson("https://commons.wikimedia.org/w/api.php?action=query&format=json&generator=search&gsrnamespace=6&gsrlimit=8&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=1024&gsrsearch=" + encodeURIComponent(q + " filetype:bitmap"), UA);
  return Object.values(j?.query?.pages || {}).sort((a: any, b: any) => a.index - b.index)
    .map((p: any) => { const i = p.imageinfo?.[0] || {}; const a = String(i.extmetadata?.Artist?.value || "").replace(/<[^>]*>/g, "").trim();
      const t = (i.thumburl || "").replace(/\/\d+px-/, "/500px-");
      return { url: i.thumburl || i.url, thumb: t || i.thumburl || i.url, author: a.slice(0, 60), link: i.descriptionurl || "", source: "Wikimedia" }; })
    .filter((p: Ph) => p.url && /^https:/.test(p.url));
}
const STOP = new Set(["with", "and", "of", "in", "on", "the", "a", "an", "au", "aux", "et", "de", "du", "des", "la", "le", "les", "en", "sauce", "style", "homemade", "easy", "creamy", "simple"]);
function candidates(q: string) {
  const w = q.toLowerCase().replace(/[^a-z0-9àâçéèêëîïôûùüÿœ ]/gi, " ").split(/\s+/).filter(Boolean);
  const k = w.filter((x) => !STOP.has(x));
  const list = [q, k.join(" "), k.slice(0, 2).join(" "), k.slice(-2).join(" ")];
  return [...new Set(list.filter((x) => x && x.trim().length > 2))];
}
async function gather(q: string) {
  const seen = new Set<string>(), out: Ph[] = [];
  for (const c of candidates(q)) {
    const [a, b, d] = await Promise.all([pexels(c), commons(c), openverse(c)]);
    for (const p of [...a, ...b, ...d]) if (!seen.has(p.url)) { seen.add(p.url); out.push(p); }
    if (out.length >= 10) break;
  }
  return out.slice(0, 12);
}
function b64(buf: Uint8Array) { let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000)); return btoa(s); }
async function thumbData(p: Ph) {
  try {
    const r = await fetch(p.thumb, { headers: UA, signal: AbortSignal.timeout(6000) });
    if (!r.ok) (dbg.codes ||= [] as unknown[] as any).push(r.status);
    const t = (r.headers.get("content-type") || "").split(";")[0];
    if (!r.ok || !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(t)) return null;
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.length > 3_000_000) return null;
    return { type: t, data: b64(buf) };
  } catch { return null; }
}
// L'IA regarde les photos et renvoie, dans l'ordre, celles qui montrent vraiment le plat
const dbg: Record<string, unknown> = {};
async function pick(list: Ph[], dish: string): Promise<Ph[]> {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key || !list.length) return list;
  const imgs = await Promise.all(list.map(thumbData));
  const ok = list.map((p, i) => ({ p, d: imgs[i] })).filter((x) => x.d);
  dbg.trouvees = list.length; dbg.telechargees = ok.length; dbg.echecs = list.filter((_, i) => !imgs[i]).map((p) => p.thumb).slice(0, 5);
  if (!ok.length) return [];
  const content: unknown[] = [];
  ok.forEach((x, i) => { content.push({ type: "text", text: `Photo ${i}:` }); content.push({ type: "image", source: { type: "base64", media_type: x.d!.type, data: x.d!.data } }); });
  content.push({ type: "text", text: `Plat recherché : « ${dish} ». Garde seulement les photos où l'on voit clairement ce plat (ou un plat très proche) prêt à manger, en sujet principal : pas de personne au premier plan, pas d'ingrédients crus seuls, pas de texte ou de menu. Réponds uniquement avec ce JSON : {"ok":[numéros du meilleur au moins bon]} ; {"ok":[]} si aucune ne convient.` });
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: VISION_MODEL, max_tokens: 1500, messages: [{ role: "user", content }] }),
    });
    const j = await r.json();
    if (!r.ok) { dbg.erreur_ia = JSON.stringify(j).slice(0, 300); console.error("tri des photos :", r.status, dbg.erreur_ia); return []; }
    const t = (j.content || []).map((c: any) => c.text || "").join("");
    dbg.reponse_ia = t.slice(0, 300); dbg.fin = j.stop_reason; dbg.blocs = (j.content || []).map((c: any) => c.type); dbg.modele = j.model;
    const m = t.match(/\{[\s\S]*\}/);
    const idx: number[] = m ? (JSON.parse(m[0]).ok || []) : [];
    return idx.filter((i) => Number.isInteger(i) && ok[i]).map((i) => ok[i].p);
  } catch (e) { console.error("tri des photos :", String(e)); return []; }
}
async function photo(q: string, dish: string, i = 0) {
  const good = await pick(await gather(q), dish || q);
  if (!good.length) return { url: null };
  const p = good[Math.abs(i) % good.length];
  return { url: p.url, author: p.author, link: p.link, source: p.source, count: good.length };
}

/* ---------- Rappel du congélateur ---------- */
type Cfg = { public_key: string; private_key: string; cron_token: string };
async function config(): Promise<Cfg> {
  let rows = await sql`select public_key, private_key, cron_token from public.cuisine_push_config where id = 1`;
  if (!rows.length || !rows[0].public_key) {
    const k = webpush.generateVAPIDKeys();
    await sql`insert into public.cuisine_push_config (id, public_key, private_key, cron_token)
              values (1, ${k.publicKey}, ${k.privateKey}, ${crypto.randomUUID()})
              on conflict (id) do update set public_key = excluded.public_key, private_key = excluded.private_key, cron_token = excluded.cron_token
              where public.cuisine_push_config.public_key is null`;
    rows = await sql`select public_key, private_key, cron_token from public.cuisine_push_config where id = 1`;
  }
  return rows[0] as unknown as Cfg;
}
const norm = (s: unknown) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim().replace(/s$/, "");
const same = (a: unknown, b: unknown) => { const x = norm(a), y = norm(b); return x === y || (x.length > 2 && y.length > 2 && (x.includes(y) || y.includes(x))); };
const MOIS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];

async function thawMessage(userId: string, date: string, daysBefore: number) {
  const rows = await sql`select coll, id, data from public.cuisine_docs where foyer_id = (select foyer_id from public.cuisine_membres where user_id = ${userId}) and not deleted and coll in ('aliments','plats','planning')`;
  const frozen = rows.filter((r) => r.coll === "aliments" && r.data?.cat === "surgele").map((r) => String(r.data.name));
  const plats = new Map(rows.filter((r) => r.coll === "plats").map((r) => [r.id, r.data]));
  const lines: string[] = [];
  for (const m of ["midi", "soir"]) {
    const s = rows.find((r) => r.coll === "planning" && r.id === date + "_" + m);
    const p = s && plats.get(s.data?.plat);
    if (!p) continue;
    const items = [...new Set((p.ings || []).map((g: { n: string }) => frozen.find((f) => same(f, g.n))).filter(Boolean))];
    if (items.length) lines.push(`${m === "midi" ? "Midi" : "Soir"} (${p.name}) : ${items.join(", ")}`);
  }
  if (!lines.length) return null;
  const d = new Date(date + "T12:00:00Z");
  const quand = daysBefore === 0 ? "Aujourd'hui" : daysBefore === 1 ? "Demain" : `Le ${d.getUTCDate()} ${MOIS[d.getUTCMonth()]}`;
  return { title: "À sortir du congélateur", body: `${quand} — ${lines.join(" · ")}` };
}

type Sub = { endpoint: string; user_id: string; sub: unknown; days_before: number };
async function sendTo(subs: Sub[], today: string, test: boolean) {
  const cfg = await config();
  webpush.setVapidDetails("https://jorissou.github.io/Cuisine/", cfg.public_key, cfg.private_key);
  let sent = 0;
  const errors: string[] = [];
  for (const s of subs) {
    const target = addDays(today, s.days_before);
    let msg = await thawMessage(s.user_id, target, s.days_before);
    if (!msg && test) msg = { title: "Rappel du congélateur", body: "Test réussi : rien à sortir du congélateur pour l'instant." };
    if (!test) await sql`update public.cuisine_push_subs set last_sent = ${today} where endpoint = ${s.endpoint}`;
    if (!msg) continue;
    try {
      await webpush.sendNotification(s.sub as any, JSON.stringify(msg), { TTL: 6 * 3600 });
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await sql`delete from public.cuisine_push_subs where endpoint = ${s.endpoint}`;
      else errors.push(String(code || (e as Error).message));
    }
  }
  return { sent, subscriptions: subs.length, errors };
}
function addDays(date: string, n: number) {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function parisNow() {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const g = (t: string) => p.find((x) => x.type === t)?.value || "";
  return { min: Number(g("hour")) * 60 + Number(g("minute")), date: g("year") + "-" + g("month") + "-" + g("day") };
}
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const action = new URL(req.url).searchParams.get("action");
  try {
    if (action === "key") return json({ publicKey: (await config()).public_key });
    if (action === "debugphoto") {
      const cfg = await config();
      if (req.headers.get("x-cron-token") !== cfg.cron_token) return json({ error: "interdit" }, 403);
      const u = new URL(req.url).searchParams;
      for (const k of Object.keys(dbg)) delete dbg[k];
      const res = await photo(u.get("q") || "bacon pasta", u.get("n") || "", 0);
      return json({ res, dbg });
    }

    if (action === "cron" && req.method === "POST") {
      const cfg = await config();
      if (req.headers.get("x-cron-token") !== cfg.cron_token) return json({ error: "interdit" }, 403);
      const now = parisNow();
      const all = await sql`select endpoint, user_id::text as user_id, sub, remind_at, days_before from public.cuisine_push_subs
                            where last_sent is distinct from ${now.date}::date`;
      const due = all.filter((r) => { const d = now.min - minutes(String(r.remind_at)); return d >= 0 && d < 30; });
      return json(await sendTo(due as unknown as Sub[], now.date, false));
    }

    // tout le reste demande d'être connecté à l'appli
    const uid = await who(req);
    if (!uid) return json({ error: "non connecté" }, 401);

    if (action === "ia" && req.method === "POST") {
      const { prompt } = await req.json();
      if (!prompt || typeof prompt !== "string") return json({ error: "demande vide" }, 400);
      return json({ text: await askClaude(prompt) });
    }
    if (action === "photo") {
      const q = new URL(req.url).searchParams.get("q") || "";
      if (!q) return json({ url: null });
      const u = new URL(req.url).searchParams;
      return json(await photo(q, u.get("n") || "", Number(u.get("i")) || 0));
    }
    if (action === "test" && req.method === "POST") {
      const subs = await sql`select endpoint, user_id::text as user_id, sub, days_before from public.cuisine_push_subs where user_id = ${uid}`;
      return json(await sendTo(subs as unknown as Sub[], parisNow().date, true));
    }
    return json({ error: "action inconnue" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
