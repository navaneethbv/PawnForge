/**
 * PawnForge Coach Overlay.
 *
 * Runs as a content script or directly on a page. It prefers a
 * full FEN exposed by the page, then falls back to reading visible chess pieces from a
 * standard DOM board.
 */
(() => {
  function createRules() {

    function isFenLike(value) {
      if (typeof value !== 'string') return false;
      const fields = value.trim().split(/\s+/);
      if (fields.length !== 6 || !/^[wb]$/.test(fields[1])) return false;
      const rows = fields[0].split('/');
      if (rows.length !== 8) return false;
      return rows.every((row) => {
        let count = 0;
        for (const token of row) {
          if (/\d/.test(token)) count += Number(token);
          else if (/[prnbqkPRNBQK]/.test(token)) count += 1;
          else return false;
        }
        return count === 8;
      });
    }

    function normaliseFen(value) {
      if (!isFenLike(value)) return null;
      const fields = value.trim().split(/\s+/);
      return fields.join(' ');
    }

    function opposite(color) {
      return color === 'w' ? 'b' : 'w';
    }

    // Engine scores are from the side to move; show them from White's view like the sites' eval bars.
    function whiteView(value, sideToMove) {
      const score = Number(value);
      return sideToMove === 'b' ? -score : score;
    }

    function formatEvaluation(value) {
      const score = Number(value);
      if (!Number.isFinite(score)) return 'engine';
      // The server encodes mate in N as ±(100000 - N) from the mover's view.
      if (Math.abs(score) >= 99000) return `${score > 0 ? '' : '-'}#${100000 - Math.abs(score) || ''}`;
      const formatted = (score / 100).toFixed(2);
      return score >= 0 ? `+${formatted}` : formatted;
    }

    // Mirrors classify() and LOSS_CLAMP_CP in chess-analysis.js so overlay verdicts match game review.
    const LOSS_CLAMP_CP = 1000;

    function classifyLoss(deltaCp) {
      if (deltaCp <= 20) return { key: 'best', label: 'Best' };
      if (deltaCp <= 60) return { key: 'good', label: 'Good' };
      if (deltaCp <= 150) return { key: 'inaccuracy', label: 'Inaccuracy' };
      if (deltaCp <= 300) return { key: 'mistake', label: 'Mistake' };
      return { key: 'blunder', label: 'Blunder' };
    }

    function clampEval(cp) {
      return Math.max(-LOSS_CLAMP_CP, Math.min(LOSS_CLAMP_CP, cp));
    }

    // Squares as numbers: files count from 0 (a) to 7 (h).
    function fileIndexOf(square) {
      return square.codePointAt(0) - 97;
    }

    function squareName(fileIndex, rank) {
      return `${String.fromCodePoint(97 + fileIndex)}${rank}`;
    }

    function placementSquares(placement) {
      const squares = new Map();
      placement.split('/').forEach((row, rowIndex) => {
        let file = 0;
        for (const token of row) {
          if (/\d/.test(token)) file += Number(token);
          else squares.set(squareName(file++, 8 - rowIndex), token);
        }
      });
      return squares;
    }

    function pieceColor(piece) {
      if (!piece) return null;
      return piece === piece.toUpperCase() ? 'w' : 'b';
    }

    // Which squares the mover's pieces left and reached between two positions, and how many opposing
    // pieces vanished from squares nobody reached (en passant). Null when an opposing piece appeared.
    function boardChanges(before, after, mover) {
      const vacated = [];
      const arrived = [];
      let capturedElsewhere = 0;
      for (const square of new Set([...before.keys(), ...after.keys()])) {
        const was = before.get(square);
        const now = after.get(square);
        if (was === now) continue;
        const moverArrived = pieceColor(now) === mover;
        if (now && !moverArrived) return null;
        if (moverArrived) arrived.push(square);
        if (pieceColor(was) === mover) vacated.push(square);
        else if (!moverArrived) capturedElsewhere += 1;
      }
      return { vacated, arrived, capturedElsewhere };
    }

    // One piece went from `from` to `to`: a normal move, an en passant capture, or a promotion.
    function singlePieceMove(from, to, moved, landed, capturedElsewhere) {
      const isPawn = moved.toLowerCase() === 'p';
      if (moved === landed) return capturedElsewhere && !isPawn ? null : `${from}${to}`;
      const promotes = isPawn && /[18]$/.test(to) && !capturedElsewhere;
      return promotes ? `${from}${to}${landed.toLowerCase()}` : null;
    }

    // Two pieces moved at once: castling, written as the king's move.
    function castlingMove(vacated, arrived, before, after) {
      const holds = (squares, piece) => (square) => squares.get(square)?.toLowerCase() === piece;
      const kingFrom = vacated.find(holds(before, 'k'));
      const kingTo = arrived.find(holds(after, 'k'));
      return kingFrom && kingTo && vacated.some(holds(before, 'r')) ? `${kingFrom}${kingTo}` : null;
    }

    // Returns the UCI move that turns `beforeFen` into `afterFen`, or null when the two positions
    // are not exactly one move apart (history navigation, a skipped ply, or a misread board).
    function inferPlayedMove(beforeFen, afterFen) {
      const [beforePlacement, mover] = beforeFen.split(' ');
      const [afterPlacement, nextSide] = afterFen.split(' ');
      if (nextSide !== opposite(mover)) return null;
      const before = placementSquares(beforePlacement);
      const after = placementSquares(afterPlacement);
      const changes = boardChanges(before, after, mover);
      if (!changes || changes.capturedElsewhere > 1) return null;
      const { vacated, arrived, capturedElsewhere } = changes;
      if (vacated.length === 1 && arrived.length === 1) {
        return singlePieceMove(vacated[0], arrived[0], before.get(vacated[0]), after.get(arrived[0]), capturedElsewhere);
      }
      if (vacated.length === 2 && arrived.length === 2 && !capturedElsewhere) {
        return castlingMove(vacated, arrived, before, after);
      }
      return null;
    }

    // Scores the move that led to `snapshot` against the best move found in the previous position.
    // Without `data` (the new position's analysis) only a move the previous search listed can be judged.
    function judgePlayedMove(previous, snapshot, data = null) {
      if (!previous || !snapshot?.fen) return null;
      const uci = inferPlayedMove(previous.fen, snapshot.fen);
      const best = previous.topMoves[0];
      if (!uci || !Number.isFinite(Number(best?.evalCp))) return null;
      const listed = previous.topMoves.find((move) => move.uci === uci);
      let playedCp = Number(listed?.evalCp);
      if (!listed) {
        if (!data) return null;
        // Evals are from the side to move, so the reply's best score negated is the mover's score.
        const reply = Number(data.topMoves?.[0]?.evalCp ?? data.bestEvalCp);
        if (!Number.isFinite(reply)) return null;
        playedCp = -reply;
      }
      const bestCp = Number(best.evalCp);
      const deltaCp = Math.max(0, clampEval(bestCp) - clampEval(playedCp));
      const category = uci === best.uci ? classifyLoss(0) : classifyLoss(deltaCp);
      return { uci, played: listed ?? { uci }, mover: previous.fen.split(' ')[1], category, best, bestCp, playedCp };
    }

    function pieceNameAt(fen, square) {
      const rows = String(fen || '').split(' ')[0].split('/');
      const rank = Number(square?.[1]);
      const file = square ? fileIndexOf(square) : -1;
      const row = rows[8 - rank];
      if (!row || !Number.isInteger(file) || file < 0 || file > 7) return 'piece';
      let fileIndex = 0;
      for (const token of row) {
        if (/\d/.test(token)) {
          fileIndex += Number(token);
        } else {
          if (fileIndex === file) {
            const names = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
            return names[token.toLowerCase()] || 'piece';
          }
          fileIndex += 1;
        }
      }
      return 'piece';
    }

    function formatUciMove(uci, separator = ' ➜ ') {
      const from = uci.slice(0, 2).toUpperCase();
      const to = uci.slice(2, 4).toUpperCase();
      const promotion = uci.length > 4 ? `=${uci[4].toUpperCase()}` : '';
      return `${from}${separator}${to}${promotion}`;
    }

    // Standard notation when the server sent it, otherwise the from and to squares.
    function moveLabel(move, separator) {
      return formatUciMove(move.uci, separator);
    }

    // What an analysis without any legal move means. The engine scores being mated as mate in 0.
    function describeGameOver(evalCp) {
      return Number(evalCp) <= -99000 ? 'Checkmate. The game is over.' : 'Stalemate. The game is a draw.';
    }

    // "Weaker moves" suggests a line that gives up this much (centipawns) against the best move:
    // an inaccuracy, never a mistake or blunder.
    const WEAKER_MIN_LOSS_CP = 40;
    const WEAKER_MAX_LOSS_CP = 150;

    // The line "Suggest weaker moves" recommends: the biggest loss within the inaccuracy band,
    // else the closest weaker line under the cap, else the best line when every alternative is worse.
    function weakerCandidateIndex(candidates) {
      const bestCp = clampEval(Number(candidates[0]?.evalCp));
      if (!Number.isFinite(bestCp)) return 0;
      let chosen = 0;
      let chosenLoss = -1;
      candidates.forEach((candidate, index) => {
        const loss = bestCp - clampEval(Number(candidate?.evalCp));
        if (index === 0 || !Number.isFinite(loss) || loss > WEAKER_MAX_LOSS_CP) return;
        const inBand = loss >= WEAKER_MIN_LOSS_CP;
        const chosenInBand = chosenLoss >= WEAKER_MIN_LOSS_CP;
        if ((inBand && (!chosenInBand || loss > chosenLoss)) || (!inBand && !chosenInBand && loss > chosenLoss)) {
          chosen = index;
          chosenLoss = loss;
        }
      });
      return chosen;
    }

    // One entry per destination square; promotions reach a square several ways, so keep the best.
    function bestMovePerTarget(moves) {
      const byTarget = new Map();
      for (const move of moves) {
        const cp = Number(move.evalCp);
        if (typeof move.uci !== 'string' || !Number.isFinite(cp)) continue;
        const target = move.uci.slice(2, 4);
        if (!byTarget.has(target) || cp > byTarget.get(target).cp) byTarget.set(target, { uci: move.uci, target, cp });
      }
      return [...byTarget.values()];
    }

    return {
      normaliseFen, opposite, whiteView, formatEvaluation, classifyLoss, clampEval, fileIndexOf, squareName, placementSquares, pieceColor, inferPlayedMove, judgePlayedMove, pieceNameAt, moveLabel, describeGameOver, weakerCandidateIndex, bestMovePerTarget
    };
  }

  function createBoard(rules) {
    const { opposite, fileIndexOf, squareName } = rules;

    // A site can add a bigger board after the first one was found, so the page is searched again
    // this often even while the known board is still usable.
    const BOARD_RESCAN_MS = 1000;
    let cachedBoardElement = null;
    let lastBoardScanAt = 0;
    // The last square each piece was read on, for pieces the user is now dragging.
    const restingSquares = new WeakMap();

    // Board piece elements; lichess's drag "ghost" copy of a piece is not on the board.
    const PIECE_SELECTOR = '.piece:not(.ghost), piece:not(.ghost), [data-piece]:not(.ghost), [data-color][data-type]:not(.ghost), .ct-board-squares > .ct-pieceClass';

    function classText(element) {
      if (!element) return '';
      const value = element.getAttribute?.('class');
      return typeof value === 'string' ? value.toLowerCase() : '';
    }

    function median(values) {
      const sorted = values.toSorted((a, b) => a - b);
      const middle = Math.floor(sorted.length / 2);
      return sorted.length % 2 ? sorted.at(middle) : (sorted.at(middle - 1) + sorted.at(middle)) / 2;
    }

    // The board element's box minus its border and padding: some themes draw the squares inset.
    function contentRect(element) {
      const rect = element.getBoundingClientRect();
      const computed = window.getComputedStyle?.(element);
      if (!computed || !element.offsetWidth || !element.offsetHeight) return rect;
      const scaleX = rect.width / element.offsetWidth;
      const scaleY = rect.height / element.offsetHeight;
      const px = (name) => Number.parseFloat(computed.getPropertyValue(name)) || 0;
      const left = rect.left + (px('border-left-width') + px('padding-left')) * scaleX;
      const right = rect.right - (px('border-right-width') + px('padding-right')) * scaleX;
      const top = rect.top + (px('border-top-width') + px('padding-top')) * scaleY;
      const bottom = rect.bottom - (px('border-bottom-width') + px('padding-bottom')) * scaleY;
      if (right - left < 8 || bottom - top < 8) return rect;
      return { left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top };
    }

    // Where pieces name their own square (chess.com: square-<file><rank>), their rendered positions
    // give the real grid and which way it faces, whatever box the site wraps around the squares
    // (a board element larger than its squares put every highlight off its square).
    function gridFromPieces(board, outer) {
      const items = [];
      for (const element of board.querySelectorAll('[class*="square-"], [data-square]')) {
        if (element.closest?.('#pawnforge-hud')) continue;
        const square = explicitSquare(element);
        if (!square) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width < 4 || rect.height < 4 || rect.width > outer.width / 4 || rect.height > outer.height / 4) continue;
        items.push({ square, rect });
      }
      if (items.length < 2) return null;
      const width = median(items.map((item) => item.rect.width));
      const height = median(items.map((item) => item.rect.height));
      const fits = ['white', 'black'].map((orientation) => {
        const origins = items.map(({ square, rect }) => {
          const fileIndex = fileIndexOf(square);
          const rank = Number(square[1]);
          const xIndex = orientation === 'black' ? 7 - fileIndex : fileIndex;
          const yIndex = orientation === 'black' ? rank - 1 : 8 - rank;
          return { x: rect.left - xIndex * width, y: rect.top - yIndex * height };
        });
        const left = median(origins.map((origin) => origin.x));
        const top = median(origins.map((origin) => origin.y));
        const inliers = origins.filter((origin) => Math.abs(origin.x - left) < width * 0.25 && Math.abs(origin.y - top) < height * 0.25).length;
        return { orientation, left, top, inliers };
      });
      const [best, other] = fits.toSorted((a, b) => b.inliers - a.inliers);
      if (best.inliers < 2 || best.inliers === other.inliers || best.inliers < items.length / 2) return null;
      const rect = { left: best.left, top: best.top, width: width * 8, height: height * 8, x: best.left, y: best.top, right: best.left + width * 8, bottom: best.top + height * 8 };
      // The grid must lie on the board element; anything else means the pieces are not its squares.
      const tolerance = Math.max(width, height) * 0.5;
      if (rect.left < outer.left - tolerance || rect.top < outer.top - tolerance || rect.right > outer.right + tolerance || rect.bottom > outer.bottom + tolerance) return null;
      return { rect, orientation: best.orientation };
    }

    // The squares' rectangle on screen and the side the board is seen from.
    function boardGeometry(element) {
      const outer = element.getBoundingClientRect();
      const grid = gridFromPieces(element, outer);
      if (grid) return grid;
      return { rect: contentRect(element), orientation: boardOrientation(element) };
    }

    function boardModelFor(element) {
      return { element, ...boardGeometry(element) };
    }

    function boardOrientation(board) {
      const flipped = board?.closest('.ct-board-squares')?.closest('chess-board')?.getAttribute('flipped');
      if (flipped && flipped !== 'false') return 'black';
      const elements = [board, board?.parentElement, board?.parentElement?.parentElement];
      const attributes = elements.flatMap((element) => [
        element?.getAttribute?.('data-orientation') || '',
        element?.getAttribute?.('data-side') || '',
        element?.getAttribute?.('data-flipped') || '',
        classText(element)
      ]).join(' ');
      const explicitlyFlipped = elements.some((element) => element?.getAttribute?.('data-flipped') === 'true'
        || element?.getAttribute?.('data-orientation') === 'black');
      return explicitlyFlipped || /orientation[-_ ]?black|flipped|\bblack[-_ ]?bottom\b/.test(attributes) ? 'black' : 'white';
    }

    function isSquareBoard(rect) {
      return rect && rect.width >= 160 && rect.height >= 160 && rect.width / rect.height > 0.72 && rect.width / rect.height < 1.38;
    }

    function cachedBoardModel() {
      if (Date.now() - lastBoardScanAt >= BOARD_RESCAN_MS) return null;
      if (cachedBoardElement?.isConnected && !cachedBoardElement.closest?.('#pawnforge-hud')) {
        const rect = cachedBoardElement.getBoundingClientRect();
        if (isSquareBoard(rect)) {
          const pieceCount = cachedBoardElement.querySelectorAll(PIECE_SELECTOR).length;
          if (pieceCount > 0 || cachedBoardElement.matches('wc-chess-board, chess-board, cg-board, .cg-board, .ct-board-squares')) {
            return { ...boardModelFor(cachedBoardElement), area: rect.width * rect.height, pieceCount };
          }
        }
        cachedBoardElement = null;
      }
      return null;
    }

    function findBoardModel() {
      const cached = cachedBoardModel();
      if (cached) return cached;
      lastBoardScanAt = Date.now();
      const selectors = [
        'wc-chess-board',
        'chess-board',
        'cg-board',
        '.cg-board',
        '.ct-board-squares',
        '[data-board]',
        '[role="grid"]',
        '[class*="chessboard" i]',
        '[class*="chess-board" i]',
        '[class*="board" i]'
      ];
      const candidates = [];
      const seen = new Set();
      for (const selector of selectors) {
        for (const element of document.querySelectorAll(selector)) {
          if (seen.has(element) || element.id === 'pawnforge-hud' || element.closest?.('#pawnforge-hud')) continue;
          seen.add(element);
          const rect = element.getBoundingClientRect();
          if (isSquareBoard(rect)) candidates.push({ element, rect, area: rect.width * rect.height });
        }
      }
      const scored = candidates.map((candidate) => ({
        ...candidate,
        pieceCount: candidate.element.querySelectorAll(PIECE_SELECTOR).length
      }));
      // A wrapper around a board holds the same pieces; keep the innermost element so the board's own
      // orientation markers (lichess: cg-wrap.orientation-black around cg-board) apply.
      const innermost = scored.filter((outer) => !scored.some((inner) => (
        inner !== outer && outer.element.contains(inner.element) && inner.pieceCount > 0
      )));
      // Prefer the main board's size over piece count: an endgame must not lose to a mini game.
      const withPieces = innermost.filter((candidate) => candidate.pieceCount > 0);
      const selected = (withPieces.length ? withPieces : innermost)
        .toSorted((a, b) => b.area - a.area || b.pieceCount - a.pieceCount)[0];
      cachedBoardElement = selected?.element ?? null;
      return selected ? { ...selected, ...boardGeometry(selected.element) } : null;
    }

    function pieceToken(element) {
      const text = [
        element.getAttribute?.('data-piece'),
        element.getAttribute?.('data-color'),
        element.getAttribute?.('data-type'),
        classText(element)
      ].filter(Boolean).join(' ').toLowerCase()
        .replace(/\bct-piece-(white|black)(?=pawn|knight|bishop|rook|queen|king)/, '$1 ');
      const compact = /(?:^|\s)([wb])([pnbrqk])(?:\s|$)/.exec(text);
      if (compact) return compact[1] === 'w' ? compact[2].toUpperCase() : compact[2];
      const type = /\b(pawn|knight|bishop|rook|queen|king)\b/.exec(text);
      if (!type) return null;
      const pieceByName = { pawn: 'P', knight: 'N', bishop: 'B', rook: 'R', queen: 'Q', king: 'K' };
      const symbol = pieceByName[type[1]];
      if (/\bblack\b|\bdark\b/.test(text)) return symbol.toLowerCase();
      return /\bwhite\b|\blight\b/.test(text) ? symbol : null;
    }

    function squareFromPoint(rect, x, y, orientation) {
      const xIndex = Math.max(0, Math.min(7, Math.floor(((x - rect.left) / rect.width) * 8)));
      const yIndex = Math.max(0, Math.min(7, Math.floor(((y - rect.top) / rect.height) * 8)));
      const fileIndex = orientation === 'black' ? 7 - xIndex : xIndex;
      const rank = orientation === 'black' ? yIndex + 1 : 8 - yIndex;
      return squareName(fileIndex, rank);
    }

    function explicitSquare(element) {
      const dataSquare = element.getAttribute?.('data-square') || element.getAttribute?.('data-position');
      if (/^[a-h][1-8]$/.test(dataSquare || '')) return dataSquare.toLowerCase();
      const match = /(?:^|\s)square-([1-8])([1-8])(?:\s|$)/.exec(classText(element));
      if (!match) return null;
      return squareName(Number(match[1]) - 1, match[2]);
    }

    // A bare "white" in an aria-label may name the player, so there it must come with "turn" or "move".
    function sideFromAttribute(attribute, value) {
      if (value === 'w' || value === 'b') return value;
      if (attribute !== 'aria-label' && value === 'white') return 'w';
      if (attribute !== 'aria-label' && value === 'black') return 'b';
      if (!/turn|move|side/.test(value)) return null;
      if (/\bwhite\b/.test(value)) return 'w';
      return /\bblack\b/.test(value) ? 'b' : null;
    }

    function sideFromClasses(classes) {
      if (/turn[-_ ]?white|white[-_ ]?to[-_ ]?move|white[-_ ]?turn/.test(classes)) return 'w';
      return /turn[-_ ]?black|black[-_ ]?to[-_ ]?move|black[-_ ]?turn/.test(classes) ? 'b' : null;
    }

    function sideFromElement(element) {
      for (const attribute of ['data-turn', 'data-side-to-move', 'aria-label']) {
        const side = sideFromAttribute(attribute, (element.getAttribute(attribute) || '').toLowerCase());
        if (side) return side;
      }
      return sideFromClasses(classText(element));
    }

    function sideFromDom(board) {
      const elements = [board?.element, board?.element?.parentElement, board?.element?.parentElement?.parentElement];
      for (const element of elements) {
        const side = element ? sideFromElement(element) : null;
        if (side) return side;
      }
      return null;
    }

    // The one or two plies of a numbered move-list row such as "7. h4 h6", or null for other text.
    function moveRowPlies(value) {
      const text = String(value || '').replace(/\s+/g, ' ').trim();
      const number = /^\d+\./.exec(text);
      if (!number) return null;
      const plies = text.slice(number[0].length).split(' ').filter(Boolean);
      return plies.length === 1 || plies.length === 2 ? plies : null;
    }

    // The highlighted ply in a site's move list is the move that produced the shown position.
    function sideFromSelectedPly() {
      // chess.com: <div class="node white-move selected"> (the highlight may sit on a child span).
      for (const element of document.querySelectorAll('.node.selected, .node .selected, [data-node].selected')) {
        const node = element.closest('.node, [data-node]');
        const classes = classText(node);
        if (/\bwhite-move\b|\bwhite\b/.test(classes)) return 'b';
        if (/\bblack-move\b|\bblack\b/.test(classes)) return 'w';
      }
      // lichess: <l4x><i5z>7</i5z><kwdb class="a1t">h4</kwdb>..., analysis: <index>7.</index><move class="active">.
      const active = document.querySelector('l4x kwdb.a1t, .tview2 move.active');
      const previous = active?.previousElementSibling;
      if (previous) {
        const tag = previous.tagName.toLowerCase();
        if (tag === 'i5z') return 'b';
        if (tag === 'kwdb' || tag === 'move') return 'w';
        if (tag === 'index') return /\.\.\.\s*$/.test(previous.textContent) ? 'w' : 'b';
      }
      return null;
    }

    // Sites highlight the last move's squares; the piece now on them belongs to the side that just moved.
    function sideFromLastMoveHighlight(board, squares) {
      const colors = new Set();
      for (const element of board.element.querySelectorAll('.last-move, .highlight, [class*="last-move" i]')) {
        let square = explicitSquare(element);
        if (!square) {
          const rect = element.getBoundingClientRect();
          if (rect.width < 4 || rect.height < 4) continue;
          square = squareFromPoint(board.rect, rect.left + rect.width / 2, rect.top + rect.height / 2, board.orientation);
        }
        const piece = squares.get(square);
        if (piece) colors.add(piece === piece.toUpperCase() ? 'w' : 'b');
      }
      // A user-selected square can carry the same class; conflicting colours mean no answer.
      return colors.size === 1 ? opposite([...colors][0]) : null;
    }

    function sideFromMoveListText() {
      const containers = [...document.querySelectorAll('l4x, .moves, .move-list, .tview2, [class*="move-list" i], [class*="moves" i]')];
      const scope = containers.length ? containers.flatMap((container) => [...container.querySelectorAll('*')]) : [...document.querySelectorAll('body *')];
      const rows = [];
      for (const element of scope) {
        const row = moveRowPlies(element.textContent);
        if (row) rows.push(row);
      }
      const lastRow = rows.at(-1);
      if (!lastRow) return null;
      return lastRow.length === 2 ? 'w' : 'b';
    }

    // A dragged piece still stands on the square it was lifted from: the move is not played yet.
    // Chessground marks that square with a "ghost" copy of the piece.
    function draggedPieceSquare(element, board) {
      const ghost = board.element.parentElement?.querySelector('.ghost');
      if (ghost && window.getComputedStyle(ghost).visibility !== 'hidden') {
        const rect = ghost.getBoundingClientRect();
        if (rect.width > 2 && rect.height > 2) {
          return squareFromPoint(board.rect, rect.left + rect.width / 2, rect.top + rect.height / 2, board.orientation);
        }
      }
      return restingSquares.get(element) ?? null;
    }

    function isVisiblePiece(element) {
      const { display, visibility, opacity } = window.getComputedStyle(element);
      return display !== 'none' && visibility !== 'hidden' && Number(opacity || 1) > 0.05;
    }

    function overlaps(rect, area) {
      return rect.width > 2 && rect.height > 2 && rect.right > area.left && rect.left < area.right && rect.bottom > area.top && rect.top < area.bottom;
    }

    // One piece element as { piece, square } when it names its square, or { piece, rect, element } when
    // only its position on screen tells. Null when it is not a visible piece on the board.
    function readPiece(element, board) {
      const piece = pieceToken(element);
      if (!piece || !isVisiblePiece(element)) return null;
      const square = explicitSquare(element)
        ?? (element.classList.contains('dragging') ? draggedPieceSquare(element, board) : null);
      if (square) return { piece, square };
      const rect = element.getBoundingClientRect();
      return overlaps(rect, board.rect) ? { piece, rect, element } : null;
    }

    // Every piece on the board by square, or null when there are too few to be a position.
    function readPieces(board) {
      // One query per kind of markup, in order: when two pieces share a square, the later kind wins.
      const elements = new Set(PIECE_SELECTOR.split(', ').flatMap((selector) => [...board.element.querySelectorAll(selector)]));
      const pieces = [...elements].map((element) => readPiece(element, board)).filter(Boolean);
      if (pieces.length < 2) return null;
      const explicitPieces = pieces.filter((item) => item.square);
      const squares = new Map();
      for (const { piece, square: named, rect, element } of explicitPieces.length >= 2 ? explicitPieces : pieces) {
        const square = named ?? squareFromPoint(board.rect, rect.left + rect.width / 2, rect.top + rect.height / 2, board.orientation);
        squares.set(square, piece);
        if (element) restingSquares.set(element, square);
      }
      return squares;
    }

    // The FEN piece placement field for pieces by square.
    function placementOf(squares) {
      const files = [0, 1, 2, 3, 4, 5, 6, 7];
      return [8, 7, 6, 5, 4, 3, 2, 1].map((rank) => files
        .map((file) => squares.get(squareName(file, rank)) ?? '1').join('')
        .replace(/1+/g, (empty) => String(empty.length))).join('/');
    }

    // Animations and duplicate elements can briefly show a set of pieces no game can have.
    function isPlausiblePosition(squares) {
      const pieces = [...squares.values()];
      const count = (wanted) => pieces.filter((piece) => piece === wanted).length;
      return pieces.length <= 32 && count('K') === 1 && count('k') === 1 && count('P') <= 8 && count('p') <= 8;
    }

    // `manualSideFor(placement)` returns the side the user chose for this position, if any.
    function readDomPosition(manualSideFor) {
      const board = findBoardModel();
      const squares = board && readPieces(board);
      if (!squares) return null;
      if (!isPlausiblePosition(squares)) return { board, unstable: true };
      const placement = placementOf(squares);
      const detectors = [
        [() => manualSideFor(placement), 'chosen manually'],
        [() => sideFromDom(board), 'board attributes'],
        [() => sideFromChessTempo(board), 'turn marker'],
        [sideFromSelectedPly, 'move list'],
        [() => sideFromLastMoveHighlight(board, squares), 'last-move highlight'],
        [sideFromRunningClock, 'running clock'],
        [sideFromMoveListText, 'move list']
      ];
      for (const [detect, sideSource] of detectors) {
        const side = detect();
        if (side) return { fen: `${placement} ${side} - - 0 1`, board, source: 'approximate visible board', approximate: true, sideSource };
      }
      return { board, sideUnknown: true };
    }

    function sideFromChessTempo(board) {
      const holder = board.element.closest('.ct-board-inner-holder');
      const marker = holder?.querySelector(':scope > .ct-board-to-move-marker');
      if (marker?.classList.contains('ct-board-to-move-marker-white')) return 'w';
      if (marker?.classList.contains('ct-board-to-move-marker-black')) return 'b';
      return null;
    }

    // lichess (live games): the running clock belongs to the side to move.
    function sideFromRunningClock() {
      const classes = classText(document.querySelector('.rclock.running'));
      if (/\brclock-white\b/.test(classes)) return 'w';
      if (/\brclock-black\b/.test(classes)) return 'b';
      return null;
    }

    function squareRect(board, square) {
      if (!board || !/^[a-h][1-8]$/.test(square)) return null;
      const fileIndex = fileIndexOf(square);
      const rank = Number(square[1]);
      const xIndex = board.orientation === 'black' ? 7 - fileIndex : fileIndex;
      const yIndex = board.orientation === 'black' ? rank - 1 : 8 - rank;
      return {
        left: board.rect.left + (xIndex * board.rect.width) / 8,
        top: board.rect.top + (yIndex * board.rect.height) / 8,
        width: board.rect.width / 8,
        height: board.rect.height / 8
      };
    }

    return {
      findBoardModel, boardModelFor, boardGeometry, squareFromPoint, readDomPosition, squareRect
    };
  }

  function createView() {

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
      .pawnforge-toggle input:checked + .pawnforge-slider { background: #16a34a; }
      .pawnforge-toggle input:checked + .pawnforge-slider::before { transform: translateX(13px); }
      #pawnforge-hud-body { color: #94a3b8; overflow-y: auto; }
      #pawnforge-hud-msg { min-height: 34px; }
      #pawnforge-hud-body > label { display: block; margin-top: 4px; }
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
        border: 3px solid #ef4444;
        border-radius: 8px;
        background: rgba(239, 68, 68, 0.2);
        box-shadow: 0 0 18px rgba(239, 68, 68, 0.95), inset 0 0 10px rgba(239, 68, 68, 0.38);
        animation: pawnforge-pulse 1.35s infinite alternate ease-in-out;
      }
      .pawnforge-pointer-target {
        border: 3px solid #ef4444;
        border-radius: 8px;
        background: rgba(239, 68, 68, 0.38);
        box-shadow: 0 0 18px rgba(239, 68, 68, 0.9), inset 0 0 12px rgba(239, 68, 68, 0.34);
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
      .pawnforge-toggle input:focus-visible + .pawnforge-slider { outline: 2px solid #86efac; outline-offset: 2px; }
      @media (prefers-reduced-motion: reduce) {
        .pawnforge-pointer-origin { animation: none; }
        #pawnforge-hud, #pawnforge-hud * { transition: none !important; }
      }
      @media (max-width: 540px) {
        #pawnforge-hud { right: 12px; bottom: 12px; }
      }
    `;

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
        <label><input id="pawnforge-approximate" type="checkbox" /> Analyze approximate DOM position (special move rights unknown)</label>
        <label title="Suggest a move that gives up some advantage (an inaccuracy), never a mistake or blunder"><input id="pawnforge-weaker" type="checkbox" /> Suggest weaker moves</label>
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
        <div class="pawnforge-hint" id="pawnforge-piece-status" role="status" aria-live="polite"></div>
        <div class="pawnforge-control-row">
          <label for="pawnforge-fen">FEN</label>
          <input id="pawnforge-fen" type="text" autocomplete="off" spellcheck="false" placeholder="Optional position FEN" aria-label="Optional position FEN" />
          <button id="pawnforge-use-fen" type="button">Use FEN</button>
        </div>
        <div class="pawnforge-control-row pawnforge-position-actions">
          <button id="pawnforge-live-board" type="button" hidden>Follow board</button>
          <button id="pawnforge-copy-fen" type="button" disabled>Copy FEN</button>
          <button id="pawnforge-open-position" type="button" disabled>Open in PawnForge</button>
          <span class="pawnforge-hint" id="pawnforge-copy-status" role="status"></span>
        </div>
        <div class="pawnforge-control-row">
          <label for="pawnforge-endpoint">API</label>
          <input id="pawnforge-endpoint" type="url" autocomplete="off" spellcheck="false" aria-label="PawnForge API endpoint" />
          <button id="pawnforge-save-endpoint" type="button">Save</button>
        </div>
        <div class="pawnforge-hint" id="pawnforge-hint">The overlay reads a page FEN when available, then visible board pieces.</div>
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

    const MULTI_ARROW_STYLES = [
      { stroke: 'rgba(239, 68, 68, 0.85)', fill: 'rgba(239, 68, 68, 0.92)', scale: 1 },
      { stroke: 'rgba(56, 189, 248, 0.62)', fill: 'rgba(56, 189, 248, 0.72)', scale: 0.82 },
      { stroke: 'rgba(245, 158, 11, 0.52)', fill: 'rgba(245, 158, 11, 0.62)', scale: 0.72 }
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

    return {
      STYLES, renderPanel, SVG_NS, MULTI_ARROW_STYLES, buildArrowShapes, placeOnSquare, pieceMarker
    };
  }

  function engineClientModule() {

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

    return { createEngineClient };
  }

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

  const rules = createRules();
  const {
    normaliseFen, whiteView, formatEvaluation, classifyLoss, clampEval, placementSquares, pieceColor,
    judgePlayedMove, pieceNameAt, moveLabel, describeGameOver, weakerCandidateIndex, bestMovePerTarget
  } = rules;
  const { findBoardModel, boardModelFor, boardGeometry, squareFromPoint, readDomPosition, squareRect } = createBoard(rules);
  const { STYLES, renderPanel, SVG_NS, MULTI_ARROW_STYLES, buildArrowShapes, placeOnSquare, pieceMarker } = createView();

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
  const engine = engineClientModule().createEngineClient({ runtime: extensionRuntime, getEndpoint: () => endpoint });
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

  const style = document.createElement('style');
  style.id = 'pawnforge-style';
  style.textContent = STYLES;
  (document.head || document.documentElement).appendChild(style);

  const hud = document.createElement('aside');
  hud.id = 'pawnforge-hud';
  hud.setAttribute('role', 'region');
  hud.setAttribute('aria-label', 'PawnForge Coach overlay');
  renderPanel(hud);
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
  function readIsolatedWorldFen() {
    const callFen = (owner) => {
      try { return owner?.fen?.(); } catch { return null; }
    };
    const candidates = [
      callFen(root.game),
      callFen(root.chess),
      root.__PAWNFORGE_FEN__,
      document.querySelector('input#fenInput, input[name="fen"], input.fen')?.value,
      // lichess analysis board: <div class="pair"><label>FEN</label><input class="copyable" value="...">
      ...[...document.querySelectorAll('.pair input.copyable')].map((input) => input.value)
    ];
    return candidates.map(normaliseFen).find(Boolean) || null;
  }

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
    return { responded, fen: responded ? normaliseFen(raw) : readIsolatedWorldFen() };
  }

  function readPageFen() {
    const bridged = readBridgedFen();
    // If the MAIN-world bridge responded with no FEN, skip the executeScript IPC round-trip.
    if (bridged.fen || bridged.responded || !isExtension || !extensionRuntime?.sendMessage) {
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
    const moveLine = (typeof candidate.pv === 'string' ? candidate.pv.split(/\s+/).slice(0, 5).join(' ') : '');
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

  function applyMinimized() {
    const collapsed = minimized;
    if (minimizeEl.getAttribute('aria-expanded') === String(!collapsed)) return;
    hud.classList.toggle('pawnforge-minimized', collapsed);
    minimizeEl.textContent = collapsed ? '+' : '–';
    minimizeEl.title = collapsed ? 'Expand' : 'Minimize';
    minimizeEl.setAttribute('aria-label', collapsed ? 'Expand PawnForge Coach' : 'Minimize PawnForge Coach');
    minimizeEl.setAttribute('aria-expanded', String(!collapsed));
    if (hud.style.left) keepHudInViewport();
  }

  function toggleMinimized() {
    minimized = !minimized;
    applyMinimized();
    saveSettings('minimized');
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
    if (snapshot?.unstable) {
      setMessage('Waiting for the board to settle...');
      setHint('The site is animating or exposing duplicate pieces.');
    } else if (snapshot?.sideUnknown) {
      setMessage('Board found. Choose White or Black, then Analyze.');
      setHint('The site exposes pieces but not the side to move.');
    } else {
      setMessage('No chess position found on this page.');
      setHint('Open a chessboard, or paste a full FEN.');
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
    setMessage('Board found. Press Analyze to use the visible pieces, or paste a full FEN.');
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
    if (status === undefined) return { message: 'Engine unavailable. Start PawnForge and check the API address.', canRetry: true };
    if (status === 429) return { message: 'The engine is busy.', canRetry: true };
    if (status === 503) return { message: 'Stockfish is not ready on the PawnForge server.', canRetry: true };
    if (status >= 500) return { message: 'The engine could not finish this search.', canRetry: true };
    if (status === 400) return { message: 'PawnForge cannot analyze this position.', advice: 'Check the side to move, or paste a full FEN.', canRetry: false };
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
