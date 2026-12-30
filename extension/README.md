# PawnForge Coach Overlay

The repository root is a Manifest V3 Chrome extension as well as the PawnForge web app.

## Developer mode setup

1. Start the local PawnForge server with `npm start`.
2. Open `chrome://extensions` in Google Chrome.
3. Enable **Developer mode**.
4. Choose **Load unpacked** and select the repository root (the folder containing `manifest.json`).
5. Open Chess.com, Lichess, ChessTempo, or chess.org and use the PawnForge Coach panel or the extension toolbar button.

The extension background worker calls `http://127.0.0.1:4173` by default.
Only HTTP loopback endpoints with the `/api/analyze/position` path are accepted.
If the server uses another port, open **Settings** in the overlay, update the API field and choose Save.

## How position detection works

PawnForge first asks the page for a full FEN through a Chrome main-world bridge.
On chess.com it reads the board element's game object, and on the lichess analysis board it reads the FEN field, so both give exact positions including castling and en passant.
If the page does not expose a complete six-field FEN, it reads visible pieces from common DOM chessboard structures.
This reconstruction is incomplete: it cannot recover castling rights, en passant targets, or draw counters.
Paste a full FEN for accurate analysis, or explicitly select **Analyze approximate DOM position** to analyze with special move rights disabled.
The panel keeps an approximation warning visible with those results.
Auto detect uses turn metadata, the selected move-list entry, the last-move highlight, or a running lichess clock, and falls back to the bottom move-list row: a complete white and black pair means White moves next, while a row containing only White's move means Black moves next.
Live lichess games do not expose a FEN, so they use this approximate path.
The overlay waits for a stable board snapshot and cancels a pending search when the position or settings change, or Coach is turned off.
Cancellation is relayed to the local server and scoped to that tab and request.
The Side selector sets the side to move for approximate DOM analysis when Auto detect gets it wrong; it is the side to move, not your colour, so it applies to the current position only and returns to Auto detect after the next move.
Evaluations are shown from White's point of view, like the lichess and chess.com eval bars.
When a page has several boards or wraps its board in other elements, the overlay prefers the largest innermost board containing pieces.
A smaller board with more pieces cannot displace the main endgame board.
Highlights stay attached to the board used for that analysis, including when viewed from Black.
Choose **Use FEN** to analyze a pasted position or **Follow board** to resume automatic tracking.
**Copy FEN** copies the exact position shown in the panel when a full FEN is available. **Open in PawnForge** opens it in Move Explorer on the configured local server. The new tab keeps a separate board history.
The panel lists up to five engine moves, best first. Selecting a move keeps it highlighted as the search deepens, as long as it remains among the candidates.
Moves are shown in standard notation (`Nf3`).
Depth, lines, scoring, FEN and API controls are under **Settings**. Each change is stored on its own, so tabs do not undo each other's settings.
On pages without a board the panel stays a one-line bar until a board appears or you expand it.
Tabs in the background do not start new searches; they resume when you return to them.
A piece you are holding still counts as standing on its original square, so nothing is analysed until you drop it.
If a search fails or reaches the server's time limit, the lines from the last completed depth stay on screen.
The minimize button collapses the panel to a one-line bar that keeps analysing, highlights the suggested move on the board, and shows it with the last move's verdict.
**Suggest weaker moves** selects the line with the largest loss between 0.4 and 1.5 pawns against the best move; if none qualifies it takes the closest weaker line under 1.5 pawns, and otherwise the best move.

It can suggest moves at a rated strength (Elo 1320 to 2500), or throw the game by about move 25, 30, 40, or 50 using the same plan as the app's **Throw the game** mode.
**Score a piece's moves when I select it** scores every legal move of a piece you click or pick up on the board.
Each square the piece can reach gets a marker with its score. The piece's best move is always green; the others are coloured by what they lose against it: lime for good, amber for an inaccuracy, orange for a mistake, red for a blunder.
When another piece has a clearly better move, the status line says how much more it gains.
Promotions show the best piece for each square (for example `=Q +6.00`).
**Score as** chooses the number: the evaluation for the side moving (+ is good), the evaluation from White's view, or the loss against the best move in the position (0 is best).
Clicking the piece again, an empty square, or an opponent's piece clears the markers, and so does the next move.
The option starts off. The first time you turn it on, PawnForge shows a reminder that it is for learning on analysis boards and against bots, and that engine help in live games against people is cheating.

The search uses the Depth setting, capped at 16 so a queen's 27 moves still return quickly.
The Depth selector sets the engine search depth (8, 12, 16 or 20); changing it starts a fresh blunder-detector history because evaluations from different depths are not comparable.

The overlay can render blue origin and destination pointers over any visible square-based or DOM-backed chessboard.
A canvas-only board without a page FEN needs a manually pasted FEN because browser content scripts cannot reliably recover hidden canvas state.

## Source layout

`manifest.json` lists the scripts in load order, and every other loader (toolbar injection, the server's `/overlay.js`, the tests) reads that list.

| File | Role |
|---|---|
| `page-fen-bridge.js` | Runs in the page's own world; the only code that reads FENs from site objects and fields |
| `overlay/rules.js` | FEN helpers, score formatting and move verdicts, without any DOM access |
| `overlay/board.js` | Finds the board, reads pieces and the side to move, maps squares to pixels |
| `overlay/view.js` | Panel markup, styles and arrow shapes |
| `overlay/engine-client.js` | Requests to the local server, through the extension relay or directly |
| `overlay.js` | Ties them together: state, settings, polling and rendering |

## Scope and privacy

Automatic injection and page access are limited to Chess.com, Lichess, ChessTempo, and chess.org, including their subdomains.
The extension toolbar can toggle the overlay on those websites.
Chess.com and Lichess have exact-position readers on supported pages. ChessTempo can use its rendered pieces and turn marker. The overlay reads chess.org’s Chessground board through the DOM.
Live compatibility with every page on those sites is not guaranteed.
Chrome internal pages and other browser-protected pages cannot run content scripts.
Position data is sent only to the configured loopback PawnForge endpoint through the extension background worker.
The relay rejects remote endpoints and limits each analysis request to 20 seconds.
The local server rejects API calls from arbitrary website origins; use the extension instead of cross-site script injection.
The extension does not click pieces or submit moves.
