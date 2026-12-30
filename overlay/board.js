/**
 * Finds the chess board on the page, reads its pieces and side to move, and maps squares to pixels.
 */
(() => {
  const modules = (globalThis.__pawnforgeOverlay ??= {});
  const { opposite } = modules.rules;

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
        const fileIndex = square.charCodeAt(0) - 97;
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
    const compact = text.match(/(?:^|\s)([wb])([pnbrqk])(?:\s|$)/);
    if (compact) return compact[1] === 'w' ? compact[2].toUpperCase() : compact[2];
    const type = text.match(/\b(pawn|knight|bishop|rook|queen|king)\b/);
    if (!type) return null;
    const pieceByName = { pawn: 'P', knight: 'N', bishop: 'B', rook: 'R', queen: 'Q', king: 'K' };
    const symbol = pieceByName[type[1]];
    const isBlack = /\bblack\b|\bdark\b/.test(text);
    const isWhite = /\bwhite\b|\blight\b/.test(text);
    return isBlack ? symbol.toLowerCase() : isWhite ? symbol : null;
  }

  function squareFromPoint(rect, x, y, orientation) {
    const xIndex = Math.max(0, Math.min(7, Math.floor(((x - rect.left) / rect.width) * 8)));
    const yIndex = Math.max(0, Math.min(7, Math.floor(((y - rect.top) / rect.height) * 8)));
    const fileIndex = orientation === 'black' ? 7 - xIndex : xIndex;
    const rank = orientation === 'black' ? yIndex + 1 : 8 - yIndex;
    return `${String.fromCharCode(97 + fileIndex)}${rank}`;
  }

  function explicitSquare(element) {
    const dataSquare = element.getAttribute?.('data-square') || element.getAttribute?.('data-position');
    if (/^[a-h][1-8]$/.test(dataSquare || '')) return dataSquare.toLowerCase();
    const match = classText(element).match(/(?:^|\s)square-([1-8])([1-8])(?:\s|$)/);
    if (!match) return null;
    return `${String.fromCharCode(96 + Number(match[1]))}${match[2]}`;
  }

  function sideFromDom(board) {
    const elements = [board?.element, board?.element?.parentElement, board?.element?.parentElement?.parentElement];
    for (const element of elements) {
      if (!element) continue;
      for (const attribute of ['data-turn', 'data-side-to-move', 'aria-label']) {
        const value = (element.getAttribute(attribute) || '').toLowerCase();
        if (attribute !== 'aria-label' && /^(white|w)$/.test(value)) return 'w';
        if (attribute !== 'aria-label' && /^(black|b)$/.test(value)) return 'b';
        if (/\bwhite\b|^w$/.test(value) && /turn|move|side|^w$/.test(value)) return 'w';
        if (/\bblack\b|^b$/.test(value) && /turn|move|side|^b$/.test(value)) return 'b';
      }
      const classes = classText(element);
      if (/turn[-_ ]?white|white[-_ ]?to[-_ ]?move|white[-_ ]?turn/.test(classes)) return 'w';
      if (/turn[-_ ]?black|black[-_ ]?to[-_ ]?move|black[-_ ]?turn/.test(classes)) return 'b';
    }
    return null;
  }

  // The one or two plies of a numbered move-list row such as "7. h4 h6", or null for other text.
  function moveRowPlies(value) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    const number = text.match(/^\d+\./);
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

  // `manualSideFor(placement)` returns the side the user chose for this position, if any.
  function readDomPosition(manualSideFor) {
    const board = findBoardModel();
    if (!board) return null;
    const pieces = [];
    const seen = new Set();
    for (const selector of PIECE_SELECTOR.split(', ')) {
      for (const element of board.element.querySelectorAll(selector)) {
        if (seen.has(element)) continue;
        seen.add(element);
        const piece = pieceToken(element);
        if (!piece) continue;
        const computed = window.getComputedStyle(element);
        const isVisible = computed.display !== 'none' && computed.visibility !== 'hidden' && Number(computed.opacity || 1) > 0.05;
        if (!isVisible) continue;
        const square = explicitSquare(element)
          ?? (element.classList.contains('dragging') ? draggedPieceSquare(element, board) : null);
        if (square) {
          pieces.push({ piece, rect: null, square });
          continue;
        }
        const rect = element.getBoundingClientRect();
        if (rect.width > 2 && rect.height > 2 && rect.right > board.rect.left && rect.left < board.rect.right && rect.bottom > board.rect.top && rect.top < board.rect.bottom) {
          pieces.push({ piece, rect, square: null, element });
        }
      }
    }
    if (pieces.length < 2) return null;
    const explicitPieces = pieces.filter((item) => item.square);
    const sourcePieces = explicitPieces.length >= 2 ? explicitPieces : pieces;
    const squares = new Map();
    for (const item of sourcePieces) {
      const square = item.square || squareFromPoint(board.rect, item.rect.left + item.rect.width / 2, item.rect.top + item.rect.height / 2, board.orientation);
      squares.set(square, item.piece);
      if (item.element) restingSquares.set(item.element, square);
    }
    const rows = [];
    for (let rank = 8; rank >= 1; rank -= 1) {
      let empty = 0;
      let row = '';
      for (let file = 0; file < 8; file += 1) {
        const piece = squares.get(`${String.fromCharCode(97 + file)}${rank}`);
        if (!piece) empty += 1;
        else {
          if (empty) row += empty;
          empty = 0;
          row += piece;
        }
      }
      if (empty) row += empty;
      rows.push(row);
    }
    const pieceValues = [...squares.values()];
    const whiteKingCount = pieceValues.filter((piece) => piece === 'K').length;
    const blackKingCount = pieceValues.filter((piece) => piece === 'k').length;
    const whitePawnCount = pieceValues.filter((piece) => piece === 'P').length;
    const blackPawnCount = pieceValues.filter((piece) => piece === 'p').length;
    if (pieceValues.length > 32 || whiteKingCount !== 1 || blackKingCount !== 1 || whitePawnCount > 8 || blackPawnCount > 8) {
      return { board, unstable: true };
    }
    const detectors = [
      [() => manualSideFor(rows.join('/')), 'chosen manually'],
      [() => sideFromDom(board), 'board attributes'],
      [() => sideFromChessTempo(board), 'turn marker'],
      [sideFromSelectedPly, 'move list'],
      [() => sideFromLastMoveHighlight(board, squares), 'last-move highlight'],
      [sideFromRunningClock, 'running clock'],
      [sideFromMoveListText, 'move list']
    ];
    for (const [detect, sideSource] of detectors) {
      const side = detect();
      if (side) return { fen: `${rows.join('/')} ${side} - - 0 1`, board, source: 'approximate visible board', approximate: true, sideSource };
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
    const fileIndex = square.charCodeAt(0) - 97;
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

  modules.board = {
    findBoardModel, boardModelFor, boardGeometry, squareFromPoint, readDomPosition, squareRect
  };
})();
