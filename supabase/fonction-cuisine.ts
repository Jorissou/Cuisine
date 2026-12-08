// Fonction Supabase « Cuisine » : recettes de l'IA, photos des plats et rappel du congélateur.
// Secrets à renseigner dans Supabase > Edge Functions > Secrets :
//   ANTHROPIC_API_KEY (recettes)  ·  PEXELS_API_KEY (photos, facultatif : sans elle, Openverse puis Wikimedia Commons)
// Les clés du rappel se créent toutes seules au premier usage (table privée cuisine_push_config).
import webpush from "npm:web-push@3.6.7";
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 3 });
const SUPA = Deno.env.get("SUPABASE_URL")!;
const MODEL = "claude-sonnet-5-5";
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

/* ---------- Photos : Pexels si une clé existe, sinon Openverse puis Wikimedia Commons (sans clé) ---------- */
const UA = { "User-Agent": "CuisineApp/1.0 (https://jorissou.github.io/Cuisine/)" };
type Ph = { url: string; author: string; link: string; source: string };
async function pexels(q: string): Promise<Ph[]> {
  const key = Deno.env.get("PEXELS_API_KEY");
  if (!key) return [];
  const r = await fetch("https://api.pexels.com/v1/search?per_page=10&orientation=landscape&query=" + encodeURIComponent(q), { headers: { Authorization: key } });
  if (!r.ok) return [];
  const j = await r.json();
  return (j.photos || []).map((p: any) => ({ url: p.src?.large || p.src?.medium, author: p.photographer || "", link: p.url || "", source: "Pexels" }));
}
async function openverse(q: string): Promise<Ph[]> {
  const r = await fetch("https://api.openverse.org/v1/images/?page_size=12&mature=false&category=photograph&q=" + encodeURIComponent(q), { headers: UA });
  if (!r.ok) return [];
  const j = await r.json();
  return (j.results || []).filter((p: any) => p.url && /^https:/.test(p.url))
    .map((p: any) => ({ url: p.url, author: p.creator || "", link: p.foreign_landing_url || "", source: p.provider === "flickr" ? "Flickr" : "Openverse" }));
}
async function commons(q: string): Promise<Ph[]> {
  const u = "https://commons.wikimedia.org/w/api.php?action=query&format=json&generator=search&gsrnamespace=6&gsrlimit=10&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=1024&gsrsearch=" + encodeURIComponent(q + " filetype:bitmap");
  const r = await fetch(u, { headers: UA });
  if (!r.ok) return [];
  const j = await r.json();
  return Object.values(j.query?.pages || {}).sort((a: any, b: any) => a.index - b.index)
    .map((p: any) => { const i = p.imageinfo?.[0] || {}; const a = String(i.extmetadata?.Artist?.value || "").replace(/<[^>]*>/g, "").trim();
      return { url: i.thumburl || i.url, author: a.slice(0, 60), link: i.descriptionurl || "", source: "Wikimedia" }; })
    .filter((p: Ph) => p.url && /^https:/.test(p.url));
}
// recherches de plus en plus simples : description complète, puis mots clés, puis 2 mots
const STOP = new Set(["with", "and", "of", "in", "on", "the", "a", "an", "au", "aux", "a", "et", "de", "du", "des", "la", "le", "les", "en", "sauce", "style", "homemade", "easy", "creamy", "simple"]);
function candidates(q: string) {
  const w = q.toLowerCase().replace(/[^a-z0-9àâçéèêëîïôûùüÿœ ]/gi, " ").split(/\s+/).filter(Boolean);
  const k = w.filter((x) => !STOP.has(x));
  const list = [q, k.join(" "), k.slice(0, 3).join(" "), k.slice(0, 2).join(" "), k.slice(-2).join(" "), k[0] && k[0] + " dish"];
  return [...new Set(list.filter((x) => x && x.trim().length > 2))];
}
async function photo(q: string, i = 0) {
  for (const c of candidates(q)) {
    let list = await pexels(c);
    if (!list.length) list = await openverse(c);
    if (!list.length) list = await commons(c);
    if (list.length) return list[Math.abs(i) % list.length];
  }
  return { url: null };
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
      return json(await photo(q, Number(new URL(req.url).searchParams.get("i")) || 0));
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
