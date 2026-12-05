create schema if not exists harmomus_private;
revoke all on schema harmomus_private from public;

create table if not exists public.kit_sync_preparation (
  kit_id uuid primary key references public.kit_sync_receipts(kit_id) on delete cascade,
  attempts integer not null default 0,
  lease uuid,
  retry_at timestamptz not null default now(),
  completed_at timestamptz,
  report jsonb
);
alter table public.kit_sync_preparation enable row level security;
revoke all on public.kit_sync_preparation from anon, authenticated;

create table if not exists harmomus_private.kit_sync_preparation_key (
  singleton boolean primary key default true check (singleton),
  secret_hash text not null check (secret_hash ~ '^[a-f0-9]{64}$')
);
alter table harmomus_private.kit_sync_preparation_key enable row level security;
revoke all on harmomus_private.kit_sync_preparation_key from anon, authenticated;

create or replace function harmomus_private.prepare_sync_kit(
  p_secret text, p_operation text, p_lease uuid default null, p_result jsonb default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job record;
  v_lease uuid;
  v_range jsonb;
  v_min integer;
  v_max integer;
  v_confidence double precision;
  v_artist text;
begin
  if p_secret is null or p_secret !~ '^[a-f0-9]{64}$' or not exists (
    select 1 from harmomus_private.kit_sync_preparation_key
    where singleton and secret_hash = encode(sha256(convert_to(p_secret, 'UTF8')), 'hex')
  ) then raise exception 'invalid preparation credential' using errcode = '42501'; end if;

  if p_operation = 'claim' then
    select r.kit_id, r.slug, k.name, k.artist, k.original_tone
      into v_job
    from public.kit_sync_receipts r
    join public.kits k on k.id = r.kit_id
    left join public.kit_sync_preparation p on p.kit_id = r.kit_id
    join public.kit_production_queue q on q.kit_id = k.id
    where not k.published and q.status in ('preparing', 'review')
      and p.completed_at is null and coalesce(p.retry_at, now()) <= now()
      and coalesce(p.attempts, 0) < 4
    order by r.created_at
    limit 1
    for update of r skip locked;
    if not found then return null; end if;
    v_lease := gen_random_uuid();
    insert into public.kit_sync_preparation(kit_id, attempts, lease, retry_at)
    values (v_job.kit_id, 1, v_lease, now() + interval '20 minutes')
    on conflict (kit_id) do update set lease = excluded.lease, retry_at = excluded.retry_at,
      attempts = public.kit_sync_preparation.attempts + 1;
    return to_jsonb(v_job) || jsonb_build_object('lease', v_lease);
  end if;

  select p.kit_id, r.slug, k.artist into v_job
  from public.kit_sync_preparation p
  join public.kit_sync_receipts r on r.kit_id = p.kit_id
  join public.kits k on k.id = p.kit_id
  where p.lease = p_lease and p.completed_at is null and p.retry_at > now() and not k.published
  for update of p, k;
  if not found then raise exception 'expired preparation lease' using errcode = '22023'; end if;

  if p_operation = 'source' then
    return jsonb_build_object('slug', v_job.slug, 'kit_id', v_job.kit_id);
  elsif p_operation = 'retry' then
    update public.kit_sync_preparation set lease = null,
      retry_at = now() + interval '10 minutes',
      report = jsonb_build_object('state', 'processing_failed')
    where kit_id = v_job.kit_id;
    return jsonb_build_object('ok', true);
  elsif p_operation <> 'finish' or p_result is null or jsonb_typeof(p_result) <> 'object' then
    raise exception 'invalid preparation operation' using errcode = '22023';
  end if;

  for v_range in select value from jsonb_array_elements(p_result->'ranges') loop
    v_min := (v_range->>'min')::integer;
    v_max := (v_range->>'max')::integer;
    v_confidence := (v_range->>'confidence')::double precision;
    if v_range->>'voice' in ('soprano', 'contralto', 'tenor')
      and v_min between 24 and 96 and v_max between v_min and 96
      and v_confidence between 0 and 1 then
      update public.kit_audio_files
      set detected_min_midi_note = v_min, detected_max_midi_note = v_max,
        tessitura_confidence = v_confidence,
        tessitura_source = case when min_midi_note is not null or max_midi_note is not null
          then tessitura_source else 'auto' end
      where kit_id = v_job.kit_id and name = v_range->>'voice'
        and r2_key = 'incoming/' || v_job.slug || '/' || (v_range->>'voice') || '.mp3'
        and detected_min_midi_note is null and detected_max_midi_note is null;
    end if;
  end loop;

  v_artist := nullif(left(trim(p_result->>'artist'), 180), '');
  update public.kits set
    artist = case when nullif(trim(artist), '') is null then v_artist else artist end,
    lyrics = case when nullif(trim(lyrics), '') is null
      then nullif(left(trim(p_result->>'lyrics'), 12000), '') else lyrics end,
    cover_url = case when nullif(trim(cover_url), '') is null then p_result->>'cover' else cover_url end,
    preview_start_seconds = case when p_result ? 'preview_start' and coalesce(preview_start_seconds, 0) = 0
      and coalesce(preview_duration_seconds, 10) = 10
      then greatest(0, least(600, (p_result->>'preview_start')::int)) else preview_start_seconds end,
    preview_duration_seconds = case when p_result ? 'preview_duration' and coalesce(preview_start_seconds, 0) = 0
      and coalesce(preview_duration_seconds, 10) = 10
      then greatest(1, least(15, (p_result->>'preview_duration')::int)) else preview_duration_seconds end
  where id = v_job.kit_id;

  update public.kit_production_queue set status = 'review', updated_at = now(),
    artist = coalesce(nullif(trim(artist), ''), nullif(trim(v_job.artist), ''), v_artist, '')
  where kit_id = v_job.kit_id and status in ('preparing', 'review');
  update public.kit_sync_preparation set completed_at = now(), lease = null,
    report = p_result - 'lyrics' - 'cover' - 'artist'
  where kit_id = v_job.kit_id;
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function harmomus_private.prepare_sync_kit(text,text,uuid,jsonb) from public, authenticated;
grant usage on schema harmomus_private to anon, service_role;
grant execute on function harmomus_private.prepare_sync_kit(text,text,uuid,jsonb) to anon, service_role;

create or replace function public.harmomus_prepare_sync_kit(
  p_secret text, p_operation text, p_lease uuid default null, p_result jsonb default null
) returns jsonb language sql security invoker set search_path = '' as $$
  select harmomus_private.prepare_sync_kit(p_secret, p_operation, p_lease, p_result);
$$;
revoke all on function public.harmomus_prepare_sync_kit(text,text,uuid,jsonb) from public, authenticated;
grant execute on function public.harmomus_prepare_sync_kit(text,text,uuid,jsonb) to anon, service_role;
