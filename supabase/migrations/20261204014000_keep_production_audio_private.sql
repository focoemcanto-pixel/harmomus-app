create or replace function public.harmomus_commit_private_sync_draft(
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
  values(trim(p_title),p_slug,null,p_slug,false,p_tone,p_tone,false,2,0,10) returning id into v_kit;
  for v_file in select value from jsonb_array_elements(p_files) loop
    v_voice:=v_file->>'voice'; v_hash:=v_file->>'sha256';
    if v_voice is null or v_voice not in ('soprano','contralto','tenor','todos') or v_hash is null or v_hash !~ '^[a-f0-9]{64}$' then raise exception 'invalid_audio'; end if;
    v_key:='incoming/'||p_slug||'/'||v_voice||'.mp3';
    if v_file->>'r2_key' is distinct from v_key then raise exception 'invalid_audio_key'; end if;
    insert into public.kit_audio_files(kit_id,tone,name,r2_key,file_type,source_type)
    values(v_kit,p_tone,v_voice,v_key,'mp3','original') returning id into v_id;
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
revoke execute on function public.harmomus_commit_private_sync_draft(text,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.harmomus_commit_private_sync_draft(text,text,text,text,jsonb) to service_role;
