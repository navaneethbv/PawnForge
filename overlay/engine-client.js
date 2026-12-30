/**
 * Talks to the local PawnForge server, through the extension relay or directly.
 */
(() => {
  const modules = (globalThis.__pawnforgeOverlay ??= {});

  // `status` is the HTTP status of a reply; it stays undefined when the server could not be reached.
  function engineError(message, status) {
    return Object.assign(new Error(message || 'Engine error.'), { status });
  }

  // The server-sent events of a streamed reply, parsed.
  function analysisEvents(response) {
    let buffer = '';
    return response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream({
      transform(chunk, controller) {
        const events = (buffer + chunk).split(/\r?\n\r?\n/);
        buffer = events.pop();
        for (const event of events) {
          const line = event.split('\n').find((entry) => entry.startsWith('data: '));
          if (line) controller.enqueue(JSON.parse(line.slice(6)));
        }
      }
    }));
  }

  // Resolves with the final result; `onPartial` receives each completed depth on the way.
  function readStreamResult(response, onPartial) {
    const reader = analysisEvents(response).getReader();
    const next = () => reader.read().then(({ done, value: event }) => {
      if (done) throw new Error('Analysis stream ended before completion.');
      if (event.type === 'final') return event.result;
      if (event.type === 'error') throw engineError(event.error, event.status ?? 500);
      if (event.type === 'partial') onPartial(event.result, event.depth, event.targetDepth);
      return next();
    });
    return next().finally(() => reader.cancel().catch(() => { }));
  }

  // `runtime` is chrome.runtime inside the extension, or null when the script runs in the page.
  function createEngineClient({ runtime, getEndpoint }) {
    // Persistent streaming port reused across requests in this tab.
    let streamPort = null;
    const streamHandlers = new Map();

    function disconnectStreamPort() {
      if (!streamPort) return;
      const port = streamPort;
      streamPort = null;
      try { port.disconnect(); } catch { /* Port already disconnected. */ }
      const handlers = [...streamHandlers.values()];
      streamHandlers.clear();
      for (const handler of handlers) handler.reject(new Error('Extension relay disconnected.'));
    }

    function ensureStreamPort() {
      if (streamPort) return streamPort;
      const port = runtime.connect({ name: 'pawnforge-stream' });
      streamPort = port;
      port.onDisconnect.addListener(() => {
        if (streamPort === port) streamPort = null;
        const reason = runtime.lastError?.message || 'Extension relay disconnected.';
        const handlers = [...streamHandlers.values()];
        streamHandlers.clear();
        for (const handler of handlers) handler.reject(new Error(reason));
      });
      port.onMessage.addListener((message) => {
        const handler = streamHandlerFor(message);
        if (!handler) return;
        const event = message?.type === 'chunk' ? message.payload : message;
        if (event?.type === 'partial') handler.onPartial(event.result, event.depth, event.targetDepth);
        if (event?.type === 'final') handler.resolve(event.result);
        // An error inside the stream came from a server that answered; a relay error may not have.
        if (event?.type === 'error') handler.reject(engineError(event.error, event.status ?? (event === message ? undefined : 500)));
      });
      return port;
    }

    function streamHandlerFor(message) {
      if (message?.requestId !== undefined) return streamHandlers.get(message.requestId);
      if (streamHandlers.size === 1) return streamHandlers.values().next().value;
      return null;
    }

    function streamPortRequest(payload, { channel, relayId, controller, onPartial }) {
      return new Promise((resolve, reject) => {
        const { signal } = controller;
        signal.throwIfAborted();
        const port = ensureStreamPort();
        let settled = false;
        const finish = (callback, value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          streamHandlers.delete(relayId);
          callback(value);
        };
        const onAbort = () => {
          try {
            port.postMessage({ type: 'cancel-analysis', channel, requestId: relayId });
          } catch { /* Port already disconnected. */ }
          finish(reject, signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        streamHandlers.set(relayId, {
          onPartial,
          resolve: (value) => finish(resolve, value),
          reject: (error) => finish(reject, error)
        });
        try {
          port.postMessage({ type: 'analyze-position', channel, requestId: relayId, endpoint: getEndpoint(), payload });
        } catch (error) {
          disconnectStreamPort();
          finish(reject, error);
        }
      });
    }

    // Each channel has its own relay slot, so piece move scores never cancel the main analysis.
    async function relayEngineRequest(payload, { channel, relayId, controller, onPartial }) {
      const { signal } = controller;
      signal.throwIfAborted();
      if (onPartial && typeof runtime.connect === 'function') {
        return streamPortRequest(payload, { channel, relayId, controller, onPartial });
      }
      const cancel = () => {
        try {
          runtime.sendMessage({ type: 'cancel-analysis', channel, requestId: relayId }).catch(() => { });
        } catch { /* An orphaned extension has no relay left to cancel. */ }
      };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const result = await runtime.sendMessage({ type: 'analyze-position', channel, requestId: relayId, endpoint: getEndpoint(), payload });
        if (result?.error) throw engineError(result.error, result.status);
        return result.data;
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    }

    async function engineRequest(payload, { channel, relayId, controller, directUrl = getEndpoint(), directBody = payload, onPartial = null }) {
      if (runtime) return relayEngineRequest(payload, { channel, relayId, controller, onPartial });

      const response = await fetch(directUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(onPartial ? { ...directBody, stream: true } : directBody),
        signal: controller.signal
      });
      const contentType = response.headers?.get('content-type') ?? '';
      if (onPartial && response.ok && contentType.includes('text/event-stream') && response.body) {
        return readStreamResult(response, onPartial);
      }
      const data = await response.json();
      if (!response.ok) throw engineError(data.error || `Engine returned HTTP ${response.status}`, response.status);
      return data;
    }

    return { request: engineRequest, disconnect: disconnectStreamPort };
  }

  modules.engineClient = { createEngineClient };
})();
