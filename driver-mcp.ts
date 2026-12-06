// mcp-driver.ts — drive thunderbird-archive through the real MCP protocol.
// Spawns `bun run src/index.ts` as a child (ENABLE_HTTP_SERVER=true, so the
// SAME process owns the bridge the extension polls AND serves the tools),
// waits for the extension, then archives every message of every account.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const REPO = '/home/weissto_local/git/thunderbird-archive';

const transport = new StdioClientTransport({
  command: 'bash',
  args: ['-c', 'exec 2>>/tmp/server-stderr.log; exec bun run src/index.ts'],
  cwd: REPO,
  stderr: 'pipe',
  env: { ...process.env, ENABLE_HTTP_SERVER: 'true' },
});

const client = new Client({ name: 'thunderbird-archive-driver', version: '1.0.0' });
console.log('connecting to spawned MCP server…');
await client.connect(transport);
console.log('MCP connected; waiting for Thunderbird extension…');

let connected = false;
for (let i = 0; i < 120; i++) {
  try {
    const r: any = await fetch('http://127.0.0.1:8642/health').then((r) => r.json());
    if (r.thunderbirdConnected) { connected = true; console.log('extension connected after', i, 's'); break; }
  } catch { /* server still starting */ }
  await new Promise((r) => setTimeout(r, 1000));
}
if (!connected) { console.error('FATAL: extension never connected; server left running'); process.exit(2); }

async function callTool(name: string, args: any = {}) {
  try {
    const res: any = await client.callTool({ name, arguments: args });
    const txt = (res.content ?? []).map((c: any) => c.text ?? '').join('');
    try { return JSON.parse(txt); }
    catch { throw new Error(`non-JSON tool text for ${name}: ${txt.slice(0,400)}`); }
  } catch (e: any) {
    console.error(`  callTool(${name}) protocol error: ${(e.message||e).toString().slice(0,150)}`);
    return { success: false, error: String(e) };
  }
}

const accounts = await callTool('list_accounts');
console.log('ACCOUNTS:', JSON.stringify(accounts.accounts?.map((a: any) => a.name) ?? accounts));

let archived = 0, skipped = 0, failed = 0;
for (const acct of accounts.accounts ?? []) {
  const folders = await callTool('list_folders', { accountId: acct.id });
  const flat: any[] = [];
  const walk = (f: any) => { flat.push(f); (f.subFolders ?? []).forEach(walk); };
  (folders.folders ?? []).forEach(walk);
  console.log(`\n== ${acct.name} — ${flat.length} folders`);

  for (const folder of flat) {
    const msgs = await callTool('list_messages', { folderId: folder.id, limit: 100000 });
    const list = msgs.messages ?? [];
    if (!list.length) continue;
    let a = 0, s = 0;
    for (const m of list) {
      try {
        const out = await callTool('archive_email', { messageId: String(m.id), account: acct.id, folder: folder.id });
        if (out.archived) { a++; archived++; } else if (out.skipped) { s++; skipped++; }
      } catch (e: any) {
        failed++;
        if (failed <= 10) console.error(`  ERR ${m.id}: ${(e.message || e).toString().slice(0, 140)}`);
      }
      if ((a + s) % 100 === 0) await new Promise((r) => setTimeout(r, 1)); // keep event loop healthy
    }
    console.log(`  ${(folder.path || folder.name).padEnd(40)} msgs=${String(list.length).padStart(5)} archived=${a} skipped=${s}`);
  }
}

console.log(`\nTOTAL: archived=${archived} skipped=${skipped} failed=${failed}`);
const v = await callTool('verify_archive');
console.log('VERIFY:', JSON.stringify(v));
await client.close();
process.exit(0);
