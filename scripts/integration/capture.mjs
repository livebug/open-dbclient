#!/usr/bin/env node
/**
 * Screenshot service for the VSCodium functional test.
 *
 * The test suite runs inside the extension host and has no way to capture the window. This process
 * attaches to the window through the Chrome DevTools protocol instead: it asks for the workbench
 * page, waits for a request file written by the suite, captures the page and writes a PNG next to
 * the request. The suite blocks until the PNG appears, so the two processes stay in step without a
 * shared clock.
 *
 * Usage: node capture.mjs <shots-directory> <debug-port>
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [directory, port] = process.argv.slice(2);

if (!directory || !port) {
  console.error('[capture] usage: capture.mjs <shots-directory> <debug-port>');
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @returns {Promise<{webSocketDebuggerUrl: string, title: string}>} */
async function workbenchTarget() {
  for (let attempt = 0; attempt < 300; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await response.json();
      const pages = targets.filter((target) => target.type === 'page' && target.webSocketDebuggerUrl);
      const workbench = pages.find((target) => /workbench/i.test(target.url ?? ''));
      if (workbench) {
        return workbench;
      }
      if (pages.length > 0) {
        return pages[0];
      }
    } catch {
      // The window is still starting.
    }
    await sleep(200);
  }
  throw new Error(`no debuggable page on port ${port}`);
}

const target = await workbenchTarget();
console.log(`[capture] attached to '${target.title}'`);

const socket = new WebSocket(target.webSocketDebuggerUrl);
const pending = new Map();
let sequence = 0;

socket.addEventListener('message', (event) => {
  const message = JSON.parse(event.data);
  if (message.id !== undefined && pending.has(message.id)) {
    const resolve = pending.get(message.id);
    pending.delete(message.id);
    resolve(message);
  }
});

await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', reject, { once: true });
});

function send(method, params = {}) {
  return new Promise((resolve) => {
    const id = ++sequence;
    pending.set(id, resolve);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

await send('Page.enable');
// A fixed viewport makes the report's screenshots consistent regardless of the host window size.
await send('Emulation.setDeviceMetricsOverride', {
  width: 1500,
  height: 950,
  deviceScaleFactor: 1,
  mobile: false,
});
mkdirSync(directory, { recursive: true });

let captured = 0;
for (;;) {
  const requests = readdirSync(directory)
    .filter((name) => name.endsWith('.request'))
    .sort();
  if (requests.length === 0) {
    await sleep(80);
    continue;
  }

  const request = requests[0];
  const base = request.slice(0, -'.request'.length);
  // One animation frame plus the editor's own throttling; without this the capture can land on the
  // previous state and label it with the new step.
  await sleep(350);

  const response = await send('Page.captureScreenshot', { format: 'png' });
  if (response.error) {
    console.error(`[capture] ${base} failed: ${response.error.message}`);
  } else {
    writeFileSync(join(directory, `${base}.png`), Buffer.from(response.result.data, 'base64'));
    captured++;
    console.log(`[capture] ${base}.png`);
  }
  if (existsSync(join(directory, request))) {
    unlinkSync(join(directory, request));
  }
}
