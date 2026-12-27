import { describe, expect, it } from "vitest";
// @ts-expect-error: plain JavaScript, deployed as it is.
import worker from "../../site/worker.js";

const env = {
  ASSETS: {
    fetch: async (request: Request) =>
      request.url.endsWith("/film.mp4")
        ? new Response(request.method === "HEAD" ? null : "0123456789", { headers: { ETag: '"a"', "Content-Type": "video/mp4" } })
        : new Response("no", { status: 404 }),
  },
};

async function get(headers: Record<string, string> = {}, path = "/film.mp4", method = "GET") {
  const response: Response = await worker.fetch(new Request(`https://site.test${path}`, { headers, method }), env);
  return { status: response.status, range: response.headers.get("Content-Range"), type: response.headers.get("Content-Type"), body: await response.text() };
}

describe("the film on the homepage", () => {
  it("answers a range with that part", async () => {
    expect(await get({ Range: "bytes=0-1" })).toEqual({ status: 206, range: "bytes 0-1/10", type: "video/mp4", body: "01" });
    expect(await get({ Range: "bytes=7-" })).toMatchObject({ status: 206, range: "bytes 7-9/10", body: "789" });
    expect(await get({ Range: "bytes=8-99" })).toMatchObject({ status: 206, range: "bytes 8-9/10", body: "89" });
    expect(await get({ Range: "bytes=-3" })).toMatchObject({ status: 206, range: "bytes 7-9/10", body: "789" });
    expect(await get({ Range: "bytes=2-3", "If-Range": '"a"' })).toMatchObject({ status: 206, body: "23" });
  });

  it("refuses a range outside the file", async () => {
    expect(await get({ Range: "bytes=10-" })).toMatchObject({ status: 416, range: "bytes */10", body: "" });
  });

  it("sends the whole file otherwise", async () => {
    for (const headers of [{}, { Range: "bytes=-" }, { Range: "bytes=0-1,4-5" }, { Range: "bytes=0-1", "If-Range": '"old"' }]) {
      expect(await get(headers as Record<string, string>)).toMatchObject({ status: 200, range: null, body: "0123456789" });
    }
    expect(await get({ Range: "bytes=0-1" }, "/film.mp4", "HEAD")).toMatchObject({ status: 200, body: "" });
    expect(await get({}, "/other")).toMatchObject({ status: 404, body: "no" });
  });
});
