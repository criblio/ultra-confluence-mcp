// Local images in Markdown → page attachments.
//
// markdown-to-adf turns every `![alt](href)` on its own line into an
// external media node. Confluence can fetch an http(s) URL, but not a path
// on the caller's disk or a data: URI. For those we read the bytes here
// (they never pass through the agent's context), upload them to the page
// as attachments, and point the media node at the uploaded file.
//
// Everything is read and checked before anything is written, so a typo'd
// path fails the call instead of leaving a half-made page behind.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  ConfluenceClient,
  UploadedAttachment,
} from "../auth/confluence-client.js";
import type { AdfDocument, AdfNode } from "../types/adf.js";

// Only image files are uploaded. A path to anything else is an error rather
// than an upload, so `![x](~/.ssh/id_rsa)` can't attach a key to a page.
const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
};
const EXT_BY_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "image/bmp": ".bmp",
  "image/avif": ".avif",
};

export interface LocalImage {
  /** The href as written in the Markdown, for error messages. */
  source: string;
  filename: string;
  mediaType: string;
  bytes: Uint8Array;
  /** Every media node that shows this image; one upload serves them all. */
  nodes: AdfNode[];
}

type ImageRef =
  | { kind: "remote" }
  | { kind: "file"; path: string }
  | { kind: "data"; mediaType: string; bytes: Uint8Array };

// A URL scheme of two or more letters. One letter is a Windows drive (C:\).
const SCHEME_RE = /^[a-z][a-z0-9+.-]+:/i;
const DATA_URI_RE = /^data:([^;,]+)((?:;[^;,]*)*),(.*)$/is;

/** Directory that relative image paths resolve against. */
export function imageBaseDir(markdownFilePath: string | undefined): string {
  return markdownFilePath ? dirname(resolve(markdownFilePath)) : process.cwd();
}

function classify(href: string, baseDir: string): ImageRef {
  const h = href.trim();
  if (h.startsWith("//")) return { kind: "remote" };
  const data = DATA_URI_RE.exec(h);
  if (data) {
    const mediaType = data[1].toLowerCase();
    if (!EXT_BY_TYPE[mediaType]) {
      throw new Error(
        `Image data URI has unsupported type ${mediaType}. Supported: ${Object.keys(EXT_BY_TYPE).join(", ")}.`
      );
    }
    const base64 = /;base64$/i.test(data[2]);
    const bytes = base64
      ? Buffer.from(data[3], "base64")
      : Buffer.from(decodeURIComponent(data[3]), "utf8");
    return { kind: "data", mediaType, bytes };
  }
  if (/^file:/i.test(h)) return { kind: "file", path: fileURLToPath(h) };
  if (SCHEME_RE.test(h)) return { kind: "remote" };
  if (h === "~" || h.startsWith("~/")) {
    return { kind: "file", path: resolve(homedir(), h.slice(2)) };
  }
  return { kind: "file", path: isAbsolute(h) ? h : resolve(baseDir, h) };
}

async function readImageFile(
  source: string,
  path: string
): Promise<{ path: string; bytes: Uint8Array }> {
  // Markdown writers often percent-encode spaces; try the decoded path too.
  const candidates = [path];
  try {
    const decoded = decodeURIComponent(path);
    if (decoded !== path) candidates.push(decoded);
  } catch {
    // Not valid percent-encoding: use the path as written.
  }
  for (const p of candidates) {
    try {
      return { path: p, bytes: await readFile(p) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  throw new Error(`Image not found: ${source} (looked for ${path}).`);
}

function* mediaNodes(node: AdfNode): Generator<AdfNode> {
  if (node.type === "media") yield node;
  for (const child of node.content ?? []) yield* mediaNodes(child);
}

/**
 * Find the external media nodes in `doc` that point at local files or data:
 * URIs, and read their bytes. Relative paths resolve against `baseDir`.
 * Throws, naming the image, if a file is missing or isn't an image.
 */
export async function loadLocalImages(
  doc: AdfDocument,
  baseDir: string
): Promise<LocalImage[]> {
  const byKey = new Map<string, LocalImage>();
  const usedNames = new Set<string>();

  const uniqueName = (name: string): string => {
    const ext = extname(name);
    const stem = name.slice(0, name.length - ext.length);
    let candidate = name;
    for (let n = 2; usedNames.has(candidate.toLowerCase()); n++) {
      candidate = `${stem}-${n}${ext}`;
    }
    usedNames.add(candidate.toLowerCase());
    return candidate;
  };

  for (const top of doc.content) {
    for (const node of mediaNodes(top)) {
      const attrs = node.attrs ?? {};
      if (attrs.type !== "external" || typeof attrs.url !== "string") continue;
      const source = attrs.url;
      const ref = classify(source, baseDir);
      if (ref.kind === "remote") continue;

      let key: string;
      let make: () => Promise<Omit<LocalImage, "nodes">>;
      if (ref.kind === "data") {
        const hash = createHash("sha256").update(ref.bytes).digest("hex").slice(0, 12);
        key = `data:${hash}`;
        make = async () => ({
          source: `data:${ref.mediaType} image`,
          filename: uniqueName(`image-${hash}${EXT_BY_TYPE[ref.mediaType]}`),
          mediaType: ref.mediaType,
          bytes: ref.bytes,
        });
      } else {
        key = `file:${ref.path}`;
        const mediaType = IMAGE_TYPES[extname(ref.path).toLowerCase()];
        if (!mediaType) {
          throw new Error(
            `${source} is not an image file. Only ${Object.keys(IMAGE_TYPES).join(", ")} files are uploaded.`
          );
        }
        make = async () => {
          const file = await readImageFile(source, ref.path);
          return {
            source,
            filename: uniqueName(basename(file.path)),
            mediaType,
            bytes: file.bytes,
          };
        };
      }

      const existing = byKey.get(key);
      if (existing) {
        existing.nodes.push(node);
      } else {
        byKey.set(key, { ...(await make()), nodes: [node] });
      }
    }
  }
  return [...byKey.values()];
}

/**
 * A copy of `doc` with each local image's block replaced by an empty
 * paragraph. Used for the first write of a new page, which has no id to
 * attach images to yet. An empty paragraph is valid everywhere an image
 * block is, so the copy is always a valid document.
 */
export function withoutLocalImages(
  doc: AdfDocument,
  images: LocalImage[]
): AdfDocument {
  const local = new Set(images.flatMap((i) => i.nodes));
  const strip = (node: AdfNode): AdfNode => {
    if (node.type === "mediaSingle" && node.content?.some((c) => local.has(c))) {
      return { type: "paragraph", content: [] };
    }
    return node.content ? { ...node, content: node.content.map(strip) } : node;
  };
  return { ...doc, content: doc.content.map(strip) };
}

/**
 * Upload each image to the page, then point its media nodes at the
 * uploaded file. Uploads run one at a time: they all add to the same page.
 */
export async function attachLocalImages(
  client: Pick<ConfluenceClient, "uploadAttachment">,
  pageId: string,
  images: LocalImage[],
  pageStatus: "current" | "draft" = "current"
): Promise<UploadedAttachment[]> {
  const uploaded: UploadedAttachment[] = [];
  for (const image of images) {
    const att = await client.uploadAttachment(pageId, image, pageStatus);
    uploaded.push(att);
    for (const node of image.nodes) {
      const alt = node.attrs?.alt;
      node.attrs = {
        type: "file",
        id: att.extensions!.fileId,
        collection: att.extensions?.collectionName ?? `contentId-${pageId}`,
        ...(typeof alt === "string" && alt ? { alt } : {}),
      };
    }
  }
  return uploaded;
}
