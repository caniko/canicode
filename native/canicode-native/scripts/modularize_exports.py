#!/usr/bin/env python3
"""Layout-only postprocessor for REAL Rust-generated schema output.

No contract definitions live here. Takes the export directory produced by the
native export_contracts example and hoists/references its definitions by module.
This program does not turn hand-authored previews into verified Rust output.
"""
import argparse
import json
from pathlib import Path

BASE = 'https://canicode.invalid/contracts/v1.1/'

def canonical(value):
    if isinstance(value, dict):
        return {k:canonical(v) for k,v in sorted(value.items()) if k not in {'title','$schema','$id'}}
    if isinstance(value, list): return [canonical(v) for v in value]
    return value

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('export_directory',type=Path)
    args=parser.parse_args()
    base=args.export_directory
    records=[json.loads(p.read_text()) for p in sorted((base/'raw').glob('*.json'))]
    if not records: raise SystemExit('No real raw exports found')
    owners={r['rust_schema_name']:(r['module'],r['public_name']) for r in records}
    if len(owners)!=len(records): raise SystemExit('Duplicate registered Rust schema name')
    registered=set(owners)
    roots={r['module']:r['public_name'] for r in records if r['root']}
    definitions={}
    for r in records:
        schema=dict(r['schema']); schema.pop('$schema',None); schema.pop('$id',None)
        nested=schema.pop('$defs',{})
        definitions[r['rust_schema_name']]=schema
        for name, value in nested.items():
            if name in registered: continue
            previous=definitions.get(name)
            if previous is not None and canonical(previous)!=canonical(value):
                raise SystemExit('Conflicting generated definition: '+name)
            definitions[name]=value
            # Dependencies of one registered module remain with that module.
            # Shared registered types have explicit ownership above.
            owner=owners.get(name)
            if owner is None: owners[name]=(r['module'],name)
            elif owner[0]!=r['module']: owners[name]=('common',name)
    def rewrite(value,module,source):
        if isinstance(value,list): return [rewrite(v,module,source) for v in value]
        if not isinstance(value,dict): return value
        out={}
        for key,val in value.items():
            if key=='$ref':
                if val == '#':
                    name=source
                elif val.startswith('#/$defs/'):
                    name=val[len('#/$defs/'):].replace('~1','/').replace('~0','~')
                else:
                    raise ValueError('Unexpected external/unregistered generated reference: '+val)
                target,name=owners[name]
                escaped=name.replace('~','~0').replace('/','~1')
                out[key]=('' if target==module else target+'.schema.json')+'#/$defs/'+escaped
            else: out[key]=rewrite(val,module,source)
        return out
    schema_dir=base/'schemas'; schema_dir.mkdir()
    for module,root in sorted(roots.items()):
        defs={owners[n][1]:rewrite(v,module,n) for n,v in definitions.items() if owners[n][0]==module}
        data={'$schema':'https://json-schema.org/draft/2020-12/schema','$id':BASE+module+'.schema.json','$ref':'#/$defs/'+root,'$defs':defs}
        (schema_dir/(module+'.schema.json')).write_text(json.dumps(data,sort_keys=True,indent=2)+'\n')
    bindings=sorted((base/'bindings').rglob('*.ts'))
    if not bindings: raise SystemExit('No generated TypeScript bindings found')
    barrel=['// Generated from native Rust contracts; do not edit.']
    for path in bindings:
        relative=path.relative_to(base).as_posix()
        barrel.append('export type * from "./'+relative+'";')
    (base/'types.ts').write_text('\n'.join(barrel)+'\n')
    registry={'schemaVersion':'1.1','namespace':'canicode_policy.v1',
              'status':'rust_exported','modules':[],
              'bindingOutput':'types.ts'}
    rust_modules={'plugin-hooks':'plugin_hooks','policy-pack':'policy_pack','conformance-case':'conformance'}
    for module,root in sorted(roots.items()):
        registry['modules'].append({'schemaFile':'schemas/'+module+'.schema.json',
            'rootType':root,'rustModule':rust_modules.get(module,module),
            'exportedDefinitions':sorted(owners[n][1] for n in definitions if owners[n][0]==module)})
    (base/'export-registry.json').write_text(json.dumps(registry,sort_keys=True,indent=2)+'\n')
    print(json.dumps({'schemas':len(roots),'bindingFiles':len(bindings),'source':'Rust exporter output'},indent=2))

if __name__=='__main__': main()
