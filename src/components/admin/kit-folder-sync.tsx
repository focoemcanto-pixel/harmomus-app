import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getCurrentUserAccessContext } from "@/lib/auth/current-user";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import Link from "next/link";
import { HarmomusPairDevice } from "@/components/admin/harmomus-pair-device";
import { processSyncReceipt, type SyncBindings } from "@/lib/admin/process-sync-inbox";

const voices=["soprano","contralto","tenor","todos"] as const;
type Voice=typeof voices[number];
type FileInfo={voice:Voice;bytes:number};
type Tone={tone:string;files:FileInfo[];stable:boolean;fingerprint:string};
type Folder={slug:string;title:string;tones:Tone[]};
type Inventory={version:number;seen_at:string;folders:Folder[]};
type Bucket=Omit<Parameters<typeof processSyncReceipt>[0], "get" | "put"> & {get(key:string):Promise<{json():Promise<unknown>;etag:string;text():Promise<string>;arrayBuffer():Promise<ArrayBuffer>}|null>;head(key:string):Promise<unknown|null>;put(key:string,value:string,options?:{onlyIf?:{etagDoesNotMatch?:string;etagMatches?:string};httpMetadata?:{contentType:string}}):Promise<unknown|null>};
type CatalogItem={id:string;slug:string;name:string;published:boolean|null};
const route="/admin/kits/producao";
const normalize=(s:string)=>s.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
function same(f:Folder,k:CatalogItem){return normalize(f.title)===normalize(k.name)||normalize(f.slug)===normalize(k.slug)||normalize(f.title.replace(/\s*\([^)]*\)\s*$/,""))===normalize(k.name.replace(/\s*\([^)]*\)\s*$/,""));}
function ready(t:Tone){return t.stable&&t.files.length===4&&voices.every(v=>t.files.some(a=>a.voice===v&&a.bytes>=128&&a.bytes<=8*1024*1024));}
function fresh(i:Inventory){const age=Date.now()-Date.parse(i.seen_at);return Number.isFinite(age)&&age>=-60000&&age<15*60*1000;}
async function bucket():Promise<Bucket>{
 const {env}=getCloudflareContext();
 const b=(env as unknown as {HARMOMUS_SYNC_INBOX?:Bucket}).HARMOMUS_SYNC_INBOX;
 if(!b)throw new Error("Inbox indisponível");return b;
}
async function inventory(b:Bucket):Promise<Inventory|null>{
 const o=await b.get("device/inventory.json");
 return o?await o.json() as Inventory:null;
}
function notice(message:string):never{redirect(route+"?notice="+encodeURIComponent(message)+"#pasta");}
const pairingKey = "device/pairing.json";

async function createPairing(): Promise<{code?: string; error?: string}> {
 "use server";
 const user = await getCurrentUserAccessContext();
 if (user.isGuest) redirect("/login");
 if (!user.isAdmin) redirect("/biblioteca");

 try {
  const b = await bucket();
  const existing = await b.get(pairingKey);
  const previous = existing ? await existing.json() as {activeHash?: string; activatedAt?: string} : null;
  const code = Array.from(crypto.getRandomValues(new Uint8Array(32)), value => value.toString(16).padStart(2, "0")).join("");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
  const hash = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
  const saved = await b.put(pairingKey, JSON.stringify({
   activeHash: previous?.activeHash,
   activatedAt: previous?.activatedAt,
   pending: {hash, expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString()},
  }), {
   onlyIf: existing ? {etagMatches: existing.etag} : {etagDoesNotMatch: "*"},
   httpMetadata: {contentType: "application/json"},
  });
  return saved ? {code} : {error:"O pareamento mudou. Gere um novo código."};
 } catch {
  return {error:"Não foi possível gerar o código. Tente novamente."};
 }
}

async function approve(form:FormData){
 "use server";
 const user=await getCurrentUserAccessContext();
 if(user.isGuest)redirect("/login");if(!user.isAdmin)redirect("/biblioteca");
 const slug=String(form.get("slug")??""), tone=String(form.get("tone")??""), fingerprint=String(form.get("fingerprint")??"");
 if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)||slug.length>70)notice("Pasta inválida.");
 let message="Não foi possível autorizar o envio. Nenhuma música foi publicada.";
 try{
  const b=await bucket(), inv=await inventory(b);
  const f=inv?.folders.find(x=>x.slug===slug), t=f?.tones.find(x=>x.tone===tone&&x.fingerprint===fingerprint);
  if(!inv||!fresh(inv)||!f||!t||!ready(t))message="O inventário mudou, está incompleto ou desatualizado. Atualize e confira novamente.";
  else{
   const db=createSupabaseAdminClient() as any;
   const {data,error}=await db.from("kits").select("id,name,slug,published");
   if(error)message="Não foi possível conferir duplicidades.";
   else if((data??[]).some((k:CatalogItem)=>same(f,k)))message="A música já existe no acervo. Use o cadastro existente.";
   else if(await b.head("incoming/"+slug+"/manifest.json"))message="Este kit já foi recebido.";
   else{
    const old=await b.get("approvals/"+slug+".json");
    const previous=old?await old.json() as {expires_at?:string;fingerprint?:string}:null;
    if(previous&&Date.parse(previous.expires_at??"")>Date.now()){message="Já existe uma autorização ativa.";}else if(previous&&previous.fingerprint!==fingerprint){message="Os arquivos mudaram após a autorização anterior. A revisão do envio parcial é necessária.";}else{
    const approval={slug,title:f.title,tone:t.tone,fingerprint:t.fingerprint,files:t.files,approved_at:new Date().toISOString(),expires_at:new Date(Date.now()+24*60*60*1000).toISOString()};
    const wrote=await b.put("approvals/"+slug+".json",JSON.stringify(approval),{onlyIf:old?{etagMatches:old.etag}:{etagDoesNotMatch:"*"},httpMetadata:{contentType:"application/json"}});
    message=wrote?"Envio autorizado. O Mac enviará os quatro arquivos quando estiver conectado.":"A autorização já foi registrada.";
    }
   }
  }
 }catch{message="Falha na conexão com a caixa privada. Tente novamente sem reenviar os arquivos manualmente.";}
 revalidatePath(route);notice(message);
}
async function importDraft(form: FormData) {
 "use server";
 const user = await getCurrentUserAccessContext();
 if (user.isGuest) redirect("/login");
 if (!user.isAdmin) redirect("/biblioteca");

 const slug = String(form.get("slug") ?? "");
 let kitId: string | undefined;
 try {
  const { env } = getCloudflareContext();
  const audioBucket = (env as SyncBindings).HARMOMUS_AUDIO_BUCKET;
  if (!audioBucket) throw Error("missing_audio_bucket");
  const result = await processSyncReceipt(await bucket(), audioBucket, slug);
  kitId = result.kitId;
 } catch (error) {
  const reason = error instanceof Error ? error.message : "";
  console.error("[kit-draft-import]", reason);
  notice(reason === "catalog_duplicate" ? "Já existe um kit com este título ou pasta." :
   "A importação ainda está pendente. Confira o recebimento e tente novamente.");
 }
 revalidatePath(route);
 revalidatePath("/admin/kits");
 redirect("/admin/kits/" + kitId + "/editar?production=1");
}

const button="inline-flex min-h-11 items-center justify-center rounded-xl border border-gold-500/40 bg-gold-500/10 px-4 py-2 text-sm font-semibold text-gold-200 hover:bg-gold-500/20";
export async function KitFolderSync({kits}:{kits:CatalogItem[]}){
 let b:Bucket;let inv:Inventory|null;
 try{b=await bucket();inv=await inventory(b);}catch{return <section id="pasta" className="rounded-3xl border border-amber-400/20 bg-surface p-5"><h2 className="text-xl font-semibold">Pasta de gravações</h2><p role="alert" className="mt-2 text-sm text-amber-200">Conexão privada indisponível. O acervo permanece intacto.</p></section>;}
 if(!inv)return <section id="pasta" className="rounded-3xl border border-border bg-surface p-5"><h2 className="text-xl font-semibold">Pasta de gravações</h2><p className="mt-2 text-sm text-muted">Aguardando primeiro inventário do sincronizador atualizado. Nenhum áudio será enviado sem sua autorização.</p><a href={route} className={button+" mt-3"}>Atualizar</a><HarmomusPairDevice action={createPairing}/></section>;
 const current=inv;
 const freshNow=fresh(current);
 const pending=current.folders.filter(f=>!kits.some(k=>same(f,k)));
 const matched=current.folders.flatMap(folder=>{
  const kit=kits.find(k=>same(folder,k));
  return kit ? [{folder,kit}] : [];
 });
 const rows=await Promise.all(pending.map(async f=>{try{const a=await b.get("approvals/"+f.slug+".json");const approval=a?await a.json() as {expires_at?:string}:null;return {folder:f,approval:!!approval&&Date.parse(approval.expires_at??"")>Date.now(),receipt:!!await b.head("incoming/"+f.slug+"/manifest.json"),error:false};}catch{return {folder:f,approval:false,receipt:false,error:true};}}));
 return <section id="pasta" className="rounded-3xl border border-border bg-surface p-4 shadow-premium sm:p-6">
 <div className="flex flex-wrap items-start justify-between gap-3"><div><p className="text-xs font-semibold uppercase tracking-wider text-gold-300">Harmomus Sync</p><h2 className="mt-1 text-xl font-semibold text-white">Pasta de gravações</h2><p className="mt-1 text-xs text-muted">Última leitura: {new Date(current.seen_at).toLocaleString("pt-BR",{timeZone:"America/Bahia"})}</p></div><span className={freshNow?"text-emerald-300":"text-amber-300"}>{freshNow?"Inventário atualizado":"Mac offline ou leitura atrasada"}</span></div>
 <p className="mt-3 text-sm text-muted">{current.folders.length} pastas detectadas · {pending.length} ainda não identificadas no catálogo. Apenas metadados são sincronizados antes da sua autorização.</p>
 <div className="mt-4 grid gap-3 lg:grid-cols-2">{rows.map(({folder:f,approval,receipt,error})=><article key={f.slug} className="rounded-2xl border border-border p-4"><h3 className="font-semibold text-white">{f.title}</h3><p className="mt-1 text-xs text-muted">{error?"Erro ao consultar a caixa privada":receipt?"Recebido na caixa privada — preparação pendente":approval?"Envio autorizado":"Ainda não enviado"}</p>{receipt&&!error&&<form className="mt-3" action={importDraft}><input type="hidden" name="slug" value={f.slug}/><button className={button+" w-full"}>Importar rascunho</button></form>}{!f.tones.length&&<p className="mt-2 text-sm text-amber-200">Tom não identificado. Nenhum envio permitido.</p>}{f.tones.map(t=><div key={t.tone} className="mt-3 rounded-xl bg-background/50 p-3"><div className="flex justify-between text-sm"><span>Tom {t.tone}</span><span>{t.files.length}/4 faixas</span></div><div className="my-2 grid grid-cols-2 gap-1 text-xs">{voices.map(v=><span key={v} className={t.files.some(a=>a.voice===v)?"text-emerald-300":"text-muted"}>{t.files.some(a=>a.voice===v)?"✓":"○"} {v}</span>)}</div>{!receipt&&!approval&&<form action={approve}><input type="hidden" name="slug" value={f.slug}/><input type="hidden" name="tone" value={t.tone}/><input type="hidden" name="fingerprint" value={t.fingerprint}/><button className={button+" w-full disabled:opacity-40"} disabled={error||!ready(t)||!freshNow}>{ready(t)?"Subir kit automaticamente":"Aguardando arquivos estáveis"}</button></form>}</div>)}</article>)}</div>
 {matched.length>0&&<div className="mt-4 grid gap-3 lg:grid-cols-2">{matched.map(({folder,kit})=><article key={folder.slug} className="rounded-2xl border border-border p-4">
  <h3 className="font-semibold text-white">{kit.name}</h3><p className="mt-1 text-sm text-muted">{kit.published ? "Já publicado no acervo" : "Rascunho reconhecido"}</p>
  <Link className={button+" mt-3 w-full sm:w-auto"} href={`/admin/kits/${kit.id}/editar?production=1`}>{kit.published ? "Gerenciar kit" : "Revisar dados e ouvir prévia"}</Link>
 </article>)}</div>}
 {!pending.length&&<p className="mt-3 text-sm text-muted">Nenhuma pasta nova em relação ao acervo atual.</p>}
 <div className="mt-4 flex flex-wrap gap-2"><a className={button} href={route+"#pasta"}>Atualizar leitura</a><Link className={button} href="/admin/kits/novo">Importação manual</Link></div>
 <HarmomusPairDevice action={createPairing}/>
 </section>;
}
