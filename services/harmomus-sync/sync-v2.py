#!/usr/bin/env python3
"""Report folder metadata; upload only explicitly approved complete snapshots."""
import argparse, hashlib, json, os, pathlib, re, stat, time, unicodedata, urllib.request
BASE="https://harmomus-sync-inbox.focoemcanto.workers.dev"
VOICES=("soprano","contralto","tenor","todos")
ALIASES={"copntralto":"contralto","cpontralto":"contralto","todas":"todos"}
MAX=8*1024*1024
STABLE=120

def slugify(s):
    s=unicodedata.normalize("NFD",s).lower()
    return re.sub("[^a-z0-9]+","-","".join(c for c in s if unicodedata.category(c)!="Mn")).strip("-")[:70].rstrip("-")

def scan(root):
    folders=[]; paths={}; seen=set()
    for folder in sorted(root.iterdir()):
        if folder.name.startswith(".") or folder.is_symlink() or not folder.is_dir():continue
        slug=slugify(folder.name)
        if not slug or slug in seen or len(folder.name)>180:continue
        seen.add(slug); tones=[]; ambiguous=set()
        for td in sorted(folder.iterdir()):
            tone=td.name.strip()
            if td.is_symlink() or not td.is_dir() or not re.fullmatch(r"[A-G](?:#|b)?",tone):continue
            if any(t["tone"]==tone for t in tones):ambiguous.add(tone);continue
            files={}; stable=True; fingerprint=[]
            for f in sorted(td.iterdir()):
                if f.is_symlink() or not f.is_file() or f.suffix.lower()!=".mp3":continue
                v=slugify(f.stem);v=ALIASES.get(v,v)
                if v not in VOICES:continue
                if v in files:stable=False;continue
                s=f.stat()
                if s.st_size<=0:stable=False;continue
                stable=stable and 128<=s.st_size<=MAX and time.time()-s.st_mtime>=STABLE
                files[v]={"voice":v,"bytes":s.st_size}
                fingerprint.append([v,s.st_size,s.st_mtime_ns])
                paths[(slug,tone,v)]=(f,s.st_size,s.st_mtime_ns)
            digest=hashlib.sha256(json.dumps(sorted(fingerprint),separators=(",",":")).encode()).hexdigest()
            tones.append({"tone":tone,"files":list(files.values()),"stable":bool(stable),"fingerprint":digest})
        for t in tones:
            if t["tone"] in ambiguous:t["stable"]=False
        folders.append({"title":folder.name,"slug":slug,"tones":tones})
    return folders,paths

def request(path,token,method="GET",data=None,headers=None):
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,*args,**kwargs):return None
    req=urllib.request.Request(BASE+path,method=method,data=data,headers={"Authorization":"Bearer "+token,"User-Agent":"HarmomusSync/2",**(headers or {})})
    with urllib.request.build_opener(NoRedirect()).open(req,timeout=45) as res:
        return json.loads(res.read(512000))

def stable_bytes(entry):
    p,size,mtime=entry
    fd=os.open(p,os.O_RDONLY|getattr(os,"O_NOFOLLOW",0))
    with os.fdopen(fd,"rb") as f:
        before=os.fstat(f.fileno())
        if not stat.S_ISREG(before.st_mode) or (before.st_size,before.st_mtime_ns)!=(size,mtime) or not 128<=size<=MAX or time.time()-before.st_mtime<STABLE:raise ValueError("arquivo alterado ou instável")
        data=f.read(MAX+1);after=os.fstat(f.fileno())
    if len(data)!=size or (after.st_size,after.st_mtime_ns)!=(size,mtime):raise ValueError("arquivo alterado durante leitura")
    if not (data.startswith(b"ID3") or (data[0]==255 and data[1]&224==224)):raise ValueError("MP3 inválido")
    return data

def run(root,token,send=request):
    folders,paths=scan(root)
    report=send("/v2/inventory",token,"POST",json.dumps({"folders":folders},ensure_ascii=False).encode(),{"Content-Type":"application/json"})
    if report.get("ok") is not True:raise RuntimeError("inventário não confirmado")
    jobs=send("/v2/approvals",token).get("jobs",[])
    results=[]
    for job in jobs:
        slug,tone,fp=job["slug"],job["tone"],job["fingerprint"]
        try:
            folder=next((f for f in folders if f["slug"]==slug),None)
            t=next((t for t in (folder or {}).get("tones",[]) if t["tone"]==tone),None)
            if not t or not t["stable"] or t["fingerprint"]!=fp or {f["voice"] for f in t["files"]}!=set(VOICES):raise ValueError("inventário mudou ou incompleto; envio bloqueado")
            payload={v:stable_bytes(paths[(slug,tone,v)]) for v in VOICES}
            for v,data in payload.items():
                response=send("/v2/upload/"+slug+"/"+v,token,"PUT",data,{"Content-Type":"audio/mpeg","X-Content-SHA256":hashlib.sha256(data).hexdigest(),"X-Approval-Fingerprint":fp})
                if response.get("ok") is not True:raise RuntimeError("upload não confirmado")
            response=send("/v2/commit/"+slug,token,"POST",b"",{"X-Approval-Fingerprint":fp})
            if response.get("committed") is not True:raise RuntimeError("recebimento não confirmado")
            results.append({"slug":slug,"status":"recebido"})
        except Exception as exc:results.append({"slug":slug,"status":"bloqueado","reason":str(exc)[:160]})
    return {"mode":"approval-only","folders":len(folders),"results":results}

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--root",type=pathlib.Path,required=True)
    p.add_argument("--token-file",type=pathlib.Path,required=True)
    p.add_argument("--status-file",type=pathlib.Path,required=True)
    a=p.parse_args();token=a.token_file.read_text().strip()
    if not re.fullmatch("[a-f0-9]{64}",token):raise SystemExit("credencial inválida")
    try:result=run(a.root,token)
    except Exception as e:result={"mode":"approval-only","error":str(e)[:160]}
    a.status_file.parent.mkdir(parents=True,exist_ok=True)
    tmp=a.status_file.with_suffix(".tmp");tmp.write_text(json.dumps(result,ensure_ascii=False,indent=2));os.replace(tmp,a.status_file)
    print(json.dumps(result,ensure_ascii=False));return int("error" in result)
if __name__=="__main__":raise SystemExit(main())
