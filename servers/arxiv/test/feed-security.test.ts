import { describe, expect, it } from "vitest";

import { createServer } from "../src/index.js";

const VALID_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/2401.00001v1</id>
    <title>Toolkit Agents for Reliable Patches</title>
    <summary>A paper about safe automation.</summary>
    <published>2024-01-01T00:00:00Z</published>
    <updated>2024-01-02T00:00:00Z</updated>
    <author><name>Marki Example</name></author>
    <link title="pdf" href="http://arxiv.org/pdf/2401.00001v1" rel="related" type="application/pdf"/>
    <link href="http://arxiv.org/abs/2401.00001v1" rel="alternate" type="text/html"/>
    <category term="cs.AI" scheme="http://arxiv.org/schemas/atom"/>
    <arxiv:primary_category term="cs.AI" scheme="http://arxiv.org/schemas/atom"/>
  </entry>
</feed>`;

const OVERSIZED_BYTES = 6 * 1024 * 1024;

function captureFetch(response: () => Response | Promise<Response>) {
  const calls: Array<{ url: string | URL | Request; init?: RequestInit | undefined }> = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url, init });
    return response();
  }) as typeof fetch;
  return { calls, fakeFetch };
}

async function searchWithFetch(fakeFetch: typeof fetch): Promise<unknown> {
  const server = await createServer({ env: {}, fetch: fakeFetch });
  try {
    return await server.invokeTool("search_papers", { query: "agents", maxResults: 5, sortBy: "relevance" });
  } finally {
    await server.close();
  }
}

describe("arxiv feed fetching hardening", () => {
  it("parses a valid feed served as a stream", async () => {
    const encoder = new TextEncoder();
    const { fakeFetch } = captureFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(VALID_FEED));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "application/atom+xml" } },
        ),
    );

    const result = await searchWithFetch(fakeFetch);
    expect((result as { text: string }).text).toContain("2401.00001");
  });

  it("rejects a response whose declared content-length exceeds the feed limit", async () => {
    const { fakeFetch } = captureFetch(
      () =>
        new Response(VALID_FEED, {
          status: 200,
          headers: { "content-length": String(OVERSIZED_BYTES) },
        }),
    );

    await expect(searchWithFetch(fakeFetch)).rejects.toThrow(/exceeded the \d+-byte limit/);
  });

  it("stops reading a streamed body once it exceeds the feed limit", async () => {
    const encoder = new TextEncoder();
    let cancelled = false;
    const { fakeFetch } = captureFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(encoder.encode("<entry>padding</entry>".repeat(1024)));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 },
        ),
    );

    await expect(searchWithFetch(fakeFetch)).rejects.toThrow(/exceeded the \d+-byte limit/);
    expect(cancelled).toBe(true);
  });

  it("bounds error response bodies", async () => {
    const encoder = new TextEncoder();
    const { fakeFetch } = captureFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(encoder.encode("x".repeat(64 * 1024)));
            },
          }),
          { status: 500 },
        ),
    );

    await expect(searchWithFetch(fakeFetch)).rejects.toThrow(/exceeded the \d+-byte limit/);
  });

  it("passes a timeout signal to fetch", async () => {
    const { calls, fakeFetch } = captureFetch(() => new Response(VALID_FEED, { status: 200 }));

    await searchWithFetch(fakeFetch);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.init?.signal?.aborted).toBe(false);
  });

  it("converts upstream timeouts into external service errors", async () => {
    const fakeFetch = (async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as typeof fetch;

    await expect(searchWithFetch(fakeFetch)).rejects.toThrow(/timed out/);
  });

  it("converts mid-stream read timeouts into external service errors", async () => {
    const { fakeFetch } = captureFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(new DOMException("The operation timed out.", "TimeoutError"));
            },
          }),
          { status: 200 },
        ),
    );

    await expect(searchWithFetch(fakeFetch)).rejects.toThrow(/timed out/);
  });
});
