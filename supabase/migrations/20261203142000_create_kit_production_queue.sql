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

-- Restrict public audio metadata to tracks from published kits. The existing
-- administrative policy continues to allow authenticated admins to review drafts.
alter policy "Public can read kit audio files" on public.kit_audio_files
  using (exists (select 1 from public.kits where kits.id = kit_audio_files.kit_id and kits.published is true));

-- A receipt is committed atomically with its draft, sources and preview.
-- Repeated calls return the same draft; a pre-existing catalogue entry is never changed.
create table if not exists public.kit_sync_receipts (
  slug text primary key,
  manifest_sha256 text not null check (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  kit_id uuid not null unique references public.kits(id) on delete restrict,
  created_at timestamptz not null default now()
);
alter table public.kit_sync_receipts enable row level security;
revoke all on public.kit_sync_receipts from public, anon, authenticated;
grant select,insert on public.kit_sync_receipts to service_role;

create or replace function public.harmomus_commit_sync_draft(
  p_slug text,p_title text,p_tone text,p_manifest_sha256 text,p_files jsonb
) returns uuid
language plpgsql security invoker set search_path = ''
as $fn$
declare
  v_kit uuid; v_existing_hash text; v_file jsonb; v_id uuid; v_preview uuid;
  v_voice text; v_hash text; v_key text; v_title_key text;
begin
  if p_slug is null or p_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or length(p_slug)>70
     or p_title is null or length(trim(p_title)) not between 1 and 180
     or p_tone is null or p_tone not in ('C','C#','D','D#','E','F','F#','G','G#','A','A#','B')
     or p_manifest_sha256 is null or p_manifest_sha256 !~ '^[a-f0-9]{64}$'
     or p_files is null or jsonb_typeof(p_files) is distinct from 'array'
  then raise exception 'invalid_manifest'; end if;
  if jsonb_array_length(p_files)<>4 or
    (select count(distinct x->>'voice') from jsonb_array_elements(p_files) x)<>4
  then raise exception 'incomplete_voices'; end if;
  v_title_key := trim(regexp_replace(regexp_replace(lower(normalize(regexp_replace(p_title,'[[:space:]]*[(][^)]*[)][[:space:]]*$',''),NFD)),'[̀-ͯ]','','g'),'[^a-z0-9]+',' ','g'));
  perform pg_advisory_xact_lock(hashtextextended('harmomus:sync:'||p_slug,0));
  perform pg_advisory_xact_lock(hashtextextended('harmomus:title:'||v_title_key,0));
  select kit_id,manifest_sha256 into v_kit,v_existing_hash from public.kit_sync_receipts where slug=p_slug;
  if found then
    if v_existing_hash<>p_manifest_sha256 then raise exception 'receipt_conflict'; end if;
    return v_kit;
  end if;
  if exists(select 1 from public.kits k where k.slug=p_slug
     or trim(regexp_replace(regexp_replace(lower(normalize(regexp_replace(k.name,'[[:space:]]*[(][^)]*[)][[:space:]]*$',''),NFD)),'[̀-ͯ]','','g'),'[^a-z0-9]+',' ','g'))=v_title_key)
  then raise exception 'catalog_duplicate'; end if;
  -- Never derive artist, plan or vocal range from a filename.
  insert into public.kits(name,slug,artist,r2_folder,published,original_tone,default_tone,allow_pitch_shift,max_pitch_shift_semitones,preview_start_seconds,preview_duration_seconds)
  values(trim(p_title),p_slug,null,p_slug,false,p_tone,p_tone,true,2,0,10) returning id into v_kit;
  for v_file in select value from jsonb_array_elements(p_files) loop
    v_voice:=v_file->>'voice'; v_hash:=v_file->>'sha256';
    if v_voice is null or v_voice not in ('soprano','contralto','tenor','todos') or v_hash is null or v_hash !~ '^[a-f0-9]{64}$' then raise exception 'invalid_audio'; end if;
    v_key:='audio/'||p_slug||'/'||p_tone||'/'||v_voice||'/'||v_voice||'-'||v_hash||'.mp3';
    if v_file->>'r2_key' is distinct from v_key or coalesce(v_file->>'public_url','') !~ '^https://' then raise exception 'invalid_audio_key'; end if;
    insert into public.kit_audio_files(kit_id,tone,name,r2_key,public_url,file_type,source_type)
    values(v_kit,p_tone,v_voice,v_key,v_file->>'public_url','mp3','original') returning id into v_id;
    if v_voice='todos' then v_preview:=v_id; end if;
  end loop;
  if v_preview is null then raise exception 'missing_preview'; end if;
  update public.kits set preview_audio_file_id=v_preview where id=v_kit;
  insert into public.kit_sync_receipts(slug,manifest_sha256,kit_id) values(p_slug,p_manifest_sha256,v_kit);
  insert into public.kit_production_queue(title,title_key,status,source,kit_id)
  values(trim(p_title),v_title_key,'preparing','manual',v_kit)
  on conflict(title_key) do update set kit_id=excluded.kit_id,status='preparing',updated_at=now()
  where public.kit_production_queue.kit_id is null;
  return v_kit;
end;
$fn$;
revoke execute on function public.harmomus_commit_sync_draft(text,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.harmomus_commit_sync_draft(text,text,text,text,jsonb) to service_role;
