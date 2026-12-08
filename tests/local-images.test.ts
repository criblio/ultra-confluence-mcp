import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { UploadedAttachment } from "../src/auth/confluence-client.js";
import { handlePageTool } from "../src/tools/pages.js";
import type { AdfDocument, AdfNode } from "../src/types/adf.js";
import {
  attachLocalImages,
  loadLocalImages,
  withoutLocalImages,
} from "../src/utils/local-images.js";
import { markdownToAdf } from "../src/utils/markdown-to-adf.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "local-images-"));
  await mkdir(join(dir, "images"));
  await mkdir(join(dir, "other"));
  await writeFile(join(dir, "images", "a.png"), PNG);
  await writeFile(join(dir, "images", "b c.png"), PNG);
  await writeFile(join(dir, "other", "a.png"), Buffer.from("other"));
  await writeFile(join(dir, "notes.txt"), "secret");
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function media(doc: AdfDocument): AdfNode[] {
  const out: AdfNode[] = [];
  const walk = (n: AdfNode) => {
    if (n.type === "media") out.push(n);
    n.content?.forEach(walk);
  };
  doc.content.forEach(walk);
  return out;
}

describe("loadLocalImages", () => {
  it("reads local files relative to the base dir and skips remote URLs", async () => {
    const doc = markdownToAdf(
      "![one](images/a.png)\n\n![web](https://example.com/x.png)\n\n![proto](//cdn.example.com/y.png)\n"
    );
    const images = await loadLocalImages(doc, dir);
    expect(images.map((i) => [i.filename, i.mediaType])).toEqual([["a.png", "image/png"]]);
    expect(Buffer.from(images[0].bytes)).toEqual(PNG);
  });

  it("uploads a file once however it is referenced", async () => {
    const doc = markdownToAdf(
      `![a](images/a.png)\n\n![b](./images/a.png)\n\n![c](${join(dir, "images", "a.png")})\n\n![d](${pathToFileURL(join(dir, "images", "a.png"))})\n`
    );
    const images = await loadLocalImages(doc, dir);
    expect(images).toHaveLength(1);
    expect(images[0].nodes).toHaveLength(4);
  });

  it("finds percent-encoded paths and names the attachment after the real file", async () => {
    const doc = markdownToAdf("![spaced](images/b%20c.png)\n");
    const [image] = await loadLocalImages(doc, dir);
    expect(image.filename).toBe("b c.png");
  });

  it("gives different files with the same name distinct attachment names", async () => {
    const doc = markdownToAdf("![1](images/a.png)\n\n![2](other/a.png)\n");
    await writeFile(join(dir, "other", "a.png"), PNG);
    const images = await loadLocalImages(doc, dir);
    expect(images.map((i) => i.filename)).toEqual(["a.png", "a-2.png"]);
  });

  it("decodes base64 and plain data: URIs", async () => {
    const svg = "<svg xmlns='http://www.w3.org/2000/svg'/>";
    const doc = markdownToAdf(
      `![b64](data:image/png;base64,${PNG.toString("base64")})\n\n![svg](data:image/svg+xml,${encodeURIComponent(svg)})\n`
    );
    const images = await loadLocalImages(doc, dir);
    expect(images.map((i) => i.mediaType)).toEqual(["image/png", "image/svg+xml"]);
    expect(Buffer.from(images[0].bytes)).toEqual(PNG);
    expect(Buffer.from(images[1].bytes).toString()).toBe(svg);
    expect(images[0].filename).toMatch(/^image-[0-9a-f]{12}\.png$/);
  });

  it("names a missing file", async () => {
    const doc = markdownToAdf("![x](images/nope.png)\n");
    await expect(loadLocalImages(doc, dir)).rejects.toThrow(/Image not found: images\/nope\.png/);
  });

  it("refuses files that aren't images", async () => {
    const doc = markdownToAdf("![x](notes.txt)\n");
    await expect(loadLocalImages(doc, dir)).rejects.toThrow(/notes\.txt is not an image file/);
  });

  it("refuses data: URIs that aren't images", async () => {
    const doc = markdownToAdf("![x](data:text/html;base64,PGI+aGk8L2I+)\n");
    await expect(loadLocalImages(doc, dir)).rejects.toThrow(/unsupported type text\/html/);
  });
});

describe("withoutLocalImages", () => {
  it("swaps local image blocks for empty paragraphs and leaves the original alone", async () => {
    const doc = markdownToAdf("Text\n\n![a](images/a.png)\n\n![web](https://example.com/x.png)\n");
    const images = await loadLocalImages(doc, dir);
    const stripped = withoutLocalImages(doc, images);
    expect(stripped.content.map((n) => n.type)).toEqual(["paragraph", "paragraph", "mediaSingle"]);
    expect(stripped.content[1].content).toEqual([]);
    expect(doc.content[1].type).toBe("mediaSingle");
  });
});

function fakeClient(opts: { status?: "current" | "draft"; failUpload?: boolean } = {}) {
  const calls: Array<{ op: string; path?: string; body?: any; status?: string; filename?: string }> = [];
  let n = 0;
  const client = {
    async get(path: string) {
      calls.push({ op: "get", path });
      return { results: [] };
    },
    async post(path: string, body: any) {
      calls.push({ op: "post", path, body });
      return { id: "42", status: opts.status ?? "current", version: { number: 1 } };
    },
    async put(path: string, body: any) {
      calls.push({ op: "put", path, body });
      return { id: "42", version: body.version };
    },
    async uploadAttachment(
      pageId: string,
      file: { filename: string },
      status: string
    ): Promise<UploadedAttachment> {
      if (opts.failUpload) throw new Error("quota exceeded");
      calls.push({ op: "upload", path: pageId, filename: file.filename, status });
      n++;
      return {
        id: `att${n}`,
        title: file.filename,
        extensions: { fileId: `file-${n}`, collectionName: `contentId-${pageId}` },
      };
    },
  };
  return { client: client as any, calls };
}

describe("attachLocalImages", () => {
  it("points every node of an image at its uploaded file", async () => {
    const doc = markdownToAdf("![first](images/a.png)\n\n![second](images/a.png)\n");
    const images = await loadLocalImages(doc, dir);
    const { client, calls } = fakeClient();
    await attachLocalImages(client, "42", images, "draft");
    expect(calls).toEqual([{ op: "upload", path: "42", filename: "a.png", status: "draft" }]);
    expect(media(doc).map((m) => m.attrs)).toEqual([
      { type: "file", id: "file-1", collection: "contentId-42", alt: "first" },
      { type: "file", id: "file-1", collection: "contentId-42", alt: "second" },
    ]);
  });
});

describe("page tools with local images", () => {
  const mdFile = () => join(dir, "page.md");
  beforeAll(async () => {
    await writeFile(mdFile(), "Intro\n\n![a](images/a.png)\n\n![web](https://example.com/x.png)\n");
  });

  it("creates the page, uploads its images, then embeds them in a second version", async () => {
    const { client, calls } = fakeClient();
    await handlePageTool(client, "confluence_create_page_from_markdown", {
      spaceId: "1",
      title: "T",
      markdownFilePath: mdFile(),
    });
    expect(calls.map((c) => c.op)).toEqual(["post", "upload", "put"]);

    const first = JSON.parse(calls[0].body.body.value) as AdfDocument;
    expect(media(first).map((m) => m.attrs?.type)).toEqual(["external"]);

    const put = calls[2];
    expect(put.path).toBe("/pages/42");
    expect(put.body.version.number).toBe(2);
    const final = JSON.parse(put.body.body.value) as AdfDocument;
    expect(media(final).map((m) => m.attrs?.type)).toEqual(["file", "external"]);
  });

  it("keeps a draft at version 1", async () => {
    const { client, calls } = fakeClient({ status: "draft" });
    await handlePageTool(client, "confluence_create_page_from_markdown", {
      spaceId: "1",
      title: "T",
      status: "draft",
      markdownFilePath: mdFile(),
    });
    expect(calls[1].status).toBe("draft");
    expect(calls[2].body.status).toBe("draft");
    expect(calls[2].body.version.number).toBe(1);
  });

  it("writes once when there are no local images", async () => {
    const { client, calls } = fakeClient();
    await handlePageTool(client, "confluence_create_page_from_markdown", {
      spaceId: "1",
      title: "T",
      markdown: "![web](https://example.com/x.png)\n",
    });
    expect(calls.map((c) => c.op)).toEqual(["post"]);
  });

  it("checks image files before creating anything", async () => {
    const { client, calls } = fakeClient();
    await expect(
      handlePageTool(client, "confluence_create_page_from_markdown", {
        spaceId: "1",
        title: "T",
        markdown: `![x](${join(dir, "missing.png")})\n`,
      })
    ).rejects.toThrow(/Image not found/);
    expect(calls).toEqual([]);
  });

  it("says which page was created when an upload fails", async () => {
    const { client } = fakeClient({ failUpload: true });
    await expect(
      handlePageTool(client, "confluence_create_page_from_markdown", {
        spaceId: "1",
        title: "T",
        markdownFilePath: mdFile(),
      })
    ).rejects.toThrow(/Created page 42 without its images.*quota exceeded.*version 1/);
  });

  it("uploads before updating an existing page", async () => {
    const { client, calls } = fakeClient();
    await handlePageTool(client, "confluence_update_page_from_markdown", {
      pageId: "42",
      title: "T",
      version: 3,
      markdownFilePath: mdFile(),
    });
    expect(calls.map((c) => c.op)).toEqual(["upload", "put"]);
    expect(calls[1].body.version.number).toBe(4);
    const final = JSON.parse(calls[1].body.body.value) as AdfDocument;
    expect(media(final).map((m) => m.attrs?.type)).toEqual(["file", "external"]);
  });
});
