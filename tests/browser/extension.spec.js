import { test, expect, chromium } from '@playwright/test';
import { resolve } from 'node:path';
import { openPanel } from './overlay-fixture.js';

test('unpacked extension reads the exact position from a chess.com board element', async () => {
  const extension = resolve('.');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });
  // Black to move with castling rights: only the page object reveals these, not the visible pieces.
  const fen = 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/3P1N2/PPP2PPP/RNBQK2R b KQkq - 0 4';
  try {
    const page = await context.newPage();
    // Mirrors chess.com: the board custom element exposes its game only to page scripts.
    await page.route('https://www.chess.com/**', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body>
      <wc-chess-board style="display:block;width:180px;height:180px"></wc-chess-board>
      <wc-chess-board id="main-board" style="position:absolute;left:220px;top:0;display:block;width:400px;height:400px"></wc-chess-board>
      <script>customElements.define('wc-chess-board', class extends HTMLElement {
        constructor() { super(); this.game = { getFEN: () => this.id === 'main-board' ? ${JSON.stringify(fen)} : 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1' }; }
      });</script></body></html>` }));
    await page.goto('https://www.chess.com/');
    await expect(page.locator('#pawnforge-hud')).toBeVisible();
    await openPanel(page);
    await page.locator('#pawnforge-endpoint').fill('http://127.0.0.1:4189/api/analyze/position');
    await page.locator('#pawnforge-save-endpoint').click();
    await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible({ timeout: 25000 });
    await expect(page.locator('#pawnforge-hint')).toContainText('Source: page FEN');
    await expect(page.locator('#pawnforge-hud-msg')).toContainText('Black should move');
    // Real engine lines arrive in standard notation.
    await expect(page.locator('.pawnforge-candidate-move').first()).not.toContainText('➜');
    expect((await page.locator('[data-pawnforge-pointer="origin"]').boundingBox()).x).toBeGreaterThanOrEqual(220);

    const opening = context.waitForEvent('page');
    await page.getByRole('button', { name: 'Open in PawnForge' }).click();
    const opened = await opening;
    await expect(opened.locator('#fenInput')).toHaveValue(fen);
    await expect(opened.locator('[data-tab="explorer"]')).toHaveAttribute('aria-selected', 'true');
  } finally { await context.close(); }
});

test('unpacked extension relays foreign-page FEN analysis to the local API', async () => {
  const extension = resolve('.');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });
  try {
    const page = await context.newPage();
    await page.route('https://www.chess.com/**', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body><h1>Analysis fixture</h1><input id="fenInput" value="rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"></body></html>` }));
    await page.goto('https://www.chess.com/');
    await expect(page.locator('#pawnforge-hud')).toBeVisible();
    await openPanel(page);
    await page.locator('#pawnforge-endpoint').fill('http://127.0.0.1:4189/api/analyze/position');
    await page.locator('#pawnforge-save-endpoint').click();
    await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible({ timeout: 25000 });
    const worker = context.serviceWorkers()[0];
    const rejected = await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ url: 'https://www.chess.com/' });
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: async () => {
          const endpoints = ['http://example.org/api/analyze/position', 'http://127.0.0.1@evil.test/api/analyze/position', 'http://127.0.0.1:4189/api/status'];
          return Promise.all(endpoints.map(endpoint => chrome.runtime.sendMessage({ type: 'analyze-position', endpoint, payload: {} })));
        }
      });
      return result;
    });
    for (const result of rejected) expect(result.error).toContain('Only the local PawnForge');
    await page.locator('#pawnforge-endpoint').fill('https://example.org/api/analyze/position');
    await page.locator('#pawnforge-save-endpoint').click();
    await expect(page.locator('#pawnforge-hud-msg')).toContainText('Use http://127.0.0.1:PORT');
  } finally { await context.close(); }
});

test('automatic injection is limited to the four allowed chess sites', async () => {
  const extension = resolve('.');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });
  try {
    const page = await context.newPage();
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>No board</body>' }));
    for (const domain of ['chess.com', 'www.chess.com', 'lichess.org', 'www.lichess.org', 'chesstempo.com', 'www.chesstempo.com', 'chess.org', 'www.chess.org']) {
      await page.goto(`https://${domain}/`);
      await expect(page.locator('#pawnforge-hud')).toBeVisible();
    }
    for (const url of ['https://example.org/', 'http://chess-club.example/', 'https://chess.com.example.org/', 'https://lichess.org.example.org/', 'https://chesstempo.com.example.org/', 'https://chess.org.example.org/']) {
      await page.goto(url);
      await page.waitForTimeout(300);
      await expect(page.locator('#pawnforge-hud')).toHaveCount(0);
    }
    const worker = context.serviceWorkers()[0];
    const permissions = await worker.evaluate(() => chrome.permissions.getAll());
    expect(permissions.origins).not.toContain('<all_urls>');
    expect(permissions.origins).not.toContain('http://*/*');
    expect(permissions.origins).not.toContain('https://*/*');
  } finally { await context.close(); }
});

test('unpacked extension scores a selected piece through the relay alongside the main analysis', async () => {
  const extension = resolve('.');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });
  try {
    const page = await context.newPage();
    // A chess.com analysis board: the position comes from the board element's game object.
    await page.route(/^https:\/\/www\.chess\.com\/(analysis|game\/live\/1)$/, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body style="margin:0">
      <wc-chess-board style="display:block;width:400px;height:400px"></wc-chess-board>
      <script>customElements.define('wc-chess-board', class extends HTMLElement {
        constructor() { super(); this.game = { getFEN: () => 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1' }; }
      });</script></body></html>` }));
    await page.goto('https://www.chess.com/analysis');
    await expect(page.locator('#pawnforge-hud')).toBeVisible();
    await openPanel(page);
    await page.locator('#pawnforge-endpoint').fill('http://127.0.0.1:4189/api/analyze/position');
    await page.locator('#pawnforge-save-endpoint').click();
    await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible({ timeout: 25000 });
    await page.locator('#pawnforge-piece-scores').check();
    // g1 is the seventh file and first rank on a 400px board seen from White.
    await page.mouse.click(6 * 50 + 25, 7 * 50 + 25);
    const markers = page.locator('[data-pawnforge-pointer="piece-move"]');
    await expect(markers).toHaveCount(2, { timeout: 25000 });
    expect((await markers.evaluateAll((elements) => elements.map((element) => element.dataset.square))).toSorted((a, b) => a.localeCompare(b))).toEqual(['f3', 'h3']);
    await expect(page.locator('#pawnforge-piece-status')).toContainText('Knight on G1: 2 moves, best F3');
    // The main analysis is still on screen: the piece request used its own relay slot.
    await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible();

    // The default rules loaded through the background worker also allow Chess.com live-game pages.
    await page.goto('https://www.chess.com/game/live/1');
    await expect(page.locator('#pawnforge-hud-candidates button').first()).toBeVisible({ timeout: 25000 });
    await expect(page.locator('#pawnforge-piece-scores')).toBeChecked();
    await page.mouse.click(6 * 50 + 25, 7 * 50 + 25);
    await expect(markers).toHaveCount(2, { timeout: 25000 });
    await expect(page.locator('#pawnforge-piece-status')).toContainText('Knight on G1: 2 moves');
  } finally { await context.close(); }
});
