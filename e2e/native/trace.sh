#!/usr/bin/env bash
# Run only in the networkless comparison container. Timing results from
# instrumented processes are deliberately discarded.
set -euo pipefail
test -f /.dockerenv && test "$PWD" == /test
runuser -u probe -- bash -c 'echo startup >/tmp/hie-phase'
runuser -u probe -- env HOME=/home/probe "$(cat addon-var)=/test/dist/native/native-linux-amd64.node" \
  /test/runner /test/client/src/flows.mjs /test/baseline --trace-p0 >/dev/null
bash ssh.sh baseline --trace-p0 >/dev/null
./runner -e '
const rows={};
for (const file of new Bun.Glob("hie-meter-*/result").scanSync({cwd:"/tmp"})) {
  const {role,totals}=await Bun.file("/tmp/"+file).json();
  for (const [link,counts] of Object.entries(totals)) {
    const row=(rows[link]??={})[role]??={};
    for (const [name,{calls,bytes}] of Object.entries(counts)) {
      const total=row[name]??={calls:0,bytes:0};
      total.calls+=calls;
      total.bytes+=bytes;
    }
  }
}
for(const [link,role,key] of [
  ["stdio","desktop","stdio.in"],["ssh","serve","session.open"],["wss","serve","session.open"],
  ["rtc","serve","fused.recv"],["quic","node","quic.read"],
]) if(!rows[link]?.[role]?.[key]?.bytes)throw Error("missing "+link+" "+role+" "+key+" "+JSON.stringify(rows));
const image=(await Bun.file("image").text()).trim();
const digest=async file=>new Bun.CryptoHasher("sha256").update(await Bun.file(file).arrayBuffer()).digest("hex");
console.log(JSON.stringify({image,instrumented:await digest("baseline"),driver:await digest("runner"),rows}));
'
