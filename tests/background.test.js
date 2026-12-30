import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('relay cancellation affects only the matching search in the sending tab', async () => {
  const listeners = [];
  const signals = [];
  let tabRemoved;
  const chrome = {
    runtime: { onMessage: { addListener: listener => listeners.push(listener) } },
    tabs: { onRemoved: { addListener: listener => { tabRemoved = listener; } } },
    action: { onClicked: { addListener: () => {} } }
  };
  vm.runInNewContext(await readFile('background.js', 'utf8'), {
    chrome, URL, AbortController, setTimeout, clearTimeout,
    fetch: (_url, options) => new Promise((_resolve, reject) => {
      signals.push(options.signal);
      options.signal.addEventListener('abort', () => reject(options.signal.reason));
    })
  });
  const send = (type, requestId, tabId = 1) => new Promise(resolve => {
    const result = listeners[0]({ type, requestId, endpoint: 'http://127.0.0.1:4189/api/analyze/position' }, { tab: { id: tabId } }, resolve);
    if (result !== true) resolve();
  });
  const first = send('analyze-position', 'first');
  const next = send('analyze-position', 'next');
  assert.equal(signals[0].aborted, true);
  await send('cancel-analysis', 'first');
  await send('cancel-analysis', 'next', 2);
  assert.equal(signals[1].aborted, false);
  await send('cancel-analysis', 'next');
  assert.equal(signals[1].aborted, true);
  await Promise.all([first, next]);
  const last = send('analyze-position', 'last');
  tabRemoved(1);
  assert.equal(signals[2].aborted, true);
  await last;
});

test('bot-game play requests go to the play endpoint with only the offered settings', async () => {
  const listeners = [];
  const calls = [];
  const chrome = {
    runtime: { onMessage: { addListener: listener => listeners.push(listener) } },
    tabs: { onRemoved: { addListener: () => {} } },
    action: { onClicked: { addListener: () => {} } }
  };
  vm.runInNewContext(await readFile('background.js', 'utf8'), {
    chrome, URL, AbortController, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      calls.push({ url: String(url), body: JSON.parse(options.body) });
      return { ok: true, json: async () => ({}) };
    }
  });
  const send = (payload, tabId) => new Promise(resolve => {
    listeners[0]({ type: 'analyze-position', requestId: String(tabId), endpoint: 'http://127.0.0.1:4189/api/analyze/position', payload }, { tab: { id: tabId } }, resolve);
  });
  const fen = '8/8/8/8/8/8/8/K6k w - - 0 1';
  await send({ fen, play: { mode: 'lose', loseBy: 30, moveNumber: 12, extra: 'x' } }, 1);
  await send({ fen, play: { mode: 'elo', elo: 1900 } }, 2);
  await send({ fen, play: { mode: 'elo', elo: 3190 }, settings: { depth: 12 } }, 3);
  assert.deepEqual(calls[0], { url: 'http://127.0.0.1:4189/api/play/move', body: { fen, mode: 'lose', loseBy: 30, moveNumber: 12 } });
  assert.deepEqual(calls[1], { url: 'http://127.0.0.1:4189/api/play/move', body: { fen, mode: 'elo', elo: 1900 } });
  // Settings the overlay does not offer fall back to normal analysis.
  assert.deepEqual(calls[2], { url: 'http://127.0.0.1:4189/api/analyze/position', body: { fen, settings: { depth: 12, multiPv: 5 } } });
});

test('the fair-play reminder is claimed once across tabs and worker restarts', async () => {
  const source = await readFile('background.js', 'utf8');
  const stored = {};
  function startWorker() {
    const listeners = [];
    const chrome = {
      runtime: { onMessage: { addListener: listener => listeners.push(listener) } },
      tabs: { onRemoved: { addListener: () => {} } },
      action: { onClicked: { addListener: () => {} } },
      storage: { local: {
        get: async () => ({ ...stored }),
        set: async (values) => { Object.assign(stored, values); }
      } }
    };
    vm.runInNewContext(source, { chrome });
    return (id) => new Promise(resolve => {
      const handled = listeners.some(listener => listener({ type: 'claim-fair-play-reminder' }, { tab: { id } }, resolve) === true);
      assert.ok(handled);
    });
  }
  const claim = startWorker();
  assert.deepEqual(await Promise.all([claim(1), claim(2)]), [true, false]);
  assert.equal(await startWorker()(3), false);
});

test('stream relay forwards partial updates and reports a missing final event', async () => {
  let connect;
  let handleMessage;
  const posted = [];
  const chrome = {
    runtime: {
      onConnect: { addListener: listener => { connect = listener; } },
      onMessage: { addListener: () => {} }
    },
    tabs: { onRemoved: { addListener: () => {} } },
    action: { onClicked: { addListener: () => {} } }
  };
  const partial = { type: 'partial', depth: 6, targetDepth: 8, result: {} };
  vm.runInNewContext(await readFile('background.js', 'utf8'), {
    chrome, URL, AbortController, TextDecoderStream, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      assert.equal(String(url), 'http://127.0.0.1:4189/api/analyze/position');
      assert.equal(options.redirect, 'error');
      return new Response(`data: ${JSON.stringify(partial)}\r\n\r\n`, {
        headers: { 'Content-Type': 'text/event-stream' }
      });
    }
  });
  connect({
    name: 'pawnforge-stream',
    sender: { tab: { id: 1 } },
    onDisconnect: { addListener: () => {} },
    onMessage: { addListener: listener => { handleMessage = listener; }, removeListener: () => {} },
    postMessage: message => posted.push(structuredClone(message))
  });
  await handleMessage({ type: 'analyze-position', endpoint: 'http://localhost:4189/api/analyze/position' });
  assert.deepEqual(posted, [
    { type: 'chunk', payload: partial },
    { type: 'error', error: 'Analysis stream ended before completion.' }
  ]);
});

test('stream port disconnect reads runtime.lastError and aborts active requests', async () => {
  let connect;
  let handleMessage;
  let onDisconnect;
  let lastErrorRead = false;
  let signal;
  const chrome = {
    runtime: {
      get lastError() {
        lastErrorRead = true;
        return { message: 'The page keeping the extension port is moved into back/forward cache, so the message channel is closed.' };
      },
      onConnect: { addListener: listener => { connect = listener; } },
      onMessage: { addListener: () => {} }
    },
    tabs: { onRemoved: { addListener: () => {} } },
    action: { onClicked: { addListener: () => {} } }
  };
  vm.runInNewContext(await readFile('background.js', 'utf8'), {
    chrome, URL, AbortController, TextDecoderStream, setTimeout, clearTimeout,
    fetch: (_url, options) => new Promise((_resolve, reject) => {
      signal = options.signal;
      options.signal.addEventListener('abort', () => reject(options.signal.reason));
    })
  });
  connect({
    name: 'pawnforge-stream',
    sender: { tab: { id: 1 } },
    onDisconnect: { addListener: listener => { onDisconnect = listener; } },
    onMessage: { addListener: listener => { handleMessage = listener; }, removeListener: () => {} },
    postMessage: () => {}
  });
  const pending = handleMessage({ type: 'analyze-position', endpoint: 'http://127.0.0.1:4189/api/analyze/position' });
  onDisconnect();
  await pending;
  assert.equal(lastErrorRead, true);
  assert.equal(signal.aborted, true);
});

test('the first toolbar click loads the overlay without switching it off again', async () => {
  const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
  const injected = [];
  const messages = [];
  let loaded = false;
  let click;
  const chrome = {
    runtime: { onMessage: { addListener: () => {} }, getManifest: () => manifest },
    tabs: {
      onRemoved: { addListener: () => {} },
      sendMessage: async (_tabId, message) => {
        if (!loaded) throw new Error('Receiving end does not exist.');
        messages.push(message.type);
      }
    },
    scripting: { executeScript: async ({ files }) => { injected.push(...files); loaded = true; } },
    action: { onClicked: { addListener: listener => { click = listener; } } }
  };
  vm.runInNewContext(await readFile('background.js', 'utf8'), { chrome, URL, AbortController, setTimeout, clearTimeout });
  const tab = { id: 1, url: 'https://lichess.org/analysis' };
  await click(tab);
  assert.deepEqual(injected, manifest.content_scripts.flatMap(({ js }) => js));
  assert.deepEqual(messages, []);
  await click(tab);
  assert.deepEqual(messages, ['toggle-overlay']);
});
