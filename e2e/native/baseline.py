"""Build a separate diagnostic copy of the frozen baseline, never a timing binary."""
import argparse
import os
import subprocess
import tempfile
from pathlib import Path

REV = '048d92e09177e5635a6ddf4e4303563c2f9597ad'
# The marker is writable only by the probe user in the disposable container.
# No contents, addresses, command lines, keys or request IDs leave a process.
MODULE = """
import {existsSync, mkdtempSync, readFileSync, writeFileSync, renameSync} from 'node:fs';
let output, pending=false;
const totals = {};
const cmd=process.argv[2];
const role = !cmd || cmd.startsWith('-') ? 'serve' : ['serve','desktop','node','dial'].includes(cmd) ? cmd : 'other';
function save(){
  writeFileSync(output+'.tmp', JSON.stringify({role,totals}),{mode:0o600});
  renameSync(output+'.tmp',output);
}
export function meter(label, data) {
  if(!data)return;
  if(!output){
    if(!existsSync('/.dockerenv')) throw Error('diagnostic image only');
    output=mkdtempSync('/tmp/hie-meter-')+'/result';
    process.on('exit',save);
  }
  const phase=readFileSync('/tmp/hie-phase','utf8').trim();
  if(!['startup','stdio','wss','rtc','ssh','quic'].includes(phase))throw Error('bad phase');
  const row=((totals[phase]??={})[label]??={calls:0,bytes:0});
  row.calls++;
  row.bytes+=data.byteLength;
  if(!pending){pending=true;setTimeout(()=>{pending=false;save()},25).unref()}
}
"""


def inject(root, path, *changes):
    file = root / 'backend' / path
    source = file.read_text()
    for literal, insert, after in changes:
        if source.count(literal) != 1:
            raise ValueError(f'expected one counter location in {path}: {literal}')
        source = source.replace(literal, literal + insert if after else insert + literal)
    file.write_text("import { meter } from '#shared/host/meter.ts';\n" + source)


def instrument(root):
    (root / 'backend/shared/host/meter.ts').write_text(MODULE)
    for file, name, size in (('yamux', 'yamux', '64 * 1024'), ('quicmux', 'quic', 'QUIC_MAX_WRITE_CHUNK')):
        wire = [
            ('if (!this.native.pushWire(chunk))', "meter('yamux.pushWire',chunk);", False),
            ('chunk = await this.native.pullWire();', "meter('yamux.pullWire',chunk);", True),
        ] if name == 'yamux' else []
        inject(root, f'shared/proto/{file}.ts', *wire,
               (f'chunk = await this.native.read({size});', f"meter('{name}.read',chunk);", True),
               ('void this.native.write(chunk)', f"meter('{name}.write',chunk);", False))
    inject(root, 'hosts/desktop/mux.ts',
           ('applyBatch(native.pushWire(bytes));', "meter('stdio.pushWire',bytes);", False),
           ('for (const wire of batch.outboundWire) {', "meter('stdio.pullWire',wire);", True),
           ('const res = this.native.streamTrySend', "meter('stdio.send',msg);", False),
           ('for (const { streamId, event } of batch.streamEvents) {', "meter('stdio.recv',event.data);", True))
    inject(root, 'shared/proto/hublink/nativeSession.ts',
           ('return this.native.send(msg,', "meter('fused.send',msg);", False),
           ('return this.native.trySend(msg,', "meter('fused.trySend',msg);", False),
           ('const ev = this.native.tryRecv();', "meter('fused.recv',ev?.data);", True))
    inject(root, 'shared/proto/hublink/framing.ts',
           ('const onData = (chunk: Uint8Array | string) => {', "meter(kind+'.in',typeof chunk==='string'?Buffer.from(chunk):chunk);", True),
           ('const ok = writable.write(framed);', "meter(kind+'.out',framed);", False))
    inject(root, 'shared/proto/hublink/noiseCore.ts',
           ('const ct = this.encryptFn(this.key, encodeNoiseNonce(this.n)', "meter('session.seal',plaintext);", False),
           ('const pt = this.decryptFn(this.key, encodeNoiseNonce(this.n)', "meter('session.open',ciphertext);", False))
    inject(root, 'shared/proto/hublink/crypto.ts',
           ("const c = createCipheriv('chacha20-poly1305'", "meter('aead.seal',plaintext);", False),
           ("const d = createDecipheriv('chacha20-poly1305'", "meter('aead.open',ciphertextWithTag);", False))
    inject(root, 'shared/proto/hublink/streamport.ts',
           ('this.stream.trySend(data, { aux });', "meter('port.out.'+this.streamKind+'.'+aux,data);", False),
           ('onFrame(aux, payload);', "meter('port.in.'+this.streamKind+'.'+aux,payload);", False))


def build(base, target, version):
    if subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=base, text=True).strip() != REV:
        raise SystemExit('wrong baseline')
    subprocess.run(['git', 'diff', '--exit-code', 'HEAD', '--'], cwd=base, check=True, stdout=subprocess.DEVNULL)
    with tempfile.TemporaryDirectory(prefix='hie-counter-') as tmp:
        root = Path(tmp)
        subprocess.run(['git', 'checkout-index', '-a', f'--prefix={root}/'], cwd=base, check=True)
        for folder, _, _ in os.walk(root):
            relative = Path(folder).relative_to(root)
            modules = base / relative / 'node_modules'
            if modules.is_dir():
                (Path(folder) / 'node_modules').symlink_to(modules, target_is_directory=True)
        (root / 'dist').symlink_to(base / 'dist', target_is_directory=True)
        instrument(root)
        subprocess.run(['bun', 'backend/scripts/fetch-hc.ts', '--out', 'helpers', 'linux/amd64'], cwd=root, check=True)
        subprocess.run(['bun', 'backend/scripts/build.ts', '--out', str(target), '--target', 'bun-linux-x64-baseline',
                        '--version', version, '--hc', 'helpers', '--ext', 'dist/payload/ext',
                        '--encoder', 'dist/deps/encoder', '--native', 'dist/native'], cwd=root, check=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('base', type=Path)
    parser.add_argument('target', type=Path)
    parser.add_argument('version')
    args = parser.parse_args()
    build(args.base.resolve(), args.target.resolve(), args.version)
