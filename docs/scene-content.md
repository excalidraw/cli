# Editing scene content

`scenes content put` replaces the whole scene with your file, so elements missing from the file are removed. Use it when the file is the source of truth. The file only needs `elements`; missing fields such as `type`, `version`, `source`, `appState` and `files` are filled in, and the file is checked before anything is sent. The server sets `sceneVersion` itself, and editors that have the scene open reload it.

`scenes content patch` merges a partial payload into the stored scene. Prefer it for automated edits, such as an agent adding or changing specific content. Send at least one of `elements`, `appState` or `files`:

- Elements merge by ID, and the higher `version` wins; `versionNonce` breaks ties. To change an element, send it with its `version` increased. Elements you leave out are kept. Send an element with `isDeleted: true` to remove it.
- Files are added or replaced by ID.
- From `appState`, only `viewBackgroundColor` and `lockedMultiSelections` are stored.

```bash
echo '{"appState":{"viewBackgroundColor":"#f8f9fa"}}' | excalidraw scenes content patch <sceneId> --file -
```

`scenes create --file` creates a scene and fills it in one step: a full export is written as with `put`, and a partial payload like the one above is merged as with `patch`. An invalid file is rejected before the scene is created. If writing the content fails afterwards, the error names the new scene so you can retry with `scenes content put`.

`scenes content get` may return `filesFailedToEmbed`, the files the API couldn't include. `put` and `patch` ignore that field when you send the content back.

## Checking the layout

`check` finds the layout problems the Excalidraw+ MCP reports after every write, in a local file: text that doesn't fit its shape, arrows through shapes or on top of each other, labels and shapes that overlap, arrow ends that aren't attached, and more. Run it on content an agent or a script wrote before you send it.

```bash
excalidraw check scene.json
excalidraw scenes content get <sceneId> --out - | excalidraw check -
excalidraw check deck.excalidraw --frame-id <frameId> --strict
```

- It prints `{"issues": [...], "total": n}`. Each issue has a `type`, such as `text_overflow` or `arrow_through_shape`, a `severity` (`error` or `warning`), the `elementIds` it's about, and a `message` that says how to fix it. `--max-issues` caps the list (default 30); `total` counts them all.
- It exits with status 1 when an issue is an error, or with `--strict`, when there's any issue.
- `--frame-id` checks one frame and what's in it; `--element-ids` reports only the issues that involve those elements.
- It runs locally with the same browser as `render`, which measures text in the fonts it's drawn with. Nothing is uploaded.
- `excalidraw mermaid` runs the same check on the diagrams it writes, and lists what it finds as `layoutIssues`.
