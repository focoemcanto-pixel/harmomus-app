#!/usr/bin/env python3
"""Report folder metadata; upload only explicitly approved complete snapshots."""
import argparse, hashlib, json, os, pathlib, re, stat, time, unicodedata, urllib.request
import getpass
import plistlib
import secrets
import subprocess
import sys
import urllib.error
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

LABEL = "com.harmomus.sync"

def private_write(path, data):
    temporary = path.with_name(path.name + ".new")
    with temporary.open("wb") as file:
        os.fchmod(file.fileno(), 0o600)
        file.write(data)
    os.replace(temporary, path)

def authorized(token):
    if not re.fullmatch("[a-f0-9]{64}", token):
        return False
    try:
        return isinstance(request("/v2/approvals", token).get("jobs"), list)
    except urllib.error.HTTPError as error:
        if error.code == 401:
            return False
        raise

def install(root, existing_token, reconnect):
    if sys.platform != "darwin" or os.getuid() == 0:
        raise RuntimeError("Abra o instalador no macOS com a sua conta, sem sudo.")
    home = pathlib.Path.home()
    if not root:
        candidates = [home / "Desktop" / name for name in ("1- Harmomus", "1-Harmomus")]
        folders = [path for path in candidates if path.is_dir()]
        if len(folders) != 1:
            raise RuntimeError("Informe a pasta de gravações com --root.")
        root = folders[0]
    root = root.resolve(strict=True)
    folders, _ = scan(root)
    if not folders:
        raise RuntimeError("Nenhuma pasta de kit encontrada. Confira o acesso à Mesa do macOS.")

    support = home / "Library" / "Application Support" / "Harmomus Sync"
    support.mkdir(mode=0o700, parents=True, exist_ok=True)
    support.chmod(0o700)
    token_file = support / "device-token"
    pending_file = support / "device-token.pending"
    token = None
    if not reconnect:
        for candidate in (pending_file, existing_token, token_file):
            if candidate and candidate.is_file():
                value = candidate.read_text().strip()
                if authorized(value):
                    token = value
                    break
    if not token:
        code = getpass.getpass("Cole o código exibido na Central de produção: ").strip().lower()
        if not re.fullmatch("[a-f0-9]{64}", code):
            raise RuntimeError("Código de pareamento inválido.")
        token = secrets.token_hex(32)
        private_write(pending_file, token.encode())
        headers = {"X-Pairing-Code": code, "X-Device-Hash": hashlib.sha256(token.encode()).hexdigest()}
        try:
            paired = request("/v2/pair", "", "POST", b"", headers).get("ok") is True
        except urllib.error.HTTPError as error:
            if error.code not in (401, 409):
                raise
            paired = False
        if not paired and not authorized(token):
            raise RuntimeError("Código expirado ou já utilizado. Gere um novo código na Central.")
    private_write(token_file, token.encode())
    pending_file.unlink(missing_ok=True)
    script = support / "sync-v2.py"
    private_write(script, pathlib.Path(__file__).read_bytes())
    status = support / "status.json"
    agents = home / "Library" / "LaunchAgents"
    agents.mkdir(parents=True, exist_ok=True)
    plist = agents / (LABEL + ".plist")
    domain = "gui/" + str(os.getuid())
    service = domain + "/" + LABEL
    bundle = {
        "Label": LABEL,
        "ProgramArguments": [
            sys.executable, str(script), "--root", str(root),
            "--token-file", str(token_file), "--status-file", str(status), "--quiet"
        ],
        "RunAtLoad": True,
        "StartInterval": 300,
    }
    previous = plist.read_bytes() if plist.is_file() else None
    loaded = subprocess.run(["/bin/launchctl", "print", service], capture_output=True).returncode == 0
    if loaded:
        subprocess.run(["/bin/launchctl", "bootout", service], check=True)
    private_write(plist, plistlib.dumps(bundle))
    started = time.time()
    boot = subprocess.run(["/bin/launchctl", "bootstrap", domain, str(plist)], capture_output=True, text=True)
    if boot.returncode:
        if previous:
            private_write(plist, previous)
            if loaded:
                subprocess.run(["/bin/launchctl", "bootstrap", domain, str(plist)], capture_output=True)
        else:
            plist.unlink(missing_ok=True)
        raise RuntimeError("O macOS recusou o LaunchAgent: " + boot.stderr.strip())
    for _ in range(30):
        if status.is_file() and status.stat().st_mtime >= started:
            result = json.loads(status.read_text())
            if result.get("error"):
                raise RuntimeError("O agente foi instalado, mas a sincronização falhou: " + result["error"])
            print(f"Harmomus Sync ativo. A Central recebeu {result['folders']} pastas.")
            return
        time.sleep(1)
    raise RuntimeError("O agente foi registrado. O primeiro inventário ainda não foi confirmado.")

def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=pathlib.Path)
    parser.add_argument("--token-file", type=pathlib.Path)
    parser.add_argument("--status-file", type=pathlib.Path)
    parser.add_argument("--install", action="store_true")
    parser.add_argument("--reconnect", action="store_true")
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args()
    if args.install:
        try:
            install(args.root, args.token_file, args.reconnect)
        except (RuntimeError, OSError, subprocess.CalledProcessError) as error:
            raise SystemExit(str(error)) from None
        return 0
    if not (args.root and args.token_file and args.status_file):
        parser.error("informe --root, --token-file e --status-file, ou use --install")
    try:
        token = args.token_file.read_text().strip()
        if not re.fullmatch("[a-f0-9]{64}", token):
            raise ValueError("credencial inválida")
        result = run(args.root, token)
    except Exception as error:
        result = {"mode":"approval-only", "error":str(error)[:160]}
    args.status_file.parent.mkdir(parents=True, exist_ok=True)
    private_write(args.status_file, json.dumps(result, ensure_ascii=False, indent=2).encode())
    if not args.quiet:
        print(json.dumps(result, ensure_ascii=False))
    return int("error" in result)

if __name__ == "__main__":
    raise SystemExit(main())
