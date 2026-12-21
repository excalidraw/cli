# Excalidraw CLI

Render Excalidraw drawings and Mermaid diagrams from your terminal, free and without an account. Log in to [Excalidraw+](https://plus.excalidraw.com) to manage your workspace too.

## Install

```bash
npm install -g @excalidraw/cli
```

Or try it without installing: `npx @excalidraw/cli --help`. Requires Node.js 22 or newer.

To update, run `excalidraw update`. It installs the latest version with the package manager you installed the CLI with: npm, pnpm, yarn, bun or Volta. `excalidraw update --check` only reports whether a newer version is out.

Commands you run in a terminal check for a newer version at most once a day, while the command runs, and mention it after the output. Set `EXCALIDRAW_NO_UPDATE_NOTIFIER=1` to turn this off.

### Native builds

The [GitHub release](https://github.com/excalidraw/cli/releases/latest) includes standalone executables for Linux x64 and arm64 with glibc, and macOS on Apple silicon. Pick the archive for your machine. With npm, you can install it directly, for example on Linux x64.

```bash
npm install -g https://github.com/excalidraw/cli/releases/latest/download/excalidraw-linux-x64.tgz
```

For Linux arm64 use `excalidraw-linux-arm64.tgz`. For macOS use `excalidraw-darwin-arm64.tgz`. Without npm, unpack the archive and put `package/excalidraw` on your `PATH`. The executable includes its runtime and rendering assets. [Rendering](rendering.md) still needs an installed browser.

Both installations provide the same `excalidraw` command, so choose one. For a native build, `excalidraw update --check` checks for new versions and `excalidraw update` prints the download link when a newer version is available. Repeat the installation to update.

## Quick start

### No account needed

`render`, `mermaid`, `diagram` and `check` run on your computer with an installed Chrome, Chromium, Edge or Firefox. Nothing is uploaded.

```bash
# Render a drawing, or each slide of a deck
excalidraw render drawing.excalidraw --out drawing.png
excalidraw render deck.excalidraw --all-frames --out slides/

# Turn a Mermaid diagram into an editable Excalidraw scene, or straight into an SVG
excalidraw mermaid flow.mmd --out flow.excalidraw
excalidraw mermaid flow.mmd --out flow.svg

# Find layout problems, such as text that doesn't fit its shape or arrows through shapes
excalidraw check drawing.excalidraw
```

### With Excalidraw+

Workspace commands need a login. `excalidraw login` logs in with the browser, or saves an API key: create one in Excalidraw+ under **Account settings → MCP/API key** (a personal key) or **Workspace settings → MCP/API Keys**; the [authentication docs](https://plus.excalidraw.com/docs/api/authentication) explain both.

```bash
# Log in once; later commands use it
excalidraw login

# Check which workspace you're logged in to
excalidraw whoami

# Create a collection, then a scene in it from a local file
excalidraw collections create --name "Product diagrams"
excalidraw scenes create --name "Architecture" --collection-id <collectionId> --file drawing.excalidraw

# Save a scene's content, or render it straight to PNG
excalidraw scenes content get <sceneId> --out scene.json
excalidraw scenes render <sceneId> --out scene.png

# Read feedback, start a thread on an element or reply using a thread ID from the list
excalidraw comments list <sceneId> --status open --output table
excalidraw comments create <sceneId> --element-id <elementId> --text "Where does this arrow lead?"
excalidraw comments reply <sceneId> <threadId> --text "I added a label."

# Share it with anyone who has the link, or embed one frame of it in another site
excalidraw scenes share <sceneId> --access view
excalidraw scenes readonly-links create <sceneId> --frame-id <frameId> | jq -r .embedHtml

# Draw with the Excalidraw+ MCP tools, without configuring an MCP server
excalidraw mcp tools --output table
excalidraw mcp call create_mermaid_diagram --args-file diagram.json
```

Every command has `--help` with examples, for instance `excalidraw scenes content patch --help`.

## Commands

No account needed:

| Command | What it does |
| --- | --- |
| `render` | Render a local file to PNG or SVG |
| `mermaid` | Convert a Mermaid diagram into an Excalidraw scene, PNG or SVG |
| `diagram` | Lay out a diagram spec (nodes, groups and edges) as an Excalidraw scene, PNG or SVG |
| `check` | Find layout problems in a local file |
| `update` | Update the CLI to the latest version |

With an Excalidraw+ login:

| Command | What it does |
| --- | --- |
| `login` | Log in with the browser or an API key, and save the login for later commands |
| `logout` | Remove the saved login, and revoke a browser login |
| `whoami` | Show the workspace, key type, credential source and API origin in use |
| `scenes` | List, create, rename, move, pin and trash scenes |
| `scenes share` | Turn a scene's public view or edit link on or off |
| `scenes share-slides` | Share a scene's frames as a presentation link, and change its settings |
| `scenes readonly-links` | Manage a scene's read-only links, which also embed it in other sites |
| `scenes content` | Read, replace or patch a scene's drawing |
| `scenes render` | Render a workspace scene to PNG or SVG |
| `comments` | List a scene's comment threads, start a thread or reply |
| `collections` | Manage collections and the scenes in them |
| `workspace` | Read or update the workspace name and picture |
| `workspace users` | List, update or remove members |
| `workspace invites` | Manage email invites and invite links |
| `logs` | Query the workspace audit log |
| `mcp` | Draw with the Excalidraw+ MCP tools: diagrams, charts, slides and screenshots |

Updating the workspace, and the `users`, `invites` and `logs` commands, need admin rights. A personal key that belongs to a member gets `HTTP 403`.

## Guides

- [Render to PNG or SVG](rendering.md): image options, slides, fonts and browsers.
- [Mermaid diagrams](mermaid.md): turn Mermaid, or a JSON diagram spec, into editable Excalidraw scenes.
- [Editing scene content](scene-content.md): replace or patch a workspace scene, and check its layout.
- [MCP tools](mcp.md): let an agent draw diagrams, charts and slides through the CLI's login.
- [Scripting and agents](scripting.md): JSON output, stdin and stdout, retries and exit codes.
- [Configuration](configuration.md): flags, environment variables and API keys.
