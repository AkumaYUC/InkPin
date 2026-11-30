"""Run in a logged-in macOS desktop session; see native-report.md."""
import argparse, ctypes, hashlib, json, os, platform, plistlib, shutil, subprocess, tempfile, time
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('binary', type=Path)
parser.add_argument('out', type=Path)
parser.add_argument('--sample-stall', action='store_true', help='Capture a native thread sample after 15 seconds without progress')
parser.add_argument('--cases', nargs='+', default=[f'{n}x{k}' for n in [30,300,3000] for k in [1,5,20]])
args = parser.parse_args()
args.out.mkdir(parents=True, exist_ok=True)
responsible = ctypes.CDLL(None).responsibility_get_pid_responsible_for_pid

def seed(data, n, k):
    notes = {}
    for i in range(n):
        id = f'native{i:04d}'
        notes[id] = dict(id=id, title=id, content=f'# {id}\n\n' + ('Checklist and project notes. **Review** the next steps.\n\n' * (2+i%8)),
                         placement='desktop' if i<k else 'center', lifecycle='active', theme='paper', opacity=1,
                         alwaysOnTop=False, revision=1, createdAt=1700000000000+i, updatedAt=1700000000000+i,
                         window=dict(collapsed=False, edge=None, width=360,height=320,x=80+25*(i%8),y=80+30*(i%6)))
    (data/'notes.json').write_text(json.dumps(dict(version=2, notes=notes, history=[], tombstones=[])))

def read(path):
    try: return json.loads(path.read_bytes())
    except (FileNotFoundError,json.JSONDecodeError): return {}

def run(n,k,out):
    with tempfile.TemporaryDirectory(prefix='InkPinNativePerf') as temp:
        home=Path(temp); data=home/'data'; data.mkdir(); seed(data,n,k)
        name=f'InkPinPerf{home.name[-8:]}'
        bundle=home/(name+'.app'); mac=bundle/'Contents/MacOS'; mac.mkdir(parents=True)
        exe=mac/name; shutil.copy2(args.binary,exe)
        (mac.parent/'Info.plist').write_bytes(plistlib.dumps(dict(CFBundleIdentifier='org.inkpin.nativeperf.'+name,
              CFBundleExecutable=name,CFBundlePackageType='APPL',CFBundleName=name)))
        subprocess.run(['codesign','--force','--sign','-',bundle],check=True,stderr=subprocess.DEVNULL)
        # LaunchServices makes this app responsible for its own WebKit XPC processes.
        subprocess.run(['open','-n','--env',f'HOME={home}','--env',f'PINNOTE_TEST_DATA_DIR={data}',
                        '--env','PINNOTE_PERF=1','--env','PINNOTE_PERF_SCENARIO=1',bundle],check=True)
        samples=[]; pid=None; seen={}; start=time.monotonic(); marks=[]; sampled=False
        targets=[f'native{i:04d}' for i in range(k)]
        missing={wave: targets for wave in (1, 2)}
        try:
            while time.monotonic()-start<180:
                rows=[row.split(None,2) for row in subprocess.check_output(['ps','ax','-o','pid=,rss=,comm='],text=True).splitlines()]
                app=next((int(p) for p,r,c in rows if os.path.realpath(c)==os.path.realpath(exe)),None)
                if pid and not app: break
                if app:
                    pid=app; rss=[(int(p),int(r)) for p,r,c in rows if int(p)==pid or ('com.apple.WebKit' in c and responsible(int(p))==pid)]
                    samples.append([round(time.time()*1000),rss]); report=read(data/'perf.json'); marks=report.get('marks',marks)
                    names=[m['name'] for m in marks]; notes=read(data/'notes.json').get('notes',{})
                    if args.sample_stall and not sampled and marks and time.time()*1000-marks[-1]['at'] > 15000:
                        sampled=True
                        subprocess.run(['sample',str(app),'1','-file',str(out.with_suffix('.sample.txt'))],check=False)
                    for wave in [1,2]:
                        if notes:
                            missing[wave]=[id for id in targets if f'BENCH-{id}-{wave}' not in notes.get(id,{}).get('content','')]
                        if wave not in seen and not missing[wave]:
                            seen[wave]=round(time.time()*1000)
                    if 'done' in names or any(s.startswith('error:') for s in names): break
                time.sleep(.45)
        finally:
            if pid:
                subprocess.run(['kill','-TERM',str(pid)],stderr=subprocess.DEVNULL)
        names=[m['name'] for m in marks]; errors=[s for s in names if s.startswith('error:')]
        if 'done' not in names: errors.append('scenario incomplete')
        for wave in (1, 2):
            untyped=[id for id in targets if f'typed:{wave}:{id}' not in names]
            if untyped: errors.append(f'wave {wave} input unconfirmed: '+','.join(untyped))
            if missing[wave]: errors.append(f'wave {wave} disk markers missing: '+','.join(missing[wave]))
        max_gap=max((b[0]-a[0] for a,b in zip(samples,samples[1:])),default=0)
        if max_gap>15000: errors.append('observer interrupted (>15 s between samples)')
        if not any(len(row)>1 for t,row in samples): errors.append('no attributed WebKit RSS')
        for key,budget in [('quick',150),('switch',250),('search',250)]:
            values=[int(s.split(':')[-1]) for s in names if s.startswith('ms:'+key+':')]
            if len(values)!=5 or max(values)>budget: errors.append(key+' budget/sample count')
        result=dict(notes=n,editors=k,pid=pid,marks=marks,allPersistedAt=seen,maxObserverGapMs=max_gap,rssKiBSamples=samples,errors=errors)
        out.write_text(json.dumps(result,separators=(',',':'))+'\n'); print(out.name,errors,flush=True)
        return not errors

meta=dict(platform=platform.platform(),hardware=subprocess.check_output(['sysctl','-n','machdep.cpu.brand_string'],text=True).strip(),
          sha256=hashlib.sha256(args.binary.read_bytes()).hexdigest())
if b'org.inkpin.nativeperf' not in args.binary.read_bytes(): raise SystemExit('isolated build required')
(args.out/'host.json').write_text(json.dumps(meta,indent=2)+'\n')
ok=True
for case in args.cases:
    n,k=map(int,case.split('x')); assert n in [30,300,3000] and k in [1,5,20]
    ok=run(n,k,args.out/(case+'.json')) and ok
raise SystemExit(0 if ok else 1)
