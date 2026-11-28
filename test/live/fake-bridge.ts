// Live harness: a real Bridge on a real port with a fake WhatsApp socket.
// Lines typed on stdin arrive as if he typed them in "Message yourself".
// Everything the bridge sends is printed as SENT <to> <text>.
import { createInterface } from 'node:readline'
import { writeFileSync, mkdirSync } from 'node:fs'
import { startBridge, selfMsg, SELF_JID } from '../helpers.ts'

const dir = process.argv[2]!
mkdirSync(dir, { recursive: true })
const { sock, port } = await startBridge({ dir })
writeFileSync(`${dir}/token`, 'test-token\n')
writeFileSync(`${dir}/port`, String(port))
const orig = sock.sendMessage.bind(sock)
sock.sendMessage = async (jid: string, content: any, opts?: any) => {
  const r = await orig(jid, content, opts)
  const who = jid === SELF_JID ? 'ME' : jid
  const what = content.text ?? (content.react ? `react ${content.react.text}` : content.document ? `file ${content.fileName}` : 'media')
  console.log(`SENT ${who} ${JSON.stringify(what)}`)
  return r
}
console.log(`READY ${port}`)
let n = 0
for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim()) sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(`LIVE${++n}`, line)] })
}
