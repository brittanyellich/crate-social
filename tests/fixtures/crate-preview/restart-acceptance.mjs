import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const kit = process.env.AAK_KIT_ROOT;
const descriptor = process.env.CRATE_TEST_DESCRIPTOR;
const playwright = process.env.CRATE_PLAYWRIGHT_MODULE;
assert.ok(kit && descriptor && playwright,
  'Set AAK_KIT_ROOT, CRATE_TEST_DESCRIPTOR, and CRATE_PLAYWRIGHT_MODULE');
const { chromium } = await import(pathToFileURL(resolve(playwright)));
const sdk = resolve(kit, 'local-test-kit/node_modules/@modelcontextprotocol/sdk/dist/esm/client');
const { Client } = await import(pathToFileURL(resolve(sdk, 'index.js')));
const { StreamableHTTPClientTransport } = await import(pathToFileURL(resolve(sdk, 'streamableHttp.js')));
const config = JSON.parse(await readFile(descriptor));
const lease = 'restart-smoke-' + Date.now();
const port = process.env.CRATE_TEST_PORT ?? '18725';
const env = {
  ...process.env,
  AAK_STATE_DIR: dirname(dirname(descriptor)),
  CRATE_KIT_DESCRIPTOR: descriptor,
  CRATE_KIT_LEASE: lease,
  CRATE_LOCAL_PORT: port,
  CRATE_SEED_DEMO: '1',
};
const result = JSON.parse(execFileSync(process.execPath, [
  resolve(kit, 'local-test-kit/kit.mjs'), 'lease', config.name, lease,
], { env }));
const credentials = JSON.parse(await readFile(result.credentials));
const origin = 'http://127.0.0.1:' + port;
let service, browser;
async function start() {
  service = spawn(process.execPath, ['scripts/crate-local/server.mjs'], {env, stdio:['ignore','pipe','inherit']});
  for await (const chunk of service.stdout) {
    if (chunk.toString().includes(origin)) return;
  }
  throw new Error('Crate did not start');
}
const clients = [];
async function connect(role) {
  const {handle,password}=credentials[role];
  const access = await fetch(config.pds+'/xrpc/com.atproto.server.createSession',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({identifier:handle,password}),
  });
  assert.equal(access.status,200);
  const {accessJwt}=await access.json();
  const client = new Client({name:'crate-restart-check',version:'1.0.0'});
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(origin+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+accessJwt}}}));
  return client;
}
async function tool(client,name,args={},error=false) {
  const result=await client.callTool({name,arguments:args});
  assert.equal(Boolean(result.isError),error,JSON.stringify(result.content));
  return result.structuredContent;
}
try {
  await start();
  if (process.env.CRATE_TEST_RENEWAL === '1') await new Promise(resolve => setTimeout(resolve, 2000));
  browser = await chromium.launch({channel:'chrome'});
  let page = await browser.newPage();
  page.on('pageerror', error => console.error(error.message));
  const renderer = page.waitForResponse(response => response.url() === origin + '/assets/markdown-it.js');
  await page.goto(origin + '/app/');
  const moduleResponse = await renderer;
  assert.equal(moduleResponse.status(), 200);
  assert.match(moduleResponse.headers()['content-type'], /javascript/);
  await page.getByLabel('Handle').fill(credentials.member.handle);
  await page.getByLabel('Password').fill(credentials.member.password);
  await page.getByRole('button',{name:'Sign in',exact:true}).click();
  await page.getByRole('button',{name:'Invited Notes'}).waitFor();
  const cookies = await page.context().storageState();
  assert.ok(cookies.cookies.find(cookie=>cookie.name==='crate_fixture').expires>Date.now()/1000);
  await browser.close();
  service.kill();
  await once(service,'exit');
  const db=new DatabaseSync(resolve(dirname(descriptor),config.generation,'crate-'+lease+'.sqlite'));
  db.prepare('UPDATE sessions SET access = ?').run('forced-expiry');
  db.close();
  await start();
  if (process.env.CRATE_TEST_RENEWAL === '1') await new Promise(resolve => setTimeout(resolve, 2000));
  browser = await chromium.launch({channel:'chrome'});
  page=await browser.newPage({storageState:cookies});
  const restartResponse = page.waitForResponse(response => response.url() === origin + '/api/session');
  await page.goto(origin + '/app/');
  const session = await restartResponse;
  assert.equal(session.status(), 200, await session.text());
  await page.getByRole('button',{name:'Team Weekly Plan'}).waitFor({timeout:5000});
  await page.getByRole('button',{name:'Invited Notes'}).waitFor();

  const owner=await connect('owner'), member=await connect('member');
  assert.match(member.getInstructions(), /crate:\/\/guide\/agent/);
  assert.equal((await member.listResources()).resources[0].uri,'crate://guide/agent');
  assert.match((await member.readResource({uri:'crate://guide/agent'})).contents[0].text,/list_crates/);
  const {crates}=await tool(owner,'list_crates');
  assert.equal(crates.length,2);
  const team = crates.find(crate => crate.mode === 'group');
  const { matches: [original] } = await tool(member, 'search_crate', {
    space: team.space, query: 'review-prep.md',
  });
  await page.getByRole('button', { name: team.name, exact: true }).click();
  await page.getByRole('button', { name: 'review-prep.md' }).click();
  await page.locator('#markdown').getByRole('heading', { name: 'Review prep' }).waitFor();
  await page.getByRole('button', { name: 'Collapse Crates pane' }).click();
  assert.equal(await page.locator('#toggle-crates').getAttribute('aria-expanded'), 'false');
  await page.reload();
  await page.getByRole('button', { name: 'Expand Crates pane' }).waitFor();
  await page.getByRole('button', { name: team.name, exact: true }).click();
  await page.getByRole('button', { name: 'review-prep.md' }).click();
  await page.locator('#markdown').getByRole('heading', { name: 'Review prep' }).waitFor();
  await page.getByRole('button', { name: 'Expand Crates pane' }).click();
  assert.equal(await page.locator('#toggle-crates').getAttribute('aria-expanded'), 'true');
  await page.locator('#markdown').getByRole('heading', { name: 'Review prep' }).waitFor();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const markdown = '# Revised review prep\n\n- **Bring notes**\n\n<div>Literal markup</div>';
  await page.getByRole('textbox', { name: 'Markdown' }).fill(markdown);
  await page.locator('#edit-preview').getByRole('heading', { name: 'Revised review prep' }).waitFor();
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.getByRole('status').getByText('Document saved.').waitFor();
  await page.getByRole('button', { name: 'review-prep.md' }).click();
  await page.locator('#markdown').getByRole('heading', { name: 'Revised review prep' }).waitFor();
  assert.equal(await page.locator('#markdown strong').textContent(), 'Bring notes');
  assert.equal(await page.locator('#markdown div').count(), 0);
  const saved = await tool(member, 'get_record', { space: team.space, uri: original.uri });
  assert.equal(saved.markdown, markdown);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await page.getByRole('button', { name: 'Copy Markdown', exact: true }).click();
  await page.getByRole('status').getByText('Markdown copied.').waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), markdown);
  assert.notEqual(saved.cid, original.cid);
  assert.equal(saved.createdAt, original.createdAt);
  await tool(member, 'update_record', {
    space: team.space, uri: original.uri, expectedCid: original.cid, markdown: 'Stale',
  }, true);

  await page.getByRole('button', { name: 'New file' }).click();
  await page.getByRole('textbox', { name: 'File path' }).fill('checks/layout.md');
  await page.getByRole('textbox', { name: 'Markdown' }).fill('# Sidebar check\n\nA unique search marker.');
  await page.getByRole('button', { name: 'Save file' }).click();
  await page.locator('#markdown').getByRole('heading', { name: 'Sidebar check' }).waitFor();
  await page.getByLabel('Filter this Crate').fill('layout');
  await page.getByRole('button', { name: 'layout.md', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'review-prep.md' }).count(), 0);
  await page.getByLabel('Search all Crates').fill('unique search marker');
  await page.getByLabel('Search all Crates').press('Enter');
  await page.getByRole('button', { name: 'Team Weekly Plan / checks/layout.md' }).click();
  await page.locator('#markdown').getByRole('heading', { name: 'Sidebar check' }).waitFor();
  await page.setViewportSize({ width: 390, height: 850 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 1440, height: 900 });

  for (const {space,name} of crates) {
    await page.getByRole('button',{name,exact:true}).click();
    await page.getByRole('button',{name:'onboarding-review.md'}).click();
    await page.locator('#markdown').filter({hasText:'Thursday at 2 Pacific'}).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Edit', exact: true }).isVisible(), false);
    assert.equal(await page.getByRole('button', { name: 'Copy Markdown', exact: true }).isVisible(), true);
    assert.equal((await tool(member,'search_crate',{space,query:'Pacific'})).matches.length,1);
    await tool(owner,'remove_member',{space,did:credentials.member.did,confirm:true});
    await tool(member,'search_crate',{space,query:'Pacific'},true);
    await page.getByRole('button',{name:'Refresh Crates'}).click();
    await page.getByRole('button',{name,exact:true}).waitFor({state:'detached'});
    assert.equal(await page.locator('#markdown').textContent(),'');
  }
  await page.getByText('No accessible Crates.').waitFor();
  const { request, success } = await import(pathToFileURL(resolve(kit, 'examples/acceptance/kit-client.mjs')));
  const broker = (action, fields) => success(request(config.broker, '/space', {
    token: config.control, body: { id: lease, role: 'owner', action, ...fields },
  }));
  const { uri: existingSpace } = await broker('create', {
    spaceType: 'social.crate.experimental.documents', skey: 'external-notes',
  });
  await broker('members', {
    space: existingSpace, members: [{ did: credentials.member.did, read: true, write: false }],
  });
  await tool(member, 'connect_space', { space: existingSpace, name: 'External Notes', confirm: true }, true);
  await tool(owner, 'connect_space', { space: existingSpace, name: 'External Notes', confirm: true });
  const { crates: discovered } = await tool(member, 'list_crates');
  assert.deepEqual(discovered.map(crate => crate.space), [existingSpace]);
  await page.getByRole('button', { name: 'Refresh Crates' }).click();
  await page.getByRole('button', { name: 'External Notes', exact: true }).click();
  await page.getByText('This Crate has no documents yet.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'New file' }).isVisible(), false);
  await page.locator('#account summary').click();
  await page.getByRole('button',{name:'Sign out'}).click();
  await page.getByRole('button',{name:'Sign in',exact:true}).waitFor();
  const replay=await fetch(origin+'/api/session',{headers:{cookie:'crate_fixture='+cookies.cookies.find(cookie=>cookie.name==='crate_fixture').value}});
  assert.equal(replay.status,401);
  console.log('PASS browser/service restart, session renewal, MCP guide, Markdown editing and stale revisions, both revocations, and sign-out.');
} finally {
  await Promise.all(clients.map(client=>client.close()));
  await browser?.close();
  service?.kill();
}
