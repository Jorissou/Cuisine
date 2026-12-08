-- Appli Cuisine : tables à elle (séparées de Budget et de Camion). Déjà appliqué sur le projet Supabase.
create table if not exists public.cuisine_docs (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  coll text not null,
  id text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  deleted boolean not null default false,
  primary key (user_id, coll, id)
);
alter table public.cuisine_docs enable row level security;
create policy "cuisine docs: lecture" on public.cuisine_docs for select using (auth.uid() = user_id);
create policy "cuisine docs: ajout" on public.cuisine_docs for insert with check (auth.uid() = user_id);
create policy "cuisine docs: modification" on public.cuisine_docs for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "cuisine docs: suppression" on public.cuisine_docs for delete using (auth.uid() = user_id);
grant select, insert, update, delete on public.cuisine_docs to authenticated;

create table if not exists public.cuisine_push_subs (
  endpoint text primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  sub jsonb not null,
  remind_at text not null default '18:00',
  days_before int not null default 1,
  last_sent date,
  created_at timestamptz not null default now()
);
alter table public.cuisine_push_subs enable row level security;
create policy "cuisine abonnements: lecture" on public.cuisine_push_subs for select using (auth.uid() = user_id);
create policy "cuisine abonnements: ajout" on public.cuisine_push_subs for insert with check (auth.uid() = user_id);
create policy "cuisine abonnements: modification" on public.cuisine_push_subs for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "cuisine abonnements: suppression" on public.cuisine_push_subs for delete using (auth.uid() = user_id);
grant select, insert, update, delete on public.cuisine_push_subs to authenticated;

create table if not exists public.cuisine_push_config (id int primary key default 1, public_key text, private_key text, cron_token text);
alter table public.cuisine_push_config enable row level security;
revoke all on public.cuisine_push_config from anon, authenticated;

-- Réveil toutes les 5 minutes : la fonction envoie le rappel du congélateur aux téléphones dont l'heure est arrivée
select cron.unschedule(jobname) from cron.job where jobname = 'cuisine-rappel';
select cron.schedule('cuisine-rappel', '*/5 * * * *', $$
  select net.http_post(
    url := 'https://oazgpzpjdtpekgpyqtnr.supabase.co/functions/v1/Cuisine?action=cron',
    headers := jsonb_build_object('Content-Type','application/json','x-cron-token',(select cron_token from public.cuisine_push_config where id = 1)),
    body := '{}'::jsonb
  );
$$);
