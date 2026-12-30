import { test, expect } from '@playwright/test';
import { injectOverlay } from './overlay-fixture.js';
import { readFile } from 'node:fs/promises';
import { Chess } from '../../vendor/chess.js';
import { connect } from 'node:net';
const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const afterE4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
async function load(page) {
  // Every library is served by PawnForge itself, so any outside request is a regression.
  await page.route(url => !['127.0.0.1', 'localhost'].includes(url.hostname), r => r.abort());
  await page.goto('/');
  await expect(page.locator('#board img')).toHaveCount(32);
}
async function drag(page, from, to) {
  // chessboard.js animates moves with floating pieces on <body>; a press that lands on one never starts a drag.
  await expect(page.locator('body > img:visible')).toHaveCount(0);
  await page.locator('#board').evaluate(el => el.scrollIntoView({ block: 'center' }));
  const a = await page.locator(`#board .square-${from}`).boundingBox();
  const b = await page.locator(`#board .square-${to}`).boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  await page.mouse.up();
}

test('valid FEN updates both board and game; invalid drags snap back', async ({ page }) => {
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await load(page);
  await page.locator('#fenInput').fill(afterE4);
  await page.locator('#loadFenBtn').click();
  await expect(page.locator('#board .square-e4 img')).toHaveCount(1);
  await drag(page, 'e7', 'e4');
  await expect(page.locator('#fenInput')).toHaveValue(afterE4);
  await expect(page.locator('#board .square-e7 img')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('opens the overlay position in Move Explorer with a separate saved history', async ({ page, context }) => {
  await load(page);
  await page.locator('#fenInput').fill(afterE4);
  await page.locator('#loadFenBtn').click();
  await expect(page.locator('#board .square-e4 img')).toHaveCount(1);

  const fen = 'rnbqkbnr/ppp1pppp/8/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3';
  await injectOverlay(page);
  await page.locator('#pawnforge-endpoint').fill('http://127.0.0.1:4189/api/analyze/position');
  await page.locator('#pawnforge-save-endpoint').click();
  await page.locator('#pawnforge-fen').fill(fen);
  await page.locator('#pawnforge-use-fen').click();

  const opening = context.waitForEvent('page');
  await page.getByRole('button', { name: 'Open in PawnForge' }).click();
  const opened = await opening;
  await expect(opened.locator('#fenInput')).toHaveValue(fen);
  await expect(opened.locator('[data-tab="explorer"]')).toHaveAttribute('aria-selected', 'true');
  expect(new URL(opened.url()).search).toBe('');
  expect(await opened.evaluate(() => window.opener === null)).toBe(true);

  const moved = new Chess(fen);
  moved.move('exd6');
  await drag(opened, 'e5', 'd6');
  await expect(opened.locator('#fenInput')).toHaveValue(moved.fen());
  await opened.reload();
  await expect(opened.locator('#fenInput')).toHaveValue(moved.fen());
  await opened.close();
  await page.reload();
  await expect(page.locator('#fenInput')).toHaveValue(afterE4);
});

test('history replay preserves the move sequence used for opening detection', async ({ page }) => {
  await load(page);
  await drag(page, 'e2', 'e4');
  await drag(page, 'e7', 'e5');
  await page.locator('#moveNavPrev').click();
  await expect(page.locator('#fenInput')).toHaveValue(afterE4);
  await page.locator('[data-tab="opening"]').click();
  const request = page.waitForRequest(r => r.url().includes('/api/opening?moves=e4'));
  await page.locator('#openingBtn').click(); await request;
});

test('turning sparring off discards a delayed engine move', async ({ page }) => {
  await load(page);
  let release; const gate = new Promise(r => { release = r; });
  let requested; const started = new Promise(r => { requested = r; });
  await page.route('**/api/play/move', async route => {
    requested(); await gate;
    await route.fulfill({ json: { uci: 'e7e5', evalCp: 0 } }).catch(() => {});
  });
  await page.locator('.sparring-toggle-label').click();
  await drag(page, 'e2', 'e4'); await started;
  await page.locator('.sparring-toggle-label').click(); release();
  await expect(page.locator('#fenInput')).toHaveValue(afterE4);
  await page.waitForTimeout(200);
  await expect(page.locator('#board .square-e7 img')).toHaveCount(1);
});

test('query parameters work and foreign origins/hosts are rejected', async ({ request }) => {
  expect((await request.get('/?embed=1&coach=1')).status()).toBe(200);
  for (const path of ['/server.js', '/package.json', '/src/../server.js', '/src/%2F..%2Fserver.js', '/src/unknown.js']) {
    expect((await request.get(path)).status()).toBe(404);
  }

  expect((await request.get('/api/status', { headers: { Origin: 'https://example.org' } })).status()).toBe(403);
  expect((await request.get('/api/status', { headers: { Host: 'example.org:4189' } })).status()).toBe(403);
  expect((await request.get('/api/status')).headers()['access-control-allow-origin']).toBeUndefined();
});

test('real engine returns legal moves and completes explorer streaming', async ({ request }) => {
  const response = await request.post('/api/analyze/position', { data: { fen: start, settings: { depth: 4, multiPv: 1 } } });
  expect(response.ok()).toBeTruthy();
  expect((await response.json()).topMoves[0].uci).toMatch(/^[a-h][1-8][a-h][1-8]/);
  const stream = await request.post('/api/analyze/all-moves', { data: { fen: start, settings: { depth: 6 } } });
  const streamText = await stream.text();
  expect(streamText).toContain('"legalMoveCount":20');
  // Progress is reported per completed search depth, ending at the requested depth.
  expect(streamText).toContain('"depth":6,"targetDepth":6');
  const review = await request.post('/api/analyze/game', { data: { fenSequence: [afterE4], preMoveSequence: [start], moves: ['e4'], settings: { depth: 4 } } });
  expect(review.ok()).toBeTruthy();
  expect((await review.json()).plies[0]).toMatchObject({ san: 'e4', fen: afterE4 });
  const invalid = await request.post('/api/analyze/position', { data: { fen: start.replace(' w ', ' x ') } });
  expect(invalid.status()).toBe(400);

});

test('DOM overlay requires opting into approximate analysis', async ({ page }) => {
  await load(page);
  await page.locator('#fenInput').evaluate(el => el.remove());
  await page.locator('#board').evaluate(el => { el.dataset.turn = 'w'; });
  await injectOverlay(page);
  await expect(page.locator('#pawnforge-hud-msg')).toContainText('Press Analyze');
  await page.locator('#pawnforge-endpoint').fill('http://127.0.0.1:4189/api/analyze/position');
  await page.locator('#pawnforge-save-endpoint').click();
  await page.locator('#pawnforge-approximate').check();
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible({ timeout: 20000 });
  await expect(page.locator('#pawnforge-hud')).toContainText('castling and en passant disabled');
});

test('overlay keeps an endpoint entered before stored settings finish loading', async ({ page }) => {
  await load(page);
  await page.evaluate(() => {
    const stored = { endpoint: 'http://127.0.0.1:9/api/analyze/position', sideMode: 'b' };
    window.releaseStoredSettings = null;
    window.chrome = {
      runtime: { id: 'test', sendMessage: async () => ({ error: 'offline' }) },
      storage: { local: {
        get: () => new Promise(resolve => { window.releaseStoredSettings = () => resolve(stored); }),
        set: async () => {}
      } }
    };
  });
  await injectOverlay(page);
  const typed = 'http://127.0.0.1:4189/api/analyze/position';
  await page.locator('#pawnforge-endpoint').fill(typed);
  await page.locator('#pawnforge-side').selectOption('w');
  await page.evaluate(() => window.releaseStoredSettings());
  await expect(page.locator('#pawnforge-side')).toHaveValue('w');
  await expect(page.locator('#pawnforge-endpoint')).toHaveValue(typed);
  await page.locator('#pawnforge-save-endpoint').click();
  await expect(page.locator('#pawnforge-hud-msg')).not.toContainText('Use http://');
  await expect(page.locator('#pawnforge-endpoint')).toHaveValue(typed);
});

test('a custom Black-to-move PGN attributes mistakes and move numbers correctly', async ({ page }) => {
  await load(page);
  await page.route('**/api/analyze/game', async route => {
    const body = route.request().postDataJSON();
    await route.fulfill({ json: {
      opening: { eco: 'A00', name: 'Custom position', bookPlyRange: [0, 0] },
      plyCount: 1, turningPoints: [1],
      plies: [{ ply: 1, san: body.moves[0], fen: body.fenSequence[0], evalCp: 0, deltaCp: 200, category: { key: 'mistake', label: 'Mistake' } }]
    } });
  });
  await page.locator('[data-tab="game-review"]').click();
  await page.locator('#pgnInput').fill(`[SetUp "1"]\n[FEN "${afterE4}"]\n\n1... e5 *`);
  await page.locator('#analyzeGameBtn').click();
  await expect(page.locator('#gameMoveList')).toContainText('1...');
  await expect(page.locator('.summary-card').filter({ hasText: 'Black ACPL' })).toContainText('200.0');
  await expect(page.locator('.summary-card').filter({ hasText: 'White ACPL' })).toContainText('0');
  await expect(page.locator('.quality-table tr').filter({ hasText: 'Mistake' }).locator('td')).toHaveText(['Mistake', '0', '1']);
  await expect(page.locator('.quality-table tr').filter({ hasText: 'Best' }).locator('td')).toHaveText(['Best', '0', '0']);
  await page.locator('.game-move').click();
  await expect(page.locator('#board .square-e5 img')).toHaveCount(1);
  await expect(page.locator('#moveList')).toContainText('1...');
});

test('a newer review keeps its own FEN sequence when an older request resolves', async ({ page }) => {
  await load(page);
  let release; const old = new Promise(r => { release = r; });
  let requested; const started = new Promise(r => { requested = r; });
  await page.route('**/api/analyze/game', async route => {
    const body = route.request().postDataJSON();
    if (body.moves[0] === 'e4') { requested(); await old; }
    await route.fulfill({ json: {
      opening: { eco: 'A00', name: 'Test', bookPlyRange: [1, 1] }, plyCount: 1, turningPoints: [],
      plies: [{ ply: 1, san: body.moves[0], fen: body.fenSequence[0], evalCp: 0, deltaCp: 0, category: { key: 'best', label: 'Best' } }]
    } }).catch(() => {});
  });
  await page.locator('[data-tab="game-review"]').click();
  await page.locator('#pgnInput').fill('1. e4 *'); await page.locator('#analyzeGameBtn').click(); await started;
  await page.locator('#pgnInput').fill('1. d4 *'); await page.locator('#analyzeGameBtn').click();
  await expect(page.locator('.game-move')).toHaveText('d4'); release();
  await page.locator('.game-move').click();
  await expect(page.locator('#board .square-d4 img')).toHaveCount(1);
  await expect(page.locator('#board .square-e2 img')).toHaveCount(1);
});

test('coach and sparring toggles are keyboard accessible; mobile has no horizontal overflow', async ({ page }) => {
  await load(page);
  await page.locator('#sparringToggle').focus();
  await page.keyboard.press('Space');
  await expect(page.locator('#sparringToggle')).toBeChecked();
  await page.keyboard.press('Space');
  await expect(page.locator('#sparringToggle')).not.toBeChecked();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, overflowing: [...document.querySelectorAll('body *')].filter(el => el.getBoundingClientRect().right > innerWidth + 1).slice(0, 8).map(el => `${el.tagName}.${el.className}`) }))).toMatchObject({ width: 390, scroll: 390 });
  await page.screenshot({ path: 'test-results/pawnforge-mobile.png', fullPage: true });
});


test('overlay polling does not discard an analysis slower than its poll interval', async ({ page }) => {
  await load(page);
  let requests = 0;
  await page.route('**/api/analyze/position', async route => {
    requests += 1;
    await new Promise(resolve => setTimeout(resolve, 1800));
    await route.fulfill({ json: { topMoves: [{ uci: 'e2e4', evalCp: 20 }] } });
  });
  await injectOverlay(page);
  await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();
  expect(requests).toBe(1);
});

test('undo takes back the engine reply in sparring and never wipes history from the start position', async ({ page }) => {
  await load(page);
  await page.route('**/api/play/move', route => route.fulfill({ json: { uci: 'e7e5', evalCp: 0 } }));
  await page.locator('.sparring-toggle-label').click();
  await drag(page, 'e2', 'e4');
  await expect(page.locator('#moveList .move-san')).toHaveText(['e4', 'e5']);
  await page.locator('#undoBtn').click();
  await expect(page.locator('#fenInput')).toHaveValue(start);
  await expect(page.locator('#moveList .move-san')).toHaveCount(0);

  await page.locator('.sparring-toggle-label').click();
  await expect(page.locator('#sparringToggle')).not.toBeChecked();
  await expect(page.locator('#board .square-e2 img')).toHaveCount(1); // undo animation finished
  await expect(page.locator('#board .square-e5 img')).toHaveCount(0);
  await drag(page, 'e2', 'e4');
  await expect(page.locator('#moveList .move-san')).toHaveText(['e4']);
  await page.locator('#moveNavStart').click();
  await page.locator('#undoBtn').click();
  await expect(page.locator('#moveList .move-san')).toHaveText(['e4']);
});

test('a FEN without move counters is normalised before numbering moves', async ({ page }) => {
  await load(page);
  await page.locator('#fenInput').fill('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq');
  await page.locator('#fenInput').press('Enter');
  await expect(page.locator('#fenInput')).toHaveValue(afterE4);
  await drag(page, 'e7', 'e5');
  await expect(page.locator('#moveList')).toContainText('1...');
  await expect(page.locator('#moveList')).not.toContainText('NaN');
  await page.locator('#fenInput').fill('not a fen');
  await page.locator('#loadFenBtn').click();
  await expect(page.locator('#fenError')).toBeVisible();
  await expect(page.locator('#board .square-e5 img')).toHaveCount(1);
});

test('real-engine workflows render analysis, coach, explorer filters and a complete game review', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await load(page);
  await page.locator('#depthSelect').selectOption('8');
  await page.locator('#analyzePositionBtn').click();
  await expect(page.locator('.pv-line')).toHaveCount(3);
  await page.locator('.pv-line').first().click();
  await expect(page.locator('#moveList .move-san')).toHaveCount(1);
  await page.locator('#resetBtn').click();

  await page.locator('.coach-toggle-label').click();
  await expect(page.locator('.coach-candidate-pill')).toHaveCount(5);
  await expect(page.locator('.coach-candidate-pill .pill-rank')).toHaveText(['#1', '#2', '#3', '#4', '#5']);
  await page.locator('#applyCoachMoveBtn').click();
  await expect(page.locator('#moveList .move-san')).toHaveCount(1);
  await page.locator('.coach-toggle-label').click();
  await page.locator('#resetBtn').click();

  await page.locator('[data-tab="explorer"]').click();
  await page.locator('#explorerDepthSelect').selectOption('8');
  await page.locator('#analyzeAllMovesBtn').click();
  await expect(page.locator('#allMovesTable tbody tr')).toHaveCount(20);
  await page.locator('#allMovesTable').focus();
  await expect(page.locator('#allMovesTable')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect.poll(() => page.locator('#allMovesTable').evaluate(table => table.scrollTop)).toBeGreaterThan(0);
  await page.locator('.piece-badge[title="Show only knight moves"]').click();
  await expect(page.locator('#allMovesTable tbody tr')).toHaveCount(4);
  await page.locator('.piece-badge[title="Show only knight moves"]').click();
  await page.locator('#filterPiece').selectOption('captures');
  await expect(page.locator('#allMovesTable')).toContainText('No moves match');
  await page.locator('#filterPiece').selectOption('');
  await page.locator('#sortMoves').selectOption('piece');
  await expect(page.locator('#allMovesTable .move-cell').first()).toContainText('N');

  await page.locator('[data-tab="opening"]').click();
  await page.locator('#openingBtn').click();
  await page.locator('.continuation-row').filter({ has: page.locator('.continuation-move', { hasText: /^e4$/ }) }).click();
  await expect(page.locator('#fenInput')).toHaveValue(afterE4);
  await expect(page.locator('#openingResult')).toContainText("King's Pawn Game");

  await page.locator('[data-tab="game-review"]').click();
  await page.locator('#gameDepthSelect').selectOption('8');
  await page.locator('#pgnInput').fill('1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0');
  await page.locator('#analyzeGameBtn').click();
  await expect(page.locator('.game-move')).toHaveCount(7);
  await expect(page.locator('#gameSummary')).toContainText('7 plies');
  await page.locator('#navLast').click();
  await expect(page.locator('#evalDisplay')).toHaveText('#');
  await expect(page.locator('#board .square-f7 img')).toHaveAttribute('data-piece', 'wQ');
  await page.locator('#navPrev').click();
  await expect(page.locator('#board .square-h5 img')).toHaveAttribute('data-piece', 'wQ');
  await page.locator('#navLast').click();

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.screenshot({ path: `test-results/review-${width}.png`, fullPage: true });
  }
  expect(errors).toEqual([]);
});

test('a failed replacement PGN review clears the previous summary and graph', async ({ page }) => {
  await load(page);
  await page.locator('[data-tab="game-review"]').click();
  await page.locator('#pgnInput').fill('1. e4 e5 *');
  await page.locator('#analyzeGameBtn').click();
  await expect(page.locator('#gameSummary')).toBeVisible();
  await page.locator('#pgnInput').fill('not a chess game');
  await page.locator('#analyzeGameBtn').click();
  await expect(page.locator('#gameMoveList')).toContainText('Could not read the PGN');
  await expect(page.locator('#gameSummary')).toBeHidden();
  await expect(page.locator('#evalGraphContainer')).toBeHidden();
});

test('resetting during a PGN review dismisses its cancelled progress indicator', async ({ page }) => {
  await load(page);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/analyze/game', async route => {
    await gate;
    await route.abort().catch(() => {});
  });
  await page.locator('[data-tab="game-review"]').click();
  await page.locator('#pgnInput').fill('1. e4 e5 *');
  const requested = page.waitForRequest('**/api/analyze/game');
  await page.locator('#analyzeGameBtn').click();
  await requested;
  await expect(page.locator('#gameProgress')).toBeVisible();
  await page.locator('#resetBtn').click();
  release();
  await expect(page.locator('#gameProgress')).toBeHidden();
  await expect(page.locator('#fenInput')).toHaveValue(start);
});

for (const action of ['reset', 'load FEN']) {
  test(`${action} clears a completed review and its keyboard navigation`, async ({ page }) => {
    await load(page);
    await page.locator('[data-tab="game-review"]').click();
    await page.locator('#gameDepthSelect').selectOption('8');
    await page.locator('#pgnInput').fill('1. d4 d5 *');
    await page.locator('#analyzeGameBtn').click();
    await expect(page.locator('.game-move')).toHaveCount(2);
    await page.locator('#navLast').click();
    const expectedFen = action === 'reset' ? start : afterE4;
    if (action === 'reset') await page.locator('#resetBtn').click();
    else {
      await page.locator('#fenInput').fill(expectedFen);
      await page.locator('#loadFenBtn').click();
    }
    await expect(page.locator('#fenInput')).toHaveValue(expectedFen);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#fenInput')).toHaveValue(expectedFen);
    await expect(page.locator('#gameSummary')).toBeHidden();
    await expect(page.locator('#evalGraphContainer')).toBeHidden();
    await expect(page.locator('#gameMoveList')).toBeHidden();
    await page.reload();
    await expect(page.locator('#fenInput')).toHaveValue(expectedFen);
    await expect(page.locator('#moveList .move-san')).toHaveCount(0);
  });
}

test('the final reviewed position resumes sparring without playing over earlier review plies', async ({ page }) => {
  await load(page);
  const searchedPositions = [];
  await page.route('**/api/play/move', route => {
    searchedPositions.push(route.request().postDataJSON().fen);
    return route.fulfill({ json: { uci: 'b8c6', evalCp: 0 } });
  });
  await page.locator('.sparring-toggle-label').click();
  await page.locator('[data-tab="game-review"]').click();
  await page.locator('#gameDepthSelect').selectOption('8');
  await page.locator('#pgnInput').fill('1. e4 e5 2. Nf3 *');
  await page.locator('#analyzeGameBtn').click();
  await expect(page.locator('.game-move')).toHaveCount(3);
  await page.locator('#navFirst').click();
  await expect(page.locator('#fenInput')).toHaveValue(afterE4);
  await page.locator('#navLast').click();
  await expect(page.locator('#moveList .move-san')).toHaveText(['e4', 'e5', 'Nf3', 'Nc6']);
  expect(searchedPositions).toHaveLength(1);
  expect(searchedPositions[0]).not.toBe(afterE4);
});

test('opening continuations cannot play the engine turn during sparring', async ({ page }) => {
  await load(page);
  await page.locator('[data-tab="opening"]').click();
  await page.locator('#openingBtn').click();
  const continuation = page.locator('.continuation-row').filter({ has: page.locator('.continuation-move', { hasText: /^e4$/ }) });
  await expect(continuation).toBeVisible();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/play/move', async route => {
    await gate;
    await route.fulfill({ json: { uci: 'd2d4', evalCp: 0 } }).catch(() => {});
  });
  await page.locator('#sparringColor').selectOption('b');
  const requested = page.waitForRequest('**/api/play/move');
  await page.locator('.sparring-toggle-label').click();
  await requested;
  await continuation.click();
  const fenWhileThinking = await page.locator('#fenInput').inputValue();
  release();
  expect(fenWhileThinking).toBe(start);
  await expect(page.locator('#moveList .move-san')).toHaveText(['d4']);
});

test('terminal positions distinguish checkmate from stalemate with the real engine', async ({ request }) => {
  for (const [fen, score] of [
    ['7k/6Q1/6K1/8/8/8/8/8 b - - 0 1', -100000],
    ['7k/5Q2/6K1/8/8/8/8/8 b - - 0 1', 0]
  ]) {
    const response = await request.post('/api/analyze/position', { data: { fen, settings: { depth: 4, multiPv: 3 } } });
    expect(response.ok()).toBeTruthy();
    expect(await response.json()).toMatchObject({ bestEvalCp: score, topMoves: [] });
  }
});

test('a pawn can underpromote through the promotion picker, and Escape cancels it', async ({ page }) => {
  const promotable = '4k3/P7/8/8/8/8/8/4K3 w - - 0 1';
  await load(page);
  await page.locator('#fenInput').fill(promotable);
  await page.locator('#loadFenBtn').click();

  await drag(page, 'a7', 'a8');
  const picker = page.getByRole('dialog', { name: 'Choose a promotion piece' });
  await expect(picker).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Queen' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await expect(page.locator('#fenInput')).toHaveValue(promotable);
  await expect(page.locator('#board .square-a7 img')).toHaveCount(1);
  // chessboard.js ignores new drags until the snapback animation hides its floating piece.
  await expect(page.locator('body > img:visible')).toHaveCount(0);

  await drag(page, 'a7', 'a8');
  await picker.getByRole('button', { name: 'Knight' }).click();
  await expect(picker).toBeHidden();
  await expect(page.locator('#fenInput')).toHaveValue('N3k3/8/8/8/8/8/8/4K3 b - - 0 1');
  await expect(page.locator('#moveList')).toContainText('a8=N');
});

test('the played game downloads as PGN, including a custom start and the result', async ({ page }) => {
  await load(page);
  await drag(page, 'f2', 'f3');
  await drag(page, 'e7', 'e5');
  await drag(page, 'g2', 'g4');
  await drag(page, 'd8', 'h4');
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#downloadPgnBtn').click()]);
  expect(download.suggestedFilename()).toMatch(/^pawnforge-\d{4}-\d{2}-\d{2}\.pgn$/);
  const pgn = await readFile(await download.path(), 'utf8');
  expect(pgn).toContain('[Event "PawnForge analysis"]');
  expect(pgn).toContain('[Result "0-1"]');
  expect(pgn).toContain('1. f3 e5 2. g4 Qh4# 0-1');

  await page.locator('#fenInput').fill('4k3/P7/8/8/8/8/8/4K3 w - - 0 1');
  await page.locator('#loadFenBtn').click();
  const [custom] = await Promise.all([page.waitForEvent('download'), page.locator('#downloadPgnBtn').click()]);
  const customPgn = await readFile(await custom.path(), 'utf8');
  expect(customPgn).toContain('[SetUp "1"]');
  expect(customPgn).toContain('[FEN "4k3/P7/8/8/8/8/8/4K3 w - - 0 1"]');
});

test('the board history and selected move survive a reload; a corrupt save starts fresh', async ({ page }) => {
  await load(page);
  await drag(page, 'e2', 'e4');
  await drag(page, 'e7', 'e5');
  await page.locator('#moveNavPrev').click();
  await expect(page.locator('#fenInput')).toHaveValue(afterE4);

  await page.reload();
  await expect(page.locator('#board img')).toHaveCount(32);
  await expect(page.locator('#moveList .move-san')).toHaveText(['e4', 'e5']);
  await expect(page.locator('#moveList .move-san.active')).toHaveText('e4');
  await expect(page.locator('#fenInput')).toHaveValue(afterE4);
  await expect(page.locator('#board .square-e4 img')).toHaveCount(1);
  await page.locator('#moveNavNext').click();
  await expect(page.locator('#board .square-e5 img')).toHaveCount(1);

  await page.evaluate(() => localStorage.setItem('pawnforge_session', JSON.stringify({ initialFen: 'not a fen', moves: [{ from: 'e2', to: 'e5' }], ply: 0 })));
  await page.reload();
  await expect(page.locator('#board img')).toHaveCount(32);
  await expect(page.locator('#fenInput')).toHaveValue(start);
  await expect(page.locator('#moveList .move-san')).toHaveCount(0);
});

test('position analysis draws arrows for the top moves when the coach is off', async ({ page }) => {
  await load(page);
  await page.route('**/api/analyze/position', route => route.fulfill({ json: {
    bestEvalCp: 30,
    topMoves: [{ uci: 'e2e4', evalCp: 30, pv: 'e2e4' }, { uci: 'd2d4', evalCp: 25, pv: 'd2d4' }, { uci: 'g1f3', evalCp: 20, pv: 'g1f3' }]
  } }));
  await page.locator('#analyzePositionBtn').click();
  await expect(page.locator('#boardArrowOverlay path')).toHaveCount(3);
  // The best move is drawn last so it sits on top of the others.
  await expect(page.locator('#boardArrowOverlay path').last()).toHaveClass('coach-arrow-path');
  await drag(page, 'e2', 'e4');
  await expect(page.locator('#boardArrowOverlay path')).toHaveCount(0);
});

test('recent games can be imported by username and loaded for review', async ({ page }) => {
  await load(page);
  const game = { variant: 'standard', pgn: '[White "alice"]\n[Black "bob"]\n[Result "1-0"]\n[UTCDate "2026.09.20"]\n\n1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0' };
  let requested = '';
  await page.route('https://lichess.org/api/games/user/**', route => {
    requested = route.request().url();
    return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, contentType: 'application/x-ndjson', body: `${JSON.stringify(game)}\n` });
  });
  await page.locator('[data-tab="game-review"]').click();
  await page.getByRole('textbox', { name: 'Username' }).fill('alice');
  await page.getByRole('textbox', { name: 'Username' }).press('Enter');
  const result = page.getByRole('button', { name: /alice vs bob/ });
  await expect(result).toContainText('1-0 · 2026-09-20');
  expect(requested).toContain('/api/games/user/alice?max=10');
  await result.click();
  await expect(page.locator('#pgnInput')).toHaveValue(game.pgn);
  await expect(page.locator('#analyzeGameBtn')).toBeFocused();

  await page.route('https://lichess.org/api/games/user/**', route => route.fulfill({ status: 429, headers: { 'access-control-allow-origin': '*' }, body: '{}' }));
  await page.locator('#importGamesBtn').click();
  await expect(page.locator('#importStatus')).toContainText('rate limiting');
  await expect(page.locator('#importResults')).toBeHidden();
});

test('returning to the latest position resumes a cancelled sparring reply', async ({ page }) => {
  await load(page);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let requests = 0;
  await page.route('**/api/play/move', async route => {
    requests += 1;
    if (requests === 1) await gate;
    await route.fulfill({ json: { uci: 'e7e5', evalCp: 0 } }).catch(() => {});
  });
  await page.locator('.sparring-toggle-label').click();
  await drag(page, 'e2', 'e4');
  await expect.poll(() => requests).toBe(1);
  await page.locator('#moveNavEnd').click();
  await expect(page.locator('#fenInput')).toHaveValue(/4p3\/4P3.* w /);
  expect(requests).toBe(2);
  release();
  await expect(page.locator('#moveList .move-san')).toHaveText(['e4', 'e5']);
});

test('an incomplete explorer stream reports an error and permits retry', async ({ page }) => {
  await load(page);
  await page.route('**/api/analyze/all-moves', route => route.fulfill({
    contentType: 'text/event-stream', body: 'data: {"type":"partial","progress":0.05}\n\n'
  }));
  await page.locator('[data-tab="explorer"]').click();
  await page.locator('#analyzeAllMovesBtn').click();
  await expect(page.locator('#allMovesTable')).toContainText('stream ended before analysis finished');
  await expect(page.locator('#explorerProgress')).toBeHidden();
  await page.unroute('**/api/analyze/all-moves');
  await page.locator('#analyzeAllMovesBtn').click();
  await expect(page.locator('#engineStatus')).toContainText('Explorer complete', { timeout: 20000 });
});

test('copy feedback waits for clipboard success and exposes failures', async ({ page }) => {
  await load(page);
  await page.evaluate(() => {
    window.copiedValues = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: text => new Promise((resolve, reject) => { window.finishCopy = success => {
        if (success) { window.copiedValues.push(text); resolve(); }
        else reject(new Error('Denied'));
      }; })
    } });
  });
  for (const id of ['copyFenBtn', 'copyPgnBtn']) {
    await page.locator(`#${id}`).click();
    await expect(page.locator(`#${id}`)).not.toHaveAttribute('title', 'Copied');
    await page.evaluate(() => window.finishCopy(false));
    await expect(page.locator('#copyStatus')).toContainText('Copy failed');
    await expect(page.locator(`#${id}`)).not.toHaveAttribute('title', 'Copied');
    await page.locator(`#${id}`).click();
    await page.evaluate(() => window.finishCopy(true));
    await expect(page.locator(`#${id}`)).toHaveAttribute('title', 'Copied');
  }
  const values = await page.evaluate(() => window.copiedValues);
  expect(values[0]).toBe(start);
  expect(values[1]).toContain('[Event "PawnForge analysis"]');
});

test('invalid positions never replace the board and every engine endpoint rejects them', async ({ page, request }) => {
  await load(page);
  const fen = '4k3/8/8/8/8/8/4R3/4K3 w - - 0 1';
  await page.locator('#fenInput').fill(fen);
  await page.locator('#loadFenBtn').click();
  await expect(page.locator('#fenError')).toContainText('cannot leave its king in check');
  await expect(page.locator('#board img')).toHaveCount(32);
  for (const endpoint of ['position', 'all-moves', 'game']) {
    const response = await request.post(`/api/analyze/${endpoint}`, { data: { fen, fenSequence: [fen] } });
    expect(response.status()).toBe(400);
    expect((await response.json()).error).toContain('Invalid FEN');
  }
  await page.locator('#analyzePositionBtn').click();
  await expect(page.locator('.pv-line').first()).toBeVisible();
});

test('superseded analysis and disabled coach requests are aborted', async ({ page }) => {
  await page.addInitScript(() => {
    const original = window.fetch;
    window.abortedSearches = 0;
    window.fetch = (url, options) => {
      if (url === '/api/analyze/position') options?.signal?.addEventListener('abort', () => { window.abortedSearches += 1; });
      return original(url, options);
    };
  });
  await load(page);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let requests = 0;
  await page.route('**/api/analyze/position', async route => {
    requests += 1;
    await gate;
    await route.fulfill({ json: { topMoves: [{ uci: 'e2e4', evalCp: 20, pv: 'e2e4' }], bestEvalCp: 20 } }).catch(() => {});
  });
  await page.locator('#analyzePositionBtn').click();
  await expect.poll(() => requests).toBe(1);
  await page.locator('#analyzePositionBtn').click();
  await expect.poll(() => requests).toBe(2);
  await expect.poll(() => page.evaluate(() => window.abortedSearches)).toBe(1);
  await page.locator('#resetBtn').click();
  await expect.poll(() => page.evaluate(() => window.abortedSearches)).toBe(2);
  await page.locator('.coach-toggle-label').click();
  await expect.poll(() => requests).toBe(3);
  await page.locator('.coach-toggle-label').click();
  await expect.poll(() => page.evaluate(() => window.abortedSearches)).toBe(3);
  release();
  await expect(page.locator('#coachCard')).toBeHidden();
  await expect(page.locator('.pv-line')).toHaveCount(0);
});

test('play mode sends the chosen strength and shows the lose-by picker only when throwing the game', async ({ page }) => {
  await load(page);
  const bodies = [];
  await page.route('**/api/play/move', route => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ json: { uci: bodies.length === 1 ? 'e7e5' : 'b8c6', evalCp: 0 } });
  });
  await expect(page.locator('#sparringLoseByField')).toBeHidden();
  await page.locator('#sparringLevel').selectOption('1900');
  await page.locator('.sparring-toggle-label').click();
  await drag(page, 'e2', 'e4');
  await expect(page.locator('#moveList .move-san')).toHaveText(['e4', 'e5']);
  expect(bodies[0]).toMatchObject({ mode: 'elo', elo: 1900, fen: afterE4 });

  await page.locator('#sparringLevel').selectOption('lose');
  await expect(page.locator('#sparringLoseByField')).toBeVisible();
  await page.locator('#sparringLoseBy').selectOption('40');
  await drag(page, 'g1', 'f3');
  await expect(page.locator('#moveList .move-san')).toHaveText(['e4', 'e5', 'Nf3', 'Nc6']);
  expect(bodies[1]).toMatchObject({ mode: 'lose', loseBy: 40, moveNumber: 2 });
});

test('play endpoint answers every mode with a legal move from the real engine', async ({ request }) => {
  const legalReplies = new Set(['a7a6', 'a7a5', 'b7b6', 'b7b5', 'c7c6', 'c7c5', 'd7d6', 'd7d5', 'e7e6', 'e7e5',
    'f7f6', 'f7f5', 'g7g6', 'g7g5', 'h7h6', 'h7h5', 'b8a6', 'b8c6', 'g8f6', 'g8h6']);
  for (const body of [{ mode: 'elo', elo: 1320 }, { mode: 'full' }, { mode: 'lose', loseBy: 30 }]) {
    const response = await request.post('/api/play/move', { data: { fen: afterE4, ...body } });
    expect(response.status()).toBe(200);
    const result = await response.json();
    expect(legalReplies.has(result.uci)).toBe(true);
    expect(typeof result.evalCp).toBe('number');
  }
  for (const data of [{ fen: afterE4, mode: 'elo', elo: 900 }, { fen: afterE4, mode: 'cheat' }, { fen: afterE4, mode: 'lose', loseBy: 5 }]) {
    expect((await request.post('/api/play/move', { data })).status()).toBe(400);
  }
});

test('real engine scores every legal move of one piece', async ({ request }) => {
  const knight = await request.post('/api/analyze/position', { data: { fen: start, settings: { depth: 6, square: 'g1' } } });
  expect(knight.ok()).toBe(true);
  const { square, moves } = await knight.json();
  expect(square).toBe('g1');
  expect(moves.map((move) => move.uci).toSorted((a, b) => a.localeCompare(b))).toEqual(['g1f3', 'g1h3']);
  for (const move of moves) expect(Number.isFinite(move.evalCp)).toBe(true);
  // A blocked piece has no moves, and anything that is not a square is rejected.
  const rook = await request.post('/api/analyze/position', { data: { fen: start, settings: { depth: 6, square: 'a1' } } });
  expect((await rook.json()).moves).toEqual([]);
  const invalid = await request.post('/api/analyze/position', { data: { fen: start, settings: { square: 'g1 searchmoves' } } });
  expect(invalid.status()).toBe(400);
});

test('game review shows accuracy, book exit and the better move, and turns blunders into puzzles', async ({ page }) => {
  await load(page);
  await page.evaluate(() => localStorage.removeItem('pawnforge.mistakePuzzles'));
  await page.locator('[data-tab="game-review"]').click();
  await expect(page.locator('#puzzleStartBtn')).toBeDisabled();
  // 3...Nf6?? allows Qxf7 mate; the real engine reviews it.
  await page.locator('#pgnInput').fill('1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0');
  await page.locator('#gameDepthSelect').selectOption('8');
  await page.locator('#analyzeGameBtn').click();
  await expect(page.locator('.summary-card').filter({ hasText: 'White accuracy' })).toContainText('%', { timeout: 30000 });
  await expect(page.locator('.summary-card').filter({ hasText: 'Black accuracy' })).toContainText('%');
  await expect(page.locator('.summary-card').filter({ hasText: 'Left book' }).locator('.value')).not.toHaveText('–');

  const blunder = page.locator('.game-move', { hasText: 'Nf6' });
  await expect(blunder).toHaveClass(/cat-blunder/);
  await expect(blunder).toHaveAttribute('title', /better: /);
  await blunder.click();
  await expect(page.locator('#gameMoveDetail')).toContainText('Blunder');
  await expect(page.locator('#gameMoveDetail')).toContainText('Better was');
  await expect(page.locator('#gameMoveDetail .detail-line')).toContainText('3...');

  // The blunder became a puzzle, kept in this browser.
  await expect(page.locator('#puzzleCount')).toContainText('to solve');
  const puzzles = await page.evaluate(() => JSON.parse(localStorage.getItem('pawnforge.mistakePuzzles')));
  const puzzle = puzzles.find((p) => p.played === '3... Nf6');
  expect(puzzle).toBeTruthy();
  await page.locator('#puzzleStartBtn').click();
  await expect(page.locator('#puzzleStatus')).toContainText('you played 3... Nf6');

  // Play puzzles in order until this one is on the board.
  for (let i = 0; i < puzzles.length && !(await page.locator('#puzzleStatus').textContent()).includes('3... Nf6'); i += 1) {
    await page.locator('#puzzleNextBtn').click();
  }
  // A wrong move snaps back; the solution is then shown and played.
  const wrong = puzzle.solution === 'a7a6' ? ['h7', 'h6'] : ['a7', 'a6'];
  await drag(page, wrong[0], wrong[1]);
  await expect(page.locator('#puzzleStatus')).toContainText('not the engine');
  await expect(page.locator(`#board .square-${wrong[0]} img`)).toHaveCount(1);
  await page.locator('#puzzleSolutionBtn').click();
  await expect(page.locator('#puzzleStatus')).toContainText(puzzle.solutionSan);
  await drag(page, puzzle.solution.slice(0, 2), puzzle.solution.slice(2, 4));
  await expect(page.locator('#puzzleStatus')).toContainText(`Correct: ${puzzle.solutionSan}`);
  expect((await page.evaluate(() => JSON.parse(localStorage.getItem('pawnforge.mistakePuzzles')))).find((p) => p.fen === puzzle.fen).solved).toBe(true);
});

// Replaces fetch for one API path with a stream the test feeds event by event.
async function controlledStream(page, path) {
  await page.evaluate((streamPath) => {
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (!String(url).includes(streamPath)) return original(url, options);
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          window.__push = (event) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          window.__end = () => controller.close();
        }
      });
      return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
    };
  }, path);
  return (event) => page.evaluate((e) => window.__push(e), event);
}

test('game review fills in move by move while the analysis streams', async ({ page }) => {
  await load(page);
  const push = await controlledStream(page, '/api/analyze/game');
  const replay = new Chess();
  const plies = ['e4', 'e5', 'Nf3'].map((san, i) => {
    replay.move(san);
    return { ply: i + 1, san, fen: replay.fen(), mover: i % 2 ? 'b' : 'w', evalCp: i % 2 ? 30 : -30, deltaCp: 0, accuracy: 100, category: { key: 'best', label: 'Best' }, bestMove: null };
  });
  await page.locator('[data-tab="game-review"]').click();
  await page.locator('#pgnInput').fill('1. e4 e5 2. Nf3 *');
  await page.locator('#analyzeGameBtn').click();

  // Every move is listed straight away, waiting for its analysis.
  await expect(page.locator('.game-move.pending')).toHaveCount(3);
  await push({ type: 'start', plyCount: 3 });
  await push({ type: 'ply', ply: plies[1] });
  await expect(page.locator('.game-move.pending')).toHaveCount(2);
  await expect(page.locator('.game-move', { hasText: 'e5' })).toHaveClass(/cat-best/);
  await expect(page.locator('#gameProgressText')).toHaveText('Analyzed 1 / 3 plies…');
  // An analysed move can already be opened; one still pending cannot.
  await expect(page.locator('.game-move', { hasText: 'Nf3' })).toBeDisabled();
  await page.locator('.game-move', { hasText: 'e5' }).click();
  await expect(page.locator('#board .square-e5 img')).toHaveCount(1);

  await push({ type: 'ply', ply: plies[0] });
  await push({ type: 'ply', ply: plies[2] });
  await push({ type: 'final', result: {
    opening: { eco: 'C40', name: "King's Knight Opening", bookPlyRange: [1, 3], bookExitPly: null, continuations: [] },
    accuracy: { white: 100, black: 100 }, plyCount: 3, plies, turningPoints: [], evalGraph: []
  } });
  await expect(page.locator('.game-move.pending')).toHaveCount(0);
  await expect(page.locator('.summary-card').filter({ hasText: 'White accuracy' })).toContainText('100%');
  await expect(page.locator('#gameProgress')).toBeHidden();
});

test('the explorer shows each depth\'s ranking before the search finishes', async ({ page }) => {
  await load(page);
  const push = await controlledStream(page, '/api/analyze/all-moves');
  const ranked = (best) => ['e2e4', 'd2d4', 'g1f3'].map((uci, i) => ({ uci, evalCp: best - i * 40, deltaCp: i * 40, category: { key: i ? 'good' : 'best', label: i ? 'Good' : 'Best' } }));
  await page.locator('[data-tab="explorer"]').click();
  await page.locator('#analyzeAllMovesBtn').click();
  await push({ type: 'partial', progress: 0.25, depth: 3, targetDepth: 12, moves: ranked(30) });
  // The ranking from depth 3 is already on screen while the search continues.
  await expect(page.locator('#allMovesTable tbody tr')).toHaveCount(3);
  await expect(page.locator('#explorerProgressText')).toContainText('depth 3 / 12');
  await expect(page.locator('#explorerProgress')).toBeVisible();
  await push({ type: 'final', result: { fen: 'x', depth: 12, moves: ranked(25), bestEvalCp: 25, legalMoveCount: 3 } });
  await expect(page.locator('#explorerProgress')).toBeHidden();
  await expect(page.locator('#allMovesTable tbody tr')).toHaveCount(3);
});

test('the review and explorer APIs stream progress from the real engine', async ({ request }) => {
  const replay = new Chess();
  const pre = [];
  const post = [];
  for (const san of ['e4', 'e5', 'Nf3', 'Nc6']) { pre.push(replay.fen()); replay.move(san); post.push(replay.fen()); }
  const body = { moves: ['e4', 'e5', 'Nf3', 'Nc6'], fenSequence: post, preMoveSequence: pre, settings: { depth: 6 } };
  const streamed = await request.post('/api/analyze/game', { data: { ...body, stream: true } });
  expect(streamed.headers()['content-type']).toContain('text/event-stream');
  const events = (await streamed.text()).split('\n\n').filter(Boolean).map((chunk) => JSON.parse(chunk.slice(6)));
  expect(events[0]).toEqual({ type: 'start', plyCount: 4 });
  expect(events.filter((e) => e.type === 'ply').map((e) => e.ply.ply).toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  expect(events.at(-1).type).toBe('final');
  // Without `stream` the same review comes back as one JSON document.
  const plain = await (await request.post('/api/analyze/game', { data: body })).json();
  expect(plain.plies.map((p) => p.san)).toEqual(events.at(-1).result.plies.map((p) => p.san));

  const explorer = await request.post('/api/analyze/all-moves', { data: { fen: start, settings: { depth: 5 } } });
  const partials = (await explorer.text()).split('\n\n').filter(Boolean).map((chunk) => JSON.parse(chunk.slice(6))).filter((e) => e.type === 'partial');
  expect(partials.length).toBeGreaterThan(0);
  expect(partials.at(-1).moves).toHaveLength(20);
  expect(partials.at(-1).moves[0].deltaCp).toBe(0);
});

test('a queued partial review cannot replace a stream error', async ({ page }) => {
  await load(page);
  await controlledStream(page, '/api/analyze/game');
  await page.locator('[data-tab="game-review"]').click();
  await page.locator('#pgnInput').fill('1. e4 *');
  await page.locator('#analyzeGameBtn').click();
  await expect(page.locator('.game-move.pending')).toHaveCount(1);
  await page.evaluate((fen) => {
    window.__push({ type: 'ply', ply: { ply: 1, san: 'e4', fen, evalCp: 0, category: { key: 'best', label: 'Best' }, bestMove: null } });
    window.__push({ type: 'error', error: 'Engine disconnected' });
  }, afterE4);
  await expect(page.locator('#gameMoveList')).toContainText('Engine disconnected');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator('#gameMoveList')).toContainText('Engine disconnected');
});

test('a request body split inside a multi-byte character is decoded intact', async () => {
  // Raw HTTP so the body can be sent in two writes that cut "é" (two bytes in UTF-8) in half.
  const fen = afterE4;
  const body = Buffer.from(JSON.stringify({ moves: ['Né4'], fenSequence: [fen], preMoveSequence: [start], settings: { depth: 2 } }));
  const cut = body.indexOf(Buffer.from('é')) + 1;
  const response = await new Promise((resolve, reject) => {
    const socket = connect(4189, '127.0.0.1', async () => {
      socket.write(`POST /api/analyze/game HTTP/1.1\r\nHost: 127.0.0.1:4189\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`);
      socket.write(body.subarray(0, cut));
      await new Promise((r) => setTimeout(r, 50));
      // Keep the socket open for the reply; the server closes it (Connection: close).
      socket.write(body.subarray(cut));
    });
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('end', () => resolve(text));
    socket.on('error', reject);
  });
  expect(response).toContain('200 OK');
  expect(JSON.parse(response.slice(response.indexOf('\r\n\r\n') + 4).replace(/^[0-9a-f]+\r\n/i, '').replace(/\r\n0\r\n\r\n$/, '')).plies[0].san).toBe('Né4');
});

test('arrow keys skip moves whose review is still streaming', async ({ page }) => {
  await load(page);
  const push = await controlledStream(page, '/api/analyze/game');
  const replay = new Chess();
  const plies = ['e4', 'e5', 'Nf3', 'Nc6'].map((san, i) => {
    replay.move(san);
    return { ply: i + 1, san, fen: replay.fen(), mover: i % 2 ? 'b' : 'w', evalCp: 0, deltaCp: 0, accuracy: 100, category: { key: 'best', label: 'Best' }, bestMove: null };
  });
  await page.locator('[data-tab="game-review"]').click();
  await page.locator('#pgnInput').fill('1. e4 e5 2. Nf3 Nc6 *');
  await page.locator('#analyzeGameBtn').click();
  await push({ type: 'ply', ply: plies[0] });
  await push({ type: 'ply', ply: plies[3] });
  await page.locator('.game-move', { hasText: 'e4' }).click();
  await expect(page.locator('.game-move.active')).toHaveText('e4');
  // e5 and Nf3 are still pending, so → goes straight to Nc6, and ← comes back to e4.
  await page.locator('#board').click({ position: { x: 1, y: 1 } }).catch(() => {});
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.game-move.active')).toHaveText('Nc6');
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('.game-move.active')).toHaveText('e4');
});

test('click-to-move shows legal targets and updates the captured material bar', async ({ page }) => {
  await load(page);
  await expect(page.locator('#materialBar')).toBeHidden();
  await page.locator('#board [data-square="e2"]').click();
  await expect(page.locator('#boardSquareHighlights .board-legal-dot')).toHaveCount(2);
  await page.locator('#board [data-square="e4"]').click();
  await expect(page.locator('#moveList')).toContainText('e4');
  await expect(page.locator('#boardSquareHighlights .board-legal-dot')).toHaveCount(0);

  await page.locator('#board [data-square="d7"]').click();
  await page.locator('#board [data-square="d5"]').click();
  await page.locator('#board [data-square="e4"]').click();
  await expect(page.locator('#boardSquareHighlights .board-legal-capture[data-legal-target="d5"]')).toHaveCount(1);
  await page.locator('#board [data-square="d5"]').click();
  await expect(page.locator('#moveList')).toContainText('exd5');
  await expect(page.locator('#materialBar')).toBeVisible();
  await expect(page.locator('#materialBar')).toContainText('+1');
});

test('position analysis streams intermediate depths and Show threat draws the opponent threat', async ({ page }) => {
  await load(page);
  const push = await controlledStream(page, '/api/analyze/position');
  await page.locator('#analyzePositionBtn').click();
  await push({
    type: 'partial',
    depth: 6,
    targetDepth: 12,
    result: { bestEvalCp: 25, topMoves: [{ uci: 'e2e4', evalCp: 25, pv: 'e2e4 e7e5' }] }
  });
  await expect(page.locator('#topMovesContainer')).toContainText('e4');
  await expect(page.locator('#engineStatus')).toContainText('depth 6/12');
  await push({
    type: 'final',
    result: { bestEvalCp: 35, topMoves: [{ uci: 'd2d4', evalCp: 35, pv: 'd2d4 d7d5' }] }
  }, { close: true });
  await expect(page.locator('#topMovesContainer')).toContainText('d4');

  // Reload to clear the controlledStream fetch stub, then verify Show threat.
  await load(page);
  await page.route('**/api/analyze/position', async (route) => {
    const body = route.request().postDataJSON();
    expect(body.fen.split(' ')[1]).toBe('b');
    await route.fulfill({ json: { bestEvalCp: 40, topMoves: [{ uci: 'e7e5', evalCp: 40, pv: 'e7e5' }] } });
  });
  await page.locator('#threatBtn').click();
  await expect(page.locator('#threatBanner')).toBeVisible();
  await expect(page.locator('#threatBanner')).toContainText('Black threatens e5');
  await expect(page.locator('#boardArrowOverlay .threat-arrow-path')).toHaveCount(1);
});

test('game review Next mistake button jumps directly between turning points', async ({ page }) => {
  await load(page);
  const replay = new Chess();
  const plies = ['e4', 'e5', 'Qh5', 'g6'].map((san, i) => {
    replay.move(san);
    const isBlunder = i === 3;
    return {
      ply: i + 1,
      san,
      fen: replay.fen(),
      mover: i % 2 ? 'b' : 'w',
      evalCp: isBlunder ? 450 : 0,
      deltaCp: isBlunder ? 450 : 10,
      accuracy: isBlunder ? 12 : 98,
      category: isBlunder ? { key: 'blunder', label: 'Blunder' } : { key: 'best', label: 'Best' },
      bestMove: isBlunder ? 'b8c6' : null
    };
  });
  await page.route('**/api/analyze/game', (route) => route.fulfill({
    json: {
      opening: { eco: 'C20', name: "King's Pawn Game", bookPlies: 2 },
      accuracy: { white: 98, black: 55 },
      plyCount: plies.length,
      plies,
      turningPoints: [plies[3]],
      evalGraph: plies.map((p) => ({ ply: p.ply, evalCp: p.evalCp }))
    }
  }));
  await page.locator('[data-tab="game-review"]').click();
  await page.locator('#pgnInput').fill('1. e4 e5 2. Qh5 g6 *');
  await page.locator('#analyzeGameBtn').click();
  await expect(page.locator('#navNextMistake')).toBeEnabled();
  await page.locator('#navNextMistake').click();
  await expect(page.locator('.game-move.active')).toHaveText('g6');
});

test('the server joins the overlay scripts into one file and adds standard notation', async ({ page, request }) => {
  await page.setContent('<!doctype html><body></body>');
  await page.addScriptTag({ content: await (await request.get('/overlay.js')).text() });
  await expect(page.locator('#pawnforge-hud')).toBeVisible();
  const reply = await request.post('/api/analyze/position', { data: { fen: start, settings: { depth: 6, multiPv: 1 } } });
  const [move] = (await reply.json()).topMoves;
  expect(move.sanLine.split(' ')[0]).toBe(move.san);
  expect(move.san).toMatch(/^(?:[a-h][34]|N[acfh]3)$/);
  // Mate in one: the check mark only exists in standard notation.
  const mate = await request.post('/api/analyze/position', { data: { fen: '6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1', settings: { depth: 6, multiPv: 1 } } });
  expect((await mate.json()).topMoves[0]).toMatchObject({ uci: 'a1a8', san: 'Ra8#' });
});
