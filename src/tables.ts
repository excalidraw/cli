import { column, pick, timeAgo } from "./table.js";

import type { TableSpec } from "./table.js";

const listRows = (key: string) => (value: unknown) => {
  const rows = pick(value, key);
  return Array.isArray(rows) ? rows : [];
};

export const sceneTable: TableSpec = {
  rows: listRows("data"),
  columns: [
    column("id", "metadata.id"),
    column("name", "metadata.name"),
    column("collection", "metadata.collection"),
    column("pinned", "metadata.pinned"),
    column("updated", "metadata.updated"),
  ],
};

export const readOnlyLinkTable: TableSpec = {
  rows: listRows("links"),
  columns: [column("id", "id"), column("name", "name"), column("status", "status"), column("created", "created")],
};

const threads = listRows("threads");
const comments = listRows("comments");

export const commentTable: TableSpec = {
  rows: (value) => threads(value).flatMap((thread) => comments(thread).map((comment) => ({ thread, comment }))),
  columns: [
    column("thread", "thread.id"),
    { header: "status", value: (row) => (pick(row, "thread.resolved") ? "resolved" : "open") },
    {
      header: "pin",
      value: (row) => pick(row, "thread.elementId") ?? `${pick(row, "thread.x")},${pick(row, "thread.y")}`,
    },
    { header: "author", value: (row) => pick(row, "comment.author.name") ?? pick(row, "comment.author.id") },
    // The JSON output has the exact time. A table is for reading, where a comment's age says more.
    { header: "created", value: (row) => timeAgo(pick(row, "comment.created")) },
    column("text", "comment.text"),
  ],
};

export const collectionTable: TableSpec = {
  rows: listRows("data"),
  columns: [column("id", "id"), column("name", "name"), column("created", "created")],
};

export const userTable: TableSpec = {
  rows: listRows("data"),
  columns: [
    column("id", "id"),
    column("name", "name"),
    column("email", "email"),
    column("role", "role"),
    column("last active", "lastActive"),
  ],
};

export const inviteTable: TableSpec = {
  rows: listRows("data"),
  columns: [
    column("id", "id"),
    column("type", "type"),
    column("email", "email"),
    column("role", "role"),
    column("status", "status"),
    {
      header: "uses",
      // Email invites carry no usage limit, so the cell stays empty.
      value: (row) => {
        const maxUses = pick(row, "maxUses");
        return maxUses === undefined || maxUses === null ? null : `${pick(row, "uses") ?? 0}/${maxUses}`;
      },
    },
    column("domains", "restrictedDomains"),
  ],
};

export const logTable: TableSpec = {
  rows: listRows("logs"),
  columns: [
    column("time", "created_at"),
    column("action", "action"),
    column("operation", "operation"),
    { header: "user", value: (row) => pick(row, "user_email") ?? pick(row, "user_id") },
    column("status", "status"),
  ],
};

export const mcpToolTable: TableSpec = {
  rows: listRows("tools"),
  columns: [
    column("tool", "name"),
    {
      header: "access",
      value: (row) => (pick(row, "readOnly") ? "read" : pick(row, "destructive") ? "write" : "add"),
    },
    column("summary", "summary"),
  ],
};

/** Renders a flat object as two columns: one row per key. */
export const keyValueTable: TableSpec = {
  rows: (value) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.entries(flatten(value as Record<string, unknown>)).map(([key, item]) => ({ key, item }))
      : [],
  columns: [column("field", "key"), column("value", "item")],
};

function flatten(value: Record<string, unknown>, prefix = ""): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, item] of Object.entries(value)) {
    const name = prefix ? `${prefix}.${key}` : key;

    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      Object.assign(result, flatten(item as Record<string, unknown>, name));
    } else {
      result[name] = item;
    }
  }

  return result;
}
