import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import lockfile from "proper-lockfile";
import { HpcError } from "./core/types.js";

export const MAX_GUIDE_BYTES = 1024 * 1024;
export const RECOMMENDED_GUIDE_BYTES = 16 * 1024;
export const RECOMMENDED_GUIDE_LINES = 200;
/** Local Markdown data, scoped to the chosen configuration, never plugin assets. */
export class GuideStore {
  readonly root: string;
  constructor(configPath: string) {
    this.root = join(
      dirname(configPath),
      basename(configPath) === "config.json"
        ? "guides"
        : `${basename(configPath)}.guides`,
    );
  }
  private path(id: string): string {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
      throw new HpcError("Invalid server ID", "GUIDE_INVALID");
    return join(this.root, `${id}.md`);
  }
  private stat(path: string) {
    try {
      return lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new HpcError("Cannot access local guide", "GUIDE_IO_ERROR");
    }
  }
  private read(id: string) {
    const path = this.path(id),
      directory = this.stat(this.root),
      info = this.stat(path);
    if (directory?.isSymbolicLink() || info?.isSymbolicLink())
      throw new HpcError(
        "Guide directory/files must not be symlinks",
        "GUIDE_UNSAFE_PATH",
      );
    if (!info) return { path, exists: false as const, revision: null };
    if (!info.isFile() || info.size > MAX_GUIDE_BYTES)
      throw new HpcError(
        "Guide must be a Markdown file no larger than 1 MiB",
        "GUIDE_INVALID",
      );
    const content = readFileSync(path, "utf8");
    const totalLines = content
      ? content.split("\n").length - (content.endsWith("\n") ? 1 : 0)
      : 0;
    const maintenanceRecommended =
      Buffer.byteLength(content) > RECOMMENDED_GUIDE_BYTES ||
      totalLines > RECOMMENDED_GUIDE_LINES;
    return {
      path,
      exists: true as const,
      revision: createHash("sha256").update(content).digest("hex"),
      content,
      bytes: Buffer.byteLength(content),
      totalLines,
      maintenanceRecommended,
      recommendedBytes: RECOMMENDED_GUIDE_BYTES,
      recommendedLines: RECOMMENDED_GUIDE_LINES,
      ...(maintenanceRecommended
        ? {
            maintenanceHint:
              "Condense and deduplicate the existing guide before adding more. Keep current reusable facts, not task logs; prefer a revision-protected patch.",
          }
        : {}),
      updatedAt: info.mtime.toISOString(),
    };
  }
  info(id: string) {
    const path = this.path(id);
    try {
      const value = this.read(id);
      if (!value.exists) return value;
      const { content: _content, ...info } = value;
      return info;
    } catch (error) {
      return {
        path,
        exists: true,
        revision: null,
        error: {
          code: error instanceof HpcError ? error.code : "GUIDE_IO_ERROR",
          message:
            "Guide is unavailable; inspect its size and local permissions",
        },
      };
    }
  }
  get(id: string, startLine = 1, lineCount = 200) {
    if (
      !Number.isInteger(startLine) ||
      startLine < 1 ||
      !Number.isInteger(lineCount) ||
      lineCount < 1 ||
      lineCount > 500
    )
      throw new HpcError(
        "Use startLine >= 1 and lineCount between 1 and 500",
        "GUIDE_INVALID",
      );
    const value = this.read(id);
    if (!value.exists)
      return {
        ...value,
        content: "",
        totalLines: 0,
        startLine,
        nextStartLine: null,
        trust: "reference-data",
        message:
          "No local guide yet. Ask the user for this cluster's manual; do not guess site-specific settings.",
      };
    const lines = value.content.split("\n");
    if (lines.at(-1) === "") lines.pop();
    const page = lines.slice(startLine - 1, startLine - 1 + lineCount);
    return {
      ...value,
      content: page.join("\n"),
      totalLines: lines.length,
      startLine,
      nextStartLine:
        startLine - 1 + page.length < lines.length
          ? startLine + page.length
          : null,
      trust: "reference-data",
    };
  }
  async set(id: string, content: string, expectedRevision?: string) {
    return this.edit(id, expectedRevision, () => content);
  }
  async patch(
    id: string,
    oldText: string,
    newText: string,
    expectedRevision: string,
  ) {
    if (!oldText)
      throw new HpcError("oldText must not be empty", "GUIDE_INVALID");
    return this.edit(id, expectedRevision, (current) => {
      if (!current.exists)
        throw new HpcError(
          "Guide does not exist; create it with server_guide_set",
          "GUIDE_NOT_FOUND",
        );
      const index = current.content.indexOf(oldText);
      if (index < 0 || current.content.indexOf(oldText, index + 1) >= 0)
        throw new HpcError(
          "oldText must match exactly once; read the guide and include more context",
          "GUIDE_PATCH_CONFLICT",
        );
      return (
        current.content.slice(0, index) +
        newText +
        current.content.slice(index + oldText.length)
      );
    });
  }
  private async edit(
    id: string,
    revision: string | undefined,
    edit: (current: ReturnType<GuideStore["read"]>) => string,
  ) {
    const path = this.path(id);
    this.read(id);
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(path, {
      realpath: false,
      stale: 10000,
      retries: { retries: 20, minTimeout: 25, maxTimeout: 200 },
    });
    let temporary = "";
    try {
      const current = this.read(id);
      if (current.exists ? current.revision !== revision : Boolean(revision))
        throw new HpcError(
          "Guide changed or expectedRevision is missing; read it again before saving",
          "GUIDE_CONFLICT",
        );
      let content = edit(current);
      if (content && !content.endsWith("\n")) content += "\n";
      if (
        content.includes("\0") ||
        Buffer.byteLength(content) > MAX_GUIDE_BYTES
      )
        throw new HpcError(
          "Guide must be text without NUL, at most 1 MiB",
          "GUIDE_INVALID",
        );
      temporary = `${path}.${randomUUID()}.tmp`;
      writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
      renameSync(temporary, path);
      temporary = "";
      return this.info(id);
    } finally {
      if (temporary) {
        try {
          unlinkSync(temporary);
        } catch {
          /* Preserve original write error. */
        }
      }
      await release();
    }
  }
}
