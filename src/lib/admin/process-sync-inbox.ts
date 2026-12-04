import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { normalizeTone } from "@/lib/music/tones";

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
type AudioObject = { size: number; customMetadata?: Record<string, string> };
type AudioBucket = {
 head(key: string): Promise<AudioObject | null>;
 put(key: string, value: ArrayBuffer, options: {
  onlyIf: { etagDoesNotMatch: string };
  httpMetadata: { contentType: string; cacheControl: string };
  customMetadata: { sha256: string };
 }): Promise<AudioObject | null>;
};
export type SyncBindings = { HARMOMUS_SYNC_INBOX?: Inbox; HARMOMUS_AUDIO_BUCKET?: AudioBucket };

async function copyImmutable(bucket: AudioBucket, key: string, bytes: ArrayBuffer, digest: string) {
 const created = await bucket.put(key, bytes, {
  onlyIf: { etagDoesNotMatch: "*" },
  httpMetadata: { contentType: "audio/mpeg", cacheControl: "private, no-store" },
  customMetadata: { sha256: digest },
 });
 if (created) return;

 const existing = await bucket.head(key);
 if (existing?.customMetadata?.sha256 !== digest || existing.size !== bytes.byteLength) {
  throw Error("audio_destination_conflict");
 }
}
export async function processSyncReceipt(inbox:Inbox,audio:AudioBucket,slug:string){
 if(!slugOK(slug))throw Error("invalid_slug");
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
  for(const x of data)await copyImmutable(audio,x.key,x.bytes,x.f.sha256);
  const files=data.map(x=>({voice:x.f.voice,sha256:x.f.sha256,r2_key:x.key,public_url:base+"/"+x.key.split("/").map(encodeURIComponent).join("/")}));
  const {data:id,error}=await db.rpc("harmomus_commit_sync_draft",{p_slug:slug,p_title:m.title,p_tone:tone,p_manifest_sha256:digest,p_files:files});
  if(error||typeof id!=="string")throw Error("draft_commit_failed");
  kitId=id;
 }
 const result={kitId,status:"draft_created",updated_at:new Date().toISOString()};
 await inbox.put(prefix+"processing.json",JSON.stringify(result),{httpMetadata:{contentType:"application/json"}});
 return result;
}
export async function processSyncInbox(inbox:Inbox,audio:AudioBucket){
 // Bounded work; disabled until staging and worker capacity are validated.
 if(process.env.HARMOMUS_SYNC_PROCESSING_ENABLED!=="true")return {status:"disabled"};
 let cursor: string | undefined;
 let blocked = false;
 for (let batch = 0; batch < 3; batch++) {
  const page = await inbox.list({prefix:"incoming/",limit:300,cursor});
  for (const object of page.objects) {
   const match = /^incoming\/([^/]+)\/manifest\.json$/.exec(object.key);
   if (!match || !slugOK(match[1])) continue;
   const slug = match[1];
   if (await inbox.head("incoming/"+slug+"/processing.json")) continue;
   try {
    return await processSyncReceipt(inbox, audio, slug);
   } catch (error) {
    blocked = true;
    console.error("Harmomus receipt failed", slug, error instanceof Error ? error.message : "unknown");
   }
  }
  if (!page.truncated || !page.cursor) break;
  cursor = page.cursor;
 }
 return {status:blocked ? "blocked" : "idle"};
}
