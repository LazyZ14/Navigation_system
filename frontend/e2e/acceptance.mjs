import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, appendFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import puppeteer from 'puppeteer-core';
import {installAmapFixture} from './amap-fixture.js';

const frontend = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(frontend, '..');
const artifacts = join(root, '.superpowers/phase5/browser');
mkdirSync(artifacts, {recursive: true});
const freePort = () => new Promise((resolve, reject) => {
  const server = createServer(); server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {const {port} = server.address(); server.close(() => resolve(port));});
});
const apiPort = await freePort(); const webPort = await freePort();
const api = `http://127.0.0.1:${apiPort}`; const web = `http://127.0.0.1:${webPort}`;
const python = join(root, 'backend/.venv/bin/python');
assert(existsSync(python), 'Prepare the existing backend .venv before browser acceptance');
const chrome = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(p => p && existsSync(p));
assert(chrome, 'Set CHROME_BIN to an installed Chrome/Chromium executable; no browser is downloaded');
const temporary = mkdtempSync(join(tmpdir(), 'navigation-phase5-'));

const children = new Set();
function start(command, args, cwd, env, name) {
  const child = spawn(command, args, {cwd, env: {...process.env, ...env}, stdio: ['ignore', 'pipe', 'pipe']});
  children.add(child);
  child.once('exit', () => children.delete(child));
  child.on('error', error => appendFileSync(join(artifacts, `${name}.log`), String(error)));
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => appendFileSync(join(artifacts, `${name}.log`), data));
  return child;
}
async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    child.once('exit', () => {clearTimeout(timer); resolve();});
    child.kill('SIGTERM');
  });
}
async function waitFor(url) {
  for (let i = 0; i < 100; i++) {
    try {if ((await fetch(url)).ok) return;} catch {}
    await delay(100);
  }
  throw new Error(`Local server did not become ready: ${url}`);
}
const backendEnv = {NAVIGATION_DB_PATH: join(temporary, 'sessions.sqlite3'), GPS_DEVICE_TOKENS_JSON: JSON.stringify({'synthetic-e2e': 'synthetic-e2e-token'}), VISION_SOURCE: '', VISION_ACCESS_TOKEN: '', VISION_ALLOWED_ORIGINS: web};
function startApi() {return start(python, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(apiPort)], join(root, 'backend'), backendEnv, 'api');}
let apiChild; let browser;
async function active() {const r = await fetch(`${api}/api/navigation/sessions/active`); return r.status === 204 ? null : r.json();}
async function endActive() {
  const record = await active();
  if (record) assert((await fetch(`${api}/api/navigation/sessions/${record.session_id}/end`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({expected_revision: record.revision})})).ok);
}
let sequence = 0;
async function gps(overrides = {}) {
  const response = await fetch(`${api}/api/gps/fixes`, {method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer synthetic-e2e-token'}, body: JSON.stringify({
    schema_version: 1, device_id: 'synthetic-e2e', stream_id: '11111111-1111-4111-8111-111111111111', sequence: ++sequence,
    lat: 22.3734, lon: 113.5786, accuracy_m: 5, speed_mps: 10, heading_deg: 180, timestamp: new Date().toISOString(), ...overrides,
  })}); assert.equal(response.status, 202);
}
async function pageFor(context, mode = 'demo') {
  const page = await context.newPage();
  await page.setViewport({width: 1280, height: 850});
  const errors = [];
  const transport = {endGate: null};
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => {errors.push(String(error)); console.error('PAGE ERROR', String(error));});
  page.on('requestfailed', request => console.error('REQUEST FAILED', request.url(), request.failure()?.errorText));
  await page.setRequestInterception(true);
  page.on('request', async request => {
    if (request.url().endsWith('/end') && request.method() === 'POST' && transport.endGate) await transport.endGate;
    const url = new URL(request.url());
    if (url.protocol === 'data:' || (url.hostname === '127.0.0.1' && [String(apiPort), String(webPort)].includes(url.port))) request.continue();
    else request.abort();
  });
  await page.evaluateOnNewDocument(installAmapFixture);
  await page.goto(`${web}/amap.html?mode=${mode}`, {waitUntil: 'domcontentloaded'});
  try { await page.waitForFunction(() => document.querySelector('#session-recovery').style.display === 'none'); }
  catch (error) {console.error('STARTUP STATE', await page.evaluate(() => ({status: document.querySelector('#session-status')?.textContent, map:document.querySelector('#map-fault-text')?.textContent, fixture: !!window.__acceptance}))); throw error;}
  await page.waitForFunction(() => Boolean(window.__acceptance?.map));
  return {page, errors, transport};
}
async function click(page, selector) {await page.locator(selector).click();}
async function demoStart(page) {
  await click(page, '#btn-use-preset');
  await page.waitForFunction(() => !document.querySelector('#btn-start-navigation').disabled);
  await click(page, '#btn-start-navigation');
  await page.waitForFunction(() => document.querySelector('#demo-playback-bar').style.display === 'flex');
}
async function finish(page) {
  if (await page.$eval('#control-panel', el => el.classList.contains('collapsed'))) await click(page, '#btn-drawer-reopen');
  await click(page, '#btn-end-navigation'); await click(page, '#btn-confirm-end');
  await page.waitForFunction(() => document.querySelector('#end-confirm-modal').style.display === 'none');
}
async function assertActionContrast(page, selector) {
  const colors = await page.$eval(selector, el => {const s=getComputedStyle(el); return [s.color,s.backgroundColor];});
  const luminance = css => css.match(/[\d.]+/g).slice(0,3).map(Number).map(v => {v/=255; return v<=0.04045 ? v/12.92 : ((v+0.055)/1.055)**2.4;}).reduce((sum,v,i) => sum+v*[0.2126,0.7152,0.0722][i],0);
  const [a,b] = colors.map(luminance);
  assert((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05) >= 4.5, `${selector}: text contrast must reach 4.5:1`);
}
const passed = [];
const screenshots = process.argv.includes('--screenshots');
const caseFilter = process.argv.find(arg => arg.startsWith('--case='))?.slice(7);
async function screenshot(page, name) {
  if (!screenshots) return;
  await page.waitForFunction(() => document.getAnimations().length === 0);
  await page.screenshot({path:join(artifacts, name)});
}
async function shiftTab(page) { await page.keyboard.down('Shift'); await page.keyboard.press('Tab'); await page.keyboard.up('Shift'); }
async function test(name, run) {
  if (caseFilter && !name.includes(caseFilter)) return;
  await endActive(); const context = await browser.createBrowserContext();
  try {await run(context); passed.push(name); console.log(`PASS ${name}`);} finally {await context.close();}
}
try {
  apiChild = startApi(); await waitFor(`${api}/api/health`);
  start(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], frontend,
    {VOICE_API_URL: api, VITE_AMAP_KEY: 'synthetic-e2e-key', VITE_AMAP_SECURITY_KEY: 'synthetic-e2e-security'}, 'vite');
  await waitFor(`${web}/amap.html`);
  browser = await puppeteer.launch({executablePath: chrome, headless: true});

  await test('Responsive targets, reduced motion and screenshots', async context => {
    const {page, errors} = await pageFor(context);
    assert(!(await page.$eval('#amap-status', el => el.textContent)).includes('正在联网加载'), 'Ready Demo must not keep a loading label');
    await assertActionContrast(page, '#btn-mode-demo');
    for (const [name, width, height] of [['desktop',1280,850], ['tablet',1024,768], ['narrow',390,844]]) {
      await page.setViewport({width,height});
      const smallTargets = await page.$$eval('button', buttons => buttons.filter(b => b.getClientRects().length && !b.disabled).map(b => ({id:b.id,rect:b.getBoundingClientRect()})).filter(({rect}) => rect.width < 44 || rect.height < 44).map(b => b.id));
      assert.deepEqual(smallTargets, [], `${name}: all visible controls need 44px targets`);
      const bounds = await page.$eval('#control-panel', el => {const r=el.getBoundingClientRect(); return {left:r.left,right:r.right};});
      assert(bounds.left >= 0 && bounds.right <= width, `${name}: drawer stays in viewport`);
      await screenshot(page, `${name}.png`);
    }
    await click(page, '#btn-config-key');
    await page.waitForFunction(() => document.querySelector('#key-modal').style.display === 'flex');
    await screenshot(page, 'narrow-key-dialog.png');
    const modalBounds = await page.$eval('#key-modal .modal-content', el => {const r=el.getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom};});
    assert(modalBounds.left >= 0 && modalBounds.right <= 390 && modalBounds.top >= 0 && modalBounds.bottom <= 844);
    await page.keyboard.press('Escape');
    await demoStart(page);
    const separated = await page.evaluate(() => {
      const a=document.querySelector('#demo-playback-bar').getBoundingClientRect();
      const b=document.querySelector('#map-controls-dock').getBoundingClientRect();
      return a.bottom <= b.top || b.bottom <= a.top || a.right <= b.left || b.right <= a.left;
    });
    assert(separated, 'Narrow Demo playback must not overlap map controls');
    await screenshot(page, 'narrow-navigation.png');
    await click(page, '#btn-drawer-reopen');
    await page.waitForFunction(() => !document.querySelector('#control-panel').classList.contains('collapsed'));
    const drawerClear = await page.evaluate(() => document.querySelector('#control-panel').getBoundingClientRect().top >= document.querySelector('#top-turn-bar').getBoundingClientRect().bottom);
    assert(drawerClear, 'Narrow drawer must not cover essential turn guidance');
    await screenshot(page, 'narrow-navigation-drawer.png');
    await page.emulateMediaFeatures([{name:'prefers-reduced-motion',value:'reduce'}]);
    assert.equal(await page.$eval('#control-panel', el => getComputedStyle(el).transitionDuration), '0s');
    assert.deepEqual(errors, []);
  });

  await test('Demo lifecycle, modal keyboard focus and terminal End', async context => {
    const {page, errors} = await pageFor(context);
    await demoStart(page);
    assert(await page.$eval('#btn-mode-live', el => el.disabled));
    assert(await page.$eval('#btn-mode-demo', el => el.disabled));
    await click(page, '#btn-demo-pause-resume');
    assert.equal(await page.$eval('#demo-playback-status', el => el.textContent), '已暂停');
    await click(page, '#btn-demo-pause-resume'); await click(page, '#btn-demo-restart');
    await click(page, '#btn-drawer-reopen'); await click(page, '#btn-end-navigation');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-cancel-end', 'End dialog must initially focus Continue navigation');
    assert(await page.$eval('#workspace-shell', el => el.inert), 'Dialog must make the background inert');
    await screenshot(page, 'end-confirm.png');
    const dangerBase = await page.$eval('#btn-confirm-end', el => getComputedStyle(el).backgroundColor);
    await page.hover('#btn-confirm-end');
    await page.waitForFunction(base => getComputedStyle(document.querySelector('#btn-confirm-end')).backgroundColor !== base, {}, dangerBase);
    await assertActionContrast(page, '#btn-confirm-end');
    await shiftTab(page);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-confirm-end');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-cancel-end');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-end-navigation');
    assert(await active(), 'Cancel must retain the session');
    await finish(page); assert.equal(await active(), null);
    await page.reload({waitUntil: 'domcontentloaded'});
    await page.waitForFunction(() => document.querySelector('#session-recovery').style.display === 'none');
    assert.equal(await page.$eval('#demo-playback-bar', el => el.style.display), 'none');
    assert.deepEqual(errors, []);
  });

  await test('Mode keyboard controls, labeled inputs and Key dialog', async context => {
    const {page, errors} = await pageFor(context);
    await click(page, '#btn-input-mode-voice'); await click(page, '#btn-drawer-collapse');
    await page.focus('#btn-drawer-reopen'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement.id === 'btn-voice-search');
    assert(await page.$eval('#btn-voice-search', el => el.getClientRects().length > 0));
    await click(page, '#btn-input-mode-text');
    await page.focus('#btn-mode-demo'); await page.keyboard.press('ArrowLeft');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-mode-live');
    assert.equal(await page.$eval('#btn-mode-live', el => el.getAttribute('aria-selected')), 'true');
    await page.keyboard.press('End'); assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-mode-demo');
    assert(await page.$eval('#input-poi-keyword', el => Boolean(el.labels?.length || el.getAttribute('aria-label'))));
    await click(page, '#btn-config-key');
    await page.waitForFunction(() => document.querySelector('#key-modal').style.display === 'flex');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'input-amap-key');
    await shiftTab(page); assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-save-key');
    await page.keyboard.press('Escape'); assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-config-key');
    await click(page, '#btn-map-more'); await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-map-more');
    assert.deepEqual(errors, []);
  });

  await test('Drawer gestures, alternatives, staged destination, arrival and multi-client conflict', async context => {
    const {page, errors} = await pageFor(context);
    await page.mouse.move(950, 400); await page.mouse.down(); await page.mouse.move(990, 440, {steps: 5}); await page.mouse.up();
    assert.equal(await page.$eval('#control-panel', el => el.classList.contains('collapsed')), false);
    await page.mouse.click(950, 400);
    await page.waitForFunction(() => document.querySelector('#control-panel').classList.contains('collapsed'));
    await click(page, '#btn-drawer-reopen');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'input-poi-keyword');
    await click(page, '#btn-use-preset');
    await page.waitForFunction(() => !document.querySelector('#btn-start-navigation').disabled);
    await click(page, '#btn-toggle-alternatives');
    await click(page, '.route-alt-item:last-child'); await click(page, '#btn-start-navigation');
    await page.waitForFunction(() => document.querySelector('#demo-playback-bar').style.display === 'flex');
    assert((await active()).route_id.endsWith('-1'));
    await click(page, '#btn-demo-pause-resume');
    await click(page, '#btn-drawer-reopen');
    const firstDestination = (await active()).destination.name;
    async function stageDestination(name) {
      await click(page, '#btn-change-destination'); await page.type('#input-staged-keyword', name);
      await click(page, '#btn-staged-search'); await click(page, '#staged-poi-results button');
      await page.waitForFunction(() => !document.querySelector('#btn-commit-staged').disabled);
    }
    await stageDestination('合成新终点'); await click(page, '#btn-cancel-staged');
    assert.equal((await active()).destination.name, firstDestination);
    await stageDestination('合成新终点'); await click(page, '#btn-commit-staged');
    await page.waitForFunction(() => document.querySelector('#active-dest-name').textContent === '合成新终点');
    await click(page, '#btn-demo-pause-resume');
    await stageDestination('本页未提交终点');
    await click(page, '#btn-drawer-collapse');
    await page.focus('#btn-drawer-reopen'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement.id === 'input-staged-keyword');
    let record = await active();
    const otherClient = await fetch(`${api}/api/navigation/sessions/${record.session_id}/route`, {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({expected_revision:record.revision, destination:{...record.destination,name:'另一客户端确认的终点'}, route_id:'other-client-route', route:record.route})});
    assert(otherClient.ok);
    await click(page, '#btn-commit-staged');
    await page.waitForFunction(() => document.querySelector('#session-status').textContent.includes('恢复中'));
    await click(page, '#btn-session-retry');
    await page.waitForFunction(() => document.querySelector('#session-recovery').style.display === 'none');
    assert.equal(await page.$eval('#active-dest-name', el => el.textContent), '另一客户端确认的终点');
    record = await active();
    assert((await fetch(`${api}/api/navigation/sessions/${record.session_id}/state`, {method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({expected_revision:record.revision,lifecycle_state:'arrived_nearby',demo_distance_m:record.route.total_distance_m})})).ok);
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => document.querySelector('#demo-playback-status').textContent === '已到达');
    assert(await active(), 'Arrival must retain the active session');
    await click(page, '#btn-demo-restart');
    await page.waitForFunction(() => document.querySelector('#demo-playback-status').textContent === '演示中');
    await finish(page); assert.deepEqual(errors, []);
  });

  await test('Demo reload, voice preference, backend restart and outage recovery', async context => {
    const {page, errors} = await pageFor(context); await demoStart(page);
    await click(page, '#btn-drawer-reopen'); await click(page, '.switch');
    await page.waitForFunction(() => document.querySelector('#active-remaining').textContent.length > 0);
    await delay(5200);
    const record = await active(); assert(record.demo_distance_m > 0);
    await stop(apiChild); apiChild = startApi(); await waitFor(`${api}/api/health`);
    await page.reload({waitUntil: 'domcontentloaded'});
    await page.waitForFunction(() => document.querySelector('#session-recovery').style.display === 'none');
    assert.equal(await page.$eval('#demo-playback-status', el => el.textContent), '已暂停');
    assert.equal((await active()).session_id, record.session_id);
    assert.equal(await page.$eval('#toggle-voice-guidance', el => el.checked), true);
    await stop(apiChild);
    await page.reload({waitUntil: 'domcontentloaded'});
    await page.waitForFunction(() => document.querySelector('#session-status').textContent.includes('恢复中'));
    apiChild = startApi(); await waitFor(`${api}/api/health`); await click(page, '#btn-session-retry');
    await page.waitForFunction(() => document.querySelector('#session-recovery').style.display === 'none');
    assert.equal(await page.$eval('#demo-playback-status', el => el.textContent), '已暂停');
    assert.deepEqual(errors, []);
  });

  await test('Failed End keeps the modal usable and navigation recoverable', async context => {
    const {page, errors, transport} = await pageFor(context); await demoStart(page);
    await click(page, '#btn-drawer-reopen'); await click(page, '#btn-end-navigation');
    let releaseEnd;
    transport.endGate = new Promise(resolve => {releaseEnd = resolve;});
    await click(page, '#btn-confirm-end');
    await page.waitForFunction(() => document.querySelector('#btn-confirm-end').disabled);
    await delay(100);
    assert(await page.$eval('#end-confirm-modal', el => el.contains(document.activeElement)), 'Pending End must keep focus within the modal');
    await stop(apiChild); releaseEnd(); transport.endGate = null;
    await page.waitForFunction(() => document.querySelector('#session-status').textContent.includes('恢复中'));
    assert.equal(await page.$eval('#end-confirm-modal', el => el.style.display), 'flex');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-cancel-end', 'Failed End must keep focus inside the dialog without another Tab');
    assert(await page.$eval('#end-confirm-error', el => !el.hidden && el.textContent.length > 0), 'End failure must be announced within the active modal');
    await page.keyboard.press('Escape');
    assert.equal(await page.$eval('#workspace-shell', el => el.inert), false);
    apiChild = startApi(); await waitFor(`${api}/api/health`);
    await click(page, '#btn-session-retry');
    await page.waitForFunction(() => document.querySelector('#session-recovery').style.display === 'none');
    assert(await active()); await finish(page); assert.deepEqual(errors, []);
  });

  await test('Unreachable route blocks Start', async context => {
    const {page, errors} = await pageFor(context);
    await page.evaluate(() => {window.__acceptance.failRoutes = true;}); await click(page, '#btn-use-preset');
    await page.waitForFunction(() => document.querySelector('#amap-status').textContent.includes('无可达'));
    assert(await page.$eval('#btn-start-navigation', el => el.disabled)); assert.equal(await active(), null);
    assert.deepEqual(errors, []);
  });

  await test('Live GPS gate, noise freeze, camera fault, split and throttled reroute', async context => {
    const {page, errors} = await pageFor(context, 'live');
    await assertActionContrast(page, '#btn-mode-live');
    assert(await page.$eval('#btn-start-navigation', el => el.disabled));
    await gps();
    await page.waitForFunction(() => document.querySelector('#live-signal-badge').textContent.includes('在线'));
    await page.type('#input-poi-keyword', '合成终点'); await click(page, '#btn-text-search');
    await page.waitForSelector('.poi-card'); await click(page, '.poi-card');
    await page.waitForFunction(() => !document.querySelector('#btn-start-navigation').disabled); await click(page, '#btn-start-navigation');
    await page.waitForFunction(() => document.querySelector('#workspace-shell').classList.contains('live-split'));
    await gps({lat: 22.3729});
    assert.equal((await active()).mode, 'live');
    const routeId = (await active()).route_id;
    await gps({accuracy_m: 60});
    await page.waitForFunction(() => document.querySelector('#top-turn-secondary').textContent.includes('精度偏低'));
    await gps({lat: 22.4, accuracy_m: 200});
    await page.waitForFunction(() => document.querySelector('#top-turn-secondary').textContent.includes('定位不可用'));
    assert.equal((await active()).route_id, routeId);
    await gps();
    await page.waitForFunction(() => document.querySelector('#top-turn-secondary').textContent.includes('剩余'));
    const countBefore = await page.evaluate(() => window.__acceptance.routeSearches);
    for (let i = 0; i < 3; i++) await gps({lat: 22.39, lon: 113.57});
    await page.waitForFunction(count => window.__acceptance.routeSearches > count, {}, countBefore);
    await page.waitForFunction(() => !document.querySelector('#btn-video-fullscreen').disabled);
    for (let i = 0; i < 3; i++) await gps({lat: 22.395, lon: 113.565});
    assert.equal(await page.evaluate(() => window.__acceptance.routeSearches), countBefore + 1);
    assert.equal(await page.$eval('#vision-pane', el => getComputedStyle(el).display), 'flex');
    assert(await page.$eval('#vision-placeholder', el => getComputedStyle(el).display !== 'none'));
    await click(page, '#btn-video-fullscreen'); assert(await page.$eval('#workspace-shell', el => el.classList.contains('live-video-fullscreen')));
    await click(page, '#btn-video-fullscreen');
    await page.focus('#split-divider'); const ratioBefore = await page.$eval('#split-divider', el => Number(el.getAttribute('aria-valuenow')));
    await page.keyboard.press('ArrowRight'); assert((await page.$eval('#split-divider', el => Number(el.getAttribute('aria-valuenow')))) >= ratioBefore);
    await click(page, '#btn-split-reset');
    await screenshot(page, 'live-desktop.png');
    for (const [width,height] of [[844,390],[780,360]]) {
      await page.setViewport({width,height});
      if (await page.$eval('#control-panel', el => el.classList.contains('collapsed'))) await click(page, '#btn-drawer-reopen');
      const contained = await page.$eval('#control-panel', el => el.scrollHeight <= el.clientHeight + 1 || ['auto','scroll'].includes(getComputedStyle(el).overflowY));
      assert(contained, `Landscape drawer content must stay in a scrollable container at ${width}x${height}`);
      await click(page, '#btn-end-navigation');
      await page.waitForFunction(() => document.querySelector('#end-confirm-modal').style.display === 'flex');
      await page.keyboard.press('Escape');
      const accessible = await page.$eval('#btn-end-navigation', el => {const r=el.getBoundingClientRect(); const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2); return r.top>=0 && r.bottom<=innerHeight && (hit===el || el.contains(hit));});
      assert(accessible, `End must remain reachable in ${width}x${height} landscape split`);
    }
    await page.setViewport({width:1280,height:850});
    assert.deepEqual(errors, []); await finish(page);
  });



  assert(passed.length > 0, `No acceptance scenarios matched --case=${caseFilter ?? ''}`);
  console.log(`Browser acceptance: ${passed.length} scenarios passed.${screenshots ? ' Screenshots: ' + artifacts : ''}`);
} finally {
  await browser?.close();
  await Promise.all([...children].map(stop));
  rmSync(temporary, {recursive: true, force: true});
}
