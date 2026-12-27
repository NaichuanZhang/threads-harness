// Serves the film. Cloudflare's static files answer a Range request with the
// whole file, and then Chrome's seek bar jumps back to the start.
export default {
  async fetch(request, env) {
    const whole = await env.ASSETS.fetch(request);
    if (whole.status !== 200) return whole;

    const headers = new Headers(whole.headers);
    headers.set("Accept-Ranges", "bytes");
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("Range") ?? "");
    const known = request.headers.get("If-Range");
    if (request.method !== "GET" || !range || range[0] === "bytes=-" || (known && known !== headers.get("ETag"))) {
      return new Response(whole.body, { headers });
    }

    const film = await whole.arrayBuffer();
    const size = film.byteLength;
    const [, from, to] = range;
    // "-500" asks for the last 500 bytes.
    const start = from ? Number(from) : Math.max(0, size - Number(to));
    const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
    headers.delete("Content-Length");
    if (start > end) {
      headers.set("Content-Range", `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    return new Response(film.slice(start, end + 1), { status: 206, headers });
  },
};
