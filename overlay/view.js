/**
 * The overlay panel's markup and styles, and the shapes drawn over the board.
 */
(() => {
  const modules = (globalThis.__pawnforgeOverlay ??= {});

  const STYLES = `
    #pawnforge-hud {
      position: fixed;
      right: 16px;
      bottom: 16px;
      z-index: 2147483646;
      width: min(360px, calc(100vw - 32px));
      max-height: calc(100dvh - 32px);
      display: flex;
      flex-direction: column;
      box-sizing: border-box;
      padding: 14px;
      border: 1px solid rgba(34, 197, 94, 0.45);
      border-radius: 14px;
      background: rgba(15, 23, 42, 0.97);
      box-shadow: 0 16px 42px rgba(0, 0, 0, 0.48);
      color: #e2e8f0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 12px;
      line-height: 1.4;
      user-select: none;
    }
    #pawnforge-hud[hidden] { display: none; }
    #pawnforge-hud [hidden] { display: none !important; }
    #pawnforge-hud, #pawnforge-hud * { box-sizing: border-box; }
    #pawnforge-hud-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 10px;
      cursor: move;
    }
    #pawnforge-hud-title {
      display: flex;
      align-items: center;
      gap: 7px;
      color: #fff;
      font-size: 14px;
      font-weight: 700;
      letter-spacing: 0.01em;
    }
    #pawnforge-hud-title-mark { color: #4ade80; font-size: 18px; }
    .pawnforge-toggle {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      color: #cbd5e1;
      cursor: pointer;
      font-size: 11px;
      white-space: nowrap;
    }
    .pawnforge-toggle input { position: absolute; opacity: 0; pointer-events: none; }
    .pawnforge-slider {
      position: relative;
      display: inline-block;
      width: 30px;
      height: 17px;
      border-radius: 17px;
      background: #475569;
      transition: background 160ms ease;
    }
    .pawnforge-slider::before {
      content: "";
      position: absolute;
      left: 2px;
      top: 2px;
      width: 13px;
      height: 13px;
      border-radius: 50%;
      background: #fff;
      transition: transform 160ms ease;
    }
    .pawnforge-toggle input:focus-visible + .pawnforge-slider { outline: 2px solid #86efac; outline-offset: 2px; }
    .pawnforge-toggle input:checked + .pawnforge-slider { background: #16a34a; }
    .pawnforge-toggle input:checked + .pawnforge-slider::before { transform: translateX(13px); }
    #pawnforge-hud-body { color: #94a3b8; overflow-y: auto; }
    #pawnforge-hud-msg { min-height: 34px; }
    .pawnforge-settings { margin-top: 10px; border-top: 1px solid rgba(148, 163, 184, 0.25); padding-top: 8px; }
    .pawnforge-settings > summary { color: #cbd5e1; cursor: pointer; font-size: 11px; font-weight: 600; }
    .pawnforge-settings > summary:focus-visible { outline: 2px solid #86efac; outline-offset: 2px; }
    .pawnforge-settings > label { display: block; margin-top: 4px; }
    #pawnforge-verdict:empty { display: none; }
    #pawnforge-verdict {
      margin-bottom: 8px;
      border-left: 3px solid var(--pawnforge-verdict-color, #4ade80);
      border-radius: 6px;
      padding: 6px 8px;
      background: rgba(255, 255, 255, 0.05);
      color: #e2e8f0;
    }
    .pawnforge-verdict-label { color: var(--pawnforge-verdict-color, #4ade80); font-weight: 700; margin-right: 6px; }
    .pawnforge-verdict-detail { margin-top: 3px; color: #cbd5e1; font-size: 11px; }
    .pawnforge-pointer-verdict {
      border: 3px dashed #f97316;
      border-radius: 8px;
      background: rgba(249, 115, 22, 0.22);
      animation: pawnforge-fade 3.5s ease-out forwards;
    }
    @keyframes pawnforge-fade {
      0%, 70% { opacity: 1; }
      100% { opacity: 0; }
    }
    .pawnforge-control-row {
      display: flex;
      align-items: center;
      gap: 7px;
      margin-top: 8px;
    }
    .pawnforge-control-row label { flex: 0 0 auto; color: #cbd5e1; font-size: 11px; }
    .pawnforge-control-row input,
    .pawnforge-control-row select {
      min-width: 0;
      flex: 1 1 auto;
      height: 28px;
      border: 1px solid rgba(148, 163, 184, 0.35);
      border-radius: 6px;
      padding: 0 7px;
      background: rgba(30, 41, 59, 0.95);
      color: #f8fafc;
      font: inherit;
    }
    .pawnforge-control-row button,
    .pawnforge-candidate-pill {
      border: 1px solid rgba(148, 163, 184, 0.35);
      border-radius: 6px;
      background: rgba(51, 65, 85, 0.8);
      color: #e2e8f0;
      cursor: pointer;
      font: inherit;
    }
    .pawnforge-control-row button { height: 28px; padding: 0 9px; white-space: nowrap; }
    .pawnforge-control-row button:hover,
    .pawnforge-control-row button:focus-visible,
    .pawnforge-candidate-pill:hover,
    .pawnforge-candidate-pill:focus-visible,
    .pawnforge-candidate-pill.active {
      border-color: #22c55e;
      background: rgba(34, 197, 94, 0.2);
      color: #fff;
      outline: none;
    }
    .pawnforge-candidate-pill:focus-visible { outline: 2px solid #86efac; outline-offset: -2px; }
    .pawnforge-position-actions { flex-wrap: wrap; }
    #pawnforge-copy-status { margin-top: 0; }
    .pawnforge-hint:empty { display: none; }
    .pawnforge-hint { margin-top: 8px; color: #94a3b8; font-size: 11px; }
    .pawnforge-move-tag {
      display: inline-block;
      margin-right: 6px;
      border-radius: 6px;
      padding: 3px 8px;
      background: rgba(34, 197, 94, 0.18);
      color: #4ade80;
      font-size: 15px;
      font-weight: 700;
    }
    .pawnforge-eval-tag {
      display: inline-block;
      border-radius: 5px;
      padding: 2px 6px;
      background: rgba(255, 255, 255, 0.1);
      color: #f1f5f9;
      font-weight: 600;
    }
    .pawnforge-eval-bar {
      position: relative;
      height: 14px;
      margin-bottom: 8px;
      border-radius: 7px;
      overflow: hidden;
      background: #1e293b;
      border: 1px solid rgba(148, 163, 184, 0.3);
      transition: opacity 140ms ease;
    }
    .pawnforge-eval-bar.pawnforge-analyzing { opacity: 0.55; }
    .pawnforge-eval-fill {
      height: 100%;
      width: 50%;
      background: linear-gradient(90deg, #f8fafc, #e2e8f0);
      transition: width 180ms ease;
    }
    .pawnforge-eval-bar-label {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 10px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: #0f172a;
      text-shadow: 0 0 4px rgba(248, 250, 252, 0.9), 0 0 2px rgba(248, 250, 252, 0.9);
      pointer-events: none;
    }
    .pawnforge-candidate-list { display: flex; flex-direction: column; gap: 4px; margin-top: 9px; }
    .pawnforge-candidate-pill {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      padding: 4px 8px;
      font-size: 11px;
      text-align: left;
    }
    .pawnforge-candidate-rank { width: 20px; color: #94a3b8; }
    .pawnforge-candidate-move { flex: 1 1 auto; font-weight: 600; }
    .pawnforge-candidate-eval { font-variant-numeric: tabular-nums; }
    .pawnforge-candidate-note { color: #fbbf24; font-size: 10px; }
    .pawnforge-header-actions { display: flex; align-items: center; gap: 8px; }
    #pawnforge-minimize {
      width: 24px;
      height: 24px;
      border: 1px solid rgba(148, 163, 184, 0.35);
      border-radius: 6px;
      background: rgba(51, 65, 85, 0.8);
      color: #e2e8f0;
      cursor: pointer;
      font: inherit;
      font-size: 14px;
      line-height: 1;
    }
    #pawnforge-minimize:hover, #pawnforge-minimize:focus-visible { border-color: #22c55e; outline: none; }
    #pawnforge-mini-summary { display: none; color: #f1f5f9; font-size: 12px; font-weight: 600; white-space: nowrap; }
    #pawnforge-hud.pawnforge-minimized { width: auto; max-width: calc(100vw - 32px); padding: 8px 10px; }
    #pawnforge-hud.pawnforge-minimized #pawnforge-hud-header { margin-bottom: 0; }
    #pawnforge-hud.pawnforge-minimized #pawnforge-hud-body { display: none; }
    #pawnforge-hud.pawnforge-minimized #pawnforge-mini-summary:not(:empty) { display: block; }
    #pawnforge-hud.pawnforge-minimized #pawnforge-hud-title-text { display: none; }
    .pawnforge-pointer {
      position: fixed;
      z-index: 2147483645;
      pointer-events: none;
      box-sizing: border-box;
    }
    .pawnforge-pointer-origin {
      border: 3px solid #2563eb;
      border-radius: 8px;
      background: rgba(37, 99, 235, 0.2);
      box-shadow: 0 0 18px rgba(37, 99, 235, 0.95), inset 0 0 10px rgba(37, 99, 235, 0.38);
      animation: pawnforge-pulse 1.35s infinite alternate ease-in-out;
    }
    .pawnforge-pointer-target {
      border: 3px solid #2563eb;
      border-radius: 8px;
      background: rgba(37, 99, 235, 0.38);
      box-shadow: 0 0 18px rgba(37, 99, 235, 0.9), inset 0 0 12px rgba(37, 99, 235, 0.34);
    }
    .pawnforge-pointer-arrow {
      overflow: visible;
      filter: drop-shadow(0 2px 4px rgba(15, 23, 42, 0.65));
    }
    .pawnforge-piece-origin {
      border: 3px dashed #38bdf8;
      border-radius: 8px;
      background: rgba(56, 189, 248, 0.16);
    }
    .pawnforge-piece-move {
      display: flex;
      align-items: flex-start;
      justify-content: flex-end;
      border: 3px solid var(--pawnforge-score-color, #4ade80);
      border-radius: 8px;
      background: color-mix(in srgb, var(--pawnforge-score-color, #4ade80) 24%, transparent);
    }
    .pawnforge-piece-move-label {
      margin: 2px;
      border-radius: 4px;
      padding: 1px 4px;
      background: var(--pawnforge-score-color, #4ade80);
      color: #0f172a;
      font: 700 11px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .pawnforge-piece-move-best { box-shadow: 0 0 14px var(--pawnforge-score-color, #4ade80); }
    @keyframes pawnforge-pulse {
      from { transform: scale(0.96); opacity: 0.78; }
      to { transform: scale(1.04); opacity: 1; }
    }
    @media (prefers-reduced-motion: reduce) {
      .pawnforge-pointer-origin { animation: none; }
      #pawnforge-hud, #pawnforge-hud * { transition: none !important; }
    }
    @media (max-width: 540px) {
      #pawnforge-hud { right: 12px; bottom: 12px; }
    }
  `;

  // Fixed markup only: anything read from the page or the engine is added later as text.
  function renderPanel(hud) {
    hud.innerHTML = `
    <div id="pawnforge-hud-header">
      <div id="pawnforge-hud-title"><span id="pawnforge-hud-title-mark" aria-hidden="true">♟</span> <span id="pawnforge-hud-title-text">PawnForge Coach</span></div>
      <div id="pawnforge-mini-summary" aria-live="polite"></div>
      <div class="pawnforge-header-actions">
        <label class="pawnforge-toggle" title="Toggle coach assistance">
          <input type="checkbox" id="pawnforge-coach-switch" checked />
          <span class="pawnforge-slider" aria-hidden="true"></span>
          <span>Coach</span>
        </label>
        <button id="pawnforge-minimize" type="button" aria-label="Minimize PawnForge Coach" aria-expanded="true" aria-controls="pawnforge-hud-body" title="Minimize">–</button>
      </div>
    </div>
    <div id="pawnforge-hud-body">
      <div id="pawnforge-verdict" role="status" aria-live="polite"></div>
      <div id="pawnforge-eval-bar" class="pawnforge-eval-bar" hidden aria-label="Position evaluation bar">
        <div id="pawnforge-eval-fill" class="pawnforge-eval-fill"></div>
        <span id="pawnforge-eval-bar-label" class="pawnforge-eval-bar-label"></span>
      </div>
      <div id="pawnforge-hud-msg" role="status" aria-live="polite">Looking for a chess position...</div>
      <div id="pawnforge-hud-candidates" class="pawnforge-candidate-list" title="Evaluations are from White's point of view, like the lichess and chess.com eval bars"></div>
      <div class="pawnforge-control-row">
        <label for="pawnforge-side">Side</label>
        <select id="pawnforge-side" aria-label="Side to move">
          <option value="auto">Auto detect</option>
          <option value="w">White to move</option>
          <option value="b">Black to move</option>
        </select>
        <button id="pawnforge-analyze" type="button">Analyze</button>
      </div>
      <div class="pawnforge-control-row" id="pawnforge-bot-row" hidden>
        <label for="pawnforge-bot-mode">Vs bot</label>
        <select id="pawnforge-bot-mode" aria-label="Suggestion mode against a computer opponent">
          <option value="coach">Coach (best lines)</option>
          <optgroup label="Play at rated strength">
            <option value="elo:1320">Elo 1320</option>
            <option value="elo:1600">Elo 1600</option>
            <option value="elo:1900">Elo 1900</option>
            <option value="elo:2200">Elo 2200</option>
            <option value="elo:2500">Elo 2500</option>
          </optgroup>
          <optgroup label="Throw the game">
            <option value="lose:25">Lose by ~move 25</option>
            <option value="lose:30">Lose by ~move 30</option>
            <option value="lose:40">Lose by ~move 40</option>
            <option value="lose:50">Lose by ~move 50</option>
          </optgroup>
        </select>
      </div>
      <div class="pawnforge-hint" id="pawnforge-piece-status" role="status" aria-live="polite"></div>
      <div class="pawnforge-control-row pawnforge-position-actions">
        <button id="pawnforge-live-board" type="button" hidden>Follow board</button>
        <button id="pawnforge-copy-fen" type="button" disabled>Copy FEN</button>
        <button id="pawnforge-open-position" type="button" disabled>Open in PawnForge</button>
        <span class="pawnforge-hint" id="pawnforge-copy-status" role="status"></span>
      </div>
      <div class="pawnforge-hint" id="pawnforge-hint">The overlay reads a page FEN when available, then visible board pieces.</div>
      <details id="pawnforge-settings" class="pawnforge-settings">
        <summary>Settings</summary>
        <label><input id="pawnforge-approximate" type="checkbox" /> Analyze approximate DOM position (special move rights unknown)</label>
        <label title="Suggest a move that gives up some advantage (an inaccuracy), never a mistake or blunder"><input id="pawnforge-weaker" type="checkbox" /> Suggest weaker moves</label>
        <div class="pawnforge-control-row">
          <label for="pawnforge-depth">Depth</label>
          <select id="pawnforge-depth" aria-label="Engine search depth">
            <option value="8">8 (fastest)</option>
            <option value="12">12</option>
            <option value="16">16</option>
            <option value="20">20 (strongest)</option>
          </select>
          <label for="pawnforge-lines">Lines</label>
          <select id="pawnforge-lines" aria-label="Candidate lines">
            <option value="1">1 (fastest)</option>
            <option value="3">3</option>
            <option value="5" selected>5</option>
          </select>
        </div>
        <div class="pawnforge-control-row">
          <label for="pawnforge-movetime">Time cap</label>
          <select id="pawnforge-movetime" aria-label="Time cap per move">
            <option value="0">None (full depth)</option>
            <option value="150">150 ms (bullet)</option>
            <option value="300">300 ms (blitz)</option>
            <option value="500">500 ms (fast)</option>
            <option value="1000">1000 ms</option>
          </select>
        </div>
        <label title="Draw arrows for the top 3 candidate moves at once"><input id="pawnforge-multi-arrows" type="checkbox" /> Show top 3 arrows</label>
        <label title="Pause suggestions while waiting for the opponent to move"><input id="pawnforge-only-my-turn" type="checkbox" /> Only on my turn</label>
        <label title="Select one of your pieces on the board to score every move it can make"><input id="pawnforge-piece-scores" type="checkbox" /> Score a piece's moves when I select it</label>
        <div class="pawnforge-control-row">
          <label for="pawnforge-piece-format">Score as</label>
          <select id="pawnforge-piece-format" aria-label="How piece move scores are shown">
            <option value="mover">For the side moving (+ is good)</option>
            <option value="white">From White's view</option>
            <option value="loss">Loss vs best move (0 is best)</option>
          </select>
        </div>
        <div class="pawnforge-control-row">
          <label for="pawnforge-fen">FEN</label>
          <input id="pawnforge-fen" type="text" autocomplete="off" spellcheck="false" placeholder="Optional position FEN" aria-label="Optional position FEN" />
          <button id="pawnforge-use-fen" type="button">Use FEN</button>
        </div>
        <div class="pawnforge-control-row">
          <label for="pawnforge-endpoint">API</label>
          <input id="pawnforge-endpoint" type="url" autocomplete="off" spellcheck="false" aria-label="PawnForge API endpoint" />
          <button id="pawnforge-save-endpoint" type="button">Save</button>
        </div>
      </details>
    </div>
  `;
  }

  function placeOnSquare(element, rect) {
    element.style.left = `${rect.left + 2}px`;
    element.style.top = `${rect.top + 2}px`;
    element.style.width = `${Math.max(0, rect.width - 4)}px`;
    element.style.height = `${Math.max(0, rect.height - 4)}px`;
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';

  // Suggestions are blue: green to red is kept for how good a move is.
  const MULTI_ARROW_STYLES = [
    { stroke: 'rgba(37, 99, 235, 0.85)', fill: 'rgba(37, 99, 235, 0.92)', scale: 1 },
    { stroke: 'rgba(59, 130, 246, 0.58)', fill: 'rgba(59, 130, 246, 0.66)', scale: 0.82 },
    { stroke: 'rgba(96, 165, 250, 0.45)', fill: 'rgba(96, 165, 250, 0.52)', scale: 0.72 }
  ];

  function buildArrowShapes(board, origin, target, { stroke, fill, scale }) {
    const x1 = origin.left - board.rect.left + origin.width / 2;
    const y1 = origin.top - board.rect.top + origin.height / 2;
    const x2 = target.left - board.rect.left + target.width / 2;
    const y2 = target.top - board.rect.top + target.height / 2;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const distance = Math.hypot(dx, dy);
    if (distance < 4) return [];

    const ux = dx / distance;
    const uy = dy / distance;
    const squareSize = Math.min(origin.width, origin.height);
    const headLen = Math.max(10, Math.min(squareSize * 0.42, distance * 0.45)) * scale;
    const headWidth = headLen * 0.78;
    const shaftWidth = Math.max(3, squareSize * 0.16 * scale);
    const startOffset = Math.min(squareSize * 0.22, distance * 0.2);
    const sx = x1 + ux * startOffset;
    const sy = y1 + uy * startOffset;
    const bx = x2 - ux * headLen;
    const by = y2 - uy * headLen;
    const px = -uy * (headWidth / 2);
    const py = ux * (headWidth / 2);

    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', sx.toFixed(1));
    line.setAttribute('y1', sy.toFixed(1));
    line.setAttribute('x2', bx.toFixed(1));
    line.setAttribute('y2', by.toFixed(1));
    line.setAttribute('stroke', stroke);
    line.setAttribute('stroke-width', shaftWidth.toFixed(1));
    line.setAttribute('stroke-linecap', 'round');

    const head = document.createElementNS(SVG_NS, 'polygon');
    head.setAttribute('points', `${x2.toFixed(1)},${y2.toFixed(1)} ${(bx + px).toFixed(1)},${(by + py).toFixed(1)} ${(bx - px).toFixed(1)},${(by - py).toFixed(1)}`);
    head.setAttribute('fill', fill);
    return [line, head];
  }

  function pieceMarker(className, kind, square) {
    const marker = document.createElement('div');
    marker.className = `pawnforge-pointer ${className}`;
    marker.dataset.pawnforgePointer = kind;
    marker.dataset.square = square;
    return marker;
  }

  modules.view = {
    STYLES, renderPanel, SVG_NS, MULTI_ARROW_STYLES, buildArrowShapes, placeOnSquare, pieceMarker
  };
})();
