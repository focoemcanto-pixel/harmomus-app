import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { r2Client, r2BucketName } from "@/lib/r2/client";
import { CHROMATIC_TONES_SHARP, normalizeTone, getSignedSemitoneDistance } from "@/lib/music/tones";
import { resolveGeneratedTone } from "@/lib/audio/resolve-generated-tone";

type StoredObject={arrayBuffer():Promise<ArrayBuffer>;text():Promise<string>};
type Inbox={get(key:string):Promise<StoredObject|null>;head(key:string):Promise<unknown|null>;list(options:{prefix:string;limit:number;cursor?:string}):Promise<{objects:{key:string}[];truncated:boolean;cursor?:string}>;put(key:string,value:string,options?:{httpMetadata:{contentType:string}}):Promise<unknown>};
const VOICES=["soprano","contralto","tenor","todos"] as const;
const MAX_BYTES=8*1024*1024;
const slugOK=(s:unknown):s is string=>typeof s==="string"&&s.length<=70&&/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s);
const hashOK=(s:unknown):s is string=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
const sha=async(value:ArrayBuffer)=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",value)),b=>b.toString(16).padStart(2,"0")).join("");
type Entry={voice:string;key:string;bytes:number;sha256:string};
type Receipt={version:number;slug:string;title:string;tone:string;approved_at:string;received_at:string;files:Entry[]};
function parse(raw:string,slug:string):Receipt{
 const m=JSON.parse(raw);
 if(m.version!==2||m.slug!==slug||typeof m.title!=="string"||m.title.trim().length<1||m.title.length>180||!normalizeTone(m.tone)||!Number.isFinite(Date.parse(m.approved_at))||!Number.isFinite(Date.parse(m.received_at))||Date.parse(m.approved_at)>Date.parse(m.received_at)||!Array.isArray(m.files)||m.files.length!==4)throw Error("invalid_manifest");
 const seen=new Set();
 for(const f of m.files){if(!VOICES.includes(f.voice)||seen.has(f.voice)||f.key!=="incoming/"+slug+"/"+f.voice+".mp3"||!Number.isSafeInteger(f.bytes)||f.bytes<128||f.bytes>MAX_BYTES||!hashOK(f.sha256))throw Error("invalid_audio_entry");seen.add(f.voice);}
 return m as Receipt;
}
async function copyImmutable(key:string,bytes:ArrayBuffer,digest:string){
 try{
  await r2Client.send(new PutObjectCommand({Bucket:r2BucketName,Key:key,Body:new Uint8Array(bytes),ContentType:"audio/mpeg",CacheControl:"public, max-age=31536000, immutable",IfNoneMatch:"*",Metadata:{sha256:digest}}));
 }catch(e){
  // Only accept an existing immutable object if its stored hash and size agree.
  const status=(e as {$metadata?:{httpStatusCode?:number}}).$metadata?.httpStatusCode;
  if(status!==412&&status!==409)throw e;
  const head=await r2Client.send(new HeadObjectCommand({Bucket:r2BucketName,Key:key}));
  if(head.Metadata?.sha256!==digest||head.ContentLength!==bytes.byteLength)throw Error("audio_destination_conflict");
 }
}
async function enqueueGeneration(db:any,kitId:string,slug:string,sourceTone:string){
 const {data:files,error}=await db.from("kit_audio_files").select("id,name,tone,r2_key,source_type").eq("kit_id",kitId);
 if(error)throw Error("generation_sources_unavailable");
 const originals=(files??[]).filter((f:any)=>f.source_type==="original"&&normalizeTone(f.tone)===sourceTone&&VOICES.includes(f.name));
 if(originals.length!==4||new Set(originals.map((f:any)=>f.name)).size!==4)throw Error("generation_sources_incomplete");
 const jobs=[];
 for(const f of originals)for(const target of CHROMATIC_TONES_SHARP){
  const shift=getSignedSemitoneDistance(sourceTone,target);
  if(shift===null||shift===0||Math.abs(shift)>2||(files??[]).some((x:any)=>x.name===f.name&&normalizeTone(x.tone)===target))continue;
  const out=resolveGeneratedTone({kitSlug:slug,voice:f.name,tone:target});if(!out)throw Error("invalid_target");
  jobs.push({kit_id:kitId,source_audio_file_id:f.id,voice:f.name,source_tone:sourceTone,target_tone:target,semitone_shift:shift,source_r2_key:f.r2_key,target_r2_key:out.key,output_file_type:"mp3",status:"pending"});
 }
 if(jobs.length){const {error:jobError}=await db.from("audio_generation_jobs").upsert(jobs,{onConflict:"kit_id,voice,target_tone,source_audio_file_id",ignoreDuplicates:true});if(jobError)throw Error("generation_enqueue_failed");}
 return jobs.length;
}
export async function processSyncReceipt(inbox:Inbox,slug:string){
 if(!slugOK(slug))throw Error("invalid_slug");
 if(!r2BucketName)throw Error("missing_audio_bucket");
 const base=(process.env.R2_PUBLIC_BASE_URL||process.env.R2_PUBLIC_URL_BASE||"").trim().replace(/\/$/,"");
 if(!base.startsWith("https://"))throw Error("missing_audio_public_url");
 const prefix="incoming/"+slug+"/";
 const obj=await inbox.get(prefix+"manifest.json");if(!obj)throw Error("manifest_missing");
 const raw=await obj.text();if(raw.length>16000)throw Error("manifest_too_large");
 const m=parse(raw,slug),tone=normalizeTone(m.tone)!;
 const digest=await sha(new TextEncoder().encode(raw).buffer as ArrayBuffer);
 const db=createSupabaseAdminClient() as any;
 // Reject existing catalogue records before copying any audio.
 const [catalogResult,receiptResult]=await Promise.all([db.from("kits").select("id,slug,name,published"),db.from("kit_sync_receipts").select("kit_id,manifest_sha256").eq("slug",slug).maybeSingle()]);
 if(catalogResult.error||receiptResult.error)throw Error("catalog_check_failed");
 const norm=(s:string)=>s.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/\s*\([^)]*\)\s*$/,"").replace(/[^a-z0-9]+/g," ").trim();
 const prior=receiptResult.data;
 if(prior&&prior.manifest_sha256!==digest)throw Error("receipt_conflict");
 if((catalogResult.data??[]).some((k:any)=>k.id!==prior?.kit_id&&(k.slug===slug||norm(k.name)===norm(m.title))))throw Error("catalog_duplicate");
 if(prior&&(catalogResult.data??[]).some((k:any)=>k.id===prior.kit_id&&k.published))return {kitId:prior.kit_id,status:"already_published"};
 let kitId=prior?.kit_id as string|undefined;
 if(!kitId){
  // Verify all four payloads before writing a single destination object.
  const data=[];
  for(const f of m.files){
   const o=await inbox.get(f.key);if(!o)throw Error("source_missing");
   const bytes=await o.arrayBuffer();
   if(bytes.byteLength!==f.bytes||await sha(bytes)!==f.sha256)throw Error("source_checksum");
   const b=new Uint8Array(bytes);if(!(b[0]===73&&b[1]===68&&b[2]===51)&&!(b[0]===255&&(b[1]&224)===224))throw Error("invalid_mp3");
   const key="audio/"+slug+"/"+tone+"/"+f.voice+"/"+f.voice+"-"+f.sha256+".mp3";
   data.push({f,bytes,key});
  }
  for(const x of data)await copyImmutable(x.key,x.bytes,x.f.sha256);
  const files=data.map(x=>({voice:x.f.voice,sha256:x.f.sha256,r2_key:x.key,public_url:base+"/"+x.key.split("/").map(encodeURIComponent).join("/")}));
  const {data:id,error}=await db.rpc("harmomus_commit_sync_draft",{p_slug:slug,p_title:m.title,p_tone:tone,p_manifest_sha256:digest,p_files:files});
  if(error||typeof id!=="string")throw Error("draft_commit_failed");
  kitId=id;
 }
 const queued=await enqueueGeneration(db,kitId!,slug,tone);
 const result={kitId,status:"draft_created",generation_jobs_requested:queued,lyrics:"pending",cover:"pending",tessitura:"pending_validation",updated_at:new Date().toISOString()};
 await inbox.put(prefix+"processing.json",JSON.stringify(result),{httpMetadata:{contentType:"application/json"}});
 return result;
}
export async function processSyncInbox(inbox:Inbox){
 // Bounded work; disabled until staging and worker capacity are validated.
 if(process.env.HARMOMUS_SYNC_PROCESSING_ENABLED!=="true")return {status:"disabled"};
 const page=await inbox.list({prefix:"incoming/",limit:300});
 for(const o of page.objects){
  const match=/^incoming\/([^/]+)\/manifest\.json$/.exec(o.key);
  if(!match||!slugOK(match[1]))continue;
  if(await inbox.head("incoming/"+match[1]+"/processing.json"))continue;
  try{return await processSyncReceipt(inbox,match[1]);}
  catch(e){console.error("Harmomus receipt failed",match[1],e instanceof Error?e.message:"unknown");return {status:"blocked",slug:match[1]};}
 }
 return {status:"idle"};
}
