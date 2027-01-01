import re,sys
src,dst=sys.argv[1],sys.argv[2]
s=open(src).read()
pairs=re.findall(r"'(@opentelemetry/instrumentation-[a-z0-9.-]+)': (instrumentation_[a-z0-9_]+)\.(\w+)",s)
req={m.group(1):m.group(2) for m in re.finditer(r'const (instrumentation_[a-z0-9_]+) = require\("(@opentelemetry/instrumentation-[a-z0-9.-]+)"\)',s)}
imports=[];rows=[]
for pkg,var,cls in pairs:
    assert req[var]==pkg,(var,pkg)
    imports.append(f"import {{ {cls} }} from '{pkg}'")
    rows.append(f"  '{pkg}': {cls},")
excl=re.search(r"const defaultExcludedInstrumentations = \[(.*?)\];",s,re.S).group(1)
excl=[x.strip().strip("'") for x in excl.split(',') if x.strip()]
tpl=open(sys.argv[3]).read()
out=tpl.replace('/*IMPORTS*/','\n'.join(imports)).replace('/*ROWS*/','\n'.join(rows)).replace('/*EXCLUDED*/','['+', '.join("'"+e+"'" for e in excl)+']')
open(dst,'w').write(out)
print(len(pairs),'instrumentations; excluded',excl)
