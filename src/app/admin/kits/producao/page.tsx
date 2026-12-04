import Link from "next/link";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { getCurrentUserAccessContext } from "@/lib/auth/current-user";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { getKits } from "@/lib/data/kits";
import { KitFolderSync } from "@/components/admin/kit-folder-sync";

export const dynamic = "force-dynamic";
const route = "/admin/kits/producao";
const stages = {planned:"A produzir",recording:"Em gravação",uploaded:"Áudios enviados",preparing:"Em preparação",review:"Em revisão",published:"Publicado",archived:"Arquivado"} as const;
type Stage = keyof typeof stages;
type Queue = {id:string;title:string;artist:string;title_key:string;status:Stage;source:string;kit_id:string|null};
type Signal = {title:string;artist:string;source:string;votes:number;requests:number;searches:number;score:number};
type Catalog = {id:string;name:string;artist:string|null;slug:string;published:boolean|null;cover_url:string|null;file_count:number;tone_count:number};
const key = (s:unknown) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
const titleKey = (s:unknown) => key(String(s ?? "").replace(/\s*\([^)]*\)\s*$/,""));
const candidates = (title:string,kits:Catalog[]) => kits.filter(k=>titleKey(k.name)===titleKey(title) || key(k.slug)===key(title));
const panel = "rounded-3xl border border-white/10 bg-surface p-4 shadow-premium sm:p-6";
const button = "inline-flex min-h-11 items-center justify-center rounded-xl border border-gold-500/40 bg-gold-500/10 px-4 py-2 text-sm font-semibold text-gold-200 hover:bg-gold-500/20";
const input = "min-h-11 min-w-0 w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground";


type ExternalSignal={title:string;artist:string;category:"external"|"harpa"|"classic";aliases?:string[];source:string;url:string;observed_at:string;evidence:string};
async function externalRadar():Promise<{checked_at:string;entries:ExternalSignal[]}|null>{
 try{
  const {env}=getCloudflareContext();
  const b=(env as unknown as {HARMOMUS_SYNC_INBOX?:{get(key:string):Promise<{json():Promise<unknown>}|null>}}).HARMOMUS_SYNC_INBOX;
  const o=await b?.get("radar/external.json");
  if(!o)return null;
  const data=await o.json() as {checked_at:string;entries:ExternalSignal[]};
  if(!Array.isArray(data.entries)||!Number.isFinite(Date.parse(data.checked_at)))return null;
  return {checked_at:data.checked_at,entries:data.entries.slice(0,100).filter(x=>typeof x.title==="string"&&x.title.length<=180&&typeof x.artist==="string"&&x.artist.length<=180&&["external","harpa","classic"].includes(x.category)&&typeof x.url==="string"&&x.url.startsWith("https://")&&Number.isFinite(Date.parse(x.observed_at))&&typeof x.evidence==="string"&&typeof x.source==="string")};
 }catch{return null;}
}

async function requireAdmin(){
  const user = await getCurrentUserAccessContext();
  if(user.isGuest) redirect("/login");
  if(!user.isAdmin) redirect("/biblioteca");
  return createSupabaseAdminClient() as any;
}
function notice(message:string){ redirect(route+"?notice="+encodeURIComponent(message)); }
async function addSong(form:FormData){
  "use server";
  const db=await requireAdmin();
  const title=String(form.get("title")??"").trim(), artist=String(form.get("artist")??"").trim();
  const source=String(form.get("source")??"manual");
  const normalized=titleKey(title);
  if(!normalized || title.length>180 || artist.length>180) notice("Informe um título válido.");
  const {data:catalog,error}=await db.from("kits").select("id,name,slug,artist");
  if(error) notice("Não foi possível conferir o acervo. Nenhuma alteração foi feita.");
  const found=(catalog??[]).find((k:any)=>titleKey(k.name)===normalized||key(k.slug)===normalized);
  if(found) notice("Já existe no acervo: "+found.name+". Use Gerenciar para editar.");
  const {error:insertError}=await db.from("kit_production_queue").insert({title,artist,title_key:normalized,source:["manual","poll","request","search","harpa","classic","external"].includes(source)?source:"manual"});
  if(insertError) notice(insertError.code==="23505"?"Esta música já está na fila.":"Não foi possível adicionar à fila.");
  revalidatePath(route); notice("Música adicionada à fila.");
}
async function changeStage(form:FormData){
  "use server";
  const db=await requireAdmin();
  const id=String(form.get("id")??""); const status=String(form.get("status")??"");
  if(!["planned","recording","uploaded","preparing","review","archived"].includes(status)) notice("Etapa inválida. Publique pelo editor existente.");
  const {error}=await db.from("kit_production_queue").update({status,updated_at:new Date().toISOString()}).eq("id",id);
  if(error) notice("Não foi possível atualizar a etapa.");
  revalidatePath(route); notice("Etapa atualizada.");
}
export default async function ProductionPage({searchParams}:{searchParams:Promise<{q?:string;notice?:string;filter?:string}>}){
  const db=await requireAdmin();
  const params=await searchParams;
  const [kits,queueResult,polls,votes,requests,searches,feedback,external]=await Promise.all([
    getKits(),
    db.from("kit_production_queue").select("*").order("created_at",{ascending:false}),
    db.from("home_poll_options").select("id,label,artist"),
    db.from("home_poll_votes").select("option_id").limit(10000),
    db.from("premium_requests").select("song_name,artist_name,status").eq("request_type","song").in("status",["pending","reviewing"]),
    db.from("usage_tracking").select("metadata").eq("action","catalog_search").order("created_at",{ascending:false}).limit(1000),
    db.from("feedback_survey_responses").select("song_request").not("song_request","is",null),
    externalRadar()
  ]);
  const queue=(queueResult.data??[]) as Queue[];
  const signalMap=new Map<string,Signal>();
  function add(title:unknown,artist:unknown,source:string,weight:number){
    const t=String(title??"").trim(),a=String(artist??"").trim(),id=titleKey(t);
    if(id.length<3||t.length>180||candidates(t,kits).length||queue.some(q=>q.title_key===id&&q.status!=="archived")) return;
    const item=signalMap.get(id)??{title:t,artist:a,source,votes:0,requests:0,searches:0,score:0};
    if(!item.artist&&a)item.artist=a;
    if(source==="poll")item.votes+=weight;
    else if(source==="search")item.searches+=weight;
    else item.requests+=weight;
    item.score=item.votes+item.requests*5+item.searches;
    signalMap.set(id,item);
  }
  const voteCounts=new Map<string,number>();
  for(const vote of votes.data??[])voteCounts.set(vote.option_id,(voteCounts.get(vote.option_id)??0)+1);
  for(const p of polls.data??[]){const n=voteCounts.get(p.id)??0;if(n)add(p.label,p.artist,"poll",n);}
  for(const r of requests.data??[])add(r.song_name,r.artist_name,"request",1);
  for(const s of searches.data??[]){const m=s.metadata;if(m?.found===false&&Number(m.resultCount)===0)add(m.query,m.artist,"search",1);}
  for(const f of feedback.data??[])add(f.song_request,"","request",1);
  const radar=[...signalMap.values()].sort((a,b)=>b.score-a.score).slice(0,24);
  const query=key(params.q);
  const filtered=kits.filter(k=>!query||key(k.name+" "+(k.artist??"")).includes(query));
  const sourceErrors=[polls,votes,requests,searches,feedback].filter(r=>r.error).length;
  return <section className="space-y-5 pb-8">
    <header className="rounded-3xl border border-gold-500/20 bg-gradient-to-br from-surface via-surface to-background p-5 sm:p-8">
      <p className="text-xs font-bold uppercase tracking-[.22em] text-gold-300">Kits Vocais · Harmomus Studio</p>
      <h1 className="mt-2 text-3xl font-bold text-white sm:text-4xl">Central de produção</h1>
      <p className="mt-2 max-w-xl text-sm text-muted">Do radar de repertório à gravação, importação e aprovação final. Seu acervo em uma única visão.</p>
      <nav aria-label="Seções de Kits Vocais" className="mt-5 flex flex-wrap gap-2"><Link className={button} href="/admin/kits">Acervo</Link><a className={button+" ring-1 ring-gold-400"} href="#pasta">Central de produção</a><a className={button} href="#radar">Radar musical</a></nav>
    </header>
    {params.notice&&<p role="status" className="rounded-xl border border-gold-500/30 p-3 text-sm text-gold-200">{params.notice}</p>}
    {queueResult.error&&<p role="alert" className="rounded-xl border border-amber-500/30 p-3 text-sm text-amber-200">Fila indisponível. Verifique a migração do banco; o acervo não foi alterado.</p>}
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{[["Publicados",kits.filter(k=>k.published).length],["Na produção",queue.filter(q=>!["published","archived"].includes(q.status)).length],["Votos",votes.error?"—":(votes.data??[]).length],["Busca sem resultado",searches.error?"—":(searches.data??[]).filter((s:any)=>s.metadata?.found===false).length]].map(([label,value])=><div key={label} className={panel}><p className="text-xs uppercase tracking-wider text-muted">{label}</p><p className="mt-2 text-3xl font-semibold text-white">{value}</p></div>)}</div>
    <KitFolderSync kits={kits}/>
    <div className="grid gap-4 lg:grid-cols-2">
      <div className={panel}><h2 className="text-xl font-semibold text-white">Adicionar música</h2><p className="mt-1 text-sm text-muted">Verificação de título no acervo e na fila antes de gravar.</p><form action={addSong} className="mt-4 space-y-3"><label className="block text-sm text-muted">Música<input name="title" required maxLength={180} className={input} placeholder="Nome da música"/></label><label className="block text-sm text-muted">Artista<input name="artist" maxLength={180} className={input} placeholder="Artista ou ministério"/></label><button disabled={!!queueResult.error} className={button}>Verificar e adicionar</button></form></div>
      <div className={panel}><h2 className="text-xl font-semibold text-white">Fila de produção</h2><div className="mt-3 space-y-3">{queue.filter(q=>q.status!=="archived").map(q=>{const match=kits.find(kit=>kit.id===q.kit_id)??candidates(q.title,kits)[0];return <article key={q.id} className="rounded-2xl border border-border p-3"><div className="flex flex-wrap items-start justify-between gap-2"><div><p className="font-semibold text-white">{q.title}</p><p className="text-xs text-muted">{q.artist||"Artista a confirmar"}</p></div><span className="rounded-full bg-gold-500/10 px-3 py-1 text-xs text-gold-200">{match?.published?"Publicado":stages[q.status]}</span></div>{match?<Link className={button+" mt-3"} href={"/admin/kits/"+match.id+"/editar?production=1"}>{match.published?"Gerenciar kit":"Revisar rascunho"}</Link>:<form action={changeStage} className="mt-3 flex flex-wrap gap-2"><input type="hidden" name="id" value={q.id}/><select aria-label={"Etapa de "+q.title} name="status" defaultValue={q.status} className={input+" flex-1"}>{Object.entries(stages).filter(([s])=>s!=="published").map(([s,l])=><option key={s} value={s}>{l}</option>)}</select><button className={button}>Salvar</button></form>}</article>})}{!queue.length&&<p className="text-sm text-muted">Nenhuma música na fila.</p>}</div></div>
    </div>
    <div id="radar" className={panel}><h2 className="text-xl font-semibold text-white">Radar de demanda</h2><p className="mt-1 text-sm text-muted">Votos, pedidos pendentes e buscas sem resultado. Termos de busca são sinais, não identificação confirmada de uma música.</p>{sourceErrors>0&&<p role="alert" className="mt-2 text-amber-200">Uma ou mais fontes internas estão indisponíveis; resultados parciais.</p>}<div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">{radar.map(s=><article key={titleKey(s.title)} className="rounded-2xl border border-border p-4"><p className="font-semibold text-white">{s.title}</p><p className="text-xs text-muted">{s.artist||"Artista a conferir"}</p><p className="my-3 text-xs text-cyan-200">{s.votes} votos · {s.requests} pedidos · {s.searches} buscas</p><form action={addSong}><input type="hidden" name="title" value={s.title}/><input type="hidden" name="artist" value={s.artist}/><input type="hidden" name="source" value={s.source}/><button disabled={!!queueResult.error} className={button}>Adicionar à fila</button></form></article>)}</div>{!radar.length&&<p className="mt-3 text-sm text-muted">Sem sugestões disponíveis.</p>}
    <div className="mt-6 border-t border-border pt-5"><h3 className="text-lg font-semibold text-white">Radar externo e repertório tradicional</h3><p className="mt-1 text-xs text-muted">{external?"Última coleta: "+external.checked_at+" · ranking externo e seleção editorial separados.":"Fonte externa temporariamente indisponível."}</p>{external&&Date.now()-Date.parse(external.checked_at)>8*86400000&&<p role="alert" className="mt-1 text-amber-200 text-xs">Coleta desatualizada. Não interprete como tendência atual.</p>}
    <div className="mt-4 grid gap-3 sm:grid-cols-3">{([["external","Em alta"],["harpa","Harpa Cristã"],["classic","Clássicos gospel"]] as const).map(([category,label])=><section key={category} className="rounded-2xl border border-border p-4"><h4 className="font-semibold text-gold-200">{label}</h4>{(external?.entries??[]).filter(s=>s.category===category&&![s.title,...(Array.isArray(s.aliases)?s.aliases.filter(a=>typeof a==="string"):[])].some(t=>candidates(t,kits).length||queue.some(q=>q.title_key===titleKey(t)&&q.status!=="archived"))).map(s=><article key={s.title} className="mt-4 border-t border-border pt-3"><p className="font-medium text-white">{s.title}</p><p className="text-xs text-muted">{s.artist}</p><p className="mt-1 text-xs text-cyan-200">{s.evidence}</p><a href={s.url} target="_blank" rel="noopener noreferrer" className="text-xs underline text-muted">{s.source} · {s.observed_at}</a><form action={addSong} className="mt-2"><input type="hidden" name="title" value={s.title}/><input type="hidden" name="artist" value={s.artist}/><input type="hidden" name="source" value={category}/><button disabled={!!queueResult.error} className={button+" w-full"}>Adicionar à fila</button></form></article>)}</section>)}</div></div></div>
    <div className={panel}><h2 className="text-xl font-semibold text-white">Acervo e duplicidades</h2><form className="mt-4 grid grid-cols-[minmax(0,1fr)_auto] gap-2" method="get"><input aria-label="Pesquisar acervo" name="q" className={input} defaultValue={params.q??""} placeholder="Música ou artista"/><button className={button}>Buscar</button></form><p className="my-3 text-xs text-muted">{filtered.length} registros encontrados</p><div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">{filtered.map(k=><article key={k.id} className="flex items-center gap-3 rounded-2xl border border-border p-3">{k.cover_url?<img loading="lazy" alt="" src={k.cover_url} className="h-16 w-16 shrink-0 rounded-lg object-cover"/>:<div className="h-16 w-16 shrink-0 rounded-lg bg-background"/>}<div className="min-w-0 flex-1"><p className="truncate font-semibold text-white">{k.name}</p><p className="truncate text-xs text-muted">{k.artist} · {k.published?"Publicado":"Rascunho"}</p><p className="text-xs text-muted">{k.file_count} áudios · {k.tone_count} tons</p><Link href={"/admin/kits/"+k.id+"/editar?production=1"} className="text-xs font-semibold text-gold-200">Gerenciar</Link></div></article>)}</div></div>
  </section>;
}
