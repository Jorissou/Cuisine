// Fonction Supabase « Cuisine » : recettes avec l'IA gratuite de Google (Gemini) et rappel du congélateur.
// Secret à renseigner : GEMINI_API_KEY (gratuite sur aistudio.google.com). Plus aucun appel à l'API Anthropic payante.
// Les clés du rappel se créent toutes seules au premier usage (table privée cuisine_push_config).
import webpush from "npm:web-push@3.6.7";
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 3 });
const SUPA = Deno.env.get("SUPABASE_URL")!;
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

/* ---------- IA gratuite : Google Gemini (clé gratuite GEMINI_API_KEY) ---------- */
const GEMINI_MODELS = ["gemini-flash-latest", "gemini-flash-lite-latest", "gemini-2.5-flash", "gemini-2.0-flash"];
async function askGemini(prompt: string) {
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) throw new Error("Clé Gemini manquante : ajoute GEMINI_API_KEY dans les secrets Supabase");
  let last = "";
  for (const m of GEMINI_MODELS) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt.slice(0, 12000) }] }], generationConfig: { responseMimeType: "application/json", temperature: 0.9 } }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return (j.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || "").join("");
    last = j?.error?.message || String(r.status);
    if (r.status === 400 || r.status === 401 || r.status === 403) throw new Error("IA : " + last);
    if (r.status === 429) throw new Error("L'IA gratuite est très demandée, réessaie dans une minute.");
  }
  throw new Error("IA : " + last);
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

    // IA payante et photos coupées : plus aucun appel à l'API Anthropic
    if (action === "ia" && req.method === "POST") {
      const { prompt } = await req.json();
      if (!prompt || typeof prompt !== "string") return json({ error: "demande vide" }, 400);
      return json({ text: await askGemini(prompt) });
    }
    if (action === "photo") return json({ url: null, off: true });
    if (action === "test" && req.method === "POST") {
      const subs = await sql`select endpoint, user_id::text as user_id, sub, days_before from public.cuisine_push_subs where user_id = ${uid}`;
      return json(await sendTo(subs as unknown as Sub[], parisNow().date, true));
    }
    return json({ error: "action inconnue" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
