# Scripting and agents

- Commands print JSON, except `login` and `logout`, which print a confirmation. `-o table` prints list commands, `whoami` and `update` as a table.
- Set `EXCALIDRAW_API_KEY` rather than running `login`, which asks how to log in in a terminal. `excalidraw login --api-key <key>` saves a key without asking, and `excalidraw login --web` logs in with the browser without asking.
- Paginated lists return 5 items by default (50 for logs), up to 100 with `--limit`. `--all` fetches every page and prints `{ count, data }`. `logs list` reads the log in order with `--cursor`, or jumps to a page with `--page`; its `--all` follows the cursor to the end and can't be combined with `--page`.
- `comments list <sceneId>` returns all matching threads in `{ threads }`, including resolved threads unless you pass `--status open`. Use `.threads[].id` to reply. Both `comments create` and `comments reply` accept `--text` or `--text-file`, including `--text-file -` for stdin.
- `--raw` prints the API's response text as received, and shows API errors in full.
- `-` as a file path reads from stdin for inputs (`render -`, `--file -`) and writes to stdout for `--out`.
- Rate-limited and failed read requests are retried, see `--retries` and `--request-timeout`. Retry notices go to stderr, so stdout stays parseable.
- Any error exits with status 1. `check` also exits with status 1 when it finds a layout error, or with `--strict`, any layout issue; its JSON is printed either way.
- Agents can draw with the Excalidraw+ MCP tools through `excalidraw mcp`, with no MCP server to configure; see [MCP tools](mcp.md).
- API requests send `User-Agent: excalidraw-cli/<version> node/<version> <platform>-<arch>`, with `bun/<version>` in place of `node/<version>` for native builds.
- The update check only runs when stdout and stderr are both a terminal, and never in CI (`CI` set), so it doesn't touch piped output or slow down scripts.
