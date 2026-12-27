import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The site is written by hand, so nothing else notices a link to a page or file that is not there.
const root = path.resolve(import.meta.dirname, "../../site/public");
const pages = (fs.readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith(".html"));
const read = (page: string) => fs.readFileSync(path.join(root, page), "utf8");

/** The links and files of a page that are on the site itself, as paths from its root. */
function own(page: string): URL[] {
  const base = new URL(page.replace(/index\.html$/, ""), "https://site.test/");
  return [...read(page).matchAll(/\s(?:href|src|poster)="([^"]+)"/g)]
    .map(([, link]) => new URL(link, base))
    .filter((url) => url.origin === base.origin);
}

describe("the homepage and the blog", () => {
  it.each(pages)("%s links only to what is there", (page) => {
    const broken = own(page).filter((url) => {
      const target = path.join(url.pathname, url.pathname.endsWith("/") ? "index.html" : "");
      if (!fs.existsSync(path.join(root, target))) return true;
      return url.hash !== "" && !read(target).includes(`id="${url.hash.slice(1)}"`);
    });
    expect(broken.map(String)).toEqual([]);
  });

  it("lists every post on the blog page", () => {
    const listed = own("blog/index.html").map((url) => url.pathname);
    const posts = pages.filter((page) => /^blog[\\/][^\\/]+[\\/]index\.html$/.test(page));
    expect(posts.length).toBeGreaterThan(0);
    for (const post of posts) expect(listed).toContain(`/${path.dirname(post).replaceAll("\\", "/")}/`);
  });
});
