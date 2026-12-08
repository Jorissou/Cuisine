-- Appli Cuisine : liste partagée par foyer (déjà appliqué sur le projet Supabase).
-- Chaque compte appartient à un foyer ; les données (cuisine_docs) appartiennent au foyer.
create table if not exists public.cuisine_foyers (id uuid primary key default gen_random_uuid(), code text not null unique, created_at timestamptz not null default now());
create table if not exists public.cuisine_membres (user_id uuid primary key references auth.users(id) on delete cascade, foyer_id uuid not null references public.cuisine_foyers(id) on delete cascade, joined_at timestamptz not null default now());
alter table public.cuisine_foyers enable row level security;
alter table public.cuisine_membres enable row level security;
revoke all on public.cuisine_foyers from anon, authenticated;
revoke all on public.cuisine_membres from anon, authenticated;
-- Fonctions (security definer) : cuisine_nouveau_code(), cuisine_foyer_actuel(), cuisine_mon_foyer(),
-- cuisine_rejoindre(code), cuisine_quitter(), cuisine_infos_foyer()
-- cuisine_docs : clé (foyer_id, coll, id), lecture/écriture permises si foyer_id = cuisine_foyer_actuel().
