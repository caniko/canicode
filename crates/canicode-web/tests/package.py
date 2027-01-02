"""Build the static qualification tree from a locked cdylib; no frontend bundler."""
import gzip
import hashlib
import os
import shutil
import subprocess as sp
import sys
import tempfile
import tomllib
from pathlib import Path

WEB = Path(__file__).resolve().parents[1]
ROOT = WEB.parents[1]
VT = {
    'ghostty-vt': '51b016a6aa3c29ead71c7c8acf8c01d43b064bae19957a9c9f9e2bf469267629',
    'ghostty-write-pty': '5e94c2a7dc393cab0b43be85db31a81bf2d4a3aeebb656cadf779db8447f565d',
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def package(wasm, dist):
    locked = tomllib.loads((ROOT / 'Cargo.lock').read_text())['package']
    version, = [pkg['version'] for pkg in locked if pkg['name'] == 'wasm-bindgen']
    if sp.check_output(['wasm-bindgen', '--version'], text=True).split()[1] != version:
        raise ValueError(f'Use wasm-bindgen {version}')
    if wasm.name != 'canicode_web.wasm':
        raise ValueError('Expected the browser cdylib')
    sizes = {'cold': 0, 'lazy': 0}
    assets = dist / 'assets'
    assets.mkdir(parents=True, exist_ok=True)

    def emit(name, data, lazy=False):
        path = Path(name)
        target = dist / name if name == 'index.html' else assets / f'{path.stem}.{digest(data)[:20]}{path.suffix}'
        target.write_bytes(data)
        target.with_name(target.name + '.gz').write_bytes(gzip.compress(data, mtime=0))
        br = sp.check_output(['brotli', '-q', '11', '-c'], input=data)
        target.with_name(target.name + '.br').write_bytes(br)
        sizes['lazy' if lazy else 'cold'] += len(br)
        return '/' + target.relative_to(dist).as_posix()

    with tempfile.TemporaryDirectory() as tmp:
        glue = Path(tmp)
        sp.run(['wasm-bindgen', '--target', 'web', '--no-typescript', '--out-dir', glue, wasm], check=True)
        # Never pass the Ghostty artifacts through Binaryen, even in a wildcard loop.
        sp.run(['wasm-opt', '-O3', glue / 'canicode_web_bg.wasm', '-o', glue / 'app.wasm'],
               env={**os.environ, 'BINARYEN_CORES': '4'}, check=True)
        app = emit('app.wasm', (glue / 'app.wasm').read_bytes())
        js = (glue / 'canicode_web.js').read_text().replace('canicode_web_bg.wasm', app)
        for path in sorted((glue / 'snippets').rglob('*.js')):
            spec = './' + path.relative_to(glue).as_posix()
            if spec in js:
                js = js.replace(spec, emit(path.name, path.read_bytes()))
        if './snippets/' in js:
            raise ValueError('Unresolved wasm-bindgen snippet')
        substitutions = {'appJs': emit('app.js', js.encode()), 'appWasm': app}
    for key, name in zip(('ghosttyVt', 'ghosttyPty'), VT):
        data = (ROOT / 'crates/t3-terminal/assets' / (name + '.wasm')).read_bytes()
        if digest(data) != VT[name]:
            raise ValueError(f'P2.1 digest mismatch: {name}')
        substitutions[key] = emit(name + '.wasm', data, lazy=True)
    shutil.copytree(ROOT / 'assets/notices', dist / 'notices', dirs_exist_ok=True)
    boot = (WEB / 'static/bootstrap.js').read_text()
    for key, url in substitutions.items():
        boot = boot.replace(f'@{key}@', url)
    url = emit('bootstrap.js', boot.encode())
    html = (WEB / 'index.html').read_text().replace('@bootstrap@', url)
    emit('index.html', html.encode())
    print(f'Brotli bytes: {sizes}; system fonts; both P2.1 SHA-256 verified')
    if sizes['cold'] > 8 * 1024**2:
        raise ValueError('Cold browser transfer exceeds 8 MiB')


if __name__ == '__main__':
    package(Path(sys.argv[1]), Path(sys.argv[2]))
