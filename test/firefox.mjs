// Firefox for the viewer tests: answers, on port 9444, the few Chromium debugging commands they use, by driving a
// headless Firefox through Playwright. Start it in place of the headless Chromium and run the same tests.
// Usage: PLAYWRIGHT=<folder with playwright in node_modules> [FIREFOX=<its firefox>] [PORT=9444] node test/firefox.mjs
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(path.join(path.resolve(process.env.PLAYWRIGHT || '.'), 'x.js'));
const { firefox } = require('playwright'), { wsServer: WebSocketServer } = require('playwright-core/lib/utilsBundle');
const PORT = Number(process.env.PORT || 9444);
const browser = await firefox.launch({ executablePath: process.env.FIREFOX });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

const MODIFIERS = [[1, 'Alt'], [2, 'Control'], [4, 'Meta'], [8, 'Shift']];
const does = {
  'Emulation.setDeviceMetricsOverride': ({ width, height }) => page.setViewportSize({ width, height }),
  'Page.navigate': ({ url }) => page.goto(url, { waitUntil: 'commit' }),
  'Page.addScriptToEvaluateOnNewDocument': ({ source }) => page.addInitScript(source),
  'Page.captureScreenshot': async () => ({ data: (await page.screenshot()).toString('base64') }),
  'Runtime.evaluate': async ({ expression }) => ({ result: { value: await page.evaluate(expression) } }),
  'Input.dispatchKeyEvent': async ({ type, key, modifiers = 0 }) => {
    const held = MODIFIERS.filter(([bit]) => modifiers & bit);
    if (type === 'keyUp') { await page.keyboard.up(key); for (const [, m] of held) await page.keyboard.up(m); return; }
    for (const [, m] of held) await page.keyboard.down(m);
    await page.keyboard.down(key);
  },
  'Input.dispatchMouseEvent': async ({ type, x, y, deltaX, deltaY, button = 'left', clickCount = 1 }) => {
    await page.mouse.move(x, y);
    if (type === 'mousePressed') await page.mouse.down({ button, clickCount });
    if (type === 'mouseReleased') await page.mouse.up({ button, clickCount });
    if (type === 'mouseWheel') await page.mouse.wheel(deltaX, deltaY);
  },
};
const server = http.createServer((req, res) => res.end(JSON.stringify([{ type: 'page', url: page.url(), webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/` }])));
new WebSocketServer({ server }).on('connection', ws => {
  let last = Promise.resolve();  // one command at a time, in order, as Chromium runs them
  ws.on('message', data => {
    const { id, method, params } = JSON.parse(data);
    last = last.then(async () => {
      try { ws.send(JSON.stringify({ id, result: await does[method]?.(params) ?? {} })); }
      catch (e) { ws.send(JSON.stringify({ id, result: { exceptionDetails: { text: e.message } } })); }
    });
  });
});
server.listen(PORT, '127.0.0.1', () => console.log(`Firefox ${browser.version()} on ${PORT}`));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, async () => { await browser.close(); process.exit(0); });
