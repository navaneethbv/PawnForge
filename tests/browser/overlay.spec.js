import { test, expect } from '@playwright/test';
import { injectOverlay } from './overlay-fixture.js';

// Board after 1.e4 c6 2.d4 d5 3.e5 Bf5 4.c3 e6 5.Nf3 Nd7 6.Bd3 Ne7 7.h4, so Black is to move.
const board = 'r2qkb1r/pp1nnppp/2p1p3/3pPb2/3P3P/2PB1N2/PP3PP1/RNBQK2R';
const blackToMove = `${board} b - - 0 1`;

// Mirrors chess.com markup: pieces carry colour/type and square-<file><rank> classes, and
// move-list rows include clock text, which the old row-text heuristic could not parse.
async function chessComFixture(page, { moveList = true, highlights = [], flipped = false, inset = 0 } = {}) {
  await page.setContent(`<!doctype html><html><body style="margin:0">
    <div class="board" style="position:relative;width:${480 + 2 * inset}px;height:${480 + 3 * inset}px"></div>
    <div class="move-list">
      <div class="main-line-row"><span>7.</span>
        ${moveList ? '<div class="node white-move main-line-ply selected"><span class="node-highlight-content selected">h4</span></div>' : '<div class="node white-move main-line-ply"><span>h4</span></div>'}
        <span class="time">9 hrs</span>
      </div>
    </div></body></html>`);
  await page.evaluate(({ placement, highlights, flipped, inset }) => {
    const boardEl = document.querySelector('.board');
    placement.split('/').forEach((row, rowIndex) => {
      let file = 1;
      for (const token of row) {
        if (/\d/.test(token)) { file += Number(token); continue; }
        const piece = document.createElement('div');
        const color = token === token.toUpperCase() ? 'w' : 'b';
        piece.className = `piece ${color}${token.toLowerCase()} square-${file}${8 - rowIndex}`;
        const x = flipped ? 8 - file : file - 1;
        const y = flipped ? 7 - rowIndex : rowIndex;
        piece.style.cssText = `position:absolute;width:60px;height:60px;left:${inset + x * 60}px;top:${inset + y * 60}px`;
        boardEl.appendChild(piece);
        file += 1;
      }
    });
    for (const square of highlights) {
      const highlight = document.createElement('div');
      highlight.className = `highlight square-${square}`;
      boardEl.appendChild(highlight);
    }
  }, { placement: board, highlights, flipped, inset });
}

async function routeAnalysis(page) {
  const fens = [];
  await page.route('**/api/analyze/position', async (route) => {
    fens.push(route.request().postDataJSON().fen);
    await route.fulfill({ json: { topMoves: [{ uci: 'h7h6', evalCp: -20, pv: 'h7h6' }] } });
  });
  return fens;
}

test('auto detect reads the side to move from a chess.com move list with clock text', async ({ page }) => {
  const fens = await routeAnalysis(page);
  await chessComFixture(page);
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  expect(fens.at(-1)).toBe(blackToMove);
  await expect(page.locator('#pawnforge-hint')).toContainText('Black to move (move list)');
});

test('auto detect falls back to the last-move highlight', async ({ page }) => {
  const fens = await routeAnalysis(page);
  await chessComFixture(page, { moveList: false, highlights: ['82', '84'] });
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  expect(fens.at(-1)).toBe(blackToMove);
  await expect(page.locator('#pawnforge-hint')).toContainText('last-move highlight');
});

test('auto detect reads the side to move from a running lichess clock', async ({ page }) => {
  const fens = await routeAnalysis(page);
  await chessComFixture(page, { moveList: false });
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<div class="rclock rclock-top rclock-black running">0:42</div><div class="rclock rclock-bottom rclock-white">1:03</div>');
  });
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  expect(fens.at(-1)).toBe(blackToMove);
  await expect(page.locator('#pawnforge-hint')).toContainText('running clock');
});

test('a lichess analysis board is read from its FEN field without approximation', async ({ page }) => {
  const fens = await routeAnalysis(page);
  const fen = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
  await page.setContent(`<!doctype html><body>
    <div class="copyables">
      <div class="pair"><label>URL</label><input class="copyable" readonly value="https://lichess.org/analysis/standard"></div>
      <div class="pair"><label>FEN</label><input class="copyable" readonly value="${fen}"></div>
    </div></body>`);
  await injectOverlay(page);
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  expect(fens.at(-1)).toBe(fen);
  await expect(page.locator('#pawnforge-hint')).toContainText('Source: page FEN');
  await expect(page.locator('#pawnforge-approximate')).not.toBeChecked();
});

test('the chosen engine depth is sent with the analysis request', async ({ page }) => {
  const depths = [];
  await page.route('**/api/analyze/position', async (route) => {
    depths.push(route.request().postDataJSON().settings.depth);
    await route.fulfill({ json: { topMoves: [{ uci: 'e2e4', evalCp: 20, pv: 'e2e4' }] } });
  });
  await page.setContent('<!doctype html><body></body>');
  await injectOverlay(page);
  await page.locator('#pawnforge-fen').fill('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  await page.locator('#pawnforge-use-fen').click();
  await expect.poll(() => depths.at(-1)).toBe(8);
  await page.locator('#pawnforge-depth').selectOption('16');
  await expect.poll(() => depths.at(-1)).toBe(16);
});

test('pressing Analyze on a DOM-only board opts into approximate analysis', async ({ page }) => {
  const fens = await routeAnalysis(page);
  await chessComFixture(page);
  await injectOverlay(page);
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('Press Analyze');
  expect(fens).toHaveLength(0);
  await page.locator('#pawnforge-analyze').click();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  await expect(page.locator('#pawnforge-approximate')).toBeChecked();
  expect(fens.at(-1)).toBe(blackToMove);
});

test('a move on the board is re-analysed within a second', async ({ page }) => {
  const fens = await routeAnalysis(page);
  await chessComFixture(page);
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  const requestsBefore = fens.length;
  // Black answers 7...h6: the h7 pawn moves to h6.
  await page.evaluate(() => {
    const pawn = document.querySelector('.piece.square-87');
    pawn.classList.replace('square-87', 'square-86');
    pawn.style.top = '120px';
  });
  await expect.poll(() => fens.length, { timeout: 1000 }).toBeGreaterThan(requestsBefore);
  expect(fens.at(-1).split(' ')[0]).toBe('r2qkb1r/pp1nnpp1/2p1p2p/3pPb2/3P3P/2PB1N2/PP3PP1/RNBQK2R');
});

test('an overlay whose extension context is invalidated shuts down without unhandled errors', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await chessComFixture(page);
  await page.evaluate(() => {
    let alive = true;
    window.invalidateExtension = () => { alive = false; };
    window.chrome = {
      runtime: {
        get id() { return alive ? 'test' : undefined; },
        sendMessage: (_message, callback) => {
          if (!alive) throw new Error('Extension context invalidated.');
          if (typeof callback === 'function') callback({ fen: null });
          return Promise.resolve({ error: 'offline' });
        },
        onMessage: { addListener: () => {} }
      },
      storage: { local: { get: async () => ({}), set: async () => {} } }
    };
  });
  await injectOverlay(page, { bridge: false });
  await expect(page.locator('#pawnforge-hud')).toBeVisible();
  await page.evaluate(() => window.invalidateExtension());
  await expect(page.locator('#pawnforge-hud')).toHaveCount(0, { timeout: 5000 });
  await expect(page.locator('#pawnforge-style')).toHaveCount(0);
  expect(errors).toEqual([]);
});

const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

// Serves fixed engine lines per FEN; unknown positions get a neutral reply.
async function routeLines(page, lines) {
  await page.route('**/api/analyze/position', async (route) => {
    const { fen } = route.request().postDataJSON();
    await route.fulfill({ json: { topMoves: lines[fen] || [{ uci: 'a2a3', evalCp: 0, pv: 'a2a3' }] } });
  });
}

async function playFen(page, fen) {
  await page.locator('#pawnforge-fen').fill(fen);
  await page.locator('#pawnforge-use-fen').click();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
}

test('the blunder detector flags a losing move and names the better one', async ({ page }) => {
  const afterF3 = 'rnbqkbnr/pppppppp/8/8/8/5P2/PPPPP1PP/RNBQKBNR b KQkq - 0 1';
  const afterE4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
  await routeLines(page, {
    [start]: [{ uci: 'e2e4', evalCp: 30, pv: 'e2e4 e7e5' }, { uci: 'd2d4', evalCp: 25, pv: 'd2d4' }],
    [afterF3]: [{ uci: 'e7e5', evalCp: 350, pv: 'e7e5' }],
    [afterE4]: [{ uci: 'e7e5', evalCp: -30, pv: 'e7e5' }]
  });
  await page.setContent('<!doctype html><body></body>');
  await injectOverlay(page);
  await playFen(page, start);
  await expect(page.locator('#pawnforge-verdict')).toBeEmpty();

  await playFen(page, afterF3);
  const verdict = page.locator('#pawnforge-verdict');
  await expect(verdict).toContainText('Blunder');
  await expect(verdict).toContainText('White played F2➜F3');
  await expect(verdict).toContainText('+0.30 → -3.50');
  await expect(verdict).toContainText('Better was E2➜E4');

  await playFen(page, start);
  await playFen(page, afterE4);
  await expect(verdict).toContainText('Best');
  await expect(verdict).not.toContainText('Better was');
});

test('the blunder detector recognises castling, en passant and promotion, and skips non-adjacent positions', async ({ page }) => {
  const afterE4E5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
  await routeLines(page, { [afterE4E5]: [{ uci: 'g1f3', evalCp: 30, pv: 'g1f3' }] });
  await page.setContent('<!doctype html><body></body>');
  await injectOverlay(page);
  const verdict = page.locator('#pawnforge-verdict');
  const cases = [
    ['r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'r3k2r/8/8/8/8/8/8/R4RK1 b kq - 1 1', 'White played E1➜G1'],
    ['4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1', '4k3/8/3P4/8/8/8/8/4K3 b - - 0 1', 'White played E5➜D6'],
    ['4k3/P7/8/8/8/8/8/4K3 w - - 0 1', 'Q3k3/8/8/8/8/8/8/4K3 b - - 0 1', 'White played A7➜A8'],
    ['4k3/8/8/8/8/8/8/4K2R b K - 0 1', '3k4/8/8/8/8/8/8/4K2R w K - 1 2', 'Black played E8➜D8']
  ];
  for (const [before, after, text] of cases) {
    await playFen(page, before);
    await playFen(page, after);
    await expect(verdict).toContainText(text);
  }
  // Two plies apart (1.e4 e5): no single move explains the change, so no verdict.
  await playFen(page, start);
  await playFen(page, afterE4E5);
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('G1 to F3');
  await expect(verdict).toBeEmpty();
});

const fiveLines = [
  { uci: 'e2e4', evalCp: 100, pv: 'e2e4' },
  { uci: 'd2d4', evalCp: 90, pv: 'd2d4' },
  { uci: 'g1f3', evalCp: 30, pv: 'g1f3' },
  { uci: 'c2c4', evalCp: -20, pv: 'c2c4' },
  { uci: 'f2f3', evalCp: -200, pv: 'f2f3' }
];

async function useStartFen(page) {
  await page.locator('#pawnforge-fen').fill(start);
  await page.locator('#pawnforge-use-fen').click();
}

test('five candidate lines are requested and listed best first', async ({ page }) => {
  const multiPvs = [];
  await page.route('**/api/analyze/position', async (route) => {
    multiPvs.push(route.request().postDataJSON().settings.multiPv);
    await route.fulfill({ json: { topMoves: fiveLines } });
  });
  await page.setContent('<!doctype html><body></body>');
  await injectOverlay(page);
  await useStartFen(page);
  const rows = page.locator('#pawnforge-hud-candidates button');
  await expect(rows).toHaveCount(5);
  await expect(page.locator('.pawnforge-candidate-rank')).toHaveText(['#1', '#2', '#3', '#4', '#5']);
  await expect(page.locator('.pawnforge-candidate-move')).toHaveText(['E2 ➜ E4', 'D2 ➜ D4', 'G1 ➜ F3', 'C2 ➜ C4', 'F2 ➜ F3']);
  await expect(rows.first()).toHaveClass(/active/);
  expect(multiPvs.at(-1)).toBe(5);
});

test('the minimized overlay keeps analysing and shows the suggested move', async ({ page }) => {
  const fens = await routeAnalysis(page);
  await chessComFixture(page);
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();

  const minimize = page.getByRole('button', { name: 'Minimize PawnForge Coach' });
  await minimize.click();
  const expand = page.getByRole('button', { name: 'Expand PawnForge Coach' });
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#pawnforge-hud-body')).toBeHidden();
  // Black to move: the engine's -0.20 for Black is +0.20 from White's view, like the site's eval bar.
  await expect(page.locator('#pawnforge-mini-summary')).toHaveText('H7➜H6 +0.20');
  await expect(page.locator('[data-pawnforge-pointer]').first()).toBeVisible();

  // A move on the board is still analysed while minimized.
  const requestsBefore = fens.length;
  await page.evaluate(() => {
    const pawn = document.querySelector('.piece.square-87');
    pawn.classList.replace('square-87', 'square-86');
    pawn.style.top = '120px';
  });
  await expect.poll(() => fens.length).toBeGreaterThan(requestsBefore);

  await expand.click();
  await expect(page.locator('#pawnforge-hud-body')).toBeVisible();
  await expect(minimize).toHaveAttribute('aria-expanded', 'true');
});

test('weaker moves suggests an inaccuracy, never a mistake, and falls back to the best line', async ({ page }) => {
  let lines = fiveLines;
  await page.route('**/api/analyze/position', (route) => route.fulfill({ json: { topMoves: lines } }));
  await page.setContent('<!doctype html><body></body>');
  await injectOverlay(page);
  await useStartFen(page);
  await expect(page.locator('#pawnforge-hud-candidates button')).toHaveCount(5);

  // Losses against +1.00 are 0.10, 0.70, 1.20 and 3.00 pawns: 1.20 is the largest inaccuracy.
  await page.locator('#pawnforge-weaker').check();
  const rows = page.locator('#pawnforge-hud-candidates button');
  await expect(rows.nth(3)).toHaveClass(/active/);
  await expect(rows.nth(3)).toContainText('suggested');
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('about 1.2 pawns below best');

  // Only a 0.10 loss and a blunder are available: take the small loss, never the blunder.
  lines = [fiveLines[0], fiveLines[1], fiveLines[4]];
  await page.locator('#pawnforge-analyze').click();
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(1)).toHaveClass(/active/);

  // Every alternative is a blunder: stay on the best line.
  lines = [fiveLines[0], fiveLines[4]];
  await page.locator('#pawnforge-analyze').click();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveClass(/active/);
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('should move');

  await page.locator('#pawnforge-weaker').uncheck();
  lines = fiveLines;
  await page.locator('#pawnforge-analyze').click();
  await expect(rows).toHaveCount(5);
  await expect(rows.first()).toHaveClass(/active/);
});

test('minimized and weaker-move settings are saved in extension storage', async ({ page }) => {
  await routeAnalysis(page);
  await page.setContent('<!doctype html><body></body>');
  await page.evaluate(() => {
    window.saved = {};
    window.chrome = {
      runtime: { id: 'test', sendMessage: (_m, cb) => { if (typeof cb === 'function') cb({ fen: null }); return Promise.resolve({ error: 'offline' }); }, onMessage: { addListener: () => {} } },
      storage: { local: { get: async () => ({ minimized: true, weaker: true }), set: async (value) => { Object.assign(window.saved, value); } } }
    };
  });
  await injectOverlay(page, { open: false });
  await expect(page.getByRole('button', { name: 'Expand PawnForge Coach' })).toBeVisible();
  await page.getByRole('button', { name: 'Expand PawnForge Coach' }).click();
  await page.locator('#pawnforge-settings summary').click();
  await expect(page.locator('#pawnforge-weaker')).toBeChecked();
  await page.locator('#pawnforge-weaker').uncheck();
  await expect.poll(() => page.evaluate(() => window.saved)).toMatchObject({ minimized: false, settingsOpen: true, weaker: false });
  // The side to move changes every move, so a manual choice is never saved.
  expect(await page.evaluate(() => 'sideMode' in window.saved)).toBe(false);
});

// Mirrors a lichess game seen from Black: chessground pieces are positioned by transform inside
// cg-board, the flip marker sits on the enclosing cg-wrap, a drag "ghost" piece lives outside
// cg-board, and a mini game board elsewhere on the page has its own pieces.
async function lichessBlackFixture(page) {
  await page.setContent(`<!doctype html><html><body style="margin:0">
    <div class="round__app__board main-board" style="position:relative;width:480px;height:480px">
      <div class="cg-wrap orientation-black manipulable" style="width:480px;height:480px">
        <cg-container style="display:block;position:relative;width:480px;height:480px">
          <cg-board style="display:block;position:absolute;inset:0"></cg-board>
          <piece class="ghost white pawn" style="position:absolute;width:60px;height:60px;visibility:hidden"></piece>
        </cg-container>
      </div>
    </div>
    <div class="rclock rclock-bottom rclock-black">1:00</div><div class="rclock rclock-top rclock-white running">1:00</div>
    <a class="mini-game"><div class="cg-wrap orientation-black" style="width:200px;height:200px">
      <cg-container style="display:block;position:relative;width:200px;height:200px"><cg-board style="display:block;position:absolute;inset:0">
        <piece class="white king" style="position:absolute;width:25px;height:25px;transform:translate(0px,0px)"></piece>
        <piece class="black king" style="position:absolute;width:25px;height:25px;transform:translate(100px,100px)"></piece>
      </cg-board></cg-container></div></a>
  </body></html>`);
  await page.evaluate((placement) => {
    const board = document.querySelector('.main-board cg-board');
    const names = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
    placement.split('/').forEach((row, rowIndex) => {
      let file = 0;
      for (const token of row) {
        if (/\d/.test(token)) { file += Number(token); continue; }
        const rank = 8 - rowIndex;
        const piece = document.createElement('piece');
        piece.className = `${token === token.toUpperCase() ? 'white' : 'black'} ${names[token.toLowerCase()]}`;
        // Seen from Black, h1 is top-left and a8 is bottom-right.
        piece.style.cssText = `position:absolute;width:60px;height:60px;transform:translate(${(7 - file) * 60}px,${(rank - 1) * 60}px)`;
        board.appendChild(piece);
        file += 1;
      }
    });
  }, start.split(' ')[0]);
}

test('a lichess board seen from Black is read the right way up', async ({ page }) => {
  const fens = await routeAnalysis(page);
  await lichessBlackFixture(page);
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  // White pawns on rank 2 and Black pawns on rank 7, White to move from the running clock.
  expect(fens.at(-1)).toBe(`${start.split(' ')[0]} w - - 0 1`);
  await expect(page.locator('#pawnforge-hint')).toContainText('White to move (running clock)');
});

test('a manual side applies to one position and returns to auto detect after a move', async ({ page }) => {
  const fens = await routeAnalysis(page);
  await chessComFixture(page);
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect.poll(() => fens.at(-1)).toBe(blackToMove);

  await page.locator('#pawnforge-side').selectOption('w');
  await expect.poll(() => fens.at(-1)).toBe(`${board} w - - 0 1`);
  await expect(page.locator('#pawnforge-hint')).toContainText('chosen manually');

  await page.evaluate(() => {
    const pawn = document.querySelector('.piece.square-87');
    pawn.classList.replace('square-87', 'square-86');
    pawn.style.top = '120px';
  });
  await expect(page.locator('#pawnforge-side')).toHaveValue('auto');
  await expect.poll(() => fens.at(-1)).toBe('r2qkb1r/pp1nnpp1/2p1p2p/3pPb2/3P3P/2PB1N2/PP3PP1/RNBQK2R b - - 0 1');
  await expect(page.locator('#pawnforge-hint')).not.toContainText('chosen manually');
});

test('a main endgame board wins over a fuller mini board and keeps its pointers', async ({ page }) => {
  const fens = await routeAnalysis(page);
  await chessComFixture(page);
  await page.evaluate(() => {
    const main = document.querySelector('.board');
    main.dataset.turn = 'b';
    const mini = main.cloneNode(true);
    mini.id = 'mini-board';
    mini.style.cssText = 'position:absolute;left:700px;top:0;width:180px;height:180px';
    for (const piece of mini.querySelectorAll('.piece')) {
      piece.style.left = `${parseFloat(piece.style.left) * 180 / 480}px`;
      piece.style.top = `${parseFloat(piece.style.top) * 180 / 480}px`;
      piece.style.width = '22.5px';
      piece.style.height = '22.5px';
    }
    document.body.append(mini);
    for (const piece of main.querySelectorAll('.piece')) {
      if (!piece.classList.contains('wk') && !piece.classList.contains('bk') && !piece.classList.contains('square-87')) piece.remove();
    }
  });
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  expect(fens.at(-1)).toBe('4k3/7p/8/8/8/8/8/4K3 b - - 0 1');
  const pointer = await page.locator('[data-pawnforge-pointer="origin"]').boundingBox();
  expect(pointer.x).toBeLessThan(480);
  await page.evaluate(() => { document.querySelector('#mini-board').style.width = '600px'; window.dispatchEvent(new Event('resize')); });
  expect((await page.locator('[data-pawnforge-pointer="origin"]').boundingBox()).x).toBeLessThan(480);
});

test('a changed position cancels the overlay search and starts the new one', async ({ page }) => {
  await chessComFixture(page);
  let requests = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/analyze/position', async route => {
    requests += 1;
    if (requests === 1) await gate;
    await route.fulfill({ json: { topMoves: [{ uci: 'e2e4', evalCp: 20, pv: 'e2e4' }] } }).catch(() => {});
  });
  await page.evaluate(() => {
    const original = window.fetch;
    window.cancelledOverlay = 0;
    window.fetch = (url, options) => {
      options?.signal?.addEventListener('abort', () => { window.cancelledOverlay += 1; });
      return original(url, options);
    };
  });
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect.poll(() => requests).toBe(1);
  await page.evaluate(() => {
    const pawn = document.querySelector('.piece.square-87');
    pawn.classList.replace('square-87', 'square-86');
    pawn.style.top = '120px';
    document.querySelector('.main-line-row').insertAdjacentHTML('beforeend', '<span class="black-move selected">h6</span>');
  });
  await expect.poll(() => page.evaluate(() => window.cancelledOverlay)).toBe(1);
  await expect.poll(() => requests).toBe(2);
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('E2');
  release();
});

// Serves an empty page at a site URL, so the overlay sees that site's hostname and path.
async function openSiteUrl(page, url) {
  await page.route(url, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }));
  await page.goto(url);
}

test('reads a flipped ChessTempo board and its own turn marker', async ({ page }) => {
  const fens = await routeAnalysis(page);
  await openSiteUrl(page, 'https://chesstempo.com/analysis');
  await page.setContent(`<!doctype html><body>
    <chess-board flipped="true">
      <div class="ct-board-holder">
        <div class="ct-board-inner-holder">
          <div class="ct-board-to-move-marker ct-board-to-move-marker-black ct-board-to-move-marker-bottom"></div>
          <div class="ct-board-squares" style="position:relative;width:400px;height:400px">
            <div class="ct-pieceClass ct-piece-whiteking" style="position:absolute;left:37.5%;top:0;width:50px;height:50px"></div>
            <div class="ct-pieceClass ct-piece-blackking" style="position:absolute;left:37.5%;top:87.5%;width:50px;height:50px"></div>
            <div class="ct-pieceClass ct-piece-blackpawn" style="position:absolute;left:0;top:75%;width:50px;height:50px"></div>
          </div>
        </div>
      </div>
    </chess-board>
  </body>`);
  await injectOverlay(page);
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('Press Analyze');
  await expect(page.getByRole('button', { name: 'Open in PawnForge' })).toBeDisabled();
  await page.locator('#pawnforge-analyze').click();
  await expect.poll(() => fens.at(-1)).toBe('4k3/7p/8/8/8/8/8/4K3 b - - 0 1');
  await expect(page.locator('#pawnforge-hint')).toContainText('Black to move (turn marker)');
});

test('reads chess.org’s legacy Chessground board and last move squares', async ({ page }) => {
  const fens = await routeAnalysis(page);
  await openSiteUrl(page, 'https://chess.org/');
  await page.setContent(`<!doctype html><body>
    <div id="chessboard-game">
      <div class="cg-board-wrap orientation-white">
        <div class="cg-board" style="position:relative;width:400px;height:400px">
          <piece class="white king" style="position:absolute;transform:translate(200px,350px);width:50px;height:50px"></piece>
          <piece class="black king" style="position:absolute;transform:translate(200px,0);width:50px;height:50px"></piece>
          <piece class="white pawn" style="position:absolute;transform:translate(200px,200px);width:50px;height:50px"></piece>
          <square class="last-move" style="position:absolute;transform:translate(200px,300px);width:50px;height:50px"></square>
          <square class="last-move" style="position:absolute;transform:translate(200px,200px);width:50px;height:50px"></square>
        </div>
      </div>
    </div>
  </body>`);
  await injectOverlay(page);
  await page.locator('#pawnforge-analyze').click();
  await expect.poll(() => fens.at(-1)).toBe('4k3/8/8/8/4P3/8/8/4K3 b - - 0 1');
  await expect(page.locator('#pawnforge-hint')).toContainText('Black to move (last-move highlight)');
});

test('vs-bot modes appear only on computer games and send rated or losing play requests', async ({ page }) => {
  const plays = [];
  await page.route('**/api/play/move', async (route) => {
    plays.push(route.request().postDataJSON());
    await route.fulfill({ json: { uci: 'h7h6', evalCp: -20 } });
  });
  await routeAnalysis(page);
  await openSiteUrl(page, 'http://www.chess.com/play/computer');
  await chessComFixture(page);
  await page.locator('.main-line-row').evaluate((row) => { row.dataset.wholeMoveNumber = '7'; });
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-bot-row')).toBeVisible();

  await page.locator('#pawnforge-bot-mode').selectOption('lose:30');
  await expect.poll(() => plays.length).toBeGreaterThan(0);
  expect(plays.at(-1)).toEqual({ fen: blackToMove, mode: 'lose', loseBy: 30, moveNumber: 7 });
  await expect(page.locator('#pawnforge-hint')).toContainText('throwing the game by about move 30');
  await expect(page.locator('#pawnforge-hud-candidates button')).toHaveCount(1);

  await page.locator('#pawnforge-bot-mode').selectOption('elo:1900');
  await expect.poll(() => plays.at(-1)).toEqual({ fen: blackToMove, mode: 'elo', elo: 1900 });
});

test('vs-bot modes stay hidden in games against people', async ({ page }) => {
  const plays = [];
  await page.route('**/api/play/move', (route) => { plays.push(route.request().url()); return route.abort(); });
  const fens = await routeAnalysis(page);
  await openSiteUrl(page, 'http://www.chess.com/game/live/123');
  await chessComFixture(page);
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  await expect(page.locator('#pawnforge-bot-row')).toBeHidden();
  // A mode chosen earlier (for example in a bot game) must not apply here.
  await page.locator('#pawnforge-bot-mode').selectOption({ value: 'lose:30' }, { force: true });
  await expect.poll(() => fens.length).toBeGreaterThan(1);
  expect(plays).toEqual([]);
});

test('lichess games against the Stockfish AI or a BOT account count as bot games', async ({ page }) => {
  await routeAnalysis(page);
  const players = {
    ai: '<span>Stockfish level 3</span>',
    bot: '<span class="utitle" data-bot>BOT</span> maia1',
    human: '<span>Magnus</span>'
  };
  await page.route('http://lichess.org/**', (route) => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><html><body><div class="ruser ruser-top">${players[new URL(route.request().url()).pathname.slice(1)]}</div></body></html>`
  }));
  for (const [path, visible] of [['ai', true], ['bot', true], ['human', false]]) {
    await page.goto(`http://lichess.org/${path}`);
    await injectOverlay(page);
    await expect(page.locator('#pawnforge-hud')).toBeVisible();
    await expect(page.locator('#pawnforge-bot-row')).toBeVisible({ visible });
  }
});

// Answers piece-move requests (settings.square) with `pieceMoves`, and the main analysis with one line.
async function routePieceScores(page, pieceMoves, { bestCp = -10 } = {}) {
  const requests = [];
  await page.route('**/api/analyze/position', async (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    if (body.settings?.square) await route.fulfill({ json: { fen: body.fen, square: body.settings.square, moves: pieceMoves } });
    else await route.fulfill({ json: { topMoves: [{ uci: 'h7h6', evalCp: bestCp, pv: 'h7h6' }] } });
  });
  return requests;
}

// chess.com can flip the board with markup the overlay does not recognise; the pieces' rendered
// squares still show the board is seen from Black, so the arrow must land on the real squares.
test('draws the best-move arrow on a flipped chess.com board without a flip marker', async ({ page }) => {
  await routeAnalysis(page);
  await openSiteUrl(page, 'http://www.chess.com/play/computer');
  await chessComFixture(page, { flipped: true });
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  // Seen from Black, h7 is the leftmost column, second row from the bottom; h6 is just above it.
  const origin = await page.locator('[data-pawnforge-pointer="origin"]').boundingBox();
  const target = await page.locator('[data-pawnforge-pointer="target"]').boundingBox();
  expect(Math.floor((origin.x + origin.width / 2) / 60)).toBe(0);
  expect(Math.floor((origin.y + origin.height / 2) / 60)).toBe(6);
  expect(Math.floor((target.x + target.width / 2) / 60)).toBe(0);
  expect(Math.floor((target.y + target.height / 2) / 60)).toBe(5);
});

// A board element larger than its squares (a chess.com theme with an inset grid) must not stretch
// the highlights away from the squares the pieces are drawn on.
test('highlights land on the squares when the board element is larger than its grid', async ({ page }) => {
  await routeAnalysis(page);
  await openSiteUrl(page, 'http://www.chess.com/play/computer');
  await chessComFixture(page, { inset: 40 });
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  // h7 is the rightmost column, second row from the top, on a 60px grid that starts 40px in.
  const target = await page.locator('[data-pawnforge-pointer="target"]').boundingBox();
  expect(target).toEqual({ x: 40 + 7 * 60 + 2, y: 40 + 2 * 60 + 2, width: 56, height: 56 });
  // The origin pulses, so compare its centre.
  const origin = await page.locator('[data-pawnforge-pointer="origin"]').boundingBox();
  expect(origin.x + origin.width / 2).toBeCloseTo(40 + 7 * 60 + 30, 0);
  expect(origin.y + origin.height / 2).toBeCloseTo(40 + 60 + 30, 0);
  const arrow = await page.locator('[data-pawnforge-pointer="arrow"]').boundingBox();
  expect(arrow).toEqual({ x: 40, y: 40, width: 480, height: 480 });
});

// Centre of a square on the 480px chess.com fixture board, seen from White.
function squareCentre(square) {
  return { x: (square.charCodeAt(0) - 97) * 60 + 30, y: (8 - Number(square[1])) * 60 + 30 };
}

// Injects the overlay and turns piece move scores on.
async function injectWithPieceScores(page) {
  await injectOverlay(page);
  await page.locator('#pawnforge-piece-scores').check();
}

async function selectSquare(page, square) {
  const { x, y } = squareCentre(square);
  await page.mouse.click(x, y);
}

const knightMoves = [
  { uci: 'd7b6', evalCp: -10, pv: 'd7b6' },
  { uci: 'd7f6', evalCp: -60, pv: 'd7f6' },
  { uci: 'd7b8', evalCp: -120, pv: 'd7b8' },
  { uci: 'd7e5', evalCp: -480, pv: 'd7e5' }
];

test('selecting a piece on an analysis board scores every move it can make', async ({ page }) => {
  const requests = await routePieceScores(page, knightMoves);
  await openSiteUrl(page, 'http://lichess.org/analysis');
  await chessComFixture(page);
  await injectWithPieceScores(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();

  await selectSquare(page, 'd7');
  const markers = page.locator('[data-pawnforge-pointer="piece-move"]');
  await expect(markers).toHaveCount(4);
  const pieceRequest = requests.find((body) => body.settings?.square);
  expect(pieceRequest).toMatchObject({ fen: blackToMove, settings: { depth: 8, square: 'd7' }, stream: true });
  expect(typeof pieceRequest.settings.sessionId).toBe('string');
  await expect(page.locator('[data-pawnforge-pointer="piece-origin"]')).toHaveAttribute('data-square', 'd7');

  // Scores are for the side moving by default; categories follow the loss against the best move.
  const scores = await markers.evaluateAll((elements) => elements.map((element) => [element.dataset.square, element.dataset.category, element.textContent]));
  expect(scores).toEqual([
    ['b6', 'best', '-0.10'],
    ['f6', 'good', '-0.60'],
    ['b8', 'inaccuracy', '-1.20'],
    ['e5', 'blunder', '-4.80']
  ]);
  await expect(page.locator('#pawnforge-piece-status')).toContainText('Knight on D7: 4 moves, best B6');
  // Each marker sits on its own square.
  const b6 = await page.locator('[data-pawnforge-pointer="piece-move"][data-square="b6"]').boundingBox();
  expect(b6.x).toBeCloseTo(62, 0);
  expect(b6.y).toBeCloseTo(122, 0);

  await page.locator('#pawnforge-piece-format').selectOption('white');
  await expect(markers.first()).toHaveText('+0.10');
  await page.locator('#pawnforge-piece-format').selectOption('loss');
  expect(await markers.allTextContents()).toEqual(['0.0', '−0.5', '−1.1', '−4.7']);
  expect(requests.filter((body) => body.settings?.square)).toHaveLength(1);

  // Clicking an empty square, or the selected piece again, clears the scores.
  await selectSquare(page, 'd6');
  await expect(markers).toHaveCount(0);
  await selectSquare(page, 'd7');
  await expect(markers).toHaveCount(4);
  expect(requests.filter((body) => body.settings?.square)).toHaveLength(1);
  await selectSquare(page, 'd7');
  await expect(markers).toHaveCount(0);

  await page.locator('#pawnforge-depth').selectOption('12');
  await selectSquare(page, 'd7');
  await expect(markers).toHaveCount(4);
  expect(requests.filter((body) => body.settings?.square).map((body) => body.settings.depth)).toEqual([8, 12]);
});

test('promotions keep the best piece for each square', async ({ page }) => {
  await routePieceScores(page, [
    { uci: 'b2b1q', evalCp: 600, pv: 'b2b1q' },
    { uci: 'b2b1n', evalCp: -5, pv: 'b2b1n' }
  ]);
  await openSiteUrl(page, 'http://lichess.org/analysis');
  await page.setContent('<!doctype html><body><div class="board" style="position:relative;width:480px;height:480px"></div></body>');
  await injectWithPieceScores(page);
  await page.locator('#pawnforge-fen').fill('4k3/8/8/8/8/8/1p6/4K3 b - - 0 1');
  await page.locator('#pawnforge-use-fen').click();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  await page.evaluate(() => {
    // The FEN supplies the position; the overlay still needs a visible board for its markers.
    const board = document.querySelector('.board');
    board.innerHTML = '<div class="piece bp square-22" style="position:absolute;left:60px;top:360px;width:60px;height:60px"></div><div class="piece bk square-58"></div><div class="piece wk square-51"></div>';
  });
  await selectSquare(page, 'b2');
  await expect(page.locator('[data-pawnforge-pointer="piece-move"]')).toHaveText(['=Q +6.00']);
});

for (const url of [
  'http://www.chess.com/game/live/123',
  'http://lichess.org/abcd1234',
  'http://chess-club.example/game/42',
]) {
  test(`piece scores work on ${url}`, async ({ page }) => {
    const requests = await routePieceScores(page, knightMoves);
    await openSiteUrl(page, url);
    await chessComFixture(page);
    await injectWithPieceScores(page);
    await page.locator('#pawnforge-approximate').check();
    await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
    await selectSquare(page, 'd7');
    await expect(page.locator('[data-pawnforge-pointer="piece-move"]')).toHaveCount(4);
    expect(requests.filter((body) => body.settings?.square)).toHaveLength(1);
  });
}

test('piece scores start off, show the fair-play notice once, and work without site rules', async ({ page }) => {
  const requests = await routePieceScores(page, knightMoves);
  const pieceRequests = () => requests.filter((body) => body.settings?.square);
  await openSiteUrl(page, 'http://chess-club.example/analysis');
  await chessComFixture(page);
  // Scoring needs no site configuration.
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  await expect(page.locator('#pawnforge-piece-scores')).not.toBeChecked();
  await selectSquare(page, 'd7');
  await page.waitForTimeout(300);
  expect(pieceRequests()).toEqual([]);

  await page.locator('#pawnforge-piece-scores').check();
  await expect(page.locator('#pawnforge-piece-status')).toContainText('Using engine help in live games against people is cheating');
  await page.locator('#pawnforge-piece-scores').uncheck();
  await page.locator('#pawnforge-piece-scores').check();
  await expect(page.locator('#pawnforge-piece-status')).toBeEmpty();
  await selectSquare(page, 'd7');
  await expect(page.locator('[data-pawnforge-pointer="piece-move"]')).toHaveCount(4);
  expect(pieceRequests()).toHaveLength(1);
});

test("a piece's best move is green even when another piece has a better move", async ({ page }) => {
  // The main analysis finds a move 1.5 pawns better than anything the knight can do.
  await routePieceScores(page, knightMoves.slice(0, 2), { bestCp: 140 });
  await openSiteUrl(page, 'http://lichess.org/analysis');
  await chessComFixture(page);
  await injectWithPieceScores(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  await selectSquare(page, 'd7');
  const markers = page.locator('[data-pawnforge-pointer="piece-move"]');
  await expect(markers).toHaveCount(2);
  // Colours compare the knight's own moves; the loss labels still use the position's best move.
  expect(await markers.evaluateAll((elements) => elements.map((element) => [element.dataset.square, element.dataset.category]))).toEqual([['b6', 'best'], ['f6', 'good']]);
  expect(await markers.first().evaluate((element) => getComputedStyle(element).borderTopColor)).toBe('rgb(34, 197, 94)');
  await expect(page.locator('#pawnforge-piece-status')).toContainText('A better move elsewhere gains 1.5 more.');
  await page.locator('#pawnforge-piece-format').selectOption('loss');
  expect(await markers.allTextContents()).toEqual(['−1.5', '−2.0']);
});

test('piece scoring explains when the local server only returns position analysis', async ({ page }) => {
  await openSiteUrl(page, 'http://lichess.org/analysis');
  await chessComFixture(page);
  await page.route('**/api/analyze/position', route => route.fulfill({
    json: { topMoves: [{ uci: 'h7h6', evalCp: -10, pv: 'h7h6' }] }
  }));
  await injectWithPieceScores(page);
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  await selectSquare(page, 'd7');
  await expect(page.locator('#pawnforge-piece-status')).toContainText('Update and restart the local PawnForge server');
});

test('renders partial candidates before the engine sends the final result', async ({ page }) => {
  await page.setContent('<!doctype html><body></body>');
  await page.evaluate(() => {
    window.fetch = async (_url, options) => {
      if (!JSON.parse(options.body).stream) throw new Error('Expected a streaming request.');
      const encoder = new TextEncoder();
      const send = (controller, event) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      return new Response(new ReadableStream({
        start(controller) {
          send(controller, { type: 'partial', depth: 6, targetDepth: 8, result: { topMoves: [
            { uci: 'e2e4', evalCp: 25, pv: 'e2e4 e7e5' },
            { uci: 'g1f3', evalCp: 10, pv: 'g1f3 d7d5' }
          ] } });
          window.finishAnalysis = () => {
            send(controller, { type: 'final', result: { topMoves: [
              { uci: 'd2d4', evalCp: 35, pv: 'd2d4 d7d5' },
              { uci: 'e2e4', evalCp: 20, pv: 'e2e4 e7e5' },
              { uci: 'g1f3', evalCp: 18, pv: 'g1f3 d7d5' }
            ] } });
            controller.close();
          };
        }
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    };
  });
  await injectOverlay(page);
  await page.locator('#pawnforge-fen').fill('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  await page.locator('#pawnforge-use-fen').click();
  const firstCandidate = page.locator('#pawnforge-hud-candidates button').first();
  await expect(firstCandidate).toContainText('E2 ➜ E4');
  await expect(page.locator('#pawnforge-hint')).toContainText('Refining depth 6/8');
  const knight = page.locator('#pawnforge-hud-candidates button').filter({ hasText: 'G1 ➜ F3' });
  await knight.focus();
  await knight.press('Enter');
  await expect(knight).toHaveAttribute('aria-pressed', 'true');
  await page.evaluate(() => window.finishAnalysis());
  await expect(firstCandidate).toContainText('D2 ➜ D4');
  await expect(knight).toBeFocused();
  await expect(knight).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#pawnforge-hint')).toContainText('Source: manual FEN');
});

test('detects a change exposed only through the extension FEN relay on an idle board', async ({ page }) => {
  await chessComFixture(page);
  await page.evaluate((fen) => {
    window.relayFen = fen;
    window.analyzedFens = [];
    window.chrome ??= {};
    window.chrome.runtime = {
      id: 'pawnforge-test',
      sendMessage(message, callback) {
        if (message.type === 'read-page-fen') return callback({ fen: window.relayFen });
        if (message.type === 'analyze-position') {
          window.analyzedFens.push(message.payload.fen);
          return Promise.resolve({ data: { topMoves: [{ uci: 'h7h6', evalCp: 10, pv: 'h7h6' }] } });
        }
        return Promise.resolve();
      }
    };
  }, blackToMove);
  await injectOverlay(page, { bridge: false });
  await expect(page.locator('#pawnforge-hint')).toContainText('Source: page FEN');
  const nextFen = blackToMove.replace(' b ', ' w ');
  await page.evaluate((fen) => { window.relayFen = fen; }, nextFen);
  await expect.poll(() => page.evaluate(() => window.analyzedFens.at(-1))).toBe(nextFen);
});

test('manual FEN is applied explicitly, can be copied, and can return to the board', async ({ page }) => {
  const manual = '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1';
  const next = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
  const fens = await routeAnalysis(page);
  await page.setContent(`<!doctype html><body><input id="fenInput" value="${start}"></body>`);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text) => { window.copiedFen = text; } }
    });
  });
  await injectOverlay(page);
  await expect.poll(() => fens.at(-1)).toBe(start);
  await page.locator('#pawnforge-fen').fill(manual);
  await page.locator('#fenInput').fill(next);
  await expect.poll(() => fens.at(-1)).toBe(next);
  expect(fens).not.toContain(manual);

  await page.locator('#pawnforge-use-fen').click();
  await expect.poll(() => fens.at(-1)).toBe(manual);
  await page.locator('#pawnforge-fen').fill(start);
  await page.getByRole('button', { name: 'Copy FEN' }).click();
  await expect(page.locator('#pawnforge-copy-status')).toHaveText('FEN copied.');
  expect(await page.evaluate(() => window.copiedFen)).toBe(manual);
  await page.getByRole('button', { name: 'Follow board' }).click();
  await expect.poll(() => fens.at(-1)).toBe(next);
  await expect(page.locator('#pawnforge-fen')).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Follow board' })).toBeHidden();
});

test('backs off on an engine outage and resumes once the engine recovers', async ({ page }) => {
  await page.clock.install();
  await page.setContent(`<!doctype html><body><input id="fenInput" value="${start}"></body>`);
  await page.evaluate(() => {
    window.engineRequests = 0;
    window.engineOnline = false;
    window.fetch = async () => {
      window.engineRequests += 1;
      if (!window.engineOnline) throw new Error('Connection refused');
      return Response.json({ topMoves: [{ uci: 'e2e4', evalCp: 10, pv: 'e2e4' }] });
    };
  });
  await injectOverlay(page);
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('Engine unavailable');
  await page.clock.runFor(750);
  expect(await page.evaluate(() => window.engineRequests)).toBe(1);
  await page.clock.runFor(500);
  expect(await page.evaluate(() => window.engineRequests)).toBe(2);
  await page.evaluate(() => { window.engineOnline = true; });
  await page.clock.runFor(2300);
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toContainText('E2 ➜ E4');
  expect(await page.evaluate(() => window.engineRequests)).toBe(3);
});

test('keeps the dragged panel reachable after the window narrows and shortens', async ({ page }) => {
  await page.setViewportSize({ width: 1150, height: 800 });
  await page.setContent('<!doctype html><body></body>');
  await injectOverlay(page);
  const header = await page.locator('#pawnforge-hud-title-text').boundingBox();
  await page.mouse.move(header.x + 5, header.y + 5);
  await page.mouse.down();
  await page.mouse.move(960, 700);
  await page.mouse.up();
  await page.setViewportSize({ width: 380, height: 300 });
  // Chromium dispatches the resize event and observer callbacks asynchronously.
  await expect.poll(async () => {
    const hud = await page.locator('#pawnforge-hud').boundingBox();
    return Boolean(hud && hud.x >= 0 && hud.y >= 0 && hud.x + hud.width <= 380 && hud.y + hud.height <= 300);
  }).toBe(true);
  await page.locator('#pawnforge-save-endpoint').scrollIntoViewIfNeeded();
  await expect(page.locator('#pawnforge-save-endpoint')).toBeInViewport();
});

test('draws a board move arrow, eval bar, and promotion label for suggested moves', async ({ page }) => {
  await chessComFixture(page);
  await page.route('**/api/analyze/position', route => route.fulfill({
    json: {
      topMoves: [
        { uci: 'e7e8n', evalCp: 420, pv: 'e7e8n g8f6' },
        { uci: 'd2d4', evalCp: 120, pv: 'd2d4' }
      ]
    }
  }));
  await injectOverlay(page);
  await page.locator('#pawnforge-fen').fill('4k3/4P3/8/8/8/8/3P4/4K3 w - - 0 1');
  await page.locator('#pawnforge-use-fen').click();
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('E7 ➜ E8=N');
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('promote to knight');
  await expect(page.locator('#pawnforge-eval-bar')).toBeVisible();
  await expect(page.locator('#pawnforge-eval-bar-label')).toHaveText('+4.20');
  await expect(page.locator('[data-pawnforge-pointer="arrow"] line')).toHaveCount(1);
  await expect(page.locator('[data-pawnforge-pointer="arrow"] polygon')).toHaveCount(1);
});

test('supports keyboard shortcuts for candidates, minimize, copy, and coach toggle', async ({ page }) => {
  await page.setContent(`<!doctype html><body><input id="fenInput" value="${start}"></body>`);
  await page.route('**/api/analyze/position', route => route.fulfill({
    json: {
      topMoves: [
        { uci: 'e2e4', evalCp: 30, pv: 'e2e4 e7e5' },
        { uci: 'd2d4', evalCp: 20, pv: 'd2d4 d7d5' }
      ]
    }
  }));
  await page.evaluate(() => {
    window.copiedText = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { window.copiedText = text; } }
    });
  });
  await injectOverlay(page);
  await expect(page.locator('#pawnforge-hud-candidates button')).toHaveCount(2);

  await page.keyboard.press('Alt+2');
  await expect(page.locator('#pawnforge-hud-candidates button').nth(1)).toHaveClass(/active/);

  await page.keyboard.press('Alt+c');
  await expect.poll(() => page.evaluate(() => window.copiedText)).toBe(start);
  await expect(page.locator('#pawnforge-copy-status')).toHaveText('FEN copied.');

  await page.keyboard.press('Alt+m');
  await expect(page.locator('#pawnforge-hud')).toHaveClass(/pawnforge-minimized/);
  await page.keyboard.press('Alt+m');
  await expect(page.locator('#pawnforge-hud')).not.toHaveClass(/pawnforge-minimized/);

  await page.keyboard.press('Alt+p');
  await expect(page.locator('#pawnforge-coach-switch')).not.toBeChecked();
});

test('atomic page moves refresh before the DOM settle delay and timed searches run again on revisit', async ({ page }) => {
  await chessComFixture(page);
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.evaluate(fen => {
    window.__PAWNFORGE_FEN__ = fen;
    window.positions = [];
    window.fetch = async (_, options) => {
      window.positions.push(JSON.parse(options.body).fen);
      const uci = window.__PAWNFORGE_FEN__.includes(' b ') ? 'h7h6' : 'h4h5';
      return Response.json({ topMoves: [{ uci, evalCp: 10, pv: uci }] });
    };
  }, blackToMove);
  await injectOverlay(page);
  await page.locator('#pawnforge-movetime').selectOption({ index: 1 });
  const next = blackToMove.replace('pp1nnppp/2p1p3', 'pp1nnpp1/2p1p2p').replace(' b ', ' w ');
  for (const fen of [next, blackToMove]) {
    await page.evaluate(value => {
      window.__PAWNFORGE_FEN__ = value;
      document.querySelector('.board').classList.toggle('changed');
    }, fen);
    await page.clock.runFor(16);
    expect(await page.evaluate(() => window.positions.at(-1))).toBe(fen);
  }
});

test('undo during cancellation retries the original position', async ({ page }) => {
  await chessComFixture(page);
  await page.evaluate(fen => {
    window.__PAWNFORGE_FEN__ = fen;
    window.positions = [];
    window.fetch = async (_, options) => {
      window.positions.push(JSON.parse(options.body).fen);
      if (window.positions.length === 1) {
        await new Promise((_, reject) => options.signal.addEventListener('abort', () => {
          window.__PAWNFORGE_FEN__ = fen;
          reject(options.signal.reason);
        }));
      }
      return Response.json({ topMoves: [{ uci: 'h7h6', evalCp: 10, pv: 'h7h6' }] });
    };
  }, blackToMove);
  await injectOverlay(page);
  await expect.poll(() => page.evaluate(() => window.positions)).toEqual([blackToMove]);
  await page.evaluate(() => {
    window.__PAWNFORGE_FEN__ = window.__PAWNFORGE_FEN__.replace(' b ', ' w ');
    document.querySelector('.board').classList.add('changed');
  });
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('H7');
  expect(await page.evaluate(() => window.positions)).toEqual([blackToMove, blackToMove]);
});

const moves = [
  { uci: 'g1f3', evalCp: 30, pv: 'g1f3 b8c6', san: 'Nf3', sanLine: 'Nf3 Nc6' },
  { uci: 'e2e4', evalCp: 25, pv: 'e2e4', san: 'e4', sanLine: 'e4' }
];

// Stands in for the extension APIs, with settings kept in window.stored.
async function fakeExtension(page, stored = {}) {
  await page.evaluate((initial) => {
    window.stored = initial;
    window.chrome = {
      runtime: { id: 'test', sendMessage: async () => ({ error: 'offline' }), onMessage: { addListener: () => {} } },
      storage: { local: { get: async () => ({ ...window.stored }), set: async (value) => { Object.assign(window.stored, value); } } }
    };
  }, stored);
}

test('highlights move to a bigger board that appears after a small one', async ({ page }) => {
  await routeAnalysis(page);
  await chessComFixture(page);
  await page.evaluate(() => {
    const main = document.querySelector('.board');
    const mini = main.cloneNode(true);
    mini.id = 'mini';
    mini.style.cssText = 'position:absolute;left:600px;top:0;width:200px;height:200px';
    for (const piece of mini.querySelectorAll('.piece')) {
      for (const side of ['left', 'top', 'width', 'height']) piece.style[side] = `${parseFloat(piece.style[side]) * 200 / 480}px`;
    }
    document.body.append(mini);
    main.hidden = true;
  });
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  const target = page.locator('[data-pawnforge-pointer="target"]');
  await expect(target).toBeVisible();
  expect((await target.boundingBox()).x).toBeGreaterThan(600);
  await page.evaluate(() => { document.querySelector('.board').hidden = false; });
  await expect.poll(async () => (await target.boundingBox())?.x).toBe(7 * 60 + 2);
});

for (const ghost of [true, false]) {
  test(`a piece held over another square is not read as a move (${ghost ? 'with' : 'without'} a ghost)`, async ({ page }) => {
    const fens = await routeAnalysis(page);
    await lichessBlackFixture(page);
    await injectOverlay(page);
    await page.locator('#pawnforge-approximate').check();
    const position = `${start.split(' ')[0]} w - - 0 1`;
    await expect.poll(() => fens.at(-1)).toBe(position);
    await page.evaluate((showGhost) => {
      // Seen from Black, e2 is the fourth column and second row; the piece is held over e4.
      const pawn = [...document.querySelectorAll('.main-board cg-board piece')].find((piece) => piece.style.transform === 'translate(180px, 60px)');
      const marker = document.querySelector('.main-board .ghost');
      if (showGhost) Object.assign(marker.style, { visibility: 'visible', left: '0', top: '0', transform: 'translate(180px,60px)' });
      pawn.classList.add('dragging');
      pawn.style.transform = 'translate(180px,180px)';
    }, ghost);
    await page.waitForTimeout(500);
    expect(new Set(fens)).toEqual(new Set([position]));
    // Dropping it there plays the move.
    await page.evaluate(() => {
      document.querySelector('.dragging').classList.remove('dragging');
      document.querySelector('.main-board .ghost').style.visibility = 'hidden';
    });
    await expect.poll(() => fens.at(-1).split(' ')[0]).toBe('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR');
  });
}

test('a refused position is explained and not retried', async ({ page }) => {
  let requests = 0;
  await page.route('**/api/analyze/position', (route) => {
    requests += 1;
    return route.fulfill({ status: 400, json: { error: 'Side not to move is in check.' } });
  });
  await page.setContent('<!doctype html><body></body>');
  await injectOverlay(page);
  await useStartFen(page);
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('cannot analyze this position');
  await expect(page.locator('#pawnforge-hint')).toContainText('Side not to move is in check.');
  await page.waitForTimeout(1500);
  expect(requests).toBe(1);
});

test('lines from finished depths survive a failed search and its retry', async ({ page }) => {
  let requests = 0;
  await page.route('**/api/analyze/position', (route) => {
    requests += 1;
    if (requests > 1) return route.abort();
    const events = [{ type: 'partial', depth: 18, targetDepth: 20, result: { topMoves: moves } }, { type: 'error', error: 'Engine process exited', status: 500 }];
    return route.fulfill({ contentType: 'text/event-stream', body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') });
  });
  await page.setContent('<!doctype html><body></body>');
  await injectOverlay(page);
  await useStartFen(page);
  await expect(page.locator('#pawnforge-hint')).toContainText('showing the last completed depth');
  await expect.poll(() => requests).toBeGreaterThan(1);
  await expect(page.locator('#pawnforge-hud-candidates button')).toHaveCount(2);
});

test('a search stopped by its time limit says so and is not cached', async ({ page }) => {
  let requests = 0;
  await page.route('**/api/analyze/position', (route) => {
    requests += 1;
    return route.fulfill({ json: { topMoves: moves, stoppedAtDepth: 6 } });
  });
  await page.setContent('<!doctype html><body></body>');
  await injectOverlay(page);
  await useStartFen(page);
  await expect(page.locator('#pawnforge-hint')).toContainText('time limit at depth 6 of 8');
  await page.evaluate(() => { window.__PAWNFORGE_FEN__ = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'; });
  const before = requests;
  await page.getByRole('button', { name: 'Follow board' }).click();
  await expect.poll(() => requests).toBe(before + 1);
});

test('checkmate and stalemate are named', async ({ page }) => {
  let bestEvalCp = -100000;
  await page.route('**/api/analyze/position', (route) => route.fulfill({ json: { topMoves: [], bestEvalCp } }));
  await page.setContent('<!doctype html><body></body>');
  await injectOverlay(page);
  await useStartFen(page);
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('Checkmate');
  bestEvalCp = 0;
  await page.locator('#pawnforge-analyze').click();
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('Stalemate');
});

test('changing one setting leaves settings changed in another tab alone', async ({ page }) => {
  await page.setContent('<!doctype html><body></body>');
  await fakeExtension(page, { depth: 8 });
  await injectOverlay(page);
  await expect(page.locator('#pawnforge-depth')).toHaveValue('8');
  await page.evaluate(() => { window.stored.depth = 20; });
  await page.locator('#pawnforge-only-my-turn').check();
  expect(await page.evaluate(() => window.stored)).toMatchObject({ depth: 20, onlyMyTurn: true });
});

test('the panel stays a one-line bar until a board appears, and keeps settings folded', async ({ page }) => {
  await routeAnalysis(page);
  await page.setContent('<!doctype html><body>News</body>');
  await injectOverlay(page, { open: false });
  await expect(page.locator('#pawnforge-mini-summary')).toHaveText('No board');
  await expect(page.locator('#pawnforge-hud-body')).toBeHidden();
  await chessComFixture(page);
  // setContent replaced the document, so load the overlay again beside a board.
  await page.evaluate(() => { globalThis.__pawnforge_overlay_loaded = false; });
  await injectOverlay(page, { open: false });
  await expect(page.locator('#pawnforge-hud-body')).toBeVisible();
  await expect(page.locator('#pawnforge-depth')).toBeHidden();
  await expect(page.locator('#pawnforge-analyze')).toBeVisible();
  // The board going away for good folds the panel again.
  await page.evaluate(() => document.querySelector('.board').remove());
  await expect(page.locator('#pawnforge-hud-body')).toBeHidden({ timeout: 5000 });
});

test('moves are shown in standard notation when the server sends it', async ({ page }) => {
  await page.route('**/api/analyze/position', (route) => route.fulfill({ json: { topMoves: moves } }));
  await page.setContent('<!doctype html><body></body>');
  await injectOverlay(page);
  await useStartFen(page);
  await expect(page.locator('.pawnforge-candidate-move')).toHaveText(['Nf3', 'e4']);
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('Nf3 Nc6');
  await expect(page.locator('#pawnforge-mini-summary')).toHaveText('Nf3 +0.30');
});

test('a hidden tab waits until it is shown before using the engine', async ({ page }) => {
  const fens = await routeAnalysis(page);
  await chessComFixture(page);
  await page.evaluate((fen) => {
    window.__PAWNFORGE_FEN__ = fen;
    window.tabHidden = true;
    Object.defineProperty(document, 'hidden', { get: () => window.tabHidden });
  }, blackToMove);
  await injectOverlay(page);
  await page.waitForTimeout(500);
  expect(fens).toEqual([]);
  await page.evaluate(() => {
    window.tabHidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => fens).toEqual([blackToMove]);
});

test('the coach switch shows keyboard focus, and reduced motion stops the pulse', async ({ page }) => {
  await routeAnalysis(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await chessComFixture(page);
  await injectOverlay(page);
  await page.locator('#pawnforge-approximate').check();
  const origin = page.locator('[data-pawnforge-pointer="origin"]');
  await expect(origin).toBeVisible();
  expect(await origin.evaluate((element) => getComputedStyle(element).animationName)).toBe('none');
  await page.locator('#pawnforge-minimize').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('#pawnforge-coach-switch')).toBeFocused();
  expect(await page.locator('.pawnforge-slider').evaluate((element) => getComputedStyle(element).outlineStyle)).toBe('solid');
});
