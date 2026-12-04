import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "./inbox-worker.mjs";

const token="a".repeat(64), sha=x=>createHash("sha256").update(x).digest("hex");
const fp="b".repeat(64),slug="kit-piloto-sintetico",title="Kit Piloto Sintético";
const voices=["soprano","contralto","tenor","todos"];
const payload=Buffer.concat([Buffer.from("ID3"),Buffer.alloc(256,7)]);
function setup(){
 const map=new Map();
 let revision=0;
 const bucket={
  async head(k){return map.get(k)??null;},
  async get(k){const o=map.get(k);return o?{...o,json:async()=>JSON.parse(o.body.toString())}:null;},
  async put(k,value,opts={}){const old=map.get(k);if(opts.onlyIf?.etagDoesNotMatch==="*"&&old)return null;if(opts.onlyIf?.etagMatches&&opts.onlyIf.etagMatches!==old?.etag)return null;const body=Buffer.from(value);const obj={body,key:k,etag:String(++revision),size:body.length,customMetadata:opts.customMetadata??{}};map.set(k,obj);return obj;},
  async list({prefix}){return {objects:[...map.values()].filter(x=>x.key.startsWith(prefix))};}
 };
 const env={INBOX:bucket,PAIR_HASH:sha(token)};
 const call=async(path,method="GET",body,headers={},auth=true)=>{
  const req=new Request("https://test.invalid"+path,{method,body,headers:{...(auth?{Authorization:"Bearer "+token}:{}),...headers}});
  const res=await worker.fetch(req,env);
  return {status:res.status,body:await res.json()};
 };
 const approve=async()=>bucket.put("approvals/"+slug+".json",JSON.stringify({slug,title,tone:"F",fingerprint:fp,files:voices.map(voice=>({voice,bytes:payload.length})),approved_at:new Date().toISOString(),expires_at:new Date(Date.now()+600000).toISOString()}));
 const upload=async(voice,data=payload,fingerprint=fp)=>call("/v2/upload/"+slug+"/"+voice,"PUT",data,{"Content-Length":String(data.length),"X-Content-SHA256":sha(data),"X-Approval-Fingerprint":fingerprint});
 return {map,bucket,call,approve,upload};
}
test("health is public; inventory and approvals are private",async()=>{const {call}=setup();assert.equal((await call("/health","GET",undefined,{},false)).status,200);assert.equal((await call("/v2/approvals","GET",undefined,{},false)).status,401);});
test("inventory reports partial kit without storing audio",async()=>{const {call,map}=setup();const r=await call("/v2/inventory","POST",JSON.stringify({folders:[{slug,title,tones:[{tone:"F",stable:true,fingerprint:fp,files:[{voice:"soprano",bytes:payload.length}]}]}]}));assert.equal(r.status,200);assert.deepEqual([...map.keys()],["device/inventory.json"]);});
test("uploads require explicit approval and exact snapshot",async()=>{const {upload,approve,map}=setup();assert.equal((await upload("soprano")).status,409);await approve();assert.equal((await upload("soprano",payload,"c".repeat(64))).status,409);assert.equal(map.has("incoming/"+slug+"/soprano.mp3"),false);});
test("cannot commit incomplete set; full set idempotently commits",async()=>{const {approve,upload,call,map}=setup();await approve();const commit=()=>call("/v2/commit/"+slug,"POST","",{"X-Approval-Fingerprint":fp});await upload("soprano");assert.equal((await commit()).status,409);for(const v of voices.slice(1))assert.equal((await upload(v)).status,200);assert.equal((await commit()).body.committed,true);assert.equal((await commit()).body.reused,true);assert.equal(JSON.parse(map.get("incoming/"+slug+"/manifest.json").body.toString()).files.length,4);});
test("same file retry is allowed but changed bytes cannot overwrite",async()=>{const {approve,upload}=setup();await approve();assert.equal((await upload("soprano")).status,200);assert.equal((await upload("soprano")).body.reused,true);const changed=Buffer.from(payload);changed[10]=9;assert.equal((await upload("soprano",changed)).status,409);});
test("expired approval and legacy upload are denied",async()=>{const {approve,bucket,upload,call}=setup();await approve();const key="approvals/"+slug+".json";const a=await(await bucket.get(key)).json();a.expires_at="2020-01-01T00:00:00Z";await bucket.put(key,JSON.stringify(a));assert.equal((await upload("soprano")).status,409);assert.equal((await call("/v1/upload/era-eu/soprano","PUT",payload)).status,409);});

test("pairing is single-use and activates only the newly paired device", async () => {
 const {bucket,call} = setup();
 const code="d".repeat(64), nextToken="e".repeat(64);
 await bucket.put("device/pairing.json",JSON.stringify({pending:{hash:sha(code),expiresAt:new Date(Date.now()+600000).toISOString()}}));
 const activate=(value=code)=>call("/v2/pair","POST","",{"X-Pairing-Code":value,"X-Device-Hash":sha(nextToken)},false);
 assert.equal((await activate("f".repeat(64))).status,401);
 assert.equal((await call("/v2/approvals")).status,200);
 const competing=await Promise.all([activate(),activate()]);
 assert.equal(competing.filter(x=>x.status===200).length,1);
 assert.equal((await activate()).status,401);
 assert.equal((await call("/v2/approvals")).status,401);
 assert.equal((await call("/v2/approvals","GET",undefined,{Authorization:"Bearer "+nextToken},false)).status,200);
});
test("expired pairing preserves the existing device", async () => {
 const {bucket,call} = setup();
 const code="d".repeat(64);
 await bucket.put("device/pairing.json",JSON.stringify({activeHash:sha(token),pending:{hash:sha(code),expiresAt:"2020-01-01T00:00:00Z"}}));
 assert.equal((await call("/v2/pair","POST","",{"X-Pairing-Code":code,"X-Device-Hash":fp},false)).status,401);
 assert.equal((await call("/v2/approvals")).status,200);
});
