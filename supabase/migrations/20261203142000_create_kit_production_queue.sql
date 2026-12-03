-- Private workflow: access only through authenticated admin server actions.
create table if not exists public.kit_production_queue (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(trim(title)) between 1 and 180),
  artist text not null default '' check (length(artist) <= 180),
  title_key text not null unique check (length(title_key) between 1 and 180),
  status text not null default 'planned' check (status in ('planned','recording','uploaded','preparing','review','published','archived')),
  source text not null default 'manual' check (source in ('manual','poll','request','search','harpa','classic','external')),
  kit_id uuid references public.kits(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.kit_production_queue enable row level security;
revoke all on public.kit_production_queue from public, anon, authenticated;
grant select,insert,update on public.kit_production_queue to service_role;
insert into public.kit_production_queue (title,artist,title_key,status) values
 ('Era Eu','','era eu','recording'),
 ('Escudo e Proteção','Diante do Trono','escudo e protecao','planned')
on conflict (title_key) do nothing;
