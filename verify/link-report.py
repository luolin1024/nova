import pathlib, re, collections, io, sys
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
base = pathlib.Path(__file__).parent.parent / 'app/src-tauri/resources/sample-library'

def strip_fences(t):
    out=[]; fence=None
    for line in t.split('\n'):
        m = re.match(r'^\s{0,3}(`{3,}|~{3,})', line)
        if fence:
            if m and m.group(1).startswith(fence): fence=None
            out.append(''); continue
        if m: fence=m.group(1); out.append(''); continue
        out.append(re.sub(r'`+[^`]*`+',' ',line))
    return '\n'.join(out)

files = sorted(base.rglob('*.md'))
names = {f.stem for f in files}
lo = collections.defaultdict(set); li = collections.defaultdict(set)
pat = re.compile(r'\[\[([^\]\|#\n]+)(?:#[^\]\|]*)?(?:\|[^\]]*)?\]\]')
for f in files:
    prose = strip_fences(f.read_text(encoding='utf-8'))
    for m in pat.finditer(prose):
        t = m.group(1).strip()
        if t in names and t != f.stem: lo[f.stem].add(t); li[t].add(f.stem)
print('| 笔记 | 出链 | 入链 |')
print('|---|---|---|')
for f in files:
    print(f"| {f.parent.name}/{f.stem} | {len(lo[f.stem])} | {len(li[f.stem])} |")
seen=set(); comps=[]
for n in names:
    if n in seen: continue
    stack=[n]; c=set()
    while stack:
        x=stack.pop()
        if x in seen: continue
        seen.add(x); c.add(x); stack+=list(lo[x])+list(li[x])
    comps.append(len(c))
print(f"\n篇数 {len(files)}；连通分量 {sorted(comps,reverse=True)}；无入链：{[n for n in sorted(names) if not li[n]]}")
