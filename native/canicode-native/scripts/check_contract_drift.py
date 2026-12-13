#!/usr/bin/env python3
"""Run the real native Rust exporter, then compare or replace generated outputs.

No fallback to preview generation is permitted. --write requires successful Rust
execution and explicit review of the resulting generated diff.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

HERE=Path(__file__).resolve().parent
OUTPUT_FILES=('types.ts','export-registry.json')
OUTPUT_DIRS=('schemas','bindings')

def sha(path): return hashlib.sha256(path.read_bytes()).hexdigest()

def generated_files(root):
    found={name:sha(root/name) for name in OUTPUT_FILES if (root/name).is_file()}
    for folder in OUTPUT_DIRS:
        for path in sorted((root/folder).rglob('*')):
            if path.is_file(): found[path.relative_to(root).as_posix()]=sha(path)
    return found

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--repo',required=True,type=Path)
    p.add_argument('--write',action='store_true')
    args=p.parse_args()
    repo=args.repo.resolve()
    source=repo/'native/canicode-native/src/contracts/canicode_policy'
    exporter=repo/'native/canicode-native/examples/export_contracts.rs'
    output=repo/'packages/contracts/src/generated/canicode_policy/v1'
    if not source.is_dir() or not exporter.is_file():
        raise SystemExit('Missing native contract sources or exporter example')
    source_hashes={f'rust/{x.relative_to(source).as_posix()}':sha(x) for x in sorted(source.rglob('*.rs'))}
    source_hashes['export_contracts.rs']=sha(exporter)
    source_hashes.update({name:sha(HERE/name) for name in ('modularize_exports.py','check_contract_drift.py')})
    with tempfile.TemporaryDirectory(prefix='canicode-contracts-') as name:
        generated=Path(name)
        env=dict(os.environ,CANICODE_CONTRACT_OUTPUT=str(generated))
        command=['cargo','run','--locked','-p','canicode-native','--example','export_contracts']
        subprocess.run(command,cwd=repo,env=env,check=True)
        subprocess.run([os.environ.get('PYTHON','python3'),str(HERE/'modularize_exports.py'),str(generated)],check=True)
        expected=generated_files(generated)
        if not args.write:
            actual=generated_files(output)
            differences=sorted(k for k in expected.keys()|actual.keys() if expected.get(k)!=actual.get(k))
            if differences: raise SystemExit('Generated contract drift: '+', '.join(differences))
            status_path=output/'EXPORT_SNAPSHOT_STATUS.json'
            status=json.loads(status_path.read_text()) if status_path.is_file() else {}
            if status.get('status')!='verified_rust_export' or status.get('sourceSha256')!=source_hashes:
                raise SystemExit('Export provenance is unverified or stale; run --write after reviewing source changes')
            if status.get('exportedSha256')!=expected:
                raise SystemExit('Tracked export hash manifest differs from the real generated outputs')
            print('PASS: real Rust export, modular schemas, bindings and source hashes match')
            return
        output.mkdir(parents=True,exist_ok=True)
        for folder in OUTPUT_DIRS:
            if (output/folder).exists(): shutil.rmtree(output/folder)
            shutil.copytree(generated/folder,output/folder)
        for filename in OUTPUT_FILES: shutil.copy2(generated/filename,output/filename)
        status={'schemaVersion':'1.1','status':'verified_rust_export',
                'sourceSha256':source_hashes,'exportedSha256':expected,
                'command':command,'rustcVersion':subprocess.check_output(['rustc','--version'],cwd=repo,text=True).strip(),
                'lockfileSha256':sha(repo/'Cargo.lock'),
                'scope':'Contract export only; policy and lifecycle conformance must pass separately.'}
        (output/'EXPORT_SNAPSHOT_STATUS.json').write_text(json.dumps(status,sort_keys=True,indent=2)+'\n')
        print('Updated outputs from successful Rust export; review and commit generated files with source')

if __name__=='__main__': main()
