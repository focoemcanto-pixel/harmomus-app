const pilots={"eu-me-alegro-em-ti":{title:"Eu me Alegro em Ti",tone:"A#"},"era-eu":{title:"Era Eu",tone:"F"}};
const voices=["soprano","contralto","tenor","todos"];
const max=8*1024*1024;
const json=(data,status=200)=>Response.json(data,{status,headers:{"Cache-Control":"no-store"}});
const hex=async b=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",b)),x=>x.toString(16).padStart(2,"0")).join("");

const slugOK=s=>typeof s==="string"&&/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s)&&s.length<=70;
const toneOK=s=>typeof s==="string"&&/^[A-G](?:#|b)?$/.test(s);
const canonical=s=>s.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"").slice(0,70).replace(/-$/,"");
async function readJSON(bucket,key){const o=await bucket.get(key);return o?await o.json():null;}
async function v2(req,env,p){
const bucket=env.INBOX;
if(p[1]==="inventory"&&p.length===2&&req.method==="POST"){
 const raw=await req.text();if(raw.length>400000)return json({error:"inventory-too-large"},413);
 let body;try{body=JSON.parse(raw)}catch{return json({error:"invalid-json"},400);}
 if(!Array.isArray(body.folders)||body.folders.length>300)return json({error:"invalid-inventory"},400);
 const seen=new Set(),folders=[];
 for(const f of body.folders){
  if(typeof f.title!=="string"||f.title.length>180||!slugOK(f.slug)||canonical(f.title)!==f.slug||seen.has(f.slug)||!Array.isArray(f.tones)||f.tones.length>24)return json({error:"invalid-folder"},400);
  seen.add(f.slug);const tones=[],toneSeen=new Set();
  for(const t of f.tones){
   if(!toneOK(t.tone)||toneSeen.has(t.tone)||!Array.isArray(t.files)||t.files.length>4||typeof t.stable!=="boolean"||!/^[a-f0-9]{64}$/.test(t.fingerprint))return json({error:"invalid-tone"},400);
   toneSeen.add(t.tone);const vs=new Set(),files=[];
   for(const a of t.files){if(!voices.includes(a.voice)||vs.has(a.voice)||!Number.isSafeInteger(a.bytes)||a.bytes<1||a.bytes>120*1024*1024)return json({error:"invalid-file"},400);vs.add(a.voice);files.push({voice:a.voice,bytes:a.bytes});}
   tones.push({tone:t.tone,files,stable:t.stable,fingerprint:t.fingerprint});
  }
  folders.push({title:f.title,slug:f.slug,tones});
 }
 const inventory={version:2,seen_at:new Date().toISOString(),folders};
 await bucket.put("device/inventory.json",JSON.stringify(inventory),{httpMetadata:{contentType:"application/json"}});
 return json({ok:true,count:folders.length});
}
const slug=p[2];if(!slugOK(slug))return json({error:"invalid-slug"},400);
const prefix="incoming/"+slug+"/",manifest=prefix+"manifest.json";
const approval=await readJSON(bucket,"approvals/"+slug+".json");
if(p[1]==="status"&&p.length===3&&req.method==="GET"){
 if(await bucket.head(manifest))return json({committed:true});
 return json({committed:false,approval:approval&&Date.parse(approval.expires_at)>Date.now()?approval:null});
}
if(!approval||approval.slug!==slug||Date.parse(approval.expires_at)<=Date.now()||!toneOK(approval.tone)||!Array.isArray(approval.files)||approval.files.length!==4)return json({error:"awaiting-admin-approval"},409);
if(req.headers.get("X-Approval-Fingerprint")!==approval.fingerprint)return json({error:"snapshot-changed"},409);
if(p[1]==="upload"&&p.length===4&&req.method==="PUT"&&voices.includes(p[3])){
 const voice=p[3],expected=approval.files.find(f=>f.voice===voice),size=Number(req.headers.get("Content-Length")),sha=req.headers.get("X-Content-SHA256")||"";
 if(!expected||size!==expected.bytes||size<128||size>max||!/^[a-f0-9]{64}$/.test(sha))return json({error:"invalid-size-or-hash"},400);
 const key=prefix+voice+".mp3",old=await bucket.head(key);
 if(old)return old.customMetadata?.sha256===sha&&old.size===size?json({ok:true,reused:true}):json({error:"different-file-already-staged"},409);
 if(await bucket.head(manifest))return json({error:"already-committed"},409);
 const bytes=await req.arrayBuffer();if(bytes.byteLength!==size||await hex(bytes)!==sha)return json({error:"checksum"},400);
 const b=new Uint8Array(bytes);if(!(b[0]===73&&b[1]===68&&b[2]===51)&&!(b[0]===255&&(b[1]&224)===224))return json({error:"invalid-mp3-header"},400);
 const saved=await bucket.put(key,bytes,{onlyIf:{etagDoesNotMatch:"*"},httpMetadata:{contentType:"audio/mpeg"},customMetadata:{sha256:sha}});
 if(!saved){const actual=await bucket.head(key);if(actual?.customMetadata?.sha256!==sha||actual?.size!==size)return json({error:"conflict"},409);}
 return json({ok:true,voice});
}
if(p[1]==="commit"&&p.length===3&&req.method==="POST"){
 if(await bucket.head(manifest))return json({ok:true,committed:true,reused:true});
 const files=[];for(const voice of voices){const key=prefix+voice+".mp3",o=await bucket.head(key),expected=approval.files.find(f=>f.voice===voice);if(!o||!expected||o.size!==expected.bytes||!o.customMetadata?.sha256)return json({error:"missing-or-invalid-"+voice},409);files.push({voice,key,bytes:o.size,sha256:o.customMetadata.sha256});}
 const m={version:2,slug,title:approval.title,tone:approval.tone,files,received_at:new Date().toISOString(),status:"awaiting_processing",approved_at:approval.approved_at};
 await bucket.put(manifest,JSON.stringify(m),{onlyIf:{etagDoesNotMatch:"*"},httpMetadata:{contentType:"application/json"}});
 return json({ok:true,committed:true});
}
return json({error:"not-found"},404);
}

export default {async fetch(req,env){try{
const u=new URL(req.url),p=u.pathname.split("/").filter(Boolean);
if(u.pathname==="/health"&&req.method==="GET")return json({ok:true,service:"harmomus-sync-inbox",mode:"admin-approval",version:2});
const token=req.headers.get("Authorization")||"";
if(!/^Bearer [a-f0-9]{64}$/.test(token)||await hex(new TextEncoder().encode(token.slice(7)))!==env.PAIR_HASH)return json({error:"unauthorized"},401);
if(p[0]==="v2")return await v2(req,env,p);
if(p[0]!=="v1"||!Object.hasOwn(pilots,p[2]||""))return json({error:"outside-pilot"},404);
const slug=p[2],pilot=pilots[slug],prefix="incoming/"+slug+"/",manifest=prefix+"manifest.json";
if(p[1]==="status"&&p.length===3&&req.method==="GET"){const m=await env.INBOX.head(manifest);return json({committed:!!m,tone:pilot.tone});}
if(p[1]==="upload"||p[1]==="commit")return json({error:"upgrade-required-use-v2"},409);
if(p[1]==="upload"&&p.length===4&&req.method==="PUT"&&voices.includes(p[3])){
const voice=p[3],size=Number(req.headers.get("Content-Length")),sha=req.headers.get("X-Content-SHA256")||"";
if(!Number.isInteger(size)||size<128||size>max||!/^[a-f0-9]{64}$/.test(sha))return json({error:"invalid-size-or-hash"},400);
const key=prefix+voice+".mp3",old=await env.INBOX.head(key);
if(old)return old.customMetadata?.sha256===sha&&old.size===size?json({ok:true,reused:true}):json({error:"different-file-already-staged"},409);
if(await env.INBOX.head(manifest))return json({error:"already-committed"},409);
const bytes=await req.arrayBuffer();if(bytes.byteLength!==size||await hex(bytes)!==sha)return json({error:"checksum"},400);
const b=new Uint8Array(bytes);if(!(b[0]===73&&b[1]===68&&b[2]===51)&&!(b[0]===255&&(b[1]&224)===224))return json({error:"invalid-mp3-header"},400);
const saved=await env.INBOX.put(key,bytes,{onlyIf:{etagDoesNotMatch:"*"},httpMetadata:{contentType:"audio/mpeg"},customMetadata:{sha256:sha}});
if(!saved){const actual=await env.INBOX.head(key);if(actual?.customMetadata?.sha256!==sha||actual?.size!==size)return json({error:"conflict"},409);}
return json({ok:true,voice});
}
if(p[1]==="commit"&&p.length===3&&req.method==="POST"){
if(await env.INBOX.head(manifest))return json({ok:true,committed:true,reused:true});
const files=[];for(const voice of voices){const key=prefix+voice+".mp3",o=await env.INBOX.head(key);if(!o||!o.customMetadata?.sha256)return json({error:"missing-"+voice},409);files.push({voice,key,bytes:o.size,sha256:o.customMetadata.sha256});}
const m={version:1,slug,title:pilot.title,tone:pilot.tone,files,received_at:new Date().toISOString(),status:"awaiting_processing"};
await env.INBOX.put(manifest,JSON.stringify(m),{onlyIf:{etagDoesNotMatch:"*"},httpMetadata:{contentType:"application/json"}});
return json({ok:true,committed:true});
}
return json({error:"not-found"},404);
}catch(e){return json({error:"storage-unavailable"},503);}}};
