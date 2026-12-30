/* global chrome */
const requests = new Map();
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

// Only forward settings the overlay offers; anything else falls back to the fast default.
const ALLOWED_DEPTHS = new Set([8, 12, 16, 20]);
const ALLOWED_MULTI_PV = new Set([1, 3, 5]);
const ALLOWED_MOVETIMES = new Set([150, 300, 500, 1000]);
function engineSettings(settings) {
  const depth = ALLOWED_DEPTHS.has(settings?.depth) ? settings.depth : 8;
  const movetime = ALLOWED_MOVETIMES.has(settings?.movetime) ? settings.movetime : undefined;
  const sessionId = typeof settings?.sessionId === 'string' && settings.sessionId.length > 0 && settings.sessionId.length <= 80
    ? settings.sessionId
    : undefined;
  const extra = {
    ...(movetime !== undefined ? { movetime } : {}),
    ...(sessionId !== undefined ? { sessionId } : {})
  };
  // Piece move scores: every legal move of the piece on this square, capped for a quick reply.
  if (typeof settings?.square === 'string' && /^[a-h][1-8]$/.test(settings.square)) {
    return { depth: Math.min(depth, 16), square: settings.square, ...extra };
  }
  const multiPv = ALLOWED_MULTI_PV.has(settings?.multiPv) ? settings.multiPv : 5;
  return { depth, multiPv, ...extra };
}

// Each tab has one request slot per channel, so piece move scores never cancel the main analysis.
const CHANNELS = ['analysis', 'piece'];
const slotKey = (tabId, channel) => `${tabId}:${CHANNELS.includes(channel) ? channel : 'analysis'}`;

// Bot-game play settings mirror the overlay's choices; anything else is not relayed.
const PLAY_ELOS = [1320, 1600, 1900, 2200, 2500];
const PLAY_LOSE_BY = [25, 30, 40, 50];
function playSettings(play) {
  const moveNumber = Number.isInteger(play?.moveNumber) && play.moveNumber >= 1 && play.moveNumber <= 1000 ? play.moveNumber : undefined;
  if (play?.mode === 'elo' && PLAY_ELOS.includes(play.elo)) return { mode: 'elo', elo: play.elo };
  if (play?.mode === 'lose' && PLAY_LOSE_BY.includes(play.loseBy)) return { mode: 'lose', loseBy: play.loseBy, moveNumber };
  return null;
}

function localPort(endpoint) {
  const url = new URL(endpoint);
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)
    && !url.username && !url.password && url.pathname === '/api/analyze/position' && !url.search && !url.hash) {
    return Number(url.port || 80);
  }
  throw new Error('Only the local PawnForge analysis endpoint is allowed.');
}

function fetchEngine(port, body, signal, play = false) {
  const url = new URL('http://127.0.0.1/api/analyze/position');
  url.port = String(port);
  if (play) url.pathname = '/api/play/move';
  // Enforce the destination allowlist at the privileged fetch boundary as well.
  if (LOOPBACK_HOSTS.has(url.hostname)) {
    return fetch(url, {
      redirect: 'error',
      credentials: 'omit',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal
    });
  }
  throw new Error('Only the local PawnForge analysis endpoint is allowed.');
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'cancel-analysis' && sender.tab?.id) {
    const request = requests.get(slotKey(sender.tab.id, message.channel));
    if (request && request.requestId === message.requestId) request.controller.abort();
    return false;
  }
  if (message?.type !== 'analyze-position' || !sender.tab?.id) return undefined;
  return relayPosition(message, slotKey(sender.tab.id, message.channel), sendResponse);
});

function relayPosition(message, key, sendResponse) {
  const play = message.payload?.play ? playSettings(message.payload.play) : null;
  let port;
  try {
    port = localPort(message.endpoint);
  } catch (error) {
    sendResponse({ error: error.message });
    return false;
  }

  requests.get(key)?.controller.abort();
  const controller = new AbortController();
  const request = { controller, requestId: message.requestId };
  requests.set(key, request);
  const timer = setTimeout(() => controller.abort(), 20000);
  const body = play
    ? { fen: message.payload?.fen, ...play }
    : { fen: message.payload?.fen, settings: engineSettings(message.payload?.settings) };
  fetchEngine(port, body, controller.signal, Boolean(play)).then(async (response) => {
    const data = await response.json();
    sendResponse(response.ok ? { data } : { error: data.error || `HTTP ${response.status}`, status: response.status });
  }).catch((err) => sendResponse({ error: err.message })).finally(() => {
    clearTimeout(timer);
    if (requests.get(key) === request) requests.delete(key);
  });
  return true;
}

async function relayStream(response, post) {
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw Object.assign(new Error(data.error || `HTTP ${response.status}`), { status: response.status });
  }
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream') || !response.body) {
    post({ type: 'final', result: await response.json() });
    return;
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error('Analysis stream ended before completion.');
      const events = (buffer + value).split(/\r?\n\r?\n/);
      buffer = events.pop();
      for (const event of events) {
        const line = event.split('\n').find((entry) => entry.startsWith('data: '));
        if (!line) continue;
        const payload = JSON.parse(line.slice(6));
        post(payload);
        if (payload.type === 'final' || payload.type === 'error') return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// Each port can carry multiple sequential or multi-channel streaming requests for a tab.
chrome.runtime.onConnect?.addListener((port) => {
  if (port.name !== 'pawnforge-stream') return;
  const tabId = port.sender?.tab?.id;
  if (!tabId) { port.disconnect(); return; }

  const activeControllers = new Set();
  const post = (message) => {
    try { port.postMessage(message); } catch { /* Port disconnected. */ }
  };
  port.onDisconnect.addListener(() => {
    // Reading lastError prevents Chrome's "Unchecked runtime.lastError" when a tab enters bfcache.
    const reason = chrome.runtime.lastError?.message;
    for (const controller of activeControllers) controller.abort(reason);
    activeControllers.clear();
  });
  async function handleMessage(message) {
    if (message?.type === 'cancel-analysis') {
      const request = requests.get(slotKey(tabId, message.channel));
      if (request && request.requestId === message.requestId) request.controller.abort();
      return;
    }
    if (message?.type !== 'analyze-position') return;
    const key = slotKey(tabId, message.channel);
    const controller = new AbortController();
    const request = { controller, requestId: message.requestId };
    const tag = message.requestId !== undefined ? { requestId: message.requestId } : {};
    const timer = setTimeout(() => controller.abort(Object.assign(new Error('Analysis request timed out.'), { status: 504 })), 20000);
    activeControllers.add(controller);

    try {
      const enginePort = localPort(message.endpoint);
      requests.get(key)?.controller.abort();
      requests.set(key, request);
      const { fen, settings } = message.payload ?? {};
      const body = { fen, settings: engineSettings(settings), stream: true };
      const response = await fetchEngine(enginePort, body, controller.signal);
      await relayStream(response, (payload) => post({ type: 'chunk', ...tag, payload }));
    } catch (error) {
      if (!controller.signal.aborted || error?.message === 'Analysis request timed out.') {
        post({ type: 'error', ...tag, error: error.message, ...(error.status ? { status: error.status } : {}) });
      }
    } finally {
      clearTimeout(timer);
      activeControllers.delete(controller);
      if (requests.get(key) === request) requests.delete(key);
    }
  }
  port.onMessage.addListener(handleMessage);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  for (const channel of CHANNELS) {
    const key = slotKey(tabId, channel);
    requests.get(key)?.controller.abort();
    requests.delete(key);
  }
});

// Serialize claims so two tabs enabling scoring together cannot both show the reminder.
let fairPlayReminderClaim = Promise.resolve(false);
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'claim-fair-play-reminder' || !sender.tab?.id) return undefined;
  fairPlayReminderClaim = fairPlayReminderClaim.then(async () => {
    const { fairPlayReminderShown } = await chrome.storage.local.get('fairPlayReminderShown');
    if (fairPlayReminderShown) return false;
    await chrome.storage.local.set({ fairPlayReminderShown: true });
    return true;
  }).catch(() => false);
  void fairPlayReminderClaim.then(sendResponse);
  return true;
});

// The files the manifest injects into a world, in order, so both ways of loading the overlay match.
function contentScriptFiles(world) {
  return chrome.runtime.getManifest().content_scripts
    .filter((script) => (script.world ?? 'ISOLATED') === world)
    .flatMap((script) => script.js);
}

// Asks page-fen-bridge.js for the FEN. Runs in the page's MAIN world; injected functions are
// serialised, so it cannot use anything outside its own body.
function requestFenFromBridge() {
  const replyEvent = 'pawnforge:fen:relay';
  let fen = null;
  const onReply = (event) => { fen = event.detail || null; };
  document.addEventListener(replyEvent, onReply);
  document.dispatchEvent(new CustomEvent('pawnforge:get-fen', { detail: replyEvent }));
  document.removeEventListener(replyEvent, onReply);
  return fen;
}

async function readPageFen(tabId) {
  const target = { tabId };
  // The bridge ignores a second load, so this is safe when the page already has it.
  await chrome.scripting.executeScript({ target, world: 'MAIN', files: contentScriptFiles('MAIN') });
  const results = await chrome.scripting.executeScript({ target, world: 'MAIN', func: requestFenFromBridge });
  return results?.[0]?.result || null;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'read-page-fen' || !sender.tab?.id) return undefined;
  readPageFen(sender.tab.id).then((fen) => sendResponse({ fen }), () => sendResponse({ fen: null }));
  return true;
});

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id || !/^https?:\/\/([\w-]+\.)*(chess\.com|lichess\.org|chesstempo\.com|chess\.org)(?::\d+)?\//.test(tab.url || '')) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'toggle-overlay' });
  } catch (_error) {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', files: contentScriptFiles('MAIN') }).catch(() => {});
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: contentScriptFiles('ISOLATED') });
      // A freshly loaded overlay starts with Coach on, so toggling it here would turn it off.
    } catch (_injectionError) {
      // Chrome pages that disallow content scripts are handled by the HUD hint.
    }
  }
});
