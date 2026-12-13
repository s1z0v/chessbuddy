# ChessBuddy

**Play a move. Ask why. Keep playing.**

**English / Русский**. Choose **EN** or **RU** in the header before signing in or during a game. ChessBuddy remembers your choice on this device. It initially uses Russian for a Russian browser and English otherwise. Switching languages reconnects an active voice chat and keeps the board and past messages intact.

ChessBuddy is a self-hosted chess sparring partner you can talk to. Start a practice game against the computer, say a move, or ask "Why did you play that?" and "What if I castle instead?" The coach sees the current board and can use Stockfish analysis to explain the position. Discussing a variation leaves the game board intact.

## A conversation in the middlegame

In this position from Paul Morphy’s Opera Game, White castles queenside and Black replies **12...Rd8**. You can ask Buddy about sacrificing the rook on d7 without playing the move. Live captions above the microphone button show who’s speaking and what they say.

| 1. Say your move | 2. Hear Buddy’s reply | 3. Ask a follow-up |
| :---: | :---: | :---: |
| [![ChessBuddy listening with White to move after 11...Nbd7](docs/chessbuddy-mobile.png)](docs/chessbuddy-mobile.png) | [![Buddy explains 12...Rd8 while the board highlights the possible capture on d7](docs/chessbuddy-move.png)](docs/chessbuddy-move.png) | [![A spoken question below three Stockfish lines and an explanation of the pin on d7](docs/chessbuddy-voice.png)](docs/chessbuddy-voice.png) |
| **You**<br>“Castle queenside.” | **Buddy**<br>“Rook to d8 to defend my knight.” | **You**<br>“Can Black take back with the queen?” |

These screenshots use English labels and a sample conversation. Stockfish calculated the lines shown after 12...Rd8. You can adjust how much Buddy explains in [voice controls](docs/chessbuddy-controls.png).

<details>
<summary>See the board and conversation side by side on desktop</summary>

![Desktop view of the position after 12...Rd8 with the rook selected, engine lines and Buddy’s explanation](docs/chessbuddy-desktop.png)

</details>

## What you can do

- Play on a responsive board, take back a move, and export your game as PGN.
- Use Stockfish or add Maia and Lichess Explorer for moves closer to human play.
- Ask questions by voice or text when a coaching provider is configured. The server validates moves against the game state before applying them.

This is an early prototype for private games against the computer. Walking and treadmill sessions are ideas to test. Phone lock, Bluetooth controls, and reliable recognition during exercise have yet to be validated.

## Run locally

Install Node.js 22.13+ and [Stockfish](https://stockfishchess.org/download/). On macOS, Stockfish is also available via `brew install stockfish`. On Debian or Ubuntu, install the `stockfish` package. Set `STOCKFISH_PATH` to the executable if it is outside `/usr/games/stockfish`.

```sh
git clone https://github.com/s1z0v/chessbuddy.git
cd chessbuddy
npm ci --ignore-scripts
STOCKFISH_PATH="$(command -v stockfish || printf /usr/games/stockfish)" npm start
```

In a second terminal in the same directory, run `npm run invite`. Open the generated link and choose the device login button. The link can be used once. Board play, engine lines, and PGN export work without an API key. Choose the Stockfish opponent for an engine-only game.

## Enable text and voice

Set `OPENAI_API_KEY` in the server environment to enable text coaching with OpenAI's API. Override the default text model (`gpt-5.4-mini`) with `CHESSBUDDY_COACH_MODEL` if needed.

For microphone and spoken replies, stop the board-only server first. In both terminals, set `OPENAI_API_KEY` through your local secret manager or shell environment and run these commands from the project directory:

```sh
mkdir -p data
export VOICE_SOCKET="$PWD/data/voice.sock"
export CHESSBUDDY_API_ONLY=1
```

Then start `node scripts/voice-broker.mjs` in the first terminal and `npm start` in the second, with `STOCKFISH_PATH` set as above. Open the same local board, log in with a fresh invite if prompted, and choose **Начать разговор**. The voice path uses OpenAI's transcription and speech APIs. Audio and coaching requests incur API charges on your account. A custom coach can also implement the original JSON-over-Unix-socket interface exposed through `COACH_SOCKET`. The experimental Codex voice transport is included in source for reference.

For microphone access outside localhost, serve the app over HTTPS and configure `PUBLIC_ORIGIN` to match the external origin exactly. The server listens on loopback. Set the same `DB_PATH` and `PUBLIC_ORIGIN` for the app and the invite command if you override them.

## Engine options and private state

- `MAIA_PATH` and `MAIA_WEIGHTS` point to a local lc0 executable and directory with original Maia v1 weights. See [Maia Chess](https://github.com/maia-chess/maia-chess). Human-style mode falls back to weakened Stockfish if Maia and Explorer are unavailable.
- `LICHESS_TOKEN` enables [Lichess Opening Explorer](https://github.com/lichess-org/lila-openingexplorer). Rating levels are training settings.
- This is a single-user deployment. All issued invite links grant access to the same games. Keep them private. SQLite stores games, transcripts, and diagnostic events on the host. Voice and AI services receive the audio, text, or position needed for the request. Keep `data/` and backups private.
- Run `npm test` for chess rules, saved games, voice transport, and conversation regressions.

ChessBuddy code is MIT licensed. Stockfish, Maia, Lichess Explorer, and npm dependencies have their own licenses. Engine binaries and Maia weights are installed separately.
