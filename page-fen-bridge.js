/**
 * Runs in the page's MAIN world to read exact FENs from site objects (such as chess.com's
 * wc-chess-board) synchronously on demand via CustomEvent, without mutating page DOM attributes
 * or invoking per-poll chrome.scripting.executeScript IPC.
 */
(() => {
  if (window.__pawnforge_fen_bridge_loaded) return;
  window.__pawnforge_fen_bridge_loaded = true;

  function hasFenPrefix(value) {
    if (typeof value !== 'string') return false;
    const [placement, turn, rest] = value.trim().split(' ', 3);
    if (rest === undefined || (turn !== 'w' && turn !== 'b')) return false;
    const ranks = placement.split('/');
    return ranks.length === 8 && ranks.every((rank) => rank.length > 0 && !/\s/.test(rank));
  }

  function readChessComBoard() {
    try {
      const boards = [...document.querySelectorAll('wc-chess-board, chess-board')];
      if (boards.length === 0) return null;
      const area = (element) => {
        const rect = element.getBoundingClientRect();
        return rect.width * rect.height;
      };
      const board = boards.length === 1 ? boards[0] : boards.toSorted((a, b) => area(b) - area(a))[0];
      return typeof board?.game?.getFEN === 'function' ? board.game.getFEN() : null;
    } catch {
      // Site-owned board getters can throw during initialization. Try the other FEN sources.
      return null;
    }
  }

  // Site-owned objects can throw while the page is updating; the other sources still apply.
  function callFen(owner) {
    try {
      return typeof owner?.fen === 'function' ? owner.fen() : null;
    } catch {
      return null;
    }
  }

  // The only place that knows where pages keep their FEN.
  function readFen() {
    const values = [
      callFen(window.game),
      callFen(window.chess),
      window.__PAWNFORGE_FEN__,
      readChessComBoard(),
      document.querySelector('input#fenInput, input[name="fen"], input.fen')?.value,
      // lichess analysis board: <div class="pair"><label>FEN</label><input class="copyable" value="...">
      ...[...document.querySelectorAll('.pair input.copyable')].map((input) => input.value)
    ];
    return values.find(hasFenPrefix) || '';
  }

  document.addEventListener('pawnforge:get-fen', (event) => {
    const replyEvent = event?.detail;
    if (typeof replyEvent !== 'string' || !replyEvent.startsWith('pawnforge:fen:')) return;
    document.dispatchEvent(new CustomEvent(replyEvent, { detail: readFen() }));
  });
})();
