import { Chess } from '../vendor/chess.js';
import { ImportError, fetchRecentGames } from './game-import.js';
import { createPosition } from './chess-position.js';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
// Mirrors chess-analysis.js: mate in N is encoded as ±(MATE_SCORE - N).
const MATE_SCORE = 100000;
const MATE_THRESHOLD = MATE_SCORE - 1000;

// ── State ──
let game = new Chess();
let board;
let allMovesResult = [];
let allMovesResultFen = null;
let explorerPieceFilter = null;
let gameReviewData = null;
let gameReviewPly = -1;
let gameReviewFens = [];
let gameReviewPreFens = [];
let gameReviewRequestId = 0;
let gameReviewController = null;
let gameReviewHistory = [];

// ── Piece symbols ──
const PIECE_UNICODE = new Map(Object.entries({
  wp: '♙', wn: '♘', wb: '♗', wr: '♖', wq: '♕', wk: '♔',
  bp: '♟', bn: '♞', bb: '♝', br: '♜', bq: '♛', bk: '♚'
}));
const PIECE_NAMES = new Map(Object.entries({ p: 'Pawn', n: 'Knight', b: 'Bishop', r: 'Rook', q: 'Queen', k: 'King' }));

// Board pieces are drawn from Unicode glyphs: the solid glyph gives the body
// and, for White, the outline glyph on top supplies the interior detail.
const PIECE_THEME = new Map([...PIECE_UNICODE.keys()].map((key) => {
  const solid = PIECE_UNICODE.get(`b${key[1]}`);
  const outline = PIECE_UNICODE.get(`w${key[1]}`);
  const text = (glyph, attrs) => `<text x="40" y="66" text-anchor="middle" font-size="68" ${attrs}
    font-family="'DejaVu Sans', 'Segoe UI Symbol', 'Apple Symbols', 'Noto Sans Symbols 2', sans-serif">${glyph}︎</text>`;
  const body = key.startsWith('w')
    ? text(solid, 'fill="#fbfbfb" stroke="#1b1f27" stroke-width="3" stroke-linejoin="round" paint-order="stroke"') + text(outline, 'fill="#1b1f27"')
    : text(solid, 'fill="#1b1f27" stroke="#1b1f27" stroke-width="3" stroke-linejoin="round" paint-order="stroke"') + text(outline, 'fill="#5b6475" opacity="0.55"');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80">${body}</svg>`;
  return [`${key[0]}${key[1].toUpperCase()}`, `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`];
}));

// ── DOM Elements ──
const $ = (id) => document.getElementById(id);
const el = {
  fenInput: $('fenInput'),
  fenError: $('fenError'),
  pgnInput: $('pgnInput'),
  importSite: $('importSite'),
  importUsername: $('importUsername'),
  importGamesBtn: $('importGamesBtn'),
  importStatus: $('importStatus'),
  importResults: $('importResults'),
  moveList: $('moveList'),
  status: $('engineStatus'),
  materialBar: $('materialBar'),
  threatBtn: $('threatBtn'),
  threatBanner: $('threatBanner'),
  navNextMistake: $('navNextMistake'),
  topMovesContainer: $('topMovesContainer'),
  pvLines: $('pvLines'),
  allMovesTable: $('allMovesTable'),
  pieceBadges: $('pieceBadges'),
  explorerEmpty: $('explorerEmpty'),
  evalBar: $('evalBar'),
  evalBarFill: $('evalBarFill'),
  evalBarLabel: $('evalBarLabel'),
  evalDisplay: $('evalDisplay'),
  wdlW: $('wdlW'),
  wdlD: $('wdlD'),
  wdlL: $('wdlL'),
  wdlBarW: $('wdlBarW'),
  wdlBarD: $('wdlBarD'),
  wdlBarL: $('wdlBarL'),
  boardContainer: document.querySelector('.board-container'),
  boardBadgeOverlay: $('boardBadgeOverlay'),
  boardSquareHighlights: $('boardSquareHighlights'),
  boardArrowOverlay: $('boardArrowOverlay'),
  evalGraph: $('evalGraph'),
  evalGraphContainer: $('evalGraphContainer'),
  gameMoveList: $('gameMoveList'),
  gameMoveDetail: $('gameMoveDetail'),
  puzzleCount: $('puzzleCount'),
  puzzleStatus: $('puzzleStatus'),
  puzzleStartBtn: $('puzzleStartBtn'),
  puzzleSolutionBtn: $('puzzleSolutionBtn'),
  puzzleNextBtn: $('puzzleNextBtn'),
  puzzleClearBtn: $('puzzleClearBtn'),
  gameSummary: $('gameSummary'),
  gameSummaryContent: $('gameSummaryContent'),
  gameProgress: $('gameProgress'),
  gameProgressText: $('gameProgressText'),
  explorerProgress: $('explorerProgress'),
  explorerProgressFill: $('explorerProgressFill'),
  explorerProgressText: $('explorerProgressText'),
  explorerFilters: $('explorerFilters'),
  openingResult: $('openingResult'),
  openingContinuations: $('openingContinuations'),
  filterPiece: $('filterPiece'),
  sortMoves: $('sortMoves'),
  coachToggle: $('coachToggle'),
  coachCard: $('coachCard'),
  coachStatusText: $('coachStatusText'),
  coachMoveDetail: $('coachMoveDetail'),
  applyCoachMoveBtn: $('applyCoachMoveBtn'),
  coachCandidates: $('coachCandidates'),
  sparringToggle: $('sparringToggle'),
  sparringColor: $('sparringColor'),
  sparringLevel: $('sparringLevel'),
  sparringLoseBy: $('sparringLoseBy'),
  sparringLoseByField: $('sparringLoseByField'),
  soundToggleBtn: $('soundToggleBtn'),
  copyFenBtn: $('copyFenBtn'),
  copyPgnBtn: $('copyPgnBtn'),
  downloadPgnBtn: $('downloadPgnBtn'),
  promotionPicker: $('promotionPicker'),
  moveNavStart: $('moveNavStart'),
  moveNavPrev: $('moveNavPrev'),
  moveNavNext: $('moveNavNext'),
  moveNavEnd: $('moveNavEnd')
};

// Small DOM builder used instead of HTML strings for dynamic content.
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter((child) => child != null && child !== false));
  return node;
}

function placeholder(text) {
  return h('div', { class: 'placeholder-text' }, text);
}

function errorBox(text) {
  return h('div', { class: 'error-text', role: 'alert' }, text);
}

// ── Board orientation & overlays ──
let boardFlipped = false;
let lastHighlight = null; // { from, to, category }
let currentEvalCp = 0;
let positionAnalysisRequestId = 0;
let positionAnalysisController = null;
let coachController = null;
let explorerRequestId = 0;
let activeExplorerStream = null;

// ── Zero-Dependency Web Audio Synthesis ──
let audioContext = null;
let soundEnabled = true;

function playChessSound(type = 'move') {
  if (!soundEnabled) return;
  try {
    if (!audioContext) audioContext = new (window.AudioContext || window.webkitAudioContext)();
    if (audioContext.state === 'suspended') audioContext.resume();
    const osc = audioContext.createOscillator();
    const gain = audioContext.createGain();
    osc.connect(gain);
    gain.connect(audioContext.destination);
    const now = audioContext.currentTime;

    if (type === 'capture') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(150, now);
      osc.frequency.exponentialRampToValueAtTime(45, now + 0.12);
      gain.gain.setValueAtTime(0.35, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
      osc.start(now);
      osc.stop(now + 0.12);
    } else if (type === 'check') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(587.33, now);
      osc.frequency.setValueAtTime(880, now + 0.08);
      gain.gain.setValueAtTime(0.25, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
      osc.start(now);
      osc.stop(now + 0.28);
    } else {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(260, now);
      osc.frequency.exponentialRampToValueAtTime(70, now + 0.06);
      gain.gain.setValueAtTime(0.25, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.06);
      osc.start(now);
      osc.stop(now + 0.06);
    }
  } catch (_e) {}
}

function moveSound(move) {
  if (game.inCheck()) return 'check';
  return move.captured ? 'capture' : 'move';
}

// ── Move History Tracking & Interactive Navigation ──
let initialFen = START_FEN;
let playedMoves = []; // { from, to, promotion, san }
let currentMoveIndex = -1; // -1 = initial position

function recordPlayedMove(move) {
  if (!move) return;
  if (currentMoveIndex < playedMoves.length - 1) {
    playedMoves = playedMoves.slice(0, currentMoveIndex + 1);
  }
  playedMoves.push({ from: move.from, to: move.to, promotion: move.promotion, san: move.san });
  currentMoveIndex = playedMoves.length - 1;
}

// Side to move after `ply` (-1 = the initial position) of the move history.
function turnAfterPly(ply) {
  const first = initialFen.split(' ')[1];
  if ((ply + 1) % 2 === 0) return first;
  return first === 'w' ? 'b' : 'w';
}

function updateActiveMoveHighlight() {
  el.moveList.querySelectorAll('.move-san').forEach((button) => {
    const active = Number(button.dataset.ply) === currentMoveIndex;
    button.classList.toggle('active', active);
    if (active) button.scrollIntoView({ block: 'nearest' });
  });
}

function jumpToHistoryPly(ply) {
  if (playedMoves.length === 0 && ply >= 0) return;
  ply = Math.max(-1, Math.min(playedMoves.length - 1, ply));
  currentMoveIndex = ply;

  const replay = new Chess(initialFen);
  const line = playedMoves.slice(0, ply + 1);
  line.forEach((move) => replay.move(move));
  game = replay;
  board.position(replay.fen());
  setFenInput(replay.fen());
  updateMaterialBar();
  clearPositionAnalysis();
  clearExplorerUI();
  updateActiveMoveHighlight();
  clearSquareHighlights();
  const last = line.at(-1);
  if (last) highlightLastMove(last.from, last.to, null);
  void updateCoachHint();
  saveSession();
  if (currentMoveIndex === playedMoves.length - 1) void checkSparringTurn();
}

// Apply bookkeeping after `move` has been played on `game`.
function commitMove(move, { syncBoard = true } = {}) {
  recordPlayedMove(move);
  if (syncBoard) board.position(game.fen());
  renderMoves();
  clearPositionAnalysis();
  clearExplorerUI();
  highlightLastMove(move.from, move.to, null);
  playChessSound(moveSound(move));
  void updateCoachHint();
  void checkSparringTurn();
}

function playUci(uci) {
  if (sparringActive && (isEngineThinking || game.turn() !== sparringPlayerColor)) return null;
  let move = null;
  try {
    move = game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || 'q' });
  } catch (_e) {}
  if (move) commitMove(move);
  return move;
}

// ── Engine status ──
function setEngineStatus(text, state = 'idle') {
  el.status.replaceChildren(h('span', { class: 'dot' }), h('span', { class: 'engine-text' }, text));
  el.status.className = ['active', 'error'].includes(state) ? `engine-indicator ${state}` : 'engine-indicator';
}

// ── Evaluation formatting ──
function isMateScore(cp) {
  return Math.abs(cp) >= MATE_THRESHOLD;
}

function mateDistance(cp) {
  return MATE_SCORE - Math.abs(cp);
}

// Format a White-relative evaluation, e.g. "+0.35", "-1.20", "#3", "-#2".
function formatEval(cp) {
  if (isMateScore(cp)) {
    const n = mateDistance(cp);
    return `${cp > 0 ? '' : '-'}#${n || ''}`;
  }
  const val = (cp / 100).toFixed(2);
  return cp > 0 ? `+${val}` : val;
}

// ── Win/Draw/Loss from centipawns (estimated logistic model) ──
function cpToWDL(cp) {
  // Heuristic only: a logistic win curve with a draw band that narrows as the
  // evaluation grows.
  const K = -0.00368208;
  const winP = 1 / (1 + Math.exp(K * cp));
  const drawBase = Math.max(0, 0.5 - Math.abs(cp) / 1200);
  const w = Math.max(0, Math.min(1, winP - drawBase / 2));
  const l = Math.max(0, Math.min(1, (1 - winP) - drawBase / 2));
  const d = Math.max(0, 1 - w - l);
  return { w: w * 100, d: d * 100, l: l * 100 };
}

// ── Eval bar (expects White-relative cp) ──
function updateEvalBar(evalCp) {
  currentEvalCp = evalCp;
  const clamped = Math.max(-1000, Math.min(1000, evalCp));
  let whiteShare = 0.5 + (clamped / 1000) * 0.45;
  if (isMateScore(evalCp)) whiteShare = evalCp > 0 ? 1 : 0;
  el.evalBarFill.style.transform = `scaleY(${whiteShare.toFixed(4)})`;

  const whiteAhead = evalCp >= 0;
  el.evalBarLabel.textContent = isMateScore(evalCp)
    ? `M${mateDistance(evalCp) || ''}`
    : Math.abs(evalCp / 100).toFixed(1);
  // Show the label at the leading side's end of the bar.
  el.evalBarLabel.classList.toggle('at-top', whiteAhead === boardFlipped);
  el.evalBarLabel.classList.toggle('on-dark', !whiteAhead);

  el.evalDisplay.textContent = evalCp === 0 ? '0.00' : formatEval(evalCp);

  const wdl = cpToWDL(isMateScore(evalCp) ? Math.sign(evalCp) * 2000 : evalCp);
  el.wdlW.textContent = wdl.w.toFixed(1);
  el.wdlD.textContent = wdl.d.toFixed(1);
  el.wdlL.textContent = wdl.l.toFixed(1);
  el.wdlBarW.style.width = `${wdl.w}%`;
  el.wdlBarD.style.width = `${wdl.d}%`;
  el.wdlBarL.style.width = `${wdl.l}%`;
}

function clearPositionAnalysis() {
  positionAnalysisController?.abort();
  positionAnalysisController = null;
  threatController?.abort();
  threatController = null;
  threatRequestId += 1;
  currentThreatMove = null;
  el.threatBanner.hidden = true;
  el.threatBanner.replaceChildren();
  coachController?.abort();
  coachController = null;
  coachReqId += 1;
  currentCoachMove = null;
  coachCandidates = [];
  el.coachCandidates.replaceChildren();
  el.applyCoachMoveBtn.hidden = true;
  analysisArrowMoves = [];
  clearMoveArrow();
  clearSelectedSquare();
  closePromotionPicker();
  invalidateSparring();
  positionAnalysisRequestId += 1;
  el.topMovesContainer.replaceChildren(placeholder('Run an analysis to see the engine’s best lines for this position.'));
  el.pvLines.replaceChildren();
  updateEvalBar(0);
  setEngineStatus('Ready', 'idle');
}

// ── Board square coordinate helpers ──
function squareToPosition(sq) {
  const file = sq.charCodeAt(0) - 97; // a=0, h=7
  const rank = Number(sq[1]) - 1;     // 1=0, 8=7
  if (boardFlipped) return { left: (7 - file) * 12.5, top: rank * 12.5 };
  return { left: file * 12.5, top: (7 - rank) * 12.5 };
}

function squareToCenterCoords(sq) {
  const { left, top } = squareToPosition(sq);
  return { x: left + 6.25, y: top + 6.25 };
}

// The overlays must match the rendered board, which chessboard.js sizes to a
// whole number of pixels per square (often a little narrower than its parent).
function syncOverlaySize() {
  const inner = document.querySelector('#board .board-b72b1');
  if (inner) el.boardContainer.style.setProperty('--board-size', `${inner.offsetWidth}px`);
}

function setBoardFlipped(flipped) {
  if (flipped === boardFlipped) return;
  boardFlipped = flipped;
  board.orientation(flipped ? 'black' : 'white');
  el.evalBar.classList.toggle('flipped', flipped);
  updateEvalBar(currentEvalCp);
  if (allMovesResult.length > 0) renderBoardBadges(allMovesResult, allMovesResultFen);
  renderSquareOverlays();
  if (coachEnabled && coachCandidates.length > 0) renderCoachCandidate(activeCandidateIdx);
  else if (analysisArrowMoves.length > 0) renderAnalysisArrows();
  else clearMoveArrow();
  if (currentThreatMove) renderThreatArrow(currentThreatMove.from, currentThreatMove.to);
}

// ── On-board eval badges (best move per destination square) ──
function renderBoardBadges(moves, fen) {
  el.boardBadgeOverlay.replaceChildren();
  if (!moves || moves.length === 0) return;

  const bestByTarget = new Map();
  for (const m of moves) {
    const to = m.uci.substring(2, 4);
    const current = bestByTarget.get(to);
    if (!current || m.evalCp > current.evalCp) bestByTarget.set(to, m);
  }

  for (const [to, m] of bestByTarget) {
    const cat = m.category || classify(m.deltaCp || 0);
    const pos = squareToPosition(to);
    const whiteEval = toWhiteRelativeEval(m.evalCp, fen);
    const sign = whiteEval >= 0 ? '+' : '−';
    const text = isMateScore(whiteEval) ? formatEval(whiteEval) : `${sign}${Math.abs(whiteEval / 100).toFixed(1)}`;
    el.boardBadgeOverlay.appendChild(h('div', {
      class: `board-eval-badge cat-${cat.key}`,
      style: `left:${pos.left}%;top:${pos.top}%`
    }, h('span', { class: 'badge-label' }, text)));
  }
}

function clearBoardBadges() {
  el.boardBadgeOverlay.replaceChildren();
}

// ── Captured pieces & material balance ──
const START_PIECE_COUNTS = { q: 1, r: 2, b: 2, n: 2, p: 8 };
const PIECE_VALUES = { q: 9, r: 5, b: 3, n: 3, p: 1 };
const MATERIAL_ORDER = ['q', 'r', 'b', 'n', 'p'];

function updateMaterialBar() {
  const counts = {
    w: { q: 0, r: 0, b: 0, n: 0, p: 0 },
    b: { q: 0, r: 0, b: 0, n: 0, p: 0 }
  };
  let whiteMaterial = 0;
  let blackMaterial = 0;
  for (const row of game.board()) {
    for (const piece of row) {
      if (!piece || piece.type === 'k') continue;
      counts[piece.color][piece.type] += 1;
      if (piece.color === 'w') whiteMaterial += PIECE_VALUES[piece.type];
      else blackMaterial += PIECE_VALUES[piece.type];
    }
  }
  const capturedText = (lostColor) => MATERIAL_ORDER.map((type) => {
    const missing = Math.max(0, START_PIECE_COUNTS[type] - counts[lostColor][type]);
    return PIECE_UNICODE.get(`${lostColor}${type}`).repeat(missing);
  }).join('');

  const whiteCaptured = capturedText('b');
  const blackCaptured = capturedText('w');
  const diff = whiteMaterial - blackMaterial;

  if (!whiteCaptured && !blackCaptured && diff === 0) {
    el.materialBar.hidden = true;
    el.materialBar.replaceChildren();
    return;
  }

  const sideNode = (label, pieces, advantage) => h('span', { class: 'material-side' },
    h('span', { class: 'material-label' }, label),
    pieces ? h('span', { class: 'material-pieces' }, pieces) : null,
    advantage > 0 ? h('span', { class: 'material-diff' }, `+${advantage}`) : null
  );
  el.materialBar.replaceChildren(
    sideNode('White', whiteCaptured, diff),
    sideNode('Black', blackCaptured, -diff)
  );
  el.materialBar.hidden = false;
}

// ── Last-move & click-to-move square overlays ──
let selectedSquare = null;
let selectedLegalMoves = [];

function renderSquareOverlays() {
  const nodes = [];
  if (lastHighlight) {
    const cls = lastHighlight.category ? `highlight-${lastHighlight.category}` : 'highlight-neutral';
    for (const sq of [lastHighlight.from, lastHighlight.to]) {
      const pos = squareToPosition(sq);
      nodes.push(h('div', { class: `board-square-highlight ${cls}`, style: `left:${pos.left}%;top:${pos.top}%` }));
    }
  }
  if (selectedSquare) {
    const originPos = squareToPosition(selectedSquare);
    nodes.push(h('div', { class: 'board-legal-origin', style: `left:${originPos.left}%;top:${originPos.top}%` }));
    const seenTargets = new Set();
    for (const move of selectedLegalMoves) {
      if (seenTargets.has(move.to)) continue;
      seenTargets.add(move.to);
      const pos = squareToPosition(move.to);
      const isCapture = Boolean(move.captured);
      nodes.push(h('div', {
        class: isCapture ? 'board-legal-capture' : 'board-legal-dot',
        dataset: { legalTarget: move.to },
        style: `left:${pos.left}%;top:${pos.top}%`
      }));
    }
  }
  el.boardSquareHighlights.replaceChildren(...nodes);
}

function clearSelectedSquare() {
  if (!selectedSquare && selectedLegalMoves.length === 0) return;
  selectedSquare = null;
  selectedLegalMoves = [];
  renderSquareOverlays();
}

function highlightLastMove(from, to, category) {
  lastHighlight = { from, to, category };
  renderSquareOverlays();
}

function clearSquareHighlights() {
  lastHighlight = null;
  selectedSquare = null;
  selectedLegalMoves = [];
  renderSquareOverlays();
}

// ── SVG Move Arrows (Coach Mode) ──
const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

const ARROW_STYLES = [
  { cls: 'coach-arrow-path', marker: 'coachArrowHead' },
  { cls: 'coach-arrow-path-secondary', marker: 'coachArrowHeadSecondary' },
  { cls: 'coach-arrow-path-tertiary', marker: 'coachArrowHeadTertiary' }
];

function renderMoveArrow(from, to, rank = 1) {
  if (!from || !to) return;
  const start = squareToCenterCoords(from);
  const end = squareToCenterCoords(to);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.hypot(dx, dy);
  if (dist === 0) return;
  const shorten = 3.2; // keep the arrowhead inside the target square
  const targetX = end.x - (dx / dist) * shorten;
  const targetY = end.y - (dy / dist) * shorten;

  if (rank === 1) {
    el.boardArrowOverlay.appendChild(svgEl('circle', { cx: start.x, cy: start.y, r: '4.5', class: 'coach-origin-pointer' }));
  }
  const { cls, marker } = ARROW_STYLES.at(Math.min(Math.max(rank, 1), ARROW_STYLES.length) - 1);
  el.boardArrowOverlay.appendChild(svgEl('path', {
    d: `M ${start.x} ${start.y} L ${targetX} ${targetY}`,
    class: cls,
    'marker-end': `url(#${marker})`
  }));
  if (rank === 1) {
    el.boardArrowOverlay.appendChild(svgEl('circle', { cx: end.x, cy: end.y, r: '4.5', class: 'coach-target-pointer' }));
  }
}

function clearMoveArrow() {
  el.boardArrowOverlay.querySelectorAll('path, circle').forEach((p) => p.remove());
}

// Top engine moves from "Analyze position", drawn when the coach is not already showing its own.
let analysisArrowMoves = [];

function renderAnalysisArrows() {
  if (coachEnabled) return;
  clearMoveArrow();
  // Lower-ranked arrows first so the best move is drawn on top.
  analysisArrowMoves.slice(0, 3).map((move, i) => [move, i + 1]).reverse()
    .forEach(([move, rank]) => renderMoveArrow(move.uci.slice(0, 2), move.uci.slice(2, 4), rank));
  if (currentThreatMove) renderThreatArrow(currentThreatMove.from, currentThreatMove.to);
}

let threatController = null;
let threatRequestId = 0;
let currentThreatMove = null;

function renderThreatArrow(from, to) {
  if (!from || !to) return;
  const start = squareToCenterCoords(from);
  const end = squareToCenterCoords(to);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.hypot(dx, dy);
  if (dist === 0) return;
  const shorten = 3.2;
  const targetX = end.x - (dx / dist) * shorten;
  const targetY = end.y - (dy / dist) * shorten;
  el.boardArrowOverlay.appendChild(svgEl('path', {
    d: `M ${start.x} ${start.y} L ${targetX} ${targetY}`,
    class: 'threat-arrow-path',
    'marker-end': 'url(#threatArrowHead)'
  }));
}

// ── Coach State & Multi-PV Analysis ──
// Ranked coach lines, best first (the server allows up to five).
const COACH_LINES = 5;
let coachEnabled = false;
let currentCoachMove = null;
let coachCandidates = [];
let activeCandidateIdx = 0;
let coachReqId = 0;

function showCoachMessage(title, detail) {
  clearMoveArrow();
  currentCoachMove = null;
  coachCandidates = [];
  el.coachCard.hidden = false;
  el.coachStatusText.textContent = title;
  el.coachMoveDetail.textContent = detail;
  el.applyCoachMoveBtn.hidden = true;
  el.coachCandidates.replaceChildren();
}

function gameOverText() {
  if (game.isCheckmate()) return `Checkmate — ${game.turn() === 'w' ? 'Black' : 'White'} wins.`;
  if (game.isStalemate()) return 'Stalemate — the game is drawn.';
  if (game.isThreefoldRepetition()) return 'Draw by threefold repetition.';
  if (game.isInsufficientMaterial()) return 'Draw by insufficient material.';
  return 'Draw by the fifty-move rule.';
}

async function updateCoachHint() {
  const thisReq = ++coachReqId;
  coachController?.abort();
  coachController = null;
  if (!coachEnabled) {
    clearMoveArrow();
    el.coachCard.hidden = true;
    return;
  }

  if (game.isGameOver()) {
    showCoachMessage('Game over', gameOverText());
    return;
  }

  if (puzzleActive()) {
    showCoachMessage('Puzzle in progress', 'Hints are hidden until you solve the puzzle or show its solution.');
    return;
  }

  if (sparringActive && game.turn() !== sparringPlayerColor) {
    showCoachMessage('Engine to move', 'Hints resume on your turn.');
    return;
  }

  showCoachMessage('Thinking…', 'Stockfish is evaluating candidate moves…');
  const controller = new AbortController();
  coachController = controller;
  try {
    const fen = game.fen();
    const data = await postJson('/api/analyze/position', { fen, settings: { depth: 10, multiPv: COACH_LINES } }, controller.signal);
    if (thisReq !== coachReqId || !coachEnabled || fen !== game.fen()) return;

    if (!data.topMoves || data.topMoves.length === 0) {
      showCoachMessage('No legal moves', 'This position has no legal continuations.');
      return;
    }

    coachCandidates = data.topMoves;
    renderCoachCandidate(0);
  } catch (err) {
    if (thisReq === coachReqId) showCoachMessage('Coach unavailable', err.message || 'Could not calculate a hint.');
  } finally {
    if (coachController === controller) coachController = null;
  }
}

function sanForUci(fen, uci) {
  try {
    const move = new Chess(fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    return move ? move.san : uci;
  } catch (_e) {
    return uci;
  }
}

// Convert a UCI principal variation to numbered SAN, e.g. "12. Nf3 Nc6 13. Bb5".
function pvToSan(fen, pv, maxPlies = Infinity) {
  const replay = new Chess(fen);
  const parts = [];
  for (const uci of pv.split(' ').slice(0, maxPlies)) {
    const fields = replay.fen().split(' ');
    let move;
    try { move = replay.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }); } catch (_e) { break; }
    if (!move) break;
    let number = null;
    if (fields[1] === 'w') number = `${fields[5]}.`;
    else if (parts.length === 0) number = `${fields[5]}...`;
    parts.push({ number, san: move.san });
  }
  return parts;
}

function renderCoachCandidate(idx) {
  if (!coachCandidates || coachCandidates.length === 0) return;
  activeCandidateIdx = Math.max(0, Math.min(coachCandidates.length - 1, idx));
  const cand = coachCandidates.at(activeCandidateIdx);
  const fen = game.fen();

  const from = cand.uci.substring(0, 2);
  const to = cand.uci.substring(2, 4);
  const promo = cand.uci.length > 4 ? cand.uci[4] : undefined;
  const piece = new Chess(fen).get(from);
  const pieceName = piece ? PIECE_NAMES.get(piece.type) : 'Piece';
  const pieceIcon = piece ? PIECE_UNICODE.get(piece.color + piece.type) : '';
  const san = sanForUci(fen, cand.uci);

  currentCoachMove = { from, to, promotion: promo, san, uci: cand.uci, evalCp: cand.evalCp };

  // Draw the top alternatives first so the selected one is on top; more arrows would clutter the board.
  clearMoveArrow();
  coachCandidates.slice(0, ARROW_STYLES.length).forEach((c, i) => {
    if (i !== activeCandidateIdx) renderMoveArrow(c.uci.substring(0, 2), c.uci.substring(2, 4), i + 1);
  });
  renderMoveArrow(from, to, 1);

  const whiteEval = toWhiteRelativeEval(cand.evalCp, fen);
  const line = pvToSan(fen, cand.pv, 6).map((p) => (p.number ? `${p.number} ${p.san}` : p.san)).join(' ');
  el.coachStatusText.textContent = `${fen.split(' ')[1] === 'w' ? 'White' : 'Black'} to move`;
  el.coachMoveDetail.replaceChildren(
    h('div', { class: 'coach-step' },
      h('span', {}, `${pieceIcon} ${pieceName} `, h('strong', {}, from), ' → ', h('strong', {}, to), ` (${san})`),
      h('span', { class: 'coach-eval-tag' }, formatEval(whiteEval))),
    h('div', { class: 'coach-line' }, line)
  );
  el.applyCoachMoveBtn.hidden = false;

  el.coachCandidates.replaceChildren(...coachCandidates.slice(0, COACH_LINES).map((c, i) => h('button', {
    type: 'button',
    class: 'coach-candidate-pill' + (i === activeCandidateIdx ? ' active' : ''),
    'aria-pressed': String(i === activeCandidateIdx),
    onclick: () => renderCoachCandidate(i)
  },
  h('span', { class: 'pill-rank' }, `#${i + 1}`),
  h('strong', {}, sanForUci(fen, c.uci)),
  h('span', { class: 'coach-eval-tag' }, formatEval(toWhiteRelativeEval(c.evalCp, fen))))));
}

function applyCoachMove() {
  if (!coachEnabled || !currentCoachMove) return;
  playUci(currentCoachMove.uci);
}

// ── Sparring Mode (Play vs Computer) ──
let sparringActive = false;
let sparringPlayerColor = 'w';
let isEngineThinking = false;
let sparringRequestId = 0;
let sparringController = null;

function invalidateSparring() {
  sparringRequestId += 1;
  sparringController?.abort();
  sparringController = null;
  isEngineThinking = false;
}

function sparringRequest(fen) {
  const level = el.sparringLevel.value;
  if (level === 'full') return { fen, mode: 'full' };
  if (level === 'lose') {
    // Count moves from where this game started, so a loaded FEN gets the whole plan.
    const moveNumber = Number(fen.split(' ')[5]) - Number(initialFen.split(' ')[5]) + 1;
    return { fen, mode: 'lose', loseBy: Number(el.sparringLoseBy.value), moveNumber: Math.max(1, moveNumber) };
  }
  return { fen, mode: 'elo', elo: Number(level) };
}

function applySparringResult(res, fen) {
  const uci = res.uci;
  if (!uci) return;
  let move = null;
  try { move = game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || 'q' }); } catch (_e) {}
  if (!move) return;
  commitMove(move);
  updateEvalBar(toWhiteRelativeEval(res.evalCp, fen));
}

async function checkSparringTurn() {
  if (!sparringActive || isEngineThinking || game.isGameOver()) return;
  if (game.turn() === sparringPlayerColor) return;
  const requestId = ++sparringRequestId;
  const fen = game.fen();
  const playerColor = sparringPlayerColor;
  sparringController = new AbortController();
  isEngineThinking = true;
  setEngineStatus('Engine is thinking…', 'active');
  try {
    const res = await postJson('/api/play/move', sparringRequest(fen), sparringController.signal);
    if (requestId !== sparringRequestId || !sparringActive || playerColor !== sparringPlayerColor || game.fen() !== fen) return;
    applySparringResult(res, fen);
    setEngineStatus('Your move', 'idle');
  } catch (error) {
    if (requestId === sparringRequestId && error.name !== 'AbortError') setEngineStatus(`Engine error: ${error.message}`, 'error');
  } finally {
    if (requestId === sparringRequestId) {
      isEngineThinking = false;
      sparringController = null;
      void updateCoachHint();
    }
  }
}

function orientForSparring() {
  setBoardFlipped(sparringPlayerColor === 'b');
}

// ── Tab switching ──
function activateTab(name) {
  document.querySelectorAll('.tab-btn').forEach((b) => {
    const active = b.dataset.tab === name;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-content').forEach((t) => t.classList.toggle('active', t.id === `tab-${name}`));
  // The graph canvas has no size while its tab is hidden, so redraw it now.
  if (name === 'game-review' && gameReviewData) drawEvalGraph(gameReviewData.plies, gameReviewPly);
}

function initTabs() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => activateTab(btn.dataset.tab));
  });
}

// ── Move list rendering ──
function setFenInput(fen) {
  el.fenInput.value = fen;
  el.fenInput.removeAttribute('aria-invalid');
  el.fenError.hidden = true;
}

function renderMoves() {
  const fields = initialFen.split(' ');
  const offset = fields[1] === 'b' ? 1 : 0;
  const firstNumber = Number(fields[5]) || 1;
  const rows = [];
  let pair;
  playedMoves.forEach((move, i) => {
    const black = (i + offset) % 2 === 1;
    if (!black || i === 0) {
      pair = h('div', { class: 'move-pair' + (black ? ' starts-black' : '') },
        h('span', { class: 'move-number' }, `${firstNumber + Math.floor((i + offset) / 2)}${black ? '...' : '.'}`));
      rows.push(pair);
    }
    pair.appendChild(h('button', {
      type: 'button',
      class: 'move-san' + (currentMoveIndex === i ? ' active' : ''),
      dataset: { ply: String(i) },
      onclick: () => jumpToHistoryPly(i)
    }, move.san));
  });
  el.moveList.replaceChildren(...rows);
  updateActiveMoveHighlight();
  updateMaterialBar();
  setFenInput(game.fen());
  saveSession();
}

// ── Board event handlers ──
function toggleSelectedSquare(square) {
  if (selectedSquare === square) {
    clearSelectedSquare();
    return;
  }
  const piece = game.get(square);
  if (piece && piece.color === game.turn()) {
    selectedSquare = square;
    selectedLegalMoves = game.moves({ square, verbose: true });
    renderSquareOverlays();
  } else {
    clearSelectedSquare();
  }
}

function onDragStart(_source, piece) {
  if (game.isGameOver()) return false;
  if (sparringActive && (isEngineThinking || game.turn() !== sparringPlayerColor)) return false;
  // Only allow the side to move to pick up pieces.
  return piece[0] === game.turn();
}

function onBoardSquareClick(event) {
  const squareEl = event.target.closest('[data-square]');
  if (!squareEl) return;
  const square = squareEl.dataset.square;
  if (!square || game.isGameOver()) { clearSelectedSquare(); return; }
  if (sparringActive && (isEngineThinking || game.turn() !== sparringPlayerColor)) { clearSelectedSquare(); return; }

  if (selectedSquare && selectedLegalMoves.some((m) => m.to === square)) {
    const from = selectedSquare;
    clearSelectedSquare();
    const result = onDrop(from, square);
    if (result !== 'snapback') board.position(game.fen());
    return;
  }
  toggleSelectedSquare(square);
}

function onDrop(source, target) {
  if (source === target) {
    toggleSelectedSquare(source);
    return 'snapback';
  }
  clearSelectedSquare();
  if (puzzleActive()) return handlePuzzleDrop(source, target);
  if (sparringActive && (isEngineThinking || game.turn() !== sparringPlayerColor)) return 'snapback';

  if (game.moves({ square: source, verbose: true }).some((m) => m.to === target && m.promotion)) {
    openPromotionPicker(source, target);
    return 'snapback';
  }

  let move;
  try { move = game.move({ from: source, to: target }); }
  catch { return 'snapback'; }
  if (!move) return 'snapback';

  commitMove(move, { syncBoard: false });
  return undefined;
}

function onSnapEnd() {
  board.position(game.fen());
}

// ── Promotion picker ──
let pendingPromotion = null;

function openPromotionPicker(from, to) {
  const color = game.turn();
  pendingPromotion = { from, to, fen: game.fen() };
  el.promotionPicker.querySelectorAll('.promotion-choice').forEach((button) => {
    button.querySelector('img').src = PIECE_THEME.get(`${color}${button.dataset.piece.toUpperCase()}`);
  });
  el.promotionPicker.show();
  el.promotionPicker.querySelector('.promotion-choice').focus();
}

function closePromotionPicker() {
  if (!pendingPromotion) return;
  pendingPromotion = null;
  el.promotionPicker.close();
}

function choosePromotion(piece) {
  const pending = pendingPromotion;
  closePromotionPicker();
  // Navigation or a reset while the picker was open makes the pending move stale.
  if (!pending || pending.fen !== game.fen()) return;
  let move = null;
  try { move = game.move({ from: pending.from, to: pending.to, promotion: piece }); } catch (_e) {}
  if (move) commitMove(move);
}

function bindPromotionPicker() {
  el.promotionPicker.addEventListener('click', (event) => {
    const choice = event.target.closest('.promotion-choice');
    if (choice) choosePromotion(choice.dataset.piece);
  });
  el.promotionPicker.addEventListener('keydown', (event) => {
    // Keep board shortcuts (arrows, Z, F, Space) from acting while choosing a piece.
    event.stopPropagation();
    const choices = [...el.promotionPicker.querySelectorAll('.promotion-choice')];
    const index = choices.indexOf(document.activeElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      closePromotionPicker();
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const step = event.key === 'ArrowRight' ? 1 : -1;
      choices.at((index + step) % choices.length).focus();
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (pendingPromotion && !el.promotionPicker.contains(event.target)) closePromotionPicker();
  });
}

// ── PGN export ──
function pgnResult(position) {
  if (position.isCheckmate()) return position.turn() === 'w' ? '0-1' : '1-0';
  if (position.isDraw()) return '1/2-1/2';
  return '*';
}

function currentPgn() {
  const replay = new Chess();
  replay.setHeader('Event', 'PawnForge analysis');
  replay.setHeader('Site', 'PawnForge');
  replay.setHeader('Date', new Date().toISOString().slice(0, 10).replaceAll('-', '.'));
  // chess.js adds SetUp and FEN headers when the game starts from a custom position.
  replay.load(initialFen, { preserveHeaders: true });
  playedMoves.forEach((move) => replay.move(move));
  replay.setHeader('Result', pgnResult(replay));
  return replay.pgn();
}

function flashCopied(button, label) {
  const use = button.querySelector('use');
  use.setAttribute('href', '#i-check');
  button.title = 'Copied';
  setTimeout(() => {
    use.setAttribute('href', '#i-copy');
    button.title = label;
  }, 1200);
}

async function copyPositionText(button, label, text) {
  button.title = label;
  button.querySelector('use').setAttribute('href', '#i-copy');
  try {
    if (!navigator.clipboard) throw new Error('Clipboard unavailable');
    await navigator.clipboard.writeText(text);
    flashCopied(button, label);
    $('copyStatus').textContent = `${label.slice(5)} copied.`;
  } catch (error) {
    // The browser's reason (permission, focus, insecure context) is not actionable for users; keep it for debugging.
    console.warn('Clipboard write failed:', error);
    $('copyStatus').textContent = 'Copy failed. Select the FEN to copy it manually, or download the PGN.';
  }
}

function downloadPgn() {
  const url = URL.createObjectURL(new Blob([`${currentPgn()}\n`], { type: 'application/x-chess-pgn' }));
  const link = h('a', { href: url, download: `pawnforge-${new Date().toISOString().slice(0, 10)}.pgn` });
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// ── Import recent games ──
let importController = null;

function loadImportedGame(game) {
  el.pgnInput.value = game.pgn;
  el.importStatus.textContent = `Loaded ${game.white} vs ${game.black}. Press Review game to analyse it.`;
  $('analyzeGameBtn').focus();
}

async function importGames() {
  importController?.abort();
  const controller = new AbortController();
  importController = controller;
  el.importResults.hidden = true;
  el.importResults.replaceChildren();
  el.importStatus.textContent = 'Fetching recent games…';
  el.importGamesBtn.disabled = true;
  try {
    const games = await fetchRecentGames(el.importSite.value, el.importUsername.value, { signal: controller.signal });
    if (controller !== importController) return;
    if (games.length === 0) {
      el.importStatus.textContent = 'No standard chess games found for that player.';
      return;
    }
    el.importStatus.textContent = `${games.length} recent games. Choose one to load its PGN.`;
    el.importResults.replaceChildren(...games.map((game) => h('button', {
      type: 'button',
      class: 'import-game',
      onclick: () => loadImportedGame(game)
    },
    h('span', { class: 'import-players' }, `${game.white} vs ${game.black}`),
    h('span', { class: 'import-meta' }, `${game.result} · ${game.date}`))));
    el.importResults.hidden = false;
  } catch (error) {
    if (controller !== importController || error.name === 'AbortError') return;
    el.importStatus.textContent = error instanceof ImportError ? error.message : 'Could not reach the site. Check your connection and try again.';
  } finally {
    if (controller === importController) {
      importController = null;
      el.importGamesBtn.disabled = false;
    }
  }
}

// ── Session persistence ──
// The board history survives a reload; only moves are stored and they are replayed on load.
const SESSION_KEY = 'pawnforge_session';
const MAX_SAVED_PLIES = 1000;
let positionSessionKey = null;

function saveSession() {
  try {
    const storage = positionSessionKey ? sessionStorage : localStorage;
    storage.setItem(positionSessionKey ?? SESSION_KEY, JSON.stringify({
      initialFen,
      moves: playedMoves.map(({ from, to, promotion }) => ({ from, to, promotion })),
      ply: currentMoveIndex
    }));
  } catch {
    // Keep play available when browser storage is disabled or full.
  }
}

function restoreSession() {
  let saved;
  try {
    const storage = positionSessionKey ? sessionStorage : localStorage;
    saved = JSON.parse(storage.getItem(positionSessionKey ?? SESSION_KEY) || 'null');
  } catch {
    // Unavailable storage or invalid JSON leaves the current starting position in place.
    return;
  }
  if (!saved || typeof saved.initialFen !== 'string' || !Array.isArray(saved.moves) || saved.moves.length > MAX_SAVED_PLIES) return;
  try {
    const replay = new Chess(saved.initialFen);
    const start = replay.fen();
    const moves = saved.moves.map(({ from, to, promotion }) => {
      const move = replay.move({ from, to, promotion });
      return { from: move.from, to: move.to, promotion: move.promotion, san: move.san };
    });
    const ply = Number.isInteger(saved.ply) ? Math.max(-1, Math.min(moves.length - 1, saved.ply)) : moves.length - 1;
    const position = new Chess(start);
    moves.slice(0, ply + 1).forEach((move) => position.move(move));
    initialFen = start;
    playedMoves = moves;
    currentMoveIndex = ply;
    game = position;
  } catch (_e) {
    // An unreadable or illegal saved game starts a fresh board instead.
  }
}

// ── API helpers ──
async function postJson(url, body, signal) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });
  let json = null;
  try { json = await res.json(); } catch (_e) {}
  if (!res.ok) throw new Error(json?.error || `Request failed (HTTP ${res.status})`);
  if (!json) throw new Error('The server returned an invalid response.');
  return json;
}

// ── Classify move quality (matches server thresholds) ──
function classify(deltaCp) {
  if (deltaCp <= 20) return { key: 'best', label: 'Best' };
  if (deltaCp <= 60) return { key: 'good', label: 'Good' };
  if (deltaCp <= 150) return { key: 'inaccuracy', label: 'Inaccuracy' };
  if (deltaCp <= 300) return { key: 'mistake', label: 'Mistake' };
  return { key: 'blunder', label: 'Blunder' };
}

// ── Convert side-to-move eval to White-relative eval ──
function toWhiteRelativeEval(evalCp, fen) {
  return fen.split(' ')[1] === 'b' ? -evalCp : evalCp;
}

function evalPill(whiteEval, extraClass = '') {
  return h('span', { class: `pv-eval ${whiteEval >= 0 ? 'white-advantage' : 'black-advantage'} ${extraClass}`.trim() }, formatEval(whiteEval));
}

function renderPositionLines(fen, data) {
  if (!data.topMoves || data.topMoves.length === 0) {
    updateEvalBar(toWhiteRelativeEval(data.bestEvalCp ?? 0, fen));
    el.topMovesContainer.replaceChildren(placeholder(game.isGameOver() ? gameOverText() : 'The engine found no legal moves.'));
    el.pvLines.replaceChildren();
    return;
  }

  updateEvalBar(toWhiteRelativeEval(data.bestEvalCp, fen));
  analysisArrowMoves = data.topMoves;
  renderAnalysisArrows();
  el.topMovesContainer.replaceChildren(h('div', { class: 'top-moves-summary' },
    data.topMoves.map((m) => h('span', { class: 'top-move-chip' },
      sanForUci(fen, m.uci), evalPill(toWhiteRelativeEval(m.evalCp, fen))))));

  el.pvLines.replaceChildren(...data.topMoves.map((m, i) => {
    const parts = pvToSan(fen, m.pv);
    return h('button', {
      type: 'button',
      class: 'pv-line',
      title: 'Play the first move of this line',
      onclick: () => playUci(m.uci)
    },
    h('span', { class: 'pv-rank' }, `${i + 1}`),
    evalPill(toWhiteRelativeEval(m.evalCp, fen)),
    h('span', { class: 'pv-moves' }, parts.flatMap((p, j) => [
      p.number ? h('span', { class: 'pv-num' }, `${p.number} `) : null,
      h('span', { class: j === 0 ? 'pv-first' : null }, p.san),
      ' '
    ])));
  }));
}

async function streamPositionAnalysis(body, signal, onPartial) {
  const res = await fetch('/api/analyze/position', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });
  const contentType = res.headers.get('content-type') || '';
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  if (!contentType.includes('text/event-stream') || !res.body) {
    return res.json();
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error('The analysis stream ended before finishing. Try again.');
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || '';
      for (const block of blocks) {
        const line = block.split('\n').find((entry) => entry.startsWith('data: '));
        if (!line) continue;
        const msg = JSON.parse(line.slice(6));
        if (msg.type === 'partial') onPartial?.(msg.result, msg.depth, msg.targetDepth);
        else if (msg.type === 'final') return msg.result;
        else if (msg.type === 'error') throw new Error(msg.error || 'Analysis failed.');
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// ── Position Analysis ──
async function analyzePosition() {
  const requestId = ++positionAnalysisRequestId;
  positionAnalysisController?.abort();
  const controller = new AbortController();
  positionAnalysisController = controller;
  const fen = game.fen();
  const depth = Number($('depthSelect').value);
  const multiPv = Number($('multipvSelect').value);
  setEngineStatus('Analyzing position…', 'active');
  el.topMovesContainer.replaceChildren(placeholder(`Analyzing to depth ${depth}…`));
  el.pvLines.replaceChildren();
  try {
    const data = await streamPositionAnalysis(
      { fen, settings: { depth, multiPv }, stream: true },
      controller.signal,
      (partial, completedDepth, targetDepth) => {
        if (requestId !== positionAnalysisRequestId || game.fen() !== fen) return;
        renderPositionLines(fen, partial);
        setEngineStatus(`Analyzing… depth ${completedDepth}/${targetDepth}`, 'active');
      }
    );
    if (requestId !== positionAnalysisRequestId || game.fen() !== fen) return;
    renderPositionLines(fen, data);
    setEngineStatus(`Analysis complete · depth ${depth}`, 'idle');
  } catch (error) {
    if (error.name === 'AbortError' || requestId !== positionAnalysisRequestId || game.fen() !== fen) return;
    el.topMovesContainer.replaceChildren(errorBox(error.message));
    setEngineStatus('Analysis failed', 'error');
  } finally {
    if (positionAnalysisController === controller) positionAnalysisController = null;
  }
}

// ── Opponent Threat Detection (null-move check) ──
function flippedTurnFen(fen) {
  const fields = fen.split(' ');
  fields[1] = fields[1] === 'w' ? 'b' : 'w';
  fields[3] = '-';
  return fields.join(' ');
}

async function showThreat() {
  const requestId = ++threatRequestId;
  threatController?.abort();
  const controller = new AbortController();
  threatController = controller;
  const fen = game.fen();
  currentThreatMove = null;
  if (game.isGameOver()) {
    el.threatBanner.replaceChildren(h('span', {}, 'Game is already over — no threat to check.'));
    el.threatBanner.hidden = false;
    return;
  }
  if (game.inCheck()) {
    el.threatBanner.replaceChildren(h('span', {}, 'You are currently in check — address the check first.'));
    el.threatBanner.hidden = false;
    return;
  }
  const oppFen = flippedTurnFen(fen);
  const oppName = game.turn() === 'w' ? 'Black' : 'White';
  el.threatBanner.replaceChildren(h('span', {}, `Checking ${oppName}’s threat…`));
  el.threatBanner.hidden = false;
  try {
    const data = await postJson('/api/analyze/position', { fen: oppFen, settings: { depth: 10, multiPv: 1 } }, controller.signal);
    if (requestId !== threatRequestId || game.fen() !== fen) return;
    const best = data.topMoves?.[0];
    if (!best?.uci) {
      el.threatBanner.replaceChildren(h('span', {}, `No immediate threat found for ${oppName}.`));
      return;
    }
    const san = sanForUci(oppFen, best.uci);
    const whiteEval = toWhiteRelativeEval(best.evalCp, oppFen);
    currentThreatMove = { from: best.uci.slice(0, 2), to: best.uci.slice(2, 4), uci: best.uci };
    if (!coachEnabled && analysisArrowMoves.length > 0) renderAnalysisArrows();
    else {
      if (!coachEnabled) clearMoveArrow();
      renderThreatArrow(currentThreatMove.from, currentThreatMove.to);
    }
    el.threatBanner.replaceChildren(
      h('span', {}, `${oppName} threatens `, h('strong', {}, san), ' if left unanswered'),
      evalPill(whiteEval)
    );
  } catch (error) {
    if (error.name === 'AbortError' || requestId !== threatRequestId || game.fen() !== fen) return;
    el.threatBanner.replaceChildren(h('span', {}, `Could not check threat: ${error.message}`));
  } finally {
    if (threatController === controller) threatController = null;
  }
}

// ── SSE client for POST requests ──
class EventSourcePolyfill {
  constructor(url, { payload }) {
    this.ctrl = new AbortController();
    this.closed = false;
    this.onmessage = null;
    this.onerror = null;

    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      signal: this.ctrl.signal
    })
      .then((res) => this.readStream(res))
      .catch((error) => {
        if (this.closed || error.name === 'AbortError') return;
        if (this.onerror) this.onerror(error);
      });
  }

  async readStream(res) {
    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('text/event-stream')) {
      let message = `Request failed (HTTP ${res.status})`;
      try {
        message = (await res.json()).error || message;
      } catch (_e) {
        // A non-JSON error body still leaves the HTTP status message above.
      }
      throw new Error(message);
    }
    if (!res.body) throw new Error('Response body not readable');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (!this.closed) {
      const { done, value } = await reader.read();
      if (done) {
        if (!this.closed) throw new Error('The move stream ended before analysis finished. Try Evaluate all moves again.');
        break;
      }
      buf += decoder.decode(value, { stream: true });
      const chunks = buf.split('\n\n');
      buf = chunks.pop() || '';
      chunks.forEach((chunk) => this.dispatchChunk(chunk));
    }
  }

  dispatchChunk(chunk) {
    const line = chunk.split('\n').find((l) => l.startsWith('data: '));
    if (line && this.onmessage && !this.closed) this.onmessage({ data: line.slice(6) });
  }

  close() {
    this.closed = true;
    try { this.ctrl.abort(); } catch (_e) {}
  }
}

// ── Render piece badges for all-moves explorer ──
function renderPieceBadges(moves, fen) {
  el.pieceBadges.replaceChildren();
  if (!moves || moves.length === 0) return;

  const byPiece = new Map();
  for (const m of moves) {
    if (!byPiece.has(m.pieceKey)) byPiece.set(m.pieceKey, []);
    byPiece.get(m.pieceKey).push(m);
  }

  const order = ['k', 'q', 'r', 'b', 'n', 'p'];
  const sortedKeys = [...byPiece.keys()].sort((a, b) => order.indexOf(a[1]) - order.indexOf(b[1]));

  el.pieceBadges.replaceChildren(...sortedKeys.map((key) => {
    const pieceMoves = byPiece.get(key);
    const best = pieceMoves[0]; // moves arrive sorted by evaluation
    const cat = best.category || classify(best.deltaCp || 0);
    return h('button', {
      type: 'button',
      class: `piece-badge cat-${cat.key}` + (explorerPieceFilter === key ? ' selected' : ''),
      'aria-pressed': String(explorerPieceFilter === key),
      title: `Show only ${PIECE_NAMES.get(key[1]).toLowerCase()} moves`,
      onclick: () => {
        explorerPieceFilter = explorerPieceFilter === key ? null : key;
        el.pieceBadges.querySelectorAll('.piece-badge').forEach((b, i) => {
          const selected = sortedKeys.at(i) === explorerPieceFilter;
          b.classList.toggle('selected', selected);
          b.setAttribute('aria-pressed', String(selected));
        });
        applyExplorerFilters();
      }
    },
    h('span', { class: 'piece-icon', 'aria-hidden': 'true' }, PIECE_UNICODE.get(key)),
    h('span', { class: 'piece-best-move' }, best.san || best.uci),
    h('span', { class: 'piece-eval' }, `${formatEval(toWhiteRelativeEval(best.evalCp, fen))} · ${cat.label}`),
    h('span', { class: 'piece-count' }, `${pieceMoves.length} move${pieceMoves.length === 1 ? '' : 's'}`));
  }));
}

// ── Render all-moves table ──
function renderMovesTable(moves, fen) {
  if (!moves || moves.length === 0) {
    el.allMovesTable.replaceChildren(placeholder('No moves match the current filters.'));
    return;
  }

  el.allMovesTable.replaceChildren(h('table', {},
    h('thead', {}, h('tr', {},
      h('th', {}, '#'), h('th', {}, 'Move'), h('th', { class: 'num' }, 'Eval'),
      h('th', { class: 'num' }, 'Loss'), h('th', {}, 'Quality'))),
    h('tbody', {}, moves.map((m) => {
      const cat = m.category || classify(m.deltaCp || 0);
      return h('tr', {},
        h('td', { class: 'rank' }, String(m.rank)),
        h('td', { class: 'move-cell' }, m.san || m.uci),
        h('td', { class: 'num' }, formatEval(toWhiteRelativeEval(m.evalCp, fen))),
        h('td', { class: 'num' }, m.deltaCp !== undefined ? (m.deltaCp / 100).toFixed(2) : '–'),
        h('td', {}, h('span', { class: `eval-badge ${cat.key}` }, cat.label)));
    }))));
}

// ── Clear explorer UI state ──
function clearExplorerUI() {
  explorerRequestId += 1;
  explorerMoveLabels.clear();
  cancelExplorerRender();
  if (activeExplorerStream) {
    activeExplorerStream.close();
    activeExplorerStream = null;
  }
  el.pieceBadges.replaceChildren();
  el.allMovesTable.replaceChildren();
  clearBoardBadges();
  el.explorerFilters.hidden = true;
  el.explorerProgress.hidden = true;
  el.explorerEmpty.hidden = false;
  allMovesResult = [];
  allMovesResultFen = null;
  explorerPieceFilter = null;
}

// Labels depend on the position and move, so deeper rankings can reuse them.
const explorerMoveLabels = new Map();
// Draws a ranked move list on the board badges and in the table (with the current filters).
function renderExplorerMoves(moves, fen) {
  const tmpGame = new Chess(fen);
  allMovesResult = moves.map((m, i) => {
    const key = `${fen}:${m.uci}`;
    let labels = explorerMoveLabels.get(key);
    if (!labels) {
      const piece = tmpGame.get(m.uci.slice(0, 2));
      labels = { san: m.uci, flags: '', pieceKey: piece ? `${piece.color}${piece.type}` : 'wp' };
      try {
        const move = tmpGame.move({ from: m.uci.slice(0, 2), to: m.uci.slice(2, 4), promotion: m.uci[4] });
        if (move) {
          labels.san = move.san;
          labels.flags = move.flags;
          tmpGame.undo();
        }
      } catch (_e) {
        // Keep the UCI label when local rules reject an engine move.
      }
      explorerMoveLabels.set(key, labels);
    }
    return { ...m, rank: i + 1, ...labels };
  });
  allMovesResultFen = fen;
  renderPieceBadges(allMovesResult, fen);
  renderBoardBadges(allMovesResult, fen);
  el.explorerFilters.hidden = false;
  applyExplorerFilters();
}

// Partial rankings can arrive faster than the screen refreshes; draw at most one per frame.
let pendingExplorerFrame = 0;
let pendingExplorerMoves = null;
function scheduleExplorerRender(moves, fen) {
  pendingExplorerMoves = { moves, fen };
  if (pendingExplorerFrame) return;
  pendingExplorerFrame = requestAnimationFrame(() => {
    pendingExplorerFrame = 0;
    const pending = pendingExplorerMoves;
    pendingExplorerMoves = null;
    if (pending && game.fen() === pending.fen) renderExplorerMoves(pending.moves, pending.fen);
  });
}

function cancelExplorerRender() {
  if (pendingExplorerFrame) cancelAnimationFrame(pendingExplorerFrame);
  pendingExplorerFrame = 0;
  pendingExplorerMoves = null;
}

// ── All-moves explorer with streaming ──
function runAllMoves() {
  clearExplorerUI();
  const currentFen = game.fen();
  if (game.isGameOver()) {
    el.allMovesTable.replaceChildren(placeholder(gameOverText()));
    el.explorerEmpty.hidden = true;
    return;
  }
  setEngineStatus('Evaluating all legal moves…', 'active');
  el.explorerEmpty.hidden = true;
  el.explorerProgress.hidden = false;
  el.explorerProgressFill.style.width = '0%';
  el.explorerProgressText.textContent = 'Starting…';

  const requestId = explorerRequestId;
  const total = game.moves().length;
  const targetDepth = Number($('explorerDepthSelect').value);
  // One engine search ranks every move together; progress arrives as each search depth completes.
  const es = new EventSourcePolyfill('/api/analyze/all-moves', {
    payload: JSON.stringify({ fen: currentFen, settings: { depth: targetDepth } })
  });
  activeExplorerStream = es;
  el.explorerProgressText.textContent = `Searching ${total} moves…`;

  es.onmessage = (event) => {
    if (requestId !== explorerRequestId || game.fen() !== currentFen) {
      es.close();
      return;
    }
    const data = JSON.parse(event.data);
    if (data.type === 'error') {
      es.onerror(new Error(data.error));
      return;
    }
    if (data.type === 'partial') {
      const pct = Math.round(data.progress * 100);
      el.explorerProgressFill.style.width = `${pct}%`;
      el.explorerProgressText.textContent = `${total} moves · depth ${data.depth} / ${data.targetDepth}`;
      // Each completed depth carries the whole ranking so far: show it now, refine it as depth grows.
      if (Array.isArray(data.moves) && data.moves.length) scheduleExplorerRender(data.moves, currentFen);
    }

    if (data.type === 'final') {
      cancelExplorerRender();
      renderExplorerMoves(data.result.moves, currentFen);
      el.explorerProgress.hidden = true;
      setEngineStatus(`Explorer complete · ${allMovesResult.length} moves`, 'idle');
      es.close();
      if (activeExplorerStream === es) activeExplorerStream = null;
    }
  };

  es.onerror = (error) => {
    if (requestId !== explorerRequestId) return;
    cancelExplorerRender();
    el.allMovesTable.replaceChildren(errorBox(error?.message || 'Streaming failed'));
    el.explorerProgress.hidden = true;
    setEngineStatus('Explorer failed', 'error');
    es.close();
    if (activeExplorerStream === es) activeExplorerStream = null;
  };
}

// ── Eval graph drawing ──
function drawEvalGraph(plies, activePly = -1) {
  const canvas = el.evalGraph;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return; // hidden; redrawn when shown
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const w = rect.width;
  const height = rect.height;
  const pad = { top: 8, bottom: 22, left: 30, right: 8 };
  const gw = w - pad.left - pad.right;
  const gh = height - pad.top - pad.bottom;
  const midY = pad.top + gh / 2;
  ctx.clearRect(0, 0, w, height);
  if (!plies || plies.length === 0) return;

  // While a review streams in, some plies are not analysed yet; draw the ones that are.
  const known = plies.flatMap((p, i) => (p ? [[i, p]] : []));
  if (known.length === 0) return;
  const maxEval = 500; // ±5 pawns fills the graph
  const xAt = (i) => pad.left + (plies.length === 1 ? gw / 2 : (i * gw) / (plies.length - 1));
  const yAt = (p) => {
    const cp = toWhiteRelativeEval(p.evalCp, p.fen);
    const clamped = isMateScore(cp) ? Math.sign(cp) * maxEval : Math.max(-maxEval, Math.min(maxEval, cp));
    return midY - (clamped / maxEval) * (gh / 2);
  };

  // Black's share (background) and White's share (area below the curve).
  ctx.fillStyle = '#1f2633';
  ctx.fillRect(pad.left, pad.top, gw, gh);
  ctx.beginPath();
  ctx.moveTo(xAt(known[0][0]), pad.top + gh);
  known.forEach(([i, p]) => ctx.lineTo(xAt(i), yAt(p)));
  ctx.lineTo(xAt(known.at(-1)[0]), pad.top + gh);
  ctx.closePath();
  ctx.fillStyle = 'rgba(238, 241, 245, 0.88)';
  ctx.fill();

  // Grid lines and axis labels.
  ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (const [value, label] of [[maxEval, '+5'], [0, '0'], [-maxEval, '−5']]) {
    const y = midY - (value / maxEval) * (gh / 2);
    ctx.strokeStyle = value === 0 ? 'rgba(239, 68, 68, 0.6)' : 'rgba(148, 163, 184, 0.18)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + gw, y);
    ctx.stroke();
    ctx.fillStyle = '#8490a3';
    ctx.fillText(label, pad.left - 6, y);
  }

  // Evaluation curve.
  ctx.beginPath();
  known.forEach(([i, p], k) => (k === 0 ? ctx.moveTo(xAt(i), yAt(p)) : ctx.lineTo(xAt(i), yAt(p))));
  ctx.strokeStyle = '#3b82f6';
  ctx.lineWidth = 1.75;
  ctx.stroke();

  // Markers for inaccuracies, mistakes and blunders.
  const markerColors = { inaccuracy: '#f59e0b', mistake: '#f97316', blunder: '#ef4444' };
  known.forEach(([i, p]) => {
    const color = markerColors[p.category?.key];
    if (!color) return;
    ctx.beginPath();
    ctx.arc(xAt(i), yAt(p), p.category.key === 'inaccuracy' ? 3 : 4, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = '#0e131c';
    ctx.lineWidth = 1;
    ctx.stroke();
  });

  // Active ply marker.
  if (activePly >= 0 && activePly < plies.length && plies.at(activePly)) {
    const x = xAt(activePly);
    ctx.strokeStyle = 'rgba(96, 165, 250, 0.8)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, pad.top);
    ctx.lineTo(x, pad.top + gh);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, yAt(plies.at(activePly)), 5, 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.fill();
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  // Move numbers along the bottom, at White's plies only.
  ctx.fillStyle = '#8490a3';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  const fullMoves = Math.ceil(plies.length / 2);
  const every = Math.max(1, Math.ceil(fullMoves / Math.max(1, Math.floor(gw / 42))));
  let lastLabel = null;
  plies.forEach((_p, i) => {
    const fields = gameReviewPreFens.at(i)?.split(' ');
    const number = Number(fields?.[5] || Math.floor(i / 2) + 1);
    if (number === lastLabel || (number - 1) % every !== 0) return;
    lastLabel = number;
    ctx.fillText(String(number), xAt(i), height - 6);
  });
}

// ── Game analysis ──
function clearGameReview() {
  gameReviewRequestId += 1;
  cancelReviewRender();
  gameReviewController?.abort();
  gameReviewController = null;
  gameReviewData = null;
  gameReviewPly = -1;
  gameReviewFens = [];
  gameReviewPreFens = [];
  gameReviewHistory = [];
  el.gameProgress.hidden = true;
  el.gameSummary.hidden = true;
  el.evalGraphContainer.hidden = true;
  el.gameMoveList.hidden = true;
  el.gameMoveList.replaceChildren();
  el.gameMoveDetail.hidden = true;
  el.gameMoveDetail.replaceChildren();
  el.navNextMistake.disabled = true;
}

async function analyzeGame() {
  clearGameReview();
  const requestId = gameReviewRequestId;
  const controller = new AbortController();
  gameReviewController = controller;
  try {
    let hist;
    let startFen;
    try {
      const replay = new Chess();
      replay.loadPgn(el.pgnInput.value, { strict: false });
      hist = replay.history({ verbose: true });
      startFen = replay.header().FEN || START_FEN;
    } catch (error) {
      throw new Error(`Could not read the PGN: ${error.message}`, { cause: error });
    }
    if (hist.length === 0) throw new Error('No moves found in the PGN.');

    const fenSequence = [];
    const preMoveSequence = [];
    const cursor = new Chess(startFen);
    hist.forEach((mv) => {
      preMoveSequence.push(cursor.fen());
      cursor.move(mv);
      fenSequence.push(cursor.fen());
    });

    setEngineStatus('Reviewing game…', 'active');
    el.gameProgress.hidden = false;
    el.gameProgressText.textContent = `Analyzing ${hist.length} plies…`;

    // Show the moves at once; each one fills in as soon as the server has analysed it.
    gameReviewFens = fenSequence;
    gameReviewPreFens = preMoveSequence;
    gameReviewHistory = hist;
    gameReviewPly = -1;
    gameReviewData = { plies: new Array(hist.length).fill(null), opening: null };
    el.evalGraphContainer.hidden = false;
    renderGameMoveList(gameReviewData);
    let analysed = 0;
    const data = await streamGameReview({
      pgn: el.pgnInput.value,
      moves: hist.map((m) => m.san),
      fenSequence,
      preMoveSequence,
      settings: { depth: Number($('gameDepthSelect').value) },
      stream: true
    }, controller.signal, (ply) => {
      if (requestId !== gameReviewRequestId) return;
      gameReviewData.plies[ply.ply - 1] = ply;
      analysed += 1;
      el.gameProgressText.textContent = `Analyzed ${analysed} / ${hist.length} plies…`;
      scheduleReviewRender();
    });
    if (requestId !== gameReviewRequestId) return;
    cancelReviewRender();
    gameReviewData = data;

    el.gameProgress.hidden = true;
    renderGameSummary(data, hist);
    el.evalGraphContainer.hidden = false;
    drawEvalGraph(data.plies);
    renderGameMoveList(data);
    const added = addMistakePuzzles(data, hist, preMoveSequence);
    renderPuzzlePanel(added ? `Added ${added} ${added === 1 ? 'puzzle' : 'puzzles'} from this game's mistakes.` : null);
    setEngineStatus('Game review complete', 'idle');
  } catch (error) {
    if (requestId !== gameReviewRequestId || error.name === 'AbortError') return;
    cancelReviewRender();
    el.gameProgress.hidden = true;
    el.gameMoveList.hidden = false;
    el.gameMoveList.replaceChildren(errorBox(error.message));
    setEngineStatus('Game review failed', 'error');
  } finally {
    if (gameReviewController === controller) gameReviewController = null;
  }
}

// Posts a review with `stream: true` and reports each analysed ply. A server (or test double) that
// answers with plain JSON is treated as the final result.
async function streamGameReview(body, signal, onPly) {
  const res = await fetch('/api/analyze/game', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });
  if (!(res.headers.get('content-type') || '').includes('text/event-stream')) {
    let json = null;
    try { json = await res.json(); } catch (_e) {}
    if (!res.ok) throw new Error(json?.error || `Request failed (HTTP ${res.status})`);
    if (!json) throw new Error('The server returned an invalid response.');
    return json;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new Error('The review stream ended before the analysis finished. Try again.');
    buffer += decoder.decode(value, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (!chunk.startsWith('data: ')) continue;
      const event = JSON.parse(chunk.slice(6));
      if (event.type === 'error') throw new Error(event.error || 'Review failed');
      if (event.type === 'ply') onPly(event.ply);
      if (event.type === 'final') return event.result;
    }
  }
}

// Plies can arrive faster than the screen refreshes; redraw the list and graph at most once a frame.
let pendingReviewFrame = 0;
function scheduleReviewRender() {
  if (pendingReviewFrame) return;
  pendingReviewFrame = requestAnimationFrame(() => {
    pendingReviewFrame = 0;
    if (!gameReviewData) return;
    renderGameMoveList(gameReviewData);
    drawEvalGraph(gameReviewData.plies, gameReviewPly);
  });
}

function cancelReviewRender() {
  if (pendingReviewFrame) cancelAnimationFrame(pendingReviewFrame);
  pendingReviewFrame = 0;
}

function renderGameMoveList(data) {
  const rows = [];
  let row = null;
  data.plies.forEach((p, i) => {
    const before = gameReviewPreFens.at(i).split(' ');
    const blackMove = before[1] === 'b';
    if (!blackMove || i === 0) {
      row = h('div', { class: 'game-move-row' },
        h('span', { class: 'game-move-number' }, `${before[5]}${blackMove ? '...' : '.'}`));
      if (blackMove) row.appendChild(h('span'));
      rows.push(row);
    }
    if (!p) {
      // Still being analysed: show the move so the list is complete, but it cannot be opened yet.
      row.appendChild(h('button', { type: 'button', class: 'game-move pending', dataset: { ply: String(i) }, disabled: true, title: 'Analysing…' }, gameReviewHistory.at(i)?.san ?? '…'));
      return;
    }
    const whiteEval = toWhiteRelativeEval(p.evalCp, p.fen);
    const book = bookStatus(data, i);
    const better = betterMoveSan(p, i);
    const titleParts = [p.category.label, formatEval(whiteEval), `loss ${(p.deltaCp / 100).toFixed(2)}`];
    if (p.accuracy !== null && p.accuracy !== undefined) titleParts.push(`accuracy ${p.accuracy}%`);
    if (better) titleParts.push(`better: ${better}`);
    if (book === 'book') titleParts.push('book move');
    if (book === 'exit') titleParts.push('left book');
    row.appendChild(h('button', {
      type: 'button',
      class: `game-move cat-${p.category.key}${book === 'book' ? ' book' : ''}${book === 'exit' ? ' book-exit' : ''}${i === gameReviewPly ? ' active' : ''}`,
      dataset: { ply: String(i) },
      title: titleParts.join(' · '),
      onclick: () => navigateToGamePly(i)
    }, p.san));
  });
  el.gameMoveList.replaceChildren(...rows);
  el.gameMoveList.hidden = false;
  el.navNextMistake.disabled = !data.plies.some((p) => p && p.deltaCp >= 150);
}

function jumpToNextMistake() {
  if (!gameReviewData) return;
  const mistakePlies = [];
  gameReviewData.plies.forEach((p, i) => {
    if (p && p.deltaCp >= 150) mistakePlies.push(i);
  });
  if (mistakePlies.length === 0) return;
  const next = mistakePlies.find((i) => i > gameReviewPly) ?? mistakePlies[0];
  navigateToGamePly(next);
}

function navigateToGamePly(ply) {
  if (!gameReviewData || ply < 0 || ply >= gameReviewData.plies.length || !gameReviewData.plies.at(ply)) return;

  gameReviewPly = ply;
  const fen = gameReviewFens.at(ply);
  const plyData = gameReviewData.plies.at(ply);

  // Load the reviewed game into the board history.
  initialFen = gameReviewPreFens[0];
  playedMoves = gameReviewHistory.map(({ from, to, promotion, san }) => ({ from, to, promotion, san }));
  currentMoveIndex = ply;
  game = new Chess(initialFen);
  playedMoves.slice(0, ply + 1).forEach((move) => game.move(move));
  board.position(fen);
  renderMoves();
  clearExplorerUI();
  clearPositionAnalysis();
  updateEvalBar(toWhiteRelativeEval(plyData.evalCp, fen));
  const lastMove = playedMoves.at(ply);
  highlightLastMove(lastMove.from, lastMove.to, plyData.category.key);

  el.gameMoveList.querySelectorAll('.game-move').forEach((m) => {
    const active = Number(m.dataset.ply) === ply;
    m.classList.toggle('active', active);
    if (active) m.scrollIntoView({ block: 'nearest' });
  });

  drawEvalGraph(gameReviewData.plies, ply);
  renderMoveDetail(ply);
  void updateCoachHint();
  if (currentMoveIndex === playedMoves.length - 1) void checkSparringTurn();
}

function renderGameSummary(data, hist) {
  const keys = ['best', 'good', 'inaccuracy', 'mistake', 'blunder'];
  const blank = () => ({ counts: new Map(keys.map((key) => [key, 0])), totalDelta: 0, count: 0 });
  const sides = { w: blank(), b: blank() };

  data.plies.forEach((p, i) => {
    const side = hist.at(i).color === 'b' ? sides.b : sides.w;
    const key = p.category.key;
    if (side.counts.has(key)) side.counts.set(key, side.counts.get(key) + 1);
    side.totalDelta += p.deltaCp;
    side.count += 1;
  });

  const acpl = (side) => (side.count > 0 ? (side.totalDelta / side.count).toFixed(1) : '0');
  const accuracyText = (value) => (value === null || value === undefined ? '–' : `${value}%`);
  const exitPly = data.opening.bookExitPly;
  let leftBook = '–';
  if (data.opening.eco !== null && exitPly !== undefined) leftBook = exitPly ? moveLabel(exitPly - 1) : 'Still in book';
  const card = (label, value, cls) => h('div', { class: 'summary-card' },
    h('div', { class: 'label' }, label),
    h('div', { class: `value ${cls || ''}`.trim() }, String(value)));

  el.gameSummaryContent.replaceChildren(
    h('div', { class: 'summary-heading' },
      data.opening.eco ? h('span', { class: 'opening-eco' }, data.opening.eco) : null,
      h('strong', {}, data.opening.name),
      h('span', { class: 'summary-meta' }, `· ${data.plyCount} plies`)),
    h('div', { class: 'summary-grid' },
      card('White accuracy', accuracyText(data.accuracy?.white)),
      card('Black accuracy', accuracyText(data.accuracy?.black)),
      card('White ACPL', acpl(sides.w)),
      card('Black ACPL', acpl(sides.b)),
      card('Turning points', data.turningPoints.length, data.turningPoints.length ? 'danger' : ''),
      card('Left book', leftBook)),
    h('table', { class: 'quality-table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Move quality'), h('th', {}, 'White'), h('th', {}, 'Black'))),
      h('tbody', {}, keys.map((key) => h('tr', {},
        h('td', {}, h('span', { class: `eval-badge ${key}` }, classifyLabel(key))),
        h('td', {}, String(sides.w.counts.get(key))),
        h('td', {}, String(sides.b.counts.get(key))))))));
  el.gameSummary.hidden = false;
}

// "12. Nf3" / "12... Nc6" for a reviewed ply.
function moveLabel(index) {
  const fields = (gameReviewPreFens.at(index) || '').split(' ');
  const san = gameReviewData?.plies.at(index)?.san ?? '';
  return `${fields[5] || '?'}${fields[1] === 'b' ? '...' : '.'} ${san}`;
}

// 'book' for moves still in opening theory, 'exit' for the move that left it, otherwise null.
function bookStatus(data, index) {
  const exitPly = data.opening?.bookExitPly;
  if (!data.opening || data.opening.eco === null || exitPly === undefined) return null;
  if (exitPly === null || index + 1 < exitPly) return 'book';
  return index + 1 === exitPly ? 'exit' : null;
}

function playedUci(index) {
  const move = gameReviewHistory.at(index);
  return move ? `${move.from}${move.to}${move.promotion || ''}` : null;
}

// The engine's preferred move in SAN when it differs from the move played and the move lost ground.
function betterMoveSan(plyData, index) {
  const best = plyData.bestMove;
  if (!best || ['best', 'good'].includes(plyData.category.key)) return null;
  if (best.uci === playedUci(index)) return null;
  return sanForUci(gameReviewPreFens.at(index), best.uci);
}

function renderMoveDetail(index) {
  const plyData = gameReviewData?.plies.at(index);
  if (!plyData) {
    el.gameMoveDetail.hidden = true;
    return;
  }
  const preFen = gameReviewPreFens.at(index);
  const parts = [
    h('span', { class: 'detail-label' }, plyData.category.label),
    ` · ${moveLabel(index)}`
  ];
  if (plyData.accuracy !== null && plyData.accuracy !== undefined) parts.push(` · accuracy ${plyData.accuracy}%`);
  const book = bookStatus(gameReviewData, index);
  if (book === 'book') parts.push(' · book move');
  if (book === 'exit') parts.push(' · left opening theory');
  const children = [h('div', {}, ...parts)];
  const better = betterMoveSan(plyData, index);
  if (better) {
    // The engine scores from the mover's side, so show it from White's view like the rest of the review.
    const whiteEval = preFen.split(' ')[1] === 'b' ? -plyData.bestMove.evalCp : plyData.bestMove.evalCp;
    children.push(h('div', {}, `Better was `, h('strong', {}, better), ` (${formatEval(whiteEval)})`));
    const line = pvToSan(preFen, plyData.bestMove.pv.join(' '), 8)
      .map(({ number, san }) => (number ? `${number} ${san}` : san)).join(' ');
    if (line) children.push(h('div', { class: 'detail-line' }, line));
  }
  el.gameMoveDetail.className = `game-move-detail cat-${plyData.category.key}`;
  el.gameMoveDetail.replaceChildren(...children);
  el.gameMoveDetail.hidden = false;
}

// ── Puzzles from your mistakes ──
// Mistakes and blunders from reviewed games become "find the engine's move" puzzles. They are kept in
// this browser's localStorage, newest first; storage can be unavailable, so every access is guarded.
const PUZZLE_STORAGE_KEY = 'pawnforge.mistakePuzzles';
const PUZZLE_LIMIT = 100;
let puzzleSession = null; // { puzzle, attempts, solved }

function loadPuzzles() {
  try {
    const stored = JSON.parse(localStorage.getItem(PUZZLE_STORAGE_KEY) || '[]');
    return Array.isArray(stored) ? stored.filter((p) => typeof p?.fen === 'string' && typeof p?.solution === 'string') : [];
  } catch (_e) {
    return [];
  }
}

function savePuzzles(puzzles) {
  try { localStorage.setItem(PUZZLE_STORAGE_KEY, JSON.stringify(puzzles.slice(0, PUZZLE_LIMIT))); } catch (_e) { /* Storage is optional. */ }
}

function addMistakePuzzles(data, hist, preFens) {
  const puzzles = loadPuzzles();
  const known = new Set(puzzles.map((p) => p.fen));
  const fresh = [];
  data.plies.forEach((p, i) => {
    const preFen = preFens.at(i);
    if (!['mistake', 'blunder'].includes(p.category.key) || !p.bestMove || known.has(preFen)) return;
    const move = hist.at(i);
    if (p.bestMove.uci === `${move.from}${move.to}${move.promotion || ''}`) return;
    known.add(preFen);
    const fields = preFen.split(' ');
    fresh.push({
      fen: preFen,
      solution: p.bestMove.uci,
      solutionSan: sanForUci(preFen, p.bestMove.uci),
      played: `${fields[5]}${fields[1] === 'b' ? '...' : '.'} ${p.san}`,
      category: p.category.key,
      solved: false
    });
  });
  if (fresh.length) savePuzzles([...fresh, ...puzzles]);
  return fresh.length;
}

function setPuzzleStatus(text, tone = '') {
  el.puzzleStatus.textContent = text;
  el.puzzleStatus.className = `puzzle-status ${tone}`.trim();
}

function renderPuzzlePanel(message = null) {
  const puzzles = loadPuzzles();
  const unsolved = puzzles.filter((p) => !p.solved).length;
  el.puzzleCount.textContent = puzzles.length ? `${unsolved} to solve · ${puzzles.length} saved` : '';
  el.puzzleStartBtn.disabled = unsolved === 0;
  el.puzzleStartBtn.textContent = puzzleSession ? 'Restart puzzle' : 'Start puzzles';
  el.puzzleClearBtn.hidden = puzzles.length === 0;
  el.puzzleSolutionBtn.hidden = !puzzleSession || puzzleSession.solved;
  el.puzzleNextBtn.hidden = !puzzleSession;
  if (message) setPuzzleStatus(message);
  else if (!puzzleSession && puzzles.length) setPuzzleStatus(unsolved ? 'Find the move the engine preferred in positions where you went wrong.' : 'All puzzles solved. Review another game to collect more.');
}

function puzzleActive() {
  return Boolean(puzzleSession && !puzzleSession.solved && game.fen() === puzzleSession.puzzle.fen);
}

function startPuzzle(puzzle) {
  if (!puzzle) {
    puzzleSession = null;
    renderPuzzlePanel('All puzzles solved. Review another game to collect more.');
    return;
  }
  if (sparringActive) el.sparringToggle.click();
  puzzleSession = { puzzle, attempts: 0, solved: false };
  game = new Chess(puzzle.fen);
  loadPosition(puzzle.fen);
  setBoardFlipped(puzzle.fen.split(' ')[1] === 'b');
  renderPuzzlePanel();
  setPuzzleStatus(`${puzzle.fen.split(' ')[1] === 'w' ? 'White' : 'Black'} to move. In your game you played ${puzzle.played}; find the better move.`);
}

function nextPuzzle() {
  const puzzles = loadPuzzles();
  const current = puzzleSession?.puzzle.fen;
  const unsolved = puzzles.filter((p) => !p.solved);
  const after = unsolved.findIndex((p) => p.fen === current);
  startPuzzle(unsolved.at(after + 1) ?? unsolved.find((p) => p.fen !== current) ?? null);
}

// Match the solution promotion so underpromotion puzzles can be completed.
function handlePuzzleDrop(source, target) {
  const session = puzzleSession;
  let move;
  try { move = game.move({ from: source, to: target, promotion: session.puzzle.solution[4] || 'q' }); } catch (_e) { return 'snapback'; }
  if (!move) return 'snapback';
  const uci = `${move.from}${move.to}${move.promotion || ''}`;
  if (uci !== session.puzzle.solution) {
    game.undo();
    session.attempts += 1;
    setPuzzleStatus(`${move.san} is not the engine's move. Try again${session.attempts >= 2 ? ', or show the solution' : ''}.`, 'retry');
    return 'snapback';
  }
  session.solved = true;
  savePuzzles(loadPuzzles().map((p) => (p.fen === session.puzzle.fen ? { ...p, solved: true } : p)));
  commitMove(move, { syncBoard: false });
  renderPuzzlePanel();
  setPuzzleStatus(`Correct: ${move.san}${session.attempts ? ` (after ${session.attempts} ${session.attempts === 1 ? 'try' : 'tries'})` : ''}.`, 'success');
  return undefined;
}

function showPuzzleSolution() {
  if (!puzzleActive()) return;
  const { solution, solutionSan } = puzzleSession.puzzle;
  clearMoveArrow();
  renderMoveArrow(solution.slice(0, 2), solution.slice(2, 4), 1);
  setPuzzleStatus(`The engine's move is ${solutionSan}. Play it on the board to finish.`, 'retry');
}

function clearPuzzles() {
  savePuzzles([]);
  puzzleSession = null;
  clearMoveArrow();
  renderPuzzlePanel('Puzzles cleared. Review a game to collect new ones.');
}

function classifyLabel(key) {
  return key[0].toUpperCase() + key.slice(1);
}

// ── Opening detection ──
async function detectOpening() {
  const fen = game.fen();
  try {
    setEngineStatus('Detecting opening…', 'active');
    const params = new URLSearchParams({ moves: game.history().join(' ') });
    if (initialFen !== START_FEN) params.set('fen', initialFen);
    const res = await fetch(`/api/opening?${params}`);
    if (!res.ok) throw new Error(`Opening lookup failed (HTTP ${res.status})`);
    const data = await res.json();
    if (game.fen() !== fen) return;

    const plies = game.history().length;
    const range = data.bookPlyRange;
    const plyLabel = plies === 1 ? 'ply' : 'plies';
    let meta = 'Make a move to identify the opening.';
    if (range) meta = `Book line covers plies ${range[0]}–${range[1]} · ${plies} ${plyLabel} played`;
    else if (plies) meta = 'No book line matches this move order.';
    el.openingResult.replaceChildren(h('div', { class: 'opening-card' },
      h('div', { class: 'opening-name' },
        data.eco ? h('span', { class: 'opening-eco' }, data.eco) : null,
        h('span', {}, data.name)),
      h('div', { class: 'opening-meta' }, data.name === 'Custom starting position'
        ? 'Opening detection needs a game from the standard starting position.'
        : meta)));

    el.openingContinuations.replaceChildren();
    if (data.continuations?.length) {
      el.openingContinuations.append(
        h('h3', {}, 'Book continuations'),
        h('div', { class: 'continuation-list' }, data.continuations.map((c) => h('button', {
          type: 'button',
          class: 'continuation-row',
          title: `Play ${c.move}`,
          onclick: () => {
            if (game.fen() !== fen) return;
            if (sparringActive && (isEngineThinking || game.turn() !== sparringPlayerColor)) return;
            let move = null;
            try { move = game.move(c.move); } catch (_e) {}
            if (!move) return;
            commitMove(move);
            void detectOpening();
          }
        },
        h('span', { class: 'continuation-move' }, c.move),
        h('span', { class: 'continuation-name' }, c.name),
        h('span', { class: 'continuation-freq' }, c.eco)))));
    }
    setEngineStatus('Opening detected', 'idle');
  } catch (error) {
    el.openingResult.replaceChildren(errorBox(error.message));
    setEngineStatus('Opening detection failed', 'error');
  }
}

// ── Filter/sort for explorer ──
function applyExplorerFilters() {
  if (!allMovesResult || allMovesResult.length === 0) return;

  const fen = allMovesResultFen;
  let filtered = [...allMovesResult];
  if (explorerPieceFilter) filtered = filtered.filter((m) => m.pieceKey === explorerPieceFilter);

  const filterVal = el.filterPiece.value;
  if (filterVal === 'captures') {
    filtered = filtered.filter((m) => m.flags.includes('c') || m.flags.includes('e'));
  } else if (filterVal === 'checks') {
    filtered = filtered.filter((m) => /[+#]/.test(m.san));
  }

  const sortVal = el.sortMoves.value;
  if (sortVal === 'delta') {
    filtered.sort((a, b) => (a.deltaCp || 0) - (b.deltaCp || 0));
  } else if (sortVal === 'piece') {
    const order = { k: 0, q: 1, r: 2, b: 3, n: 4, p: 5 };
    filtered.sort((a, b) => (order[a.pieceKey[1]] - order[b.pieceKey[1]]) || (b.evalCp - a.evalCp));
  }
  // 'eval' keeps the server's order (best first).

  renderMovesTable(filtered, fen);
}

// ── Keyboard ──
function navigateWithKeyboard(event) {
  const review = gameReviewData && $('tab-game-review').classList.contains('active');
  const current = review ? gameReviewPly : currentMoveIndex;
  const first = review ? 0 : -1;
  const last = review ? gameReviewData.plies.length - 1 : playedMoves.length - 1;
  const targets = { ArrowLeft: current - 1, ArrowRight: current + 1, Home: first, End: last };
  if (!(event.key in targets)) return;
  event.preventDefault();
  let target = Math.max(first, Math.min(last, targets[event.key]));
  if (!review) {
    jumpToHistoryPly(target);
    return;
  }
  // While a review streams in, step over moves that are not analysed yet, in the key's direction
  // (Home and End look inwards for the first or last analysed move).
  const step = ['ArrowLeft', 'End'].includes(event.key) ? -1 : 1;
  while (target >= first && target <= last && !gameReviewData.plies.at(target)) target += step;
  if (target >= first && target <= last) navigateToGamePly(target);
}

function handleKeyboardShortcut(event) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (['TEXTAREA', 'INPUT', 'SELECT'].includes(event.target.tagName) || event.target.isContentEditable) return;
  const key = event.key.toLowerCase();
  if (key === 'h') {
    event.preventDefault();
    el.coachToggle.checked = !el.coachToggle.checked;
    el.coachToggle.dispatchEvent(new Event('change'));
  } else if (key === 'f') {
    event.preventDefault();
    $('flipBtn').click();
  } else if (key === 'z' && !event.shiftKey) {
    event.preventDefault();
    $('undoBtn').click();
  } else if (key === 'x') {
    event.preventDefault();
    activateTab('analyze');
    void showThreat();
  } else if (event.code === 'Space' && event.target.tagName !== 'BUTTON') {
    if (!currentCoachMove) return;
    event.preventDefault();
    applyCoachMove();
  } else {
    navigateWithKeyboard(event);
  }
}

// ── Position loading & history controls ──
function loadPosition(fen) {
  initialFen = fen;
  playedMoves = [];
  currentMoveIndex = -1;
  clearGameReview();
  board.position(game.fen());
  renderMoves();
  clearPositionAnalysis();
  clearSquareHighlights();
  clearExplorerUI();
  void updateCoachHint();
  void checkSparringTurn();
}

function loadFenFromInput() {
  const fen = el.fenInput.value.trim();
  if (!fen) return;
  try {
    game = createPosition(fen);
  } catch (error) {
    el.fenInput.setAttribute('aria-invalid', 'true');
    el.fenError.textContent = error.message.replace(/^Invalid FEN: /, 'Invalid FEN — ');
    el.fenError.hidden = false;
    return;
  }
  // chess.js fills in omitted FEN fields, so keep its normalised form.
  loadPosition(game.fen());
}

function undoMove() {
  if (currentMoveIndex < 0) return;
  let target = currentMoveIndex - 1;
  // Against the engine, take back its reply too so it is the player's turn.
  if (sparringActive && target >= 0 && turnAfterPly(target) !== sparringPlayerColor) target -= 1;
  playedMoves = playedMoves.slice(0, target + 1);
  jumpToHistoryPly(target);
  renderMoves();
  void checkSparringTurn();
}

function setSoundEnabled(enabled) {
  soundEnabled = enabled;
  el.soundToggleBtn.querySelector('use').setAttribute('href', enabled ? '#i-sound' : '#i-mute');
  el.soundToggleBtn.classList.toggle('muted', !enabled);
  el.soundToggleBtn.setAttribute('aria-pressed', String(!enabled));
  const label = enabled ? 'Mute sounds' : 'Unmute sounds';
  el.soundToggleBtn.title = label;
  el.soundToggleBtn.setAttribute('aria-label', label);
}

// ── Bind all UI events ──
function bindUI() {
  $('flipBtn').addEventListener('click', () => setBoardFlipped(!boardFlipped));

  $('resetBtn').addEventListener('click', () => {
    game.reset();
    loadPosition(START_FEN);
  });

  $('undoBtn').addEventListener('click', undoMove);
  $('loadFenBtn').addEventListener('click', loadFenFromInput);
  el.fenInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') loadFenFromInput();
  });
  el.fenInput.addEventListener('input', () => {
    el.fenInput.removeAttribute('aria-invalid');
    el.fenError.hidden = true;
  });

  el.copyFenBtn.addEventListener('click', () => {
    void copyPositionText(el.copyFenBtn, 'Copy FEN', game.fen());
  });
  el.copyPgnBtn.addEventListener('click', () => {
    void copyPositionText(el.copyPgnBtn, 'Copy PGN', currentPgn());
  });
  el.downloadPgnBtn.addEventListener('click', downloadPgn);
  el.importGamesBtn.addEventListener('click', importGames);
  el.importUsername.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void importGames();
  });
  bindPromotionPicker();

  $('analyzePositionBtn').addEventListener('click', analyzePosition);
  el.threatBtn.addEventListener('click', showThreat);
  $('board').addEventListener('click', onBoardSquareClick);
  $('analyzeAllMovesBtn').addEventListener('click', runAllMoves);
  $('analyzeGameBtn').addEventListener('click', analyzeGame);
  el.puzzleStartBtn.addEventListener('click', () => (puzzleSession ? startPuzzle(puzzleSession.puzzle) : nextPuzzle()));
  el.puzzleNextBtn.addEventListener('click', nextPuzzle);
  el.puzzleSolutionBtn.addEventListener('click', showPuzzleSolution);
  el.puzzleClearBtn.addEventListener('click', clearPuzzles);
  $('openingBtn').addEventListener('click', detectOpening);

  el.moveNavStart.addEventListener('click', () => jumpToHistoryPly(-1));
  el.moveNavPrev.addEventListener('click', () => jumpToHistoryPly(currentMoveIndex - 1));
  el.moveNavNext.addEventListener('click', () => jumpToHistoryPly(currentMoveIndex + 1));
  el.moveNavEnd.addEventListener('click', () => jumpToHistoryPly(playedMoves.length - 1));

  $('navFirst').addEventListener('click', () => navigateToGamePly(0));
  $('navPrev').addEventListener('click', () => navigateToGamePly(Math.max(0, gameReviewPly - 1)));
  $('navNext').addEventListener('click', () => {
    if (gameReviewData) navigateToGamePly(Math.min(gameReviewData.plies.length - 1, gameReviewPly + 1));
  });
  $('navLast').addEventListener('click', () => {
    if (gameReviewData) navigateToGamePly(gameReviewData.plies.length - 1);
  });
  el.navNextMistake.addEventListener('click', jumpToNextMistake);

  el.filterPiece.addEventListener('change', applyExplorerFilters);
  el.sortMoves.addEventListener('change', applyExplorerFilters);

  document.addEventListener('keydown', handleKeyboardShortcut);

  el.evalGraph.addEventListener('click', (e) => {
    if (!gameReviewData) return;
    const rect = el.evalGraph.getBoundingClientRect();
    const left = 30;
    const width = rect.width - left - 8;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left - left) / width));
    navigateToGamePly(Math.round(ratio * (gameReviewData.plies.length - 1)));
  });

  // Keep the board, its overlays, and the graph sized to their containers.
  let lastWidth = 0;
  let resizeFrame = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
      const width = el.boardContainer.clientWidth;
      if (width !== lastWidth) {
        lastWidth = width;
        board.resize();
      }
      syncOverlaySize();
      if (gameReviewData) drawEvalGraph(gameReviewData.plies, gameReviewPly);
    });
  }).observe(document.body);

  el.coachToggle.checked = coachEnabled;
  el.coachToggle.addEventListener('change', (e) => {
    coachEnabled = e.target.checked;
    currentCoachMove = null;
    try { localStorage.setItem('pawnforge_coach', coachEnabled ? 'true' : 'false'); } catch (_e) {}
    void updateCoachHint();
  });
  el.applyCoachMoveBtn.addEventListener('click', applyCoachMove);

  el.soundToggleBtn.addEventListener('click', () => {
    setSoundEnabled(!soundEnabled);
    try { localStorage.setItem('pawnforge_sound', soundEnabled ? 'true' : 'false'); } catch (_e) {}
  });

  el.sparringToggle.addEventListener('change', (e) => {
    invalidateSparring();
    sparringActive = e.target.checked;
    if (sparringActive) {
      sparringPlayerColor = el.sparringColor.value;
      orientForSparring();
      void checkSparringTurn();
    } else {
      setEngineStatus('Ready', 'idle');
    }
    void updateCoachHint();
  });
  el.sparringLevel.addEventListener('change', () => {
    el.sparringLoseByField.hidden = el.sparringLevel.value !== 'lose';
  });
  el.sparringColor.addEventListener('change', (e) => {
    invalidateSparring();
    sparringPlayerColor = e.target.value;
    orientForSparring();
    if (sparringActive) void checkSparringTurn();
    void updateCoachHint();
  });
}

// ── Embed Mode & Query Param Configuration ──
const urlParams = new URLSearchParams(window.location.search);
if (['true', '1'].includes(urlParams.get('embed'))) document.body.classList.add('embed-mode');
if (['true', '1'].includes(urlParams.get('coach'))) {
  coachEnabled = true;
} else {
  try { coachEnabled = localStorage.getItem('pawnforge_coach') === 'true'; } catch (_e) {}
}

function loadLinkedPosition() {
  const fen = new URLSearchParams(window.location.hash.slice(1)).get('fen');
  if (fen === null) return null;
  try {
    game = createPosition(fen);
    initialFen = game.fen();
    // A position from an overlay tab gets its own history, separate from the saved game.
    positionSessionKey = `${SESSION_KEY}:${initialFen}`;
    return null;
  } catch (error) {
    return error.message;
  }
}

// ── Initialize ──
try {
  const savedSound = localStorage.getItem('pawnforge_sound');
  if (savedSound !== null) soundEnabled = savedSound === 'true';
} catch (_e) {}
setSoundEnabled(soundEnabled);

const linkedPositionError = loadLinkedPosition();
restoreSession();
board = window.Chessboard('board', {
  draggable: true,
  position: game.fen(),
  pieceTheme: (piece) => PIECE_THEME.get(piece),
  onDragStart,
  onDrop,
  onSnapEnd
});

initTabs();
if (positionSessionKey) activateTab('explorer');
renderPuzzlePanel();
bindUI();
syncOverlaySize();
renderMoves();
if (linkedPositionError) {
  el.fenInput.setAttribute('aria-invalid', 'true');
  el.fenError.textContent = linkedPositionError;
  el.fenError.hidden = false;
}
const restoredLastMove = playedMoves.at(currentMoveIndex);
if (currentMoveIndex >= 0 && restoredLastMove) highlightLastMove(restoredLastMove.from, restoredLastMove.to, null);
updateEvalBar(0);
void updateCoachHint();
