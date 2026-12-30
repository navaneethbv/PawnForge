/**
 * Pure chess helpers for the overlay: FEN parsing, score formatting, and move verdicts.
 * Loaded before overlay.js as a plain script, because Chrome content scripts cannot be modules.
 */
(() => {
  const modules = (globalThis.__pawnforgeOverlay ??= {});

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
    return move.san || formatUciMove(move.uci, separator);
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

  modules.rules = {
    normaliseFen, opposite, whiteView, formatEvaluation, classifyLoss, clampEval, fileIndexOf, squareName, placementSquares, pieceColor, inferPlayedMove, judgePlayedMove, pieceNameAt, moveLabel, describeGameOver, weakerCandidateIndex, bestMovePerTarget
  };
})();
