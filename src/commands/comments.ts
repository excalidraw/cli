import { Command } from "commander";
import { apiPath, getClient } from "../client.js";
import { readTextFile } from "../io.js";
import { emitOutput } from "../output.js";
import {
  CommentCreateOptionsSchema,
  CommentListOptionsSchema,
  CommentReplyOptionsSchema,
  CommentTextFileSchema,
  parseOptions,
} from "../schemas.js";
import { commentTable } from "../tables.js";

import type { z } from "zod/v4";

function addTextOptions(command: Command) {
  return command
    .option("--text <text>", "comment text, up to 10,000 characters")
    .option("--text-file <file>", "read the comment from a UTF-8 file or from stdin with -");
}

async function commentBody({ text, textFile, ...place }: z.infer<typeof CommentCreateOptionsSchema>) {
  return {
    ...place,
    text:
      textFile === undefined
        ? text
        : parseOptions(CommentTextFileSchema, { textFile: await readTextFile(textFile) }).textFile,
  };
}

export function registerCommentsCommands(program: Command) {
  const comments = program
    .command("comments")
    .summary("Read, start and reply to comment threads on a scene")
    .description("Read feedback on a scene, pin a comment to the drawing or reply in an existing thread.")
    .addHelpText(
      "after",
      `
EXAMPLES
  $ excalidraw comments list <sceneId> --status open --output table
  $ excalidraw comments create <sceneId> --text "Where does this arrow lead?" --element-id <elementId>
  $ excalidraw comments reply <sceneId> <threadId> --text "I added a label."

NOTES
  Find scene IDs with "excalidraw scenes list" and thread IDs with "excalidraw comments list <sceneId>".
  Comments and replies notify people as they do in the app. A browser login or personal key posts as you. A workspace key posts as "Workspace API".
  Use "@[Name](userId)" to mention a workspace member or a guest who has commented on the scene.
`,
    );

  comments
    .command("list")
    .summary("List a scene's comment threads and replies")
    .description("List threads and their comments, oldest first. Includes open and resolved threads by default.")
    .argument("<sceneId>", "scene ID whose comments to read")
    .option("--status <status>", "filter threads by status (open or resolved)")
    .addHelpText(
      "after",
      `
EXAMPLES
  $ excalidraw comments list <sceneId>
  $ excalidraw comments list <sceneId> --status open --output table
  $ excalidraw comments list <sceneId> --status resolved | jq -r '.threads[].id'

NOTES
  All matching threads come back in one request. Use "threads[].id" from the JSON response to reply.
  --output table shows one row per comment with how long ago it was written, and shortens long text. The pin is an element ID or a pair of scene coordinates.
`,
    )
    .action(async (sceneId: string, options, command: Command) => {
      const query = parseOptions(CommentListOptionsSchema, options);
      const result = await getClient(command).request("GET", apiPath`/scenes/${sceneId}/comments`, { query });
      emitOutput(command, result, commentTable);
    });

  addTextOptions(
    comments
      .command("create")
      .summary("Start a comment thread")
      .description("Post a comment on a scene and print the new thread with its first comment.")
      .argument("<sceneId>", "scene ID to comment on"),
  )
    .option("--element-id <id>", "pin the thread to an element so it moves with it")
    .option("--x <number>", "horizontal scene coordinate, together with --y")
    .option("--y <number>", "vertical scene coordinate, together with --x")
    .addHelpText(
      "after",
      `
EXAMPLES
  $ excalidraw comments create <sceneId> --text "Ready for review"
  $ excalidraw comments create <sceneId> --element-id <elementId> --text "Can we shorten this label?"
  $ excalidraw comments create <sceneId> --x -120 --y 80 --text-file review.txt

NOTES
  Pass either --text or --text-file. Posting a comment can send notifications.
  Choose --element-id or both --x and --y. A point on an element pins the thread to that element.
  Without a pin, the thread starts at the top left of the scene's content. Find element IDs with "excalidraw scenes content get <sceneId>".
`,
    )
    .action(async (sceneId: string, options, command: Command) => {
      const body = await commentBody(parseOptions(CommentCreateOptionsSchema, options));
      const result = await getClient(command).request("POST", apiPath`/scenes/${sceneId}/comments`, { body });
      emitOutput(command, result);
    });

  addTextOptions(
    comments
      .command("reply")
      .summary("Reply in an open thread")
      .description("Post a reply to a comment thread and print the new comment.")
      .argument("<sceneId>", "scene ID the thread belongs to")
      .argument("<threadId>", "thread ID from comments list or comments create"),
  )
    .addHelpText(
      "after",
      `
EXAMPLES
  $ excalidraw comments reply <sceneId> <threadId> --text "Updated the label."
  $ echo "Done" | excalidraw comments reply <sceneId> <threadId> --text-file -

NOTES
  Pass either --text or --text-file. Posting a reply can notify people in the thread.
  A resolved thread returns HTTP 403 until someone reopens it in the app.
`,
    )
    .action(async (sceneId: string, threadId: string, options, command: Command) => {
      const body = await commentBody(parseOptions(CommentReplyOptionsSchema, options));
      const result = await getClient(command).request(
        "POST",
        apiPath`/scenes/${sceneId}/comments/${threadId}/replies`,
        { body },
      );
      emitOutput(command, result);
    });
}
