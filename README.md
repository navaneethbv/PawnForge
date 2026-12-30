# PawnForge

PawnForge is a full-stack, anonymous chess analysis web app with a self-hosted Stockfish engine. Inspired by ChessFish-style workflows: move-by-move analysis, blunder detection, opening insights, and a signature "evaluate every legal move" explorer.

## Features

### Position Analysis
- Multi-PV Stockfish analysis with configurable depth (8-20)
- Eval bar visualization showing white/black advantage
- Top engine lines with evaluation scores, drawn as arrows on the board
- Promotion picker for choosing a queen, rook, bishop, or knight
- Copy or download the played game as PGN
- The move history and selected move are restored after a page reload

### Evaluate Every Legal Move (Signature Feature)
- Evaluates all legal moves in any position with one Stockfish search (one line per move), streamed over SSE
- The Depth picker (8–16) sets the search depth; every move is scored by the same search, so scores are directly comparable
- Piece badges: each piece type shows its best available move with quality indicator
- Global move table: sort by evaluation, delta from best, or piece type
- Filter by captures, checks, or all moves
- Real-time progress: each completed search depth streams the full ranking so far, so scores appear on the board and in the table within a few hundred milliseconds and sharpen as the search deepens

### PGN Game Review
- Upload/paste PGN to analyze a complete game
- Import one of a player's 10 most recent standard games from lichess or chess.com by username
- Evaluation graph (canvas) with clickable navigation
- Results stream in: every move is listed at once, and each fills in (colour, graph point) as soon as its positions are analysed, so long games show results within the first second
- Move-by-move annotations with quality classification
- Navigate with arrow keys, buttons, or click the eval graph
- Game summary with accuracy and ACPL (average centipawn loss) per side
  - Accuracy uses the Lichess-style win-percentage formula; a side's game accuracy averages the plain and harmonic means of its move accuracies, so one blunder weighs more than in a plain average
- Turning point detection (mistakes and blunders highlighted)
- Selecting a move shows its accuracy and, for inaccuracies, mistakes and blunders, the engine's better move and line
- Opening book exit: book moves are shown in italics, the move that left known theory is underlined, and the summary shows where the game left book
- Practice your mistakes: each review turns mistakes and blunders into "find the engine's move" puzzles, saved in this browser (up to 100). Wrong moves snap back, **Show solution** draws the answer, and coach hints stay hidden until the puzzle is solved. Starting a puzzle replaces the review on the board

### Opening Discovery
- Detects openings from the current move sequence using about 3,800 named lines from the lichess opening dataset
- ECO code identification
- Book window range
- Common continuations with clickable moves

### Play vs Engine
- Rated strength from 1320 to 2800 Elo (Stockfish `UCI_LimitStrength`), or full strength
- **Throw the game** training mode: the engine loses on purpose, but believably, around a chosen move (~25, 30, 40, or 50)
  - Holds the position level through roughly the first 35% of the game, so you get a real opening
  - Then concedes a little each move (at most ~1.8 pawns per move), drifting to about −5.5 by eight moves before the target
  - Collapses only in those last eight moves, which is about how long most opponents need to convert; it never hangs a piece in the opening
  - If you fall behind its plan, it plays its best move until the schedule catches up, so the game is not over early

### Move Quality Classification
| Category   | Delta (cp) | Color  |
|------------|------------|--------|
| Best       | 0-20       | Blue   |
| Good       | 20-60      | Green  |
| Inaccuracy | 60-150     | Amber  |
| Mistake    | 150-300    | Orange-red |
| Blunder    | >300       | Red    |

Evaluations are clamped to ±10 pawns before computing the loss, so a missed or allowed mate cannot dominate ACPL.
Mate scores are encoded as `±(100000 - N)` centipawns for mate in N, and the UI shows them as `#N`.

## Architecture

```
Frontend (vanilla JS + chess.js + chessboardjs)
  |
  v
Node.js HTTP Server (server.js)
  |
  ├── Static file serving
  ├── API endpoints (JSON over HTTP)
  └── Engine Pool (Stockfish UCI workers)
        |
        v
      Stockfish binary (engine/Stockfish/src/stockfish)
```

## API Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/analyze/position` | POST | Analyze position with MultiPV, or with `settings.square` score every legal move of the piece on that square |
| `/api/analyze/all-moves` | POST | Stream eval for every legal move (SSE): one MultiPV search at `settings.depth` (4–16, default 12); each completed depth sends a `partial` event with the ranked moves so far |
| `/api/analyze/game` | POST | Full game review from PGN: per-ply category, accuracy and the engine's better move (`bestMove`), per-side `accuracy`, and the opening with `bookExitPly`. With `"stream": true` it answers with SSE: `start`, one `ply` event per move as it is ready (in any order), then `final` with the complete review |
| `/api/play/move` | POST | Engine reply for play mode (`mode`: `elo` with `elo`, `full`, or `lose` with `loseBy`/`moveNumber`) |
| `/api/opening` | GET | Detect opening by move sequence (`moves`, optional `fen` for custom starts) |
| `/api/status` | GET | Engine and server status |

## How to Run

### Prerequisites

| Requirement | Version | Notes |
|-------------|---------|-------|
| Node.js     | 22.13+ or 24+     | Runtime uses built-in modules; `npm ci` installs test tools |
| C++ compiler | g++ or clang++ | Required to build Stockfish from source |
| make        | any     | Build tool for Stockfish |

### Quick Start

```bash
# 1. Clone the repository
git clone https://github.com/navaneethbv/PawnForge.git
cd PawnForge

# 2. Build Stockfish (or use pre-built binary if present)
cd engine/Stockfish/src
# On Linux:
make -j$(nproc) build ARCH=x86-64-modern
# On macOS (Apple Silicon):
make -j$(sysctl -n hw.ncpu) build ARCH=apple-silicon
cd ../../..

# 3. Start the server
npm start
```

Open **http://localhost:4173** in your browser.

### Build Stockfish

The engine source is included under `engine/Stockfish/` (Stockfish development build `dev-20261229-8af363cd`, synced from upstream `master` after Stockfish 19). Build it for your platform:

```bash
cd engine/Stockfish/src

# On macOS (Apple Silicon):
make -j$(sysctl -n hw.ncpu) build ARCH=apple-silicon

# On Linux (modern x86_64):
make -j$(nproc) build ARCH=x86-64-modern
```

Because the engine is vendored, Stockfish's Makefile reads PawnForge's git commit when it stamps the version, so the binary reports PawnForge's date and hash instead of the upstream ones. To stamp the upstream version, pass it explicitly (the result appears in `/api/status` as `engineVersion`):

```bash
make -j$(nproc) build ARCH=x86-64-modern GIT_SHA=8af363cd GIT_DATE=20261229 GIT_DIFFINDEX=
```

Common `ARCH` values:

| ARCH | Description |
|------|-------------|
| `apple-silicon` | Apple Silicon chips (M1/M2/M3/M4) |
| `x86-64-modern` | 64-bit with POPCNT (most CPUs from ~2008+) |
| `x86-64-avx2` | 64-bit with AVX2 (Intel Haswell+ / AMD Excavator+) |
| `x86-64` | Generic 64-bit x86 |
| `armv8` | 64-bit ARM (Raspberry Pi 4, etc.) |

Run `make help` inside `engine/Stockfish/src` for the full list.

After building, verify the binary works:

```bash
echo "quit" | ./engine/Stockfish/src/stockfish
# Expected: "Stockfish dev-... by the Stockfish developers ..."
```

### Using a System-Installed Stockfish

If you already have Stockfish installed (e.g. via `apt install stockfish` or `brew install stockfish`), you can skip the build step. The server auto-detects it in this order:

1. `STOCKFISH_BIN` environment variable (if set)
2. `engine/Stockfish/src/stockfish` (or `stockfish-macos-universal`)
3. `/usr/games/stockfish` (Debian/Ubuntu package location)
4. `/usr/local/bin/stockfish` or `/opt/homebrew/bin/stockfish`
5. `stockfish` on `PATH`

To point at a specific binary:

```bash
STOCKFISH_BIN=/path/to/stockfish npm start
```

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `4173` | HTTP server port |
| `STOCKFISH_BIN` | auto-detect | Path to Stockfish binary |

### Running on a Custom Port

```bash
PORT=8080 npm start
```

### Testing Locally

Once the server is running, you can verify the API from the command line:

```bash
# Check engine status
curl http://localhost:4173/api/status

# Analyze the starting position
curl -X POST http://localhost:4173/api/analyze/position \
  -H "Content-Type: application/json" \
  -d '{"fen":"rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1","settings":{"depth":10,"multiPv":3}}'

# Detect an opening
curl "http://localhost:4173/api/opening?moves=e4+e5+Nf3+Nc6+Bb5"
```

### Testing in the Browser

1. **Analyze tab** - The board loads at the starting position. Drag pieces to make moves, then click "Analyze position" to see the evaluation and principal variations in SAN. Click a line to play its first move.

2. **Game Review tab** - Paste a PGN (e.g. from lichess or chess.com), click "Review game". The summary, eval graph, and color-coded move list render; step through moves with the arrow keys or by clicking the graph.

3. **Move Explorer tab** - Click "Evaluate all moves" to evaluate every legal move in the current position. Watch the streaming progress bar, then filter by piece with the piece cards and inspect the ranked move table.

4. **Openings tab** - Play a few opening moves on the board, then click "Detect opening" to see the ECO code, name, and book continuations. Click a continuation to play it.

Keyboard shortcuts: `←`/`→`/`Home`/`End` navigate, `F` flips the board, `Z` undoes (taking back the engine reply when playing against it), `H` toggles the coach, and `Space` plays the coach's move.

### Chrome Coach Overlay

The repository root also contains a Manifest V3 Chrome extension.
Start PawnForge with `npm start`, open `chrome://extensions`, enable Developer mode, and load this repository directory as an unpacked extension.
The Coach overlay loads only on Chess.com, Lichess, ChessTempo, and chess.org, including their subdomains, and prefers a complete page FEN.
It does not request access to unrelated websites.
ChessTempo and chess.org use generic board detection or manual FEN input; site-specific automatic detection is covered for Chess.com and Lichess.
It reads the exact position from chess.com boards and from the lichess analysis board, so those need no approximation.
It calls the local Stockfish API through the extension background worker and highlights the recommended origin and destination squares in blue.
DOM-only reconstruction requires opting into approximate analysis because visible pieces do not reveal castling rights, en passant, or draw counters.
Auto detect uses the site's turn metadata, the selected move-list entry, the last-move highlight, or a running lichess clock, and falls back to the bottom move-list row, so a completed white and black pair means White moves next while a row containing only White's move means Black moves next.
Engine options, the FEN field and the API address are under **Settings** in the panel. On pages without a board the panel stays a one-line bar.
The Depth selector trades speed for strength (8 to 20). A search that reaches the server's time limit returns its last completed depth.
The overlay lists the engine's five best moves, best first, and the minimize button collapses it to a one-line bar that keeps analysing and shows the suggested move.
**Suggest weaker moves** recommends a line that gives up about 0.4 to 1.5 pawns against the best move (an inaccuracy), never a mistake or blunder; when no line qualifies it suggests the best move.
**Vs bot** appears only in games against a computer: Chess.com's computer play pages (`/play/computer`, `/game/computer`), and Lichess games against the Stockfish AI or a BOT account.
It can suggest moves at a rated strength (Elo 1320 to 2500), or throw the game by about move 25, 30, 40, or 50 using the same plan as the app's **Throw the game** mode.
In games against people the row stays hidden and the overlay uses Coach mode, even if a vs-bot mode was chosen earlier.
On approximate DOM positions, the throw plan reads the move number from the move list.
**Score a piece's moves when I select it** puts a coloured score on every square a selected piece can reach (the piece's best move green, then lime good, amber inaccuracy, orange mistake, red blunder against it); **Score as** shows it for the side moving, from White's view, or as the loss against the best move.
The option starts off; the first time you turn it on, PawnForge shows a fair-play reminder. Piece move scores are available wherever the overlay runs by default.
Paste a complete six-field FEN for accurate analysis when the page does not expose one.
The Side selector overrides the side to move for approximate DOM analysis; it applies to the current position only and returns to Auto detect after the next move.
Overlay evaluations are shown from White's point of view, like the lichess and chess.com eval bars.
Canvas-only boards need a page FEN or manual FEN.
The API field supports a different local server port.

See [extension/README.md](extension/README.md) for setup and detection details.

### macOS companion

The `macos/` Swift package provides a menu bar launcher for the local PawnForge server.
It starts and stops Node.js, opens the web app, and opens Chrome's extension manager.
Chrome remains responsible for reading the active page and drawing the overlay through its extension permission model.

Run it from the repository with `swift run --package-path macos -- --repo "$PWD"`.

### Troubleshooting

| Problem | Solution |
|---------|----------|
| `Stockfish is not available` | Build the engine (`cd engine/Stockfish/src && make build ARCH=x86-64`) or install it system-wide |
| `Engine timeout` errors | Reduce analysis depth, retry after queued work completes, or check that the Stockfish binary runs correctly (`echo "quit" \| stockfish`) |
| Port already in use | Set a different port: `PORT=3000 npm start` |
| Board doesn't render | Check the browser console; the frontend libraries are served from `vendor/` and need no internet access |

## Engine Configuration

The engine pool starts up to four Stockfish UCI workers on demand, capped at the CPU count.
Each worker allows at most eight outstanding jobs and has a 15-second deadline measured from enqueue time.
Overload returns HTTP 429; expired queued jobs return HTTP 503.
Crashed, timed-out, and cancelled workers are terminated and replaced on the next job.
Disconnected clients cancel their queued or active work, and each API request has a two-minute deadline.
Cancelling a queued search releases its capacity immediately without interrupting another client's active search.
Streaming failures are sent as SSE error events.
Shutdown terminates the engine children.
An LRU cache holds up to 500 results for one hour.
Engine results are also cached on disk in `.cache/engine/` (git-ignored), so reopening a reviewed game or a position is instant after a restart. Entries are tied to the Stockfish build, so updating the engine starts a fresh cache, and the oldest entries are pruned beyond 20,000. Set `PAWNFORGE_CACHE_DIR` to move the cache, or to `off` to keep results in memory only; `/api/status` reports the directory as `diskCache`.
On start the server launches every engine worker in the background (loading the network and allocating the hash), so the first request does not wait for it.
Game review analyzes each distinct position once. The positions are split into contiguous runs in game order, one run per engine worker, so each worker reuses its hash from the previous position.
Each engine worker uses a 64 MB hash table; set `PAWNFORGE_ENGINE_HASH_MB` (16–2048) to change it. `/api/status` reports it as `engineHashMb`.

The server listens only on `127.0.0.1` and accepts local Host headers.
Browser API requests are restricted to the local app origins and Chrome extension origins.
The API does not grant cross-origin website access with CORS headers; the extension uses its host permission.
Requests without Origin remain available to local command-line clients.
This is a local application, not an authenticated public hosting service.
Cross-site bookmarklet injection cannot call the API; use the Chrome extension instead.

## Automated verification

```bash
npm ci
npx playwright install chromium
npm run check
npm run lint
npm run check:extension
npm test
npm run test:browser
npm audit --audit-level=high
swift build --package-path macos # macOS only
```

Browser tests require an installed or built Stockfish binary and reserve port 4189.
The application serves its frontend libraries from `vendor/`, and the browser tests block every non-local request to prove it runs offline.
A unit test fails if a file in `vendor/` differs from the version pinned in `package.json`; refresh it by copying the file from `node_modules/` after an update.
Unit tests cover FEN validation, mate-score encoding, loss clamping, opening detection, and bounded concurrency in `chess-analysis.js`, plus the lichess and chess.com game import.
Worker tests use a controlled UCI process to exercise crashes, continuous-output timeouts, cancellation, and overload.
Browser tests cover FEN loading, illegal drags, promotion, history and its restore after reload, PGN export, game import, stale sparring/review responses, custom-position summaries, API access restrictions, and real-engine analysis/explorer results.
GitHub Actions runs JavaScript lint and syntax checks, Manifest V3 asset validation, workflow validation, Node 22/24 tests, real-engine browser and extension tests, dependency auditing/review, and a Swift build with warnings treated as errors.
The required `PR checks` job fails when any applicable CI job fails, is cancelled, or is skipped.
The CodeQL workflow separately analyzes JavaScript, Swift, Actions, and bundled C++ code.
Swift analysis explicitly builds the macOS package instead of relying on repository-wide autobuild detection.
See [CONTRIBUTING.md](CONTRIBUTING.md) for the enforced branch policy and check details.
Native menu interaction and third-party chess-site compatibility remain manual checks.
Game import calls the public lichess and chess.com APIs from the browser; lichess rate limits unauthenticated clients, and the app asks you to wait a minute when that happens.

## Position and review behavior

Loading a FEN updates the board only after validation succeeds.
The app and API reject unsafe positions, including back-rank pawns, a king left in check by the previous move, and inconsistent castling or en passant state.
Incomplete Move Explorer streams report an error and allow a retry.
Copy feedback confirms clipboard success and reports permission failures.
Superseded position, coach, and overlay searches are cancelled to free engine capacity.
During sparring, returning to the latest history position resumes the computer turn.
This also applies to the last position of a reviewed game; earlier review moves remain available for inspection.
History navigation replays moves to retain opening and repetition history in the frontend.
FEN-only engine analysis cannot recover repetition history from earlier positions.
Game review preserves the PGN starting position, side to move, and move numbers.
Starting a newer review cancels the previous request and keeps its response and position sequence together.
Resetting, loading a FEN, changing sides, or disabling sparring invalidates pending computer moves.
Resetting or loading a FEN also clears the previous game review and its navigation controls.

## Tech Stack

- **Frontend**: Vanilla JS (ES modules), chess.js, chessboardjs, Canvas API (libraries served locally from `vendor/`)
- **Backend**: Node.js (built-in modules and bundled chess.js; no npm runtime install required)
- **Engine**: Stockfish dev-20261229-8af363cd (post-19 development build, compiled from source)
- **Protocol**: UCI over stdin/stdout, SSE for streaming

## License

### PawnForge application

The PawnForge application source code in this repository (excluding the bundled Stockfish engine under `engine/Stockfish`) is licensed under the **Apache License, Version 2.0**.

See the top-level `LICENSE` file for the full text of the Apache-2.0 license.

### Bundled frontend libraries and data

`vendor/` contains unmodified copies of chess.js (BSD-2-Clause), chessboard.js (MIT), and jQuery (MIT); their license texts are in `vendor/licenses/`.
`data/openings.tsv` combines the [lichess chess-openings](https://github.com/lichess-org/chess-openings) dataset, released under CC0.

### Stockfish engine

This repository vendors the **Stockfish** chess engine in `engine/Stockfish`. Stockfish is licensed under the **GNU General Public License, version 3 (GPL-3.0)**.

The applicable license terms for Stockfish are provided by the upstream project and included here in `engine/Stockfish/Copying.txt` (and any other license files in that directory). Those terms apply to the Stockfish source code and any binaries built from it.

### Distribution considerations

If you distribute PawnForge together with the bundled Stockfish binary (or a modified version of Stockfish), that distribution must comply with the **GPL-3.0** for the Stockfish component. Among other things, this typically means:

- Preserving Stockfish copyright and license notices.
- Providing (or offering) the corresponding source code for the Stockfish binary you distribute.
- Ensuring that the terms under which you distribute Stockfish are compatible with the GPL-3.0.

Using a system-installed Stockfish instead of the bundled one does not remove these obligations; you must still comply with the license of whatever Stockfish binary you use.

Nothing in this README modifies the terms of the Apache-2.0 license for PawnForge's own code or the GPL-3.0 license for Stockfish; downstream users are responsible for ensuring their own compliance when redistributing this software.
