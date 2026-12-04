begin;

create role anon;
create role authenticated;
create role service_role;

create table public.kits (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  artist text,
  r2_folder text,
  published boolean,
  original_tone text,
  default_tone text,
  allow_pitch_shift boolean,
  max_pitch_shift_semitones integer,
  preview_start_seconds integer,
  preview_duration_seconds integer,
  preview_audio_file_id uuid
);
create table public.kit_audio_files (
  id uuid primary key default gen_random_uuid(),
  kit_id uuid not null references public.kits(id),
  tone text,
  name text,
  r2_key text,
  public_url text,
  file_type text,
  source_type text
);

alter table public.kit_audio_files enable row level security;
create policy "Public can read kit audio files" on public.kit_audio_files for select using (true);

\ir ../../supabase/migrations/20261203142000_create_kit_production_queue.sql
\ir ../../supabase/migrations/20261204014000_keep_production_audio_private.sql

do $test$
declare
  v_id uuid;
  v_files jsonb;
begin
  select jsonb_agg(jsonb_build_object(
    'voice', voice, 'sha256', repeat('b', 64),
    'r2_key', 'incoming/ensaio-teste/' || voice || '.mp3'
  )) into v_files
  from unnest(array['soprano', 'contralto', 'tenor', 'todos']) as tracks(voice);

  v_id := public.harmomus_commit_private_sync_draft('ensaio-teste', 'Ensaio Teste', 'F', repeat('a', 64), v_files);
  if v_id is distinct from public.harmomus_commit_private_sync_draft('ensaio-teste', 'Ensaio Teste', 'F', repeat('a', 64), v_files) then
    raise exception 'receipt replay created a different draft';
  end if;
  if (select count(*) from public.kits) <> 1 or
    (select count(*) from public.kit_audio_files where kit_id = v_id and public_url is null) <> 4 or
    not exists (select from public.kits k join public.kit_audio_files f on f.id = k.preview_audio_file_id
      where k.id = v_id and k.published = false and k.original_tone = 'F' and f.name = 'todos') then
    raise exception 'draft or preview did not preserve expected access and metadata';
  end if;
  if has_function_privilege('anon', 'public.harmomus_commit_private_sync_draft(text,text,text,text,jsonb)', 'EXECUTE') or
    has_function_privilege('authenticated', 'public.harmomus_commit_private_sync_draft(text,text,text,text,jsonb)', 'EXECUTE') or
    not has_function_privilege('service_role', 'public.harmomus_commit_private_sync_draft(text,text,text,text,jsonb)', 'EXECUTE') then
    raise exception 'draft RPC grants are unsafe';
  end if;
end;
$test$;

rollback;
