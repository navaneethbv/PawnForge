/**
 * PawnForge Coach Overlay.
 *
 * Runs after the scripts in overlay/ (manifest.json lists them in order) as a Chrome
 * content script; the local server's /overlay.js loads the same list. It prefers a
 * full FEN exposed by the page, then falls back to reading visible chess pieces from a
 * standard DOM board.
 */
(() => {
  const root = globalThis;
  const existingHud = document.getElementById('pawnforge-hud');

  if (root.__pawnforge_overlay_loaded) {
    if (existingHud) {
      existingHud.hidden = !existingHud.hidden;
      existingHud.setAttribute('aria-hidden', String(existingHud.hidden));
    }
    return;
  }

  // A HUD without this world's flag belongs to an orphaned script (for example after the
  // extension reloads); detaching it makes that instance shut itself down.
  existingHud?.remove();
  document.getElementById('pawnforge-style')?.remove();
  document.querySelectorAll('[data-pawnforge-pointer]').forEach((element) => element.remove());

  root.__pawnforge_overlay_loaded = true;

  const {
    normaliseFen, whiteView, formatEvaluation, classifyLoss, clampEval, placementSquares, pieceColor,
    judgePlayedMove, pieceNameAt, moveLabel, describeGameOver, weakerCandidateIndex, bestMovePerTarget
  } = root.__pawnforgeOverlay.rules;
  const { findBoardModel, boardModelFor, boardGeometry, squareFromPoint, readDomPosition, squareRect } = root.__pawnforgeOverlay.board;
  const { STYLES, PANEL_HTML, SVG_NS, MULTI_ARROW_STYLES, buildArrowShapes, placeOnSquare, pieceMarker } = root.__pawnforgeOverlay.view;

  const DEFAULT_ENDPOINT = 'http://127.0.0.1:4173/api/analyze/position';
  const isExtension = Boolean(root.chrome?.runtime?.id);
  // Reloading or updating the extension orphans this script; its runtime id then disappears.
  const extensionContextAlive = () => {
    try { return Boolean(root.chrome?.runtime?.id); } catch (_error) { return false; }
  };
  const extensionRuntime = isExtension ? root.chrome.runtime : null;
  const extensionStorage = isExtension ? root.chrome.storage?.local : null;

  let active = true;
  let endpoint = DEFAULT_ENDPOINT;
  let sideMode = 'auto';
  // Board placement a manual side choice was made for; the side to move changes after every move.
  let manualSidePlacement = null;
  // Engine search depth; higher is stronger but slower.
  const DEPTH_CHOICES = [8, 12, 16, 20];
  let depth = DEPTH_CHOICES[0];
  // Candidate lines requested per position (1, 3, or 5).
  const MULTI_PV_CHOICES = new Set([1, 3, 5]);
  let multiPv = 5;
  // Optional time cap in ms (0 = depth-only).
  const MOVETIME_CHOICES = new Set([0, 150, 300, 500, 1000]);
  let movetime = 0;
  let multiArrows = false;
  let onlyMyTurn = false;
  // Bot-game modes: play at a rated strength, or lose believably around a chosen move.
  // They are offered only while the opponent is a computer (see isBotGame).
  const BOT_MODES = ['coach', 'elo:1320', 'elo:1600', 'elo:1900', 'elo:2200', 'elo:2500', 'lose:25', 'lose:30', 'lose:40', 'lose:50'];
  let botMode = 'coach';
  let botGameDetected = false;
  let minimized = false;
  // Pages without a board show only the one-line bar, unless the user expands it there.
  let boardMissing = true;
  let boardMissingSince = 0;
  let expandedWithoutBoard = false;
  let lastPositionKey = '';
  let manualFen = null;
  let failedAnalysis = null;
  // Position whose engine lines are on screen, so a failed refinement can keep them.
  let shownFen = null;
  let selectedMove = null;
  let hudPosition = null;
  let hudSizeObserver = null;
  let activeCandidates = [];
  let currentSnapshot = null;
  let pointerMove = null;
  let analysisRequest = 0;
  let analysisController = null;
  let analysisInFlight = false;
  let observedPositionKey = '';
  let observedPositionAt = 0;
  let pageFenPromise = null;
  let pendingAnalysis = null;
  const instanceId = crypto.getRandomValues(new Uint32Array(4)).join('-');
  let pollTimer = 0;
  let boardSizeObserver = null;
  let boardObserver = null;
  let boardObserveTarget = null;
  let boardSettleTimer = 0;
  let stabilityTimer = 0;
  let boardVersion = 0;
  let lastCheckedBoardVersion = -1;
  let lastPositionReadAt = 0;
  let viewportRaf = 0;
  let pointerElements = [];
  const engine = root.__pawnforgeOverlay.engineClient.createEngineClient({ runtime: extensionRuntime, getEndpoint: () => endpoint });
  // Client-side LRU cache for instant back/forward navigation.
  const POSITION_CACHE_MAX = 150;
  const positionCache = new Map();
  // The last analysed position, kept so the next one can be judged as the move that followed it.
  let previousAnalysis = null;
  let verdictMarker = null;
  // Piece move scores: when a piece is selected, every legal move it has is scored on the board.
  const PIECE_SCORE_FORMATS = ['mover', 'white', 'loss'];
  // Off until the user turns it on, which shows the fair-play notice.
  let pieceScoresEnabled = false;
  let pieceScoreFormat = 'mover';
  // { fen, square, board, moves } for the selected piece; moves is null while the engine works.
  let pieceScores = null;
  let pieceMarkers = [];
  let pieceRequest = 0;
  let pieceController = null;
  // Reuse scores while the player explores pieces in the same position and engine settings.
  let pieceCacheContext = '';
  const pieceMoveCache = new Map();

  // Page FENs can refresh immediately. DOM pieces need time to settle. Polling is a
  // lightweight fallback for non-DOM FEN changes and extension-context health checks.
  const POLL_INTERVAL_MS = 250;
  const BOARD_SETTLE_MS = 35;
  const IDLE_POSITION_READ_MS = 750;
  const POSITION_STABILITY_MS = 80;
  const INITIAL_RETRY_MS = 1000;
  const MAX_RETRY_MS = 8000;
  // Sites remove the board for a moment between games; only a longer absence collapses the panel.
  const BOARD_MISSING_MS = 2000;

  const style = document.createElement('style');
  style.id = 'pawnforge-style';
  style.textContent = STYLES;
  (document.head || document.documentElement).appendChild(style);

  const hud = document.createElement('aside');
  hud.id = 'pawnforge-hud';
  hud.setAttribute('role', 'region');
  hud.setAttribute('aria-label', 'PawnForge Coach overlay');
  hud.append(...new DOMParser().parseFromString(PANEL_HTML, 'text/html').body.childNodes);
  document.body.appendChild(hud);

  const switchEl = hud.querySelector('#pawnforge-coach-switch');
  const msgEl = hud.querySelector('#pawnforge-hud-msg');
  const verdictEl = hud.querySelector('#pawnforge-verdict');
  const evalBarEl = hud.querySelector('#pawnforge-eval-bar');
  const evalFillEl = hud.querySelector('#pawnforge-eval-fill');
  const evalBarLabelEl = hud.querySelector('#pawnforge-eval-bar-label');
  const candidateEl = hud.querySelector('#pawnforge-hud-candidates');
  const sideEl = hud.querySelector('#pawnforge-side');
  const depthEl = hud.querySelector('#pawnforge-depth');
  const linesEl = hud.querySelector('#pawnforge-lines');
  const movetimeEl = hud.querySelector('#pawnforge-movetime');
  const multiArrowsEl = hud.querySelector('#pawnforge-multi-arrows');
  const onlyMyTurnEl = hud.querySelector('#pawnforge-only-my-turn');
  const fenEl = hud.querySelector('#pawnforge-fen');
  const analyzeEl = hud.querySelector('#pawnforge-analyze');
  const useFenEl = hud.querySelector('#pawnforge-use-fen');
  const liveBoardEl = hud.querySelector('#pawnforge-live-board');
  const copyFenEl = hud.querySelector('#pawnforge-copy-fen');
  const openPositionEl = hud.querySelector('#pawnforge-open-position');
  const copyStatusEl = hud.querySelector('#pawnforge-copy-status');
  const endpointEl = hud.querySelector('#pawnforge-endpoint');
  const saveEndpointEl = hud.querySelector('#pawnforge-save-endpoint');
  const hintEl = hud.querySelector('#pawnforge-hint');
  const approximateEl = hud.querySelector('#pawnforge-approximate');
  const weakerEl = hud.querySelector('#pawnforge-weaker');
  const botRowEl = hud.querySelector('#pawnforge-bot-row');
  const botModeEl = hud.querySelector('#pawnforge-bot-mode');
  const minimizeEl = hud.querySelector('#pawnforge-minimize');
  const miniSummaryEl = hud.querySelector('#pawnforge-mini-summary');
  const pieceScoresEl = hud.querySelector('#pawnforge-piece-scores');
  const pieceFormatEl = hud.querySelector('#pawnforge-piece-format');
  const pieceStatusEl = hud.querySelector('#pawnforge-piece-status');
  const settingsEl = hud.querySelector('#pawnforge-settings');
  endpointEl.value = endpoint;
  applyMinimized();

  function setMessage(text) {
    msgEl.textContent = text;
  }

  function setHint(text) {
    hintEl.textContent = text;
  }

  function removePointers() {
    pointerElements.forEach((element) => element.remove());
    pointerElements = [];
    pointerMove = null;
  }

  function clearVerdict() {
    verdictEl.replaceChildren();
    verdictEl.style.removeProperty('--pawnforge-verdict-color');
    verdictMarker?.remove();
    verdictMarker = null;
  }

  function clearAnalysisUi({ keepEvalBar = false, keepVerdict = false } = {}) {
    selectedMove = null;
    activeCandidates = [];
    shownFen = null;
    const exactPositionAvailable = active && currentSnapshot?.fen && !currentSnapshot.approximate;
    copyFenEl.disabled = !exactPositionAvailable;
    openPositionEl.disabled = !exactPositionAvailable;
    copyStatusEl.textContent = '';
    candidateEl.replaceChildren();
    if (keepEvalBar && !evalBarEl.hidden) {
      evalBarEl.classList.add('pawnforge-analyzing');
    } else {
      evalBarEl.classList.remove('pawnforge-analyzing');
      evalBarEl.hidden = true;
    }
    miniSummaryEl.textContent = '';
    removePointers();
    if (!keepVerdict) clearVerdict();
    // A selected piece's scores stay while the main analysis of that same position starts.
    if (pieceScores?.fen !== currentSnapshot?.fen) clearPieceScores();
  }

  function removePieceMarkers() {
    pieceMarkers.forEach((element) => element.remove());
    pieceMarkers = [];
  }

  // Drops the selected piece's scores and cancels a search still running for them.
  function clearPieceScores() {
    pieceRequest += 1;
    pieceController?.abort();
    pieceController = null;
    pieceScores = null;
    removePieceMarkers();
    pieceStatusEl.textContent = '';
  }

  // A manual side applies to the position it was chosen for; once a move changes the board,
  // detection returns to Auto because the chosen side would now be the wrong one.
  function manualSideFor(placement) {
    if (sideMode !== 'w' && sideMode !== 'b') return null;
    manualSidePlacement ??= placement;
    if (manualSidePlacement === placement) return sideMode;
    sideMode = 'auto';
    sideEl.value = 'auto';
    manualSidePlacement = null;
    return null;
  }

  // Asks page-fen-bridge.js, which can see the page's own objects, for a FEN.
  function readBridgedFen() {
    const replyEvent = `pawnforge:fen:${crypto.getRandomValues(new Uint32Array(2)).join('-')}`;
    let responded = false;
    let raw = '';
    const onReply = (event) => {
      responded = true;
      raw = typeof event?.detail === 'string' ? event.detail : '';
    };
    document.addEventListener(replyEvent, onReply, { once: true });
    try {
      document.dispatchEvent(new CustomEvent('pawnforge:get-fen', { detail: replyEvent }));
    } finally {
      document.removeEventListener(replyEvent, onReply);
    }
    return { responded, fen: responded ? normaliseFen(raw) : null };
  }

  function readPageFen() {
    const bridged = readBridgedFen();
    // If the MAIN-world bridge responded with no FEN, skip the executeScript IPC round-trip.
    if (bridged.responded || !isExtension || !extensionRuntime?.sendMessage) {
      return Promise.resolve(bridged.fen);
    }
    if (!extensionContextAlive()) {
      shutdown();
      return Promise.resolve(null);
    }
    // Share only an in-flight read; a cached result would hide moves from the next poll.
    if (pageFenPromise) return pageFenPromise;
    pageFenPromise = new Promise((resolve) => {
      try {
        extensionRuntime.sendMessage({ type: 'read-page-fen' }, (response) => {
          if (extensionRuntime.lastError) resolve(null);
          else resolve(normaliseFen(response?.fen));
        });
      } catch (_error) {
        // sendMessage throws synchronously once the extension context is invalidated.
        if (!extensionContextAlive()) shutdown();
        resolve(null);
      }
    }).finally(() => {
      pageFenPromise = null;
    });
    return pageFenPromise;
  }

  function observeBoard(element) {
    if (element === boardObserveTarget) return;
    boardSizeObserver?.disconnect();
    boardObserver?.disconnect();
    boardObserver = null;
    boardObserveTarget = element;
    boardVersion += 1;
    // Side panels can resize the board without a window resize or a new position.
    if (element && typeof ResizeObserver === 'function') {
      boardSizeObserver ??= new ResizeObserver(() => updatePointerPositions());
      boardSizeObserver.observe(element);
    }
    if (!element || typeof MutationObserver !== 'function') return;
    boardObserver = new MutationObserver(() => {
      boardVersion += 1;
      window.clearTimeout(boardSettleTimer);
      boardSettleTimer = window.setTimeout(() => {
        if (active) void analyzePosition(false);
      }, currentSnapshot?.source === 'page FEN' ? 0 : BOARD_SETTLE_MS);
    });
    boardObserver.observe(element, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'data-piece', 'data-color', 'data-type']
    });
  }

  async function detectCurrentPosition() {
    if (manualFen) {
      const board = findBoardModel();
      observeBoard(board?.element ?? null);
      return { fen: manualFen, source: 'manual FEN', board };
    }
    const pageFen = await readPageFen();
    if (pageFen) {
      const board = findBoardModel();
      observeBoard(board?.element ?? null);
      return { fen: pageFen, source: 'page FEN', board };
    }
    const dom = readDomPosition(manualSideFor);
    observeBoard(dom?.board?.element ?? null);
    return dom;
  }

  function updatePieceMarkerPositions(cachedBoard = null) {
    const element = pieceScores?.board?.element;
    if (!pieceMarkers.length || !element) return;
    if (!element.isConnected) { clearPieceScores(); return; }
    const board = cachedBoard && cachedBoard.element === element
      ? cachedBoard
      : boardModelFor(element);
    for (const marker of pieceMarkers) {
      const rect = squareRect(board, marker.dataset.square);
      if (rect) placeOnSquare(marker, rect);
    }
  }

  function updateMoveArrow(arrowSvg, board, origin, target) {
    if (!arrowSvg || !origin || !target) return;
    const width = Math.max(1, board.rect.width);
    const height = Math.max(1, board.rect.height);
    arrowSvg.style.left = `${board.rect.left}px`;
    arrowSvg.style.top = `${board.rect.top}px`;
    arrowSvg.style.width = `${width}px`;
    arrowSvg.style.height = `${height}px`;
    arrowSvg.setAttribute('viewBox', `0 0 ${width} ${height}`);

    const shapes = [];
    // Draw secondary arrows underneath the primary arrow when "Show top 3 arrows" is enabled.
    if (multiArrows && activeCandidates.length > 1) {
      const primaryUci = `${pointerMove.from}${pointerMove.to}`;
      const extras = activeCandidates
        .filter((candidate) => candidate.uci.slice(0, 4) !== primaryUci)
        .slice(0, 2);
      for (let i = extras.length - 1; i >= 0; i -= 1) {
        const extraFrom = squareRect(board, extras[i].uci.slice(0, 2));
        const extraTo = squareRect(board, extras[i].uci.slice(2, 4));
        if (extraFrom && extraTo) shapes.push(...buildArrowShapes(board, extraFrom, extraTo, MULTI_ARROW_STYLES[i + 1]));
      }
    }
    shapes.push(...buildArrowShapes(board, origin, target, MULTI_ARROW_STYLES[0]));
    arrowSvg.replaceChildren(...shapes);
  }

  function updatePointerPositions() {
    const element = currentSnapshot?.board?.element;
    const hasPointers = pointerMove || verdictMarker;
    const board = hasPointers && element?.isConnected
      ? boardModelFor(element)
      : null;
    updatePieceMarkerPositions(board);
    if (!hasPointers) return;
    if (!board) { removePointers(); return; }
    const verdictRect = verdictMarker && squareRect(board, verdictMarker.dataset.square);
    if (verdictRect) placeOnSquare(verdictMarker, verdictRect);
    if (!pointerMove) return;
    const origin = squareRect(board, pointerMove.from);
    const target = squareRect(board, pointerMove.to);
    const [originEl, targetEl, arrowEl] = pointerElements;
    for (const [el, rect] of [[originEl, origin], [targetEl, target]]) {
      if (!el || !rect) continue;
      placeOnSquare(el, rect);
    }
    updateMoveArrow(arrowEl, board, origin, target);
  }

  // Reuses existing pointer nodes in place when possible so streaming partial depths do not
  // tear down DOM elements or restart the origin pulse animation.
  function renderSquarePointers(from, to) {
    pointerMove = { from, to };
    if (pointerElements.length !== 3 || !pointerElements[0].isConnected) {
      removePointers();
      pointerMove = { from, to };
      const origin = document.createElement('div');
      origin.className = 'pawnforge-pointer pawnforge-pointer-origin';
      origin.dataset.pawnforgePointer = 'origin';
      const target = document.createElement('div');
      target.className = 'pawnforge-pointer pawnforge-pointer-target';
      target.dataset.pawnforgePointer = 'target';
      const arrow = document.createElementNS(SVG_NS, 'svg');
      arrow.setAttribute('class', 'pawnforge-pointer pawnforge-pointer-arrow');
      arrow.dataset.pawnforgePointer = 'arrow';
      arrow.setAttribute('aria-hidden', 'true');
      pointerElements = [origin, target, arrow];
      document.body.append(origin, target, arrow);
    }
    updatePointerPositions();
  }

  function currentSideToMove() {
    return (currentSnapshot?.fen || '').split(' ')[1] === 'b' ? 'b' : 'w';
  }

  const VERDICT_COLORS = { best: '#4ade80', good: '#4ade80', inaccuracy: '#f59e0b', mistake: '#f97316', blunder: '#ef4444' };

  function renderVerdict(verdict) {
    clearVerdict();
    if (!verdict) return;
    const moveText = moveLabel(verdict.played, '➜');
    const moverName = verdict.mover === 'b' ? 'Black' : 'White';
    verdictEl.style.setProperty('--pawnforge-verdict-color', VERDICT_COLORS[verdict.category.key]);
    const headline = document.createElement('div');
    const label = document.createElement('span');
    label.className = 'pawnforge-verdict-label';
    const serious = ['inaccuracy', 'mistake', 'blunder'].includes(verdict.category.key);
    label.textContent = serious ? `⚠ ${verdict.category.label}` : verdict.category.label;
    headline.append(label, `${moverName} played ${moveText}`);
    verdictEl.append(headline);
    if (!serious) return;
    const detail = document.createElement('div');
    detail.className = 'pawnforge-verdict-detail';
    const bestText = moveLabel(verdict.best, '➜');
    const bestWhite = formatEvaluation(whiteView(verdict.bestCp, verdict.mover));
    const playedWhite = formatEvaluation(whiteView(verdict.playedCp, verdict.mover));
    detail.textContent = `Eval ${bestWhite} → ${playedWhite} (White's view). Better was ${bestText}.`;
    verdictEl.append(detail);
    if (verdict.category.key === 'inaccuracy') return;
    verdictMarker = document.createElement('div');
    verdictMarker.className = 'pawnforge-pointer pawnforge-pointer-verdict';
    verdictMarker.dataset.pawnforgePointer = 'verdict';
    verdictMarker.dataset.square = verdict.uci.slice(2, 4);
    verdictMarker.addEventListener('animationend', () => {
      verdictMarker?.remove();
      verdictMarker = null;
    }, { once: true });
    document.body.append(verdictMarker);
    updatePointerPositions();
  }

  function updateEvalBar(evalCp) {
    const score = whiteView(evalCp, currentSideToMove());
    if (!Number.isFinite(score)) {
      evalBarEl.hidden = true;
      return;
    }
    let whitePercent;
    if (Math.abs(score) >= 99000) whitePercent = score > 0 ? 100 : 0;
    else whitePercent = Math.max(5, Math.min(95, 100 / (1 + Math.exp(-score / 250))));
    evalFillEl.style.width = `${whitePercent.toFixed(1)}%`;
    evalBarLabelEl.textContent = formatEvaluation(score);
    evalBarEl.classList.remove('pawnforge-analyzing');
    evalBarEl.hidden = false;
  }

  function selectCandidate(index) {
    if (!Number.isInteger(index) || index < 0) return;
    const candidate = activeCandidates.at(index);
    if (!candidate || typeof candidate.uci !== 'string' || candidate.uci.length < 4) return;
    const from = candidate.uci.slice(0, 2).toUpperCase();
    const to = candidate.uci.slice(2, 4).toUpperCase();
    const promotionNames = { q: 'queen', r: 'rook', b: 'bishop', n: 'knight' };
    const promotionSuffix = candidate.uci.length > 4 && promotionNames[candidate.uci[4].toLowerCase()]
      ? ` (promote to ${promotionNames[candidate.uci[4].toLowerCase()]})`
      : '';
    const turn = (currentSnapshot?.fen || '').split(' ')[1] === 'b' ? 'Black' : 'White';
    const pieceName = pieceNameAt(currentSnapshot?.fen, candidate.uci.slice(0, 2));
    const moveLine = candidate.sanLine ?? (typeof candidate.pv === 'string' ? candidate.pv.split(/\s+/).slice(0, 5).join(' ') : '');
    msgEl.replaceChildren();
    const summary = document.createElement('div');
    const move = document.createElement('span');
    move.className = 'pawnforge-move-tag';
    move.textContent = moveLabel(candidate);
    const evaluation = document.createElement('span');
    evaluation.className = 'pawnforge-eval-tag';
    evaluation.textContent = formatEvaluation(whiteView(candidate.evalCp, currentSideToMove()));
    summary.append(move, evaluation);
    const explanation = document.createElement('div');
    explanation.style.cssText = 'margin-top:6px;color:#cbd5e1;font-size:11px;';
    const loss = weakerLoss(candidate);
    const advice = loss === null ? 'should move' : `could play a weaker move (about ${(loss / 100).toFixed(1)} pawns below best):`;
    const lineSuffix = moveLine ? ` · ${moveLine}` : '';
    explanation.textContent = `${turn} ${advice} the ${pieceName} on ${from} to ${to}${promotionSuffix}${lineSuffix}`;
    msgEl.append(summary, explanation);
    updateEvalBar(candidate.evalCp);
    updateMiniSummary(candidate);
    candidateEl.querySelectorAll('.pawnforge-candidate-pill').forEach((element, candidateIndex) => {
      const selected = candidateIndex === index;
      element.classList.toggle('active', selected);
      element.setAttribute('aria-pressed', String(selected));
    });
    renderSquarePointers(candidate.uci.slice(0, 2), candidate.uci.slice(2, 4));
  }

  // Centipawns a candidate gives up against the best line, or null for the best line itself.
  function weakerLoss(candidate) {
    const best = activeCandidates[0];
    if (!weakerEl.checked || !best || candidate === best) return null;
    return Math.max(0, clampEval(Number(best.evalCp)) - clampEval(Number(candidate.evalCp)));
  }

  function updateMiniSummary(candidate) {
    const move = moveLabel(candidate, '➜');
    const verdictLabel = verdictEl.querySelector('.pawnforge-verdict-label')?.textContent;
    const verdictSuffix = verdictLabel ? ` · ${verdictLabel}` : '';
    miniSummaryEl.textContent = `${move} ${formatEvaluation(whiteView(candidate.evalCp, currentSideToMove()))}${verdictSuffix}`;
  }

  function renderCandidates(candidates) {
    const focusedButton = document.activeElement;
    const focusedMove = candidateEl.contains(focusedButton) ? focusedButton.dataset.uci : null;
    candidateEl.replaceChildren();
    activeCandidates = Array.isArray(candidates) ? candidates.filter((c) => typeof c?.uci === 'string').slice(0, 5) : [];
    const suggested = weakerEl.checked ? weakerCandidateIndex(activeCandidates) : 0;
    activeCandidates.forEach((candidate, index) => {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'pawnforge-candidate-pill';
      pill.dataset.uci = candidate.uci;
      const rank = document.createElement('span');
      rank.className = 'pawnforge-candidate-rank';
      rank.textContent = `#${index + 1}`;
      const move = document.createElement('span');
      move.className = 'pawnforge-candidate-move';
      move.textContent = moveLabel(candidate);
      const evaluation = document.createElement('span');
      evaluation.className = 'pawnforge-candidate-eval';
      evaluation.textContent = formatEvaluation(whiteView(candidate.evalCp, currentSideToMove()));
      pill.append(rank, move, evaluation);
      if (weakerEl.checked && index === suggested && index > 0) {
        const note = document.createElement('span');
        note.className = 'pawnforge-candidate-note';
        note.textContent = 'suggested';
        pill.append(note);
      }
      pill.addEventListener('click', () => {
        selectedMove = candidate.uci;
        selectCandidate(index);
      });
      candidateEl.appendChild(pill);
    });
    if (!activeCandidates.length) return;
    shownFen = currentSnapshot?.fen ?? null;
    const pinnedIndex = activeCandidates.findIndex((candidate) => candidate.uci === selectedMove);
    const selectedIndex = pinnedIndex < 0 ? suggested : pinnedIndex;
    selectCandidate(selectedIndex);
    if (focusedMove) {
      const focusedIndex = activeCandidates.findIndex((candidate) => candidate.uci === focusedMove);
      candidateEl.children[focusedIndex < 0 ? selectedIndex : focusedIndex].focus({ preventScroll: true });
    }
  }

  function isCollapsed() {
    return minimized || (boardMissing && !expandedWithoutBoard);
  }

  function applyMinimized() {
    const collapsed = isCollapsed();
    if (minimizeEl.getAttribute('aria-expanded') === String(!collapsed)) return;
    hud.classList.toggle('pawnforge-minimized', collapsed);
    minimizeEl.textContent = collapsed ? '+' : '–';
    minimizeEl.title = collapsed ? 'Expand' : 'Minimize';
    minimizeEl.setAttribute('aria-label', collapsed ? 'Expand PawnForge Coach' : 'Minimize PawnForge Coach');
    minimizeEl.setAttribute('aria-expanded', String(!collapsed));
    if (hud.style.left) keepHudInViewport();
  }

  function toggleMinimized() {
    minimized = !isCollapsed();
    expandedWithoutBoard = !minimized;
    applyMinimized();
    saveSettings('minimized');
  }

  function setBoardMissing(missing) {
    if (!missing) boardMissingSince = 0;
    else boardMissingSince ||= Date.now();
    boardMissing = missing && (boardMissing || Date.now() - boardMissingSince >= BOARD_MISSING_MS);
    applyMinimized();
  }

  // True only when the opponent is a computer: chess.com's computer play pages, or a lichess game
  // against its Stockfish AI or a BOT account. Rated-strength and losing suggestions are limited
  // to these games; in games against people the overlay stays in Coach mode.
  function isBotGame() {
    const host = location.hostname;
    if (/(^|\.)chess\.com$/.test(host)) return /^\/(play|game)\/computer(\/|$)/.test(location.pathname);
    if (/(^|\.)lichess\.org$/.test(host)) {
      const players = [...document.querySelectorAll('.ruser, .ruser-top, .ruser-bottom')];
      return players.some((player) => player.querySelector('[data-bot]') || /\bStockfish level \d\b/.test(player.textContent));
    }
    return false;
  }

  function updateBotRow() {
    const detected = isBotGame();
    if (detected === botGameDetected) return;
    botGameDetected = detected;
    botRowEl.hidden = !detected;
    // The effective mode changed, so the position needs a fresh suggestion.
    if (botMode !== 'coach') lastPositionKey = '';
  }

  // The bot-mode request for this position, or null for normal coaching.
  function botPlayRequest(snapshot) {
    if (!botGameDetected || botMode === 'coach') return null;
    const [mode, value] = botMode.split(':');
    if (mode === 'elo') return { mode, elo: Number(value) };
    return { mode, loseBy: Number(value), moveNumber: currentMoveNumber(snapshot) };
  }

  // Exact FENs carry the move number; approximate DOM positions do not, so read the move list.
  function currentMoveNumber(snapshot) {
    const fromFen = Number(snapshot.fen.split(' ')[5]);
    if (!snapshot.approximate && fromFen > 0) return fromFen;
    const indices = [...document.querySelectorAll('l4x i5z, .moves index, .main-line-row[data-whole-move-number]')]
      .map((element) => Number(element.dataset.wholeMoveNumber ?? element.textContent.replace(/\D/g, '')))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (indices.length === 0) return 1;
    const last = Math.max(...indices);
    // The last numbered row is complete once Black has replied, so White's next move starts a new one.
    return snapshot.fen.split(' ')[1] === 'w' ? last + 1 : last;
  }

  const squareLabel = (square) => square.toUpperCase();

  // The score shown on a destination square, in the chosen format. `cp` is from the mover's view.
  function pieceScoreLabel(cp, loss, sideToMove) {
    if (pieceScoreFormat === 'loss') return loss === 0 ? '0.0' : `−${(loss / 100).toFixed(1)}`;
    return formatEvaluation(pieceScoreFormat === 'white' ? whiteView(cp, sideToMove) : cp);
  }

  const FAIR_PLAY_NOTICE = 'Piece move scores are for learning: use them on analysis boards and against bots. Using engine help in live games against people is cheating and breaks chess sites\' rules.';

  let fairPlayReminderShown = false;
  async function claimFairPlayReminder() {
    if (isExtension) {
      try {
        return (await extensionRuntime.sendMessage({ type: 'claim-fair-play-reminder' })) === true;
      } catch (_error) {
        return false;
      }
    }

    if (fairPlayReminderShown) return false;
    fairPlayReminderShown = true;
    try {
      const key = 'pawnforge.fairPlayReminderShown';
      if (root.localStorage.getItem(key)) return false;
      root.localStorage.setItem(key, 'true');
    } catch (_error) { /* The current overlay still remembers the reminder when storage is unavailable. */ }
    return true;
  }

  // Losses are measured against the position's best move when the main analysis has it.
  function pieceReferenceCp(fen, pieceBest) {
    const positionBest = previousAnalysis?.fen === fen ? Number(previousAnalysis.topMoves[0]?.evalCp) : Number.NaN;
    return Number.isFinite(positionBest) ? Math.max(positionBest, pieceBest) : pieceBest;
  }

  // Piece move colours: the piece's best move is always green; the rest by what they lose against it.
  const PIECE_MOVE_COLORS = { best: '#22c55e', good: '#a3e635', inaccuracy: '#f59e0b', mistake: '#f97316', blunder: '#ef4444' };

  // `loss` is shown in the label (against the position's best); `pieceLoss` picks the colour.
  function pieceMoveMarker(entry, { loss, pieceLoss, isBest }, sideToMove) {
    const category = isBest ? classifyLoss(0) : classifyLoss(pieceLoss);
    const marker = pieceMarker('pawnforge-piece-move', 'piece-move', entry.target);
    marker.classList.toggle('pawnforge-piece-move-best', isBest);
    marker.dataset.category = category.key;
    marker.style.setProperty('--pawnforge-score-color', PIECE_MOVE_COLORS[category.key]);
    const label = document.createElement('span');
    label.className = 'pawnforge-piece-move-label';
    const promotion = entry.uci.length > 4 ? `=${entry.uci[4].toUpperCase()} ` : '';
    label.textContent = `${promotion}${pieceScoreLabel(entry.cp, loss, sideToMove)}`;
    marker.append(label);
    return marker;
  }

  // Adds a marker for every destination and returns the status line describing them.
  function addPieceMoveMarkers({ fen, square, moves }) {
    const pieceName = pieceNameAt(fen, square);
    const where = `${pieceName[0].toUpperCase()}${pieceName.slice(1)} on ${squareLabel(square)}`;
    const entries = bestMovePerTarget(moves);
    if (entries.length === 0) return `The ${pieceName} on ${squareLabel(square)} has no legal moves.`;
    const sideToMove = fen.split(' ')[1];
    const best = entries.reduce((top, entry) => (entry.cp > top.cp ? entry : top), entries[0]);
    const referenceCp = clampEval(pieceReferenceCp(fen, best.cp));
    const lossOf = (entry) => Math.max(0, referenceCp - clampEval(entry.cp));
    for (const entry of entries) {
      const scores = { loss: lossOf(entry), pieceLoss: Math.max(0, clampEval(best.cp) - clampEval(entry.cp)), isBest: entry === best };
      pieceMarkers.push(pieceMoveMarker(entry, scores, sideToMove));
    }
    const count = `${entries.length} ${entries.length === 1 ? 'move' : 'moves'}`;
    // The piece's best move is green even when another piece has a better move; say so.
    const behind = lossOf(best) > 20 ? ` A better move elsewhere gains ${(lossOf(best) / 100).toFixed(1)} more.` : '';
    return `${where}: ${count}, best ${squareLabel(best.target)} (${pieceScoreLabel(best.cp, lossOf(best), sideToMove)}). Green is best, red is a blunder.${behind}`;
  }

  function renderPieceScores() {
    removePieceMarkers();
    if (!pieceScores) return;
    const { fen, square, moves } = pieceScores;
    pieceMarkers.push(pieceMarker('pawnforge-piece-origin', 'piece-origin', square));
    pieceStatusEl.textContent = moves === null
      ? `Scoring the ${pieceNameAt(fen, square)} on ${squareLabel(square)}…`
      : addPieceMoveMarkers(pieceScores);
    document.body.append(...pieceMarkers);
    updatePieceMarkerPositions();
  }

  // Why the selected square cannot be scored right now, or null when it can. An empty string means
  // "nothing to say": the square holds no piece of the side to move.
  function pieceScoreBlocker(snapshot, square) {
    if (snapshot.approximate && !approximateEl.checked) return 'Turn on approximate DOM analysis (or paste a FEN) to score piece moves on this board.';
    const [placement, sideToMove] = snapshot.fen.split(' ');
    if (pieceColor(placementSquares(placement).get(square)) !== sideToMove) return '';
    return null;
  }

  async function fetchPieceMoves(snapshot, square, requestId, onPartial) {
    if (isExtension && !extensionContextAlive()) { shutdown(); return null; }
    const settings = {
      depth,
      square,
      sessionId: instanceId,
      ...(movetime > 0 ? { movetime } : {})
    };
    const data = await engine.request({ fen: snapshot.fen, settings }, {
      channel: 'piece',
      relayId: `${instanceId}:piece:${requestId}`,
      controller: pieceController,
      onPartial
    });
    if (!Array.isArray(data?.moves)) {
      throw new Error('Update and restart the local PawnForge server. It did not return piece scores.');
    }
    return data.moves;
  }

  async function scorePieceMoves(square) {
    clearPieceScores();
    const requestId = pieceRequest;
    const snapshot = await detectCurrentPosition();
    if (!active || requestId !== pieceRequest || !snapshot?.fen) return;
    const blocker = pieceScoreBlocker(snapshot, square);
    if (blocker !== null) { pieceStatusEl.textContent = blocker; return; }
    const cacheContext = JSON.stringify([snapshot.fen, endpoint, depth, movetime]);
    if (pieceCacheContext !== cacheContext) {
      pieceCacheContext = cacheContext;
      pieceMoveCache.clear();
    }
    const cachedMoves = pieceMoveCache.get(square);
    pieceScores = { fen: snapshot.fen, square, board: snapshot.board, moves: cachedMoves ?? null };
    renderPieceScores();
    if (cachedMoves) return;

    pieceController = new AbortController();
    try {
      const moves = await fetchPieceMoves(snapshot, square, requestId, (partial, completedDepth, targetDepth) => {
        if (!active || requestId !== pieceRequest || !Array.isArray(partial?.moves) || partial.moves.length === 0) return;
        pieceScores.moves = partial.moves;
        renderPieceScores();
        pieceStatusEl.textContent = `${pieceStatusEl.textContent} (depth ${completedDepth}/${targetDepth}…)`;
      });
      if (!moves || !active || requestId !== pieceRequest) return;
      if (!movetime) pieceMoveCache.set(square, moves);
      pieceScores.moves = moves;
      renderPieceScores();
    } catch (error) {
      if (isExtension && !extensionContextAlive()) { shutdown(); return; }
      if (error?.name === 'AbortError' || requestId !== pieceRequest) return;
      pieceScores = null;
      removePieceMarkers();
      pieceStatusEl.textContent = `Piece move scores unavailable: ${error?.message || 'engine error'}`;
    }
  }

  // The square under a pointer on the analysed board, or null outside it.
  function boardSquareAt(x, y) {
    const known = currentSnapshot?.board?.element;
    const element = known?.isConnected ? known : findBoardModel()?.element;
    if (!element) return null;
    const { rect, orientation } = boardGeometry(element);
    const inside = x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
    return inside ? squareFromPoint(rect, x, y, orientation) : null;
  }

  // Watches for a piece being picked up or clicked on the analysed board (click-to-move and drag
  // both start with a pointerdown). The page still receives the event: the overlay only reads it.
  function onBoardPointerDown(event) {
    if (!active || !pieceScoresEnabled || event.button !== 0 || event.target?.closest?.('#pawnforge-hud')) return;
    const square = boardSquareAt(event.clientX, event.clientY);
    if (!square) return;
    // Clicking the selected piece again deselects it, as on the chess sites.
    if (pieceScores?.square === square) clearPieceScores();
    // The square is checked against a freshly read position, which may be newer than the last analysis.
    else void scorePieceMoves(square);
  }

  function showMissingPosition(snapshot) {
    lastPositionKey = '';
    currentSnapshot = snapshot?.unstable || snapshot?.sideUnknown ? snapshot : null;
    clearAnalysisUi();
    setBoardMissing(!currentSnapshot);
    if (snapshot?.unstable) {
      setMessage('Waiting for the board to settle...');
      setHint('The site is animating or exposing duplicate pieces.');
    } else if (snapshot?.sideUnknown) {
      setMessage('Board found. Choose White or Black, then Analyze.');
      setHint('The site exposes pieces but not the side to move.');
    } else {
      setMessage('No chess position found on this page.');
      setHint('Open a chessboard, or paste a full FEN under Settings.');
      miniSummaryEl.textContent = 'No board';
    }
  }

  function allowApproximatePosition(snapshot, optIn) {
    if (!snapshot.approximate || approximateEl.checked) return true;
    if (optIn) {
      // Pressing Analyze on a DOM-only board is an explicit request for approximate analysis.
      approximateEl.checked = true;
      saveSettings('approximate');
      return true;
    }
    lastPositionKey = '';
    currentSnapshot = snapshot;
    clearAnalysisUi();
    setMessage('Board found. Press Analyze to use the visible pieces, or paste a full FEN under Settings.');
    setHint('DOM pieces do not reveal castling, en passant, or draw counters, so live analysis waits for you to opt in.');
    return false;
  }

  function positionIsStable(fen, force, source) {
    // Atomic page/manual FENs never mid-animate like DOM pieces, so analyze them immediately.
    if (force || source === 'page FEN' || source === 'manual FEN') {
      observedPositionKey = fen;
      observedPositionAt = Date.now();
      window.clearTimeout(stabilityTimer);
      return true;
    }
    const now = Date.now();
    if (fen === observedPositionKey) return now - observedPositionAt >= POSITION_STABILITY_MS;
    observedPositionKey = fen;
    observedPositionAt = now;
    window.clearTimeout(stabilityTimer);
    stabilityTimer = window.setTimeout(() => { void analyzePosition(); }, POSITION_STABILITY_MS + 10);
    return false;
  }

  function cacheKeyFor(fen, play) {
    // A time cap can interrupt refinement at any depth. Retry on revisits.
    return play || movetime > 0
      ? null
      : JSON.stringify([fen, endpoint, depth, multiPv, movetime]);
  }

  function getCachedPosition(key) {
    if (!key || !positionCache.has(key)) return null;
    const value = positionCache.get(key);
    positionCache.delete(key);
    positionCache.set(key, value);
    return value;
  }

  function setCachedPosition(key, value) {
    if (!key) return;
    if (positionCache.size >= POSITION_CACHE_MAX && !positionCache.has(key)) {
      positionCache.delete(positionCache.keys().next().value);
    }
    positionCache.delete(key);
    positionCache.set(key, value);
  }

  // When "Only on my turn" is enabled and board orientation is known, returns true on the opponent's turn.
  function waitingForMyTurn(snapshot) {
    if (!onlyMyTurn || manualFen || !snapshot?.board?.orientation) return false;
    const mySide = snapshot.board.orientation === 'black' ? 'b' : 'w';
    const turn = snapshot.fen.split(' ')[1];
    return turn !== mySide;
  }

  function skipPositionRead(force) {
    if (force || analysisInFlight || !lastPositionKey || observedPositionKey !== lastPositionKey) return false;
    if (!boardObserver || !boardObserveTarget?.isConnected || boardVersion !== lastCheckedBoardVersion) return false;
    if (Date.now() - lastPositionReadAt >= IDLE_POSITION_READ_MS || manualFen) return false;
    const sameWorld = readBridgedFen().fen;
    return !sameWorld || sameWorld === lastPositionKey;
  }

  function cancelObsoleteAnalysis(snapshot, force, optIn) {
    if (!force && snapshot?.fen === lastPositionKey) return;
    analysisRequest += 1;
    analysisController?.abort();
    // A quick undo must not mistake an aborted search for a completed result.
    lastPositionKey = '';
    currentSnapshot = snapshot;
    clearAnalysisUi({ keepEvalBar: true });
    setMessage('Refreshing position...');
    setHint('');
    // Keep explicit actions while a changed board or settings cancel the old search.
    if (!pendingAnalysis?.force) pendingAnalysis = { force, optIn };
  }

  async function analyzePosition(force = false, { optIn = false } = {}) {
    // A tab nobody is looking at must not compete for the engine; onVisibilityChange resumes it.
    if (!active || document.hidden) return;
    updateBotRow();
    if (skipPositionRead(force)) return;

    const checkedVersion = boardVersion;
    const snapshot = await detectCurrentPosition();
    if (!active) return;
    lastCheckedBoardVersion = checkedVersion;
    lastPositionReadAt = Date.now();
    if (analysisInFlight) {
      cancelObsoleteAnalysis(snapshot, force, optIn);
      return;
    }
    if (!snapshot?.fen) {
      showMissingPosition(snapshot);
      return;
    }
    setBoardMissing(false);
    if (!allowApproximatePosition(snapshot, optIn) || !positionIsStable(snapshot.fen, force, snapshot.source)) return;
    if (!force && snapshot.fen === lastPositionKey) {
      currentSnapshot = snapshot;
      updatePointerPositions();
      return;
    }
    if (force || failedAnalysis?.fen !== snapshot.fen) failedAnalysis = null;
    if (failedAnalysis && Date.now() < failedAnalysis.retryAt) return;
    await searchPosition(snapshot, checkedVersion, force);
  }

  async function searchPosition(snapshot, checkedVersion = boardVersion, force = false) {
    const requestId = ++analysisRequest;
    lastPositionKey = snapshot.fen;
    currentSnapshot = snapshot;
    const play = botPlayRequest(snapshot);
    // A move the last search already scored gets its verdict before the new search finishes.
    const instantVerdict = !play ? judgePlayedMove(previousAnalysis, snapshot) : null;

    if (waitingForMyTurn(snapshot)) {
      clearAnalysisUi({ keepEvalBar: true, keepVerdict: Boolean(instantVerdict) });
      if (instantVerdict) renderVerdict(instantVerdict);
      setMessage('Waiting for your turn...');
      setHint('Only on my turn is enabled. PawnForge will resume when your opponent moves.');
      return;
    }

    const cacheKey = cacheKeyFor(snapshot.fen, play);
    const cached = !force ? getCachedPosition(cacheKey) : null;
    if (cached) {
      failedAnalysis = null;
      clearAnalysisUi({ keepEvalBar: true, keepVerdict: Boolean(instantVerdict) });
      renderPositionResult(snapshot, cached);
      return;
    }

    // An automatic retry keeps the lines from the interrupted search until new ones arrive.
    if (!failedAnalysis || shownFen !== snapshot.fen) {
      clearAnalysisUi({ keepEvalBar: true, keepVerdict: Boolean(instantVerdict) });
      if (instantVerdict) renderVerdict(instantVerdict);
      setMessage(`Analyzing ${snapshot.source || 'position'}...`);
    }
    setHint('PawnForge is checking the strongest legal continuations.');
    analysisInFlight = true;
    analysisController = new AbortController();

    try {
      await runPositionAnalysis(snapshot, requestId, checkedVersion, cacheKey);
      if (requestId === analysisRequest) failedAnalysis = null;
    } catch (error) {
      handlePositionError(error, requestId, snapshot);
    } finally {
      analysisInFlight = false;
      if (pendingAnalysis && active) {
        const pending = pendingAnalysis;
        pendingAnalysis = null;
        void analyzePosition(pending.force, { optIn: pending.optIn });
      }
    }
  }

  function handlePositionError(error, requestId, snapshot) {
    if (isExtension && !extensionContextAlive()) {
      shutdown();
      return;
    }
    if (error?.name === 'AbortError' || requestId !== analysisRequest) return;
    lastPositionKey = '';
    const { message, advice, canRetry } = describeFailure(error);
    const delay = Math.min(failedAnalysis ? failedAnalysis.delay * 2 : INITIAL_RETRY_MS, MAX_RETRY_MS);
    // A refused position stays refused, so wait for a new one or for the user to press Analyze.
    failedAnalysis = { fen: snapshot.fen, delay, retryAt: canRetry ? Date.now() + delay : Number.POSITIVE_INFINITY };
    const next = canRetry ? `Retrying in ${delay / 1000}s. Choose Analyze to retry now.` : advice;
    const reason = `${error?.message || endpoint} · ${next}`;
    // Lines from the depths that did finish are still valid.
    if (shownFen === snapshot.fen) {
      evalBarEl.classList.remove('pawnforge-analyzing');
      setHint(`Search interrupted; showing the last completed depth. ${reason}`);
      return;
    }
    clearAnalysisUi();
    setMessage(message);
    setHint(reason);
    miniSummaryEl.textContent = message.split('.')[0];
  }

  // `error.status` is the server's HTTP status, or undefined when it could not be reached.
  function describeFailure({ status } = {}) {
    if (status === undefined) return { message: 'Engine unavailable. Start PawnForge and check the API address under Settings.', canRetry: true };
    if (status === 429) return { message: 'The engine is busy.', canRetry: true };
    if (status === 503) return { message: 'Stockfish is not ready on the PawnForge server.', canRetry: true };
    if (status >= 500) return { message: 'The engine could not finish this search.', canRetry: true };
    if (status === 400) return { message: 'PawnForge cannot analyze this position.', advice: 'Check the side to move, or paste a full FEN under Settings.', canRetry: false };
    return { message: 'PawnForge refused the request.', advice: 'Update and restart the local PawnForge server, then choose Analyze.', canRetry: false };
  }

  async function runPositionAnalysis(snapshot, requestId, checkedVersion, cacheKey) {
    if (isExtension && !extensionContextAlive()) {
      shutdown();
      return;
    }
    const play = botPlayRequest(snapshot);
    const data = await requestPositionMoves(snapshot.fen, play, requestId);
    if (!active || requestId !== analysisRequest) return;
    const latestSnapshot = await refreshPosition(snapshot, checkedVersion);
    if (!active || requestId !== analysisRequest) return;
    if (latestSnapshot?.fen !== snapshot.fen) {
      restartChangedPosition(latestSnapshot);
      return;
    }
    currentSnapshot = latestSnapshot;
    if (cacheKey && Array.isArray(data?.topMoves) && data.topMoves.length > 0 && !data.stoppedAtDepth) {
      setCachedPosition(cacheKey, data);
    }
    if (play) renderBotResult(data, play);
    else renderPositionResult(latestSnapshot, data);
  }

  function requestPositionMoves(fen, play, requestId) {
    const options = {
      channel: 'analysis',
      relayId: `${instanceId}:${requestId}`,
      controller: analysisController
    };
    if (play) {
      return engine.request({ fen, play }, {
        ...options,
        directUrl: new URL('/api/play/move', endpoint),
        directBody: { fen, ...play }
      });
    }
    const settings = { depth, multiPv: multiPv, sessionId: instanceId };
    if (movetime > 0) settings.movetime = movetime;
    return engine.request({ fen, settings }, {
      ...options,
      onPartial(partial, completedDepth, targetDepth) {
        if (!active || requestId !== analysisRequest) return;
        if (Array.isArray(partial?.topMoves) && partial.topMoves.length > 0) {
          renderCandidates(partial.topMoves);
          setHint(`Refining depth ${completedDepth}/${targetDepth}...`);
        }
      }
    });
  }

  async function refreshPosition(snapshot, checkedVersion) {
    // Approximate DOM boards can change turn outside the observed board (move list / clock).
    if (snapshot.approximate) return detectCurrentPosition();
    const fen = manualFen || readBridgedFen().fen;
    if (fen && fen !== snapshot.fen) return { ...snapshot, fen };
    if (boardVersion !== checkedVersion || (!fen && snapshot.source === 'page FEN')) {
      return detectCurrentPosition();
    }
    return snapshot;
  }

  function restartChangedPosition(snapshot) {
    lastPositionKey = '';
    currentSnapshot = snapshot;
    clearAnalysisUi();
    setMessage(snapshot?.unstable ? 'Waiting for the board to settle...' : 'Board changed. Re-analyzing...');
    setHint(snapshot?.unstable ? 'The site is animating or exposing duplicate pieces.' : 'The position changed while the engine was thinking.');
    window.setTimeout(() => { void analyzePosition(); }, POSITION_STABILITY_MS + 25);
  }

  function renderBotResult(data, play) {
    // A bot-mode suggestion is deliberately not the best move, so it cannot judge the next one.
    previousAnalysis = null;
    clearVerdict();
    if (!data.uci) {
      setMessage(describeGameOver(data.evalCp));
      return;
    }
    renderCandidates([{ uci: data.uci, evalCp: data.evalCp, pv: data.uci }]);
    const plan = play.mode === 'elo' ? `playing at Elo ${play.elo}` : `throwing the game by about move ${play.loseBy} (now move ${play.moveNumber})`;
    setHint(`Vs bot: ${plan}.`);
  }

  function renderPositionResult(snapshot, data) {
    const verdict = judgePlayedMove(previousAnalysis, snapshot, data);
    const hasMoves = Array.isArray(data.topMoves) && data.topMoves.length > 0;
    previousAnalysis = hasMoves ? { fen: snapshot.fen, topMoves: data.topMoves } : null;
    if (!hasMoves) {
      clearAnalysisUi();
      setMessage(describeGameOver(data.bestEvalCp));
      renderVerdict(verdict);
      return;
    }
    renderVerdict(verdict);
    renderCandidates(data.topMoves);
    const turn = snapshot.fen.split(' ')[1] === 'b' ? 'Black' : 'White';
    if (data.stoppedAtDepth) {
      setHint(`The search reached its time limit at depth ${data.stoppedAtDepth} of ${depth}. Choose a lower depth for faster results.`);
      return;
    }
    setHint(snapshot.approximate ? `Approximate: ${turn} to move (${snapshot.sideSource}); castling and en passant disabled; draw counters unknown. Paste a full FEN for accurate results.` : `Source: ${snapshot.source || 'position'}. Select a line to move the highlights.`);
  }

  // Settings the user changes before storage finishes loading must not be overwritten by it.
  const editedSettings = new Set();

  // Only the loopback analysis endpoint is accepted, whether it comes from storage or the API field.
  function parseLocalEndpoint(value) {
    let url;
    try {
      url = new URL(String(value).trim());
    } catch (_error) {
      return null;
    }
    const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
    return local && !url.username && !url.password && !url.search && !url.hash
      && url.pathname === '/api/analyze/position' ? url : null;
  }

  const isBoolean = (value) => typeof value === 'boolean';
  const isHudPosition = (value) => Boolean(value) && Number.isFinite(value.left) && Number.isFinite(value.top);

  async function loadSettings() {
    if (!extensionStorage) return;
    try {
      const stored = await extensionStorage.get([...settingValues.keys()]);
      // A stored value applies only when it is valid and the user has not changed that setting meanwhile.
      const apply = (key, isValid, set) => {
        if (!editedSettings.has(key) && isValid(stored[key])) set(stored[key]);
      };
      apply('endpoint', (value) => typeof value === 'string' && parseLocalEndpoint(value) !== null, (value) => { endpoint = parseLocalEndpoint(value).toString(); });
      apply('approximate', isBoolean, (value) => { approximateEl.checked = value; });
      apply('weaker', isBoolean, (value) => { weakerEl.checked = value; });
      apply('minimized', isBoolean, (value) => { minimized = value; });
      apply('settingsOpen', isBoolean, (value) => { settingsEl.open = value; });
      apply('depth', (value) => DEPTH_CHOICES.includes(value), (value) => { depth = value; });
      apply('multiPv', (value) => MULTI_PV_CHOICES.has(value), (value) => { multiPv = value; });
      apply('movetime', (value) => MOVETIME_CHOICES.has(value), (value) => { movetime = value; });
      apply('multiArrows', isBoolean, (value) => { multiArrows = value; });
      apply('onlyMyTurn', isBoolean, (value) => { onlyMyTurn = value; });
      apply('botMode', (value) => BOT_MODES.includes(value), (value) => { botMode = value; });
      apply('pieceScores', isBoolean, (value) => { pieceScoresEnabled = value; });
      apply('pieceScoreFormat', (value) => PIECE_SCORE_FORMATS.includes(value), (value) => { pieceScoreFormat = value; });
      apply('hudPosition', isHudPosition, (value) => {
        positionHud(value.left, value.top, hud.getBoundingClientRect());
      });
      applyMinimized();
      pieceScoresEl.checked = pieceScoresEnabled;
      pieceFormatEl.value = pieceScoreFormat;
      botModeEl.value = botMode;
      depthEl.value = String(depth);
      if (multiPv < 3) {
        multiArrows = false;
        weakerEl.checked = false;
      }
      linesEl.value = String(multiPv);
      movetimeEl.value = String(movetime);
      multiArrowsEl.checked = multiArrows;
      onlyMyTurnEl.checked = onlyMyTurn;
      if (!editedSettings.has('endpointField')) endpointEl.value = endpoint;
    } catch (_error) {
      setHint('Using the default local PawnForge endpoint.');
    }
  }

  const settingValues = new Map([
    ['endpoint', () => endpoint],
    ['approximate', () => approximateEl.checked],
    ['weaker', () => weakerEl.checked],
    ['depth', () => depth],
    ['multiPv', () => multiPv],
    ['movetime', () => movetime],
    ['multiArrows', () => multiArrows],
    ['onlyMyTurn', () => onlyMyTurn],
    ['minimized', () => minimized],
    ['settingsOpen', () => settingsEl.open],
    ['botMode', () => botMode],
    ['pieceScores', () => pieceScoresEnabled],
    ['pieceScoreFormat', () => pieceScoreFormat],
    ['hudPosition', () => hudPosition]
  ]);

  // Stores only the settings the user just changed: other tabs may have changed the rest.
  function saveSettings(...keys) {
    for (const key of keys) editedSettings.add(key);
    if (!extensionStorage || !extensionContextAlive()) return;
    try {
      extensionStorage.set(Object.fromEntries(keys.map((key) => [key, settingValues.get(key)()]))).catch(() => { });
    } catch (_error) {
      // The extension was reloaded; the next poll shuts this orphaned instance down.
    }
  }

  function onViewportChange(event) {
    const isResize = event.type === 'resize';
    if (isResize && hud.style.left) keepHudInViewport();
    if (viewportRaf) return;
    viewportRaf = window.requestAnimationFrame(() => {
      viewportRaf = 0;
      updatePointerPositions();
    });
  }

  function keepHudInViewport() {
    const rect = hud.getBoundingClientRect();
    positionHud(rect.left, rect.top, rect);
  }

  function positionHud(left, top, { width, height }) {
    const clampedLeft = Math.round(Math.max(0, Math.min(left, window.innerWidth - width)));
    const clampedTop = Math.round(Math.max(0, Math.min(top, window.innerHeight - height)));
    hudPosition = { left: clampedLeft, top: clampedTop };
    hud.style.left = `${clampedLeft}px`;
    hud.style.top = `${clampedTop}px`;
    hud.style.right = 'auto';
    hud.style.bottom = 'auto';
  }

  function onMouseMove(event) {
    if (!dragging) return;
    positionHud(dragInitialLeft + event.clientX - dragStartX, dragInitialTop + event.clientY - dragStartY, hud.getBoundingClientRect());
  }

  function onMouseUp() {
    if (!dragging) return;
    dragging = false;
    saveSettings('hudPosition');
  }

  function isEditableTarget(target) {
    if (!target || typeof target.tagName !== 'string') return false;
    const tag = target.tagName.toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target.isContentEditable);
  }

  function onKeyDown(event) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isEditableTarget(event.target)) return;
    if (event.code === 'KeyP') {
      event.preventDefault();
      setActive(!active);
    } else if (event.code === 'KeyM') {
      event.preventDefault();
      toggleMinimized();
    } else if (event.code === 'KeyC' && !copyFenEl.disabled) {
      event.preventDefault();
      copyFenEl.click();
    } else if (/^Digit[1-5]$/.test(event.code) && active) {
      const index = Number(event.code.slice(5)) - 1;
      const candidate = activeCandidates.at(index);
      if (candidate) {
        event.preventDefault();
        selectedMove = candidate.uci;
        selectCandidate(index);
      }
    }
  }

  function onPageHide() {
    if (analysisInFlight) lastPositionKey = '';
    analysisRequest += 1;
    analysisController?.abort();
    pieceRequest += 1;
    pieceController?.abort();
    engine.disconnect();
  }

  function onPageShow(event) {
    if (event.persisted && active) void analyzePosition(false);
  }

  function onVisibilityChange() {
    if (!document.hidden && active) void analyzePosition(false);
  }

  // Stops an instance whose extension context died or whose HUD was replaced by a newer instance.
  function shutdown() {
    if (!pollTimer && !hud.isConnected) return;
    active = false;
    analysisRequest += 1;
    analysisController?.abort();
    engine.disconnect();
    boardSizeObserver?.disconnect();
    boardObserver?.disconnect();
    boardObserver = null;
    boardObserveTarget = null;
    window.clearTimeout(boardSettleTimer);
    window.clearTimeout(stabilityTimer);
    window.clearInterval(pollTimer);
    window.cancelAnimationFrame(viewportRaf);
    viewportRaf = 0;
    pollTimer = 0;
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
    window.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    hudSizeObserver?.disconnect();
    document.removeEventListener('pointerdown', onBoardPointerDown, true);
    removePointers();
    clearVerdict();
    clearPieceScores();
    if (hud.isConnected) {
      hud.remove();
      style.remove();
      root.__pawnforge_overlay_loaded = false;
    }
  }

  function setActive(next) {
    active = next;
    switchEl.checked = active;
    if (!active) {
      pendingAnalysis = null;
      analysisRequest += 1;
      if (analysisController) analysisController.abort();
      previousAnalysis = null;
      clearAnalysisUi();
      clearPieceScores();
      setMessage('Coach assistance is off.');
      setHint('Turn Coach on to resume position detection.');
      return;
    }
    lastPositionKey = '';
    setMessage('Coach is on. Looking for a chess position...');
    void analyzePosition(true);
  }

  approximateEl.addEventListener('change', () => {
    saveSettings('approximate');
    lastPositionKey = '';
    void analyzePosition(true);
  });
  switchEl.addEventListener('change', () => setActive(switchEl.checked));
  minimizeEl.addEventListener('click', toggleMinimized);
  settingsEl.querySelector('summary').addEventListener('click', () => {
    // The panel opens or closes after this event.
    window.setTimeout(() => saveSettings('settingsOpen'), 0);
  });
  weakerEl.addEventListener('change', () => {
    const changed = ['weaker'];
    if (weakerEl.checked && multiPv < 3) {
      multiPv = 3;
      linesEl.value = '3';
      changed.push('multiPv');
    }
    saveSettings(...changed);
    if (changed.includes('multiPv')) {
      lastPositionKey = '';
      void analyzePosition(true);
      return;
    }
    // Re-rank the lines already on screen; no new engine request is needed.
    selectedMove = null;
    if (activeCandidates.length) renderCandidates(activeCandidates);
  });
  sideEl.addEventListener('change', () => {
    sideMode = sideEl.value;
    manualSidePlacement = null;
    lastPositionKey = '';
    void analyzePosition(true);
  });
  botModeEl.addEventListener('change', () => {
    if (!BOT_MODES.includes(botModeEl.value)) return;
    botMode = botModeEl.value;
    saveSettings('botMode');
    previousAnalysis = null;
    lastPositionKey = '';
    void analyzePosition(true);
  });
  depthEl.addEventListener('change', () => {
    const value = Number(depthEl.value);
    if (!DEPTH_CHOICES.includes(value)) return;
    depth = value;
    saveSettings('depth');
    // Evaluations from different depths are not comparable, so start a fresh move history.
    previousAnalysis = null;
    lastPositionKey = '';
    void analyzePosition(true);
  });
  linesEl.addEventListener('change', () => {
    const value = Number(linesEl.value);
    if (!MULTI_PV_CHOICES.has(value)) return;
    multiPv = value;
    const changed = ['multiPv'];
    if (multiPv < 3) {
      if (multiArrows) {
        multiArrows = false;
        multiArrowsEl.checked = false;
        changed.push('multiArrows');
      }
      if (weakerEl.checked) {
        weakerEl.checked = false;
        changed.push('weaker');
      }
    }
    saveSettings(...changed);
    lastPositionKey = '';
    void analyzePosition(true);
  });
  movetimeEl.addEventListener('change', () => {
    const value = Number(movetimeEl.value);
    if (!MOVETIME_CHOICES.has(value)) return;
    movetime = value;
    saveSettings('movetime');
    previousAnalysis = null;
    lastPositionKey = '';
    void analyzePosition(true);
  });
  multiArrowsEl.addEventListener('change', () => {
    multiArrows = multiArrowsEl.checked;
    const changed = ['multiArrows'];
    if (multiArrows && multiPv < 3) {
      multiPv = 3;
      linesEl.value = '3';
      changed.push('multiPv');
    }
    saveSettings(...changed);
    if (changed.includes('multiPv')) {
      lastPositionKey = '';
      void analyzePosition(true);
      return;
    }
    updatePointerPositions();
  });
  onlyMyTurnEl.addEventListener('change', () => {
    onlyMyTurn = onlyMyTurnEl.checked;
    saveSettings('onlyMyTurn');
    lastPositionKey = '';
    void analyzePosition(true);
  });
  pieceScoresEl.addEventListener('change', async () => {
    pieceScoresEnabled = pieceScoresEl.checked;
    saveSettings('pieceScores');
    clearPieceScores();
    if (pieceScoresEnabled && await claimFairPlayReminder() && active && pieceScoresEnabled && !pieceStatusEl.textContent) {
      pieceStatusEl.textContent = FAIR_PLAY_NOTICE;
    }
  });
  pieceFormatEl.addEventListener('change', () => {
    if (!PIECE_SCORE_FORMATS.includes(pieceFormatEl.value)) return;
    pieceScoreFormat = pieceFormatEl.value;
    saveSettings('pieceScoreFormat');
    // Re-label the scores already on the board; no new engine request is needed.
    if (pieceScores?.moves) renderPieceScores();
  });
  analyzeEl.addEventListener('click', () => analyzePosition(true, { optIn: true }));
  function setManualFen(value) {
    if (Boolean(value) !== Boolean(manualFen)) previousAnalysis = null;
    manualFen = value;
    liveBoardEl.hidden = !value;
    currentSnapshot = null;
    clearPieceScores();
    clearAnalysisUi();
    void analyzePosition(true);
  }

  useFenEl.addEventListener('click', () => {
    const value = normaliseFen(fenEl.value);
    if (!value) {
      copyStatusEl.textContent = 'Enter a complete six-field FEN first.';
      return;
    }
    fenEl.value = value;
    setManualFen(value);
  });
  liveBoardEl.addEventListener('click', () => {
    fenEl.value = '';
    setManualFen(null);
    fenEl.focus();
  });
  copyFenEl.addEventListener('click', async () => {
    const snapshot = currentSnapshot;
    if (!active || !snapshot?.fen || snapshot.approximate) return;
    try {
      await navigator.clipboard.writeText(snapshot.fen);
      if (snapshot.fen === currentSnapshot?.fen && active) copyStatusEl.textContent = 'FEN copied.';
    } catch {
      if (snapshot.fen === currentSnapshot?.fen && active) copyStatusEl.textContent = 'Could not copy FEN.';
    }
  });
  openPositionEl.addEventListener('click', () => {
    const snapshot = currentSnapshot;
    if (!active || !snapshot?.fen || snapshot.approximate) return;
    const appUrl = new URL('/', endpoint);
    appUrl.hash = new URLSearchParams({ fen: snapshot.fen }).toString();
    window.open(appUrl.href, '_blank', 'noopener,noreferrer');
  });
  endpointEl.addEventListener('input', () => editedSettings.add('endpointField'));
  saveEndpointEl.addEventListener('click', () => {
    try {
      const value = parseLocalEndpoint(endpointEl.value);
      if (!value) throw new Error('Use http://127.0.0.1:PORT/api/analyze/position.');
      endpoint = value.toString();
      endpointEl.value = endpoint;
      positionCache.clear();
      saveSettings('endpoint');
      lastPositionKey = '';
      setMessage('API endpoint saved.');
      void analyzePosition(true);
    } catch (error) {
      setMessage(error?.message || 'Enter a valid API endpoint.');
    }
  });
  fenEl.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') useFenEl.click();
  });

  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragInitialLeft = 0;
  let dragInitialTop = 0;
  const header = hud.querySelector('#pawnforge-hud-header');
  header.addEventListener('mousedown', (event) => {
    if (event.target.closest('button, input, select, label')) return;
    dragging = true;
    dragStartX = event.clientX;
    dragStartY = event.clientY;
    const rect = hud.getBoundingClientRect();
    dragInitialLeft = rect.left;
    dragInitialTop = rect.top;
    event.preventDefault();
  });
  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mouseup', onMouseUp);
  window.addEventListener('scroll', onViewportChange, { capture: true, passive: true });
  window.addEventListener('resize', onViewportChange, { passive: true });
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
  document.addEventListener('visibilitychange', onVisibilityChange);
  hudSizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => { if (hud.style.left) keepHudInViewport(); })
    : null;
  hudSizeObserver?.observe(hud);
  document.addEventListener('pointerdown', onBoardPointerDown, { capture: true, passive: true });

  if (extensionRuntime?.onMessage) {
    extensionRuntime.onMessage.addListener((message) => {
      if (message?.type === 'toggle-overlay') setActive(!active);
    });
  }

  void loadSettings().finally(() => { void analyzePosition(true); });
  pollTimer = window.setInterval(() => {
    if (!hud.isConnected || (isExtension && !extensionContextAlive())) shutdown();
    else void analyzePosition(false);
  }, POLL_INTERVAL_MS);
})();
