import markdownIt from "markdown-it";
import sharp from "sharp";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// ---- Fast images -------------------------------------------------------
// Pictures uploaded in Pages CMS stay untouched in /images. At build time every
// <img>, video poster and hero background that points at /images/... is swapped
// for small WebP copies in /img/ (several widths + srcset), so pages load fast.
const IMG_WIDTHS = [480, 720, 1080, 1600];
const imgCache = new Map();
async function webpSet(url) {
  if (imgCache.has(url)) return imgCache.get(url);
  const job = (async () => {
    let rel;
    try { rel = decodeURI(url.split("?")[0].replace(/&#39;/g, "'").replace(/&amp;/g, "&")); } catch { return null; }
    if (!/^\/images\/.+\.(jpe?g|png|webp)$/i.test(rel)) return null;
    const src = path.join("src", rel);
    if (!fs.existsSync(src)) return null;
    const meta = await sharp(src).metadata();
    const hash = crypto.createHash("md5").update(rel + fs.statSync(src).size).digest("hex").slice(0, 10);
    const base = path.basename(rel).replace(/\.[^.]+$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "img";
    const widths = IMG_WIDTHS.filter((w) => w < meta.width);
    widths.push(Math.min(meta.width, 1600));
    const uniq = [...new Set(widths)].sort((a, b) => a - b);
    fs.mkdirSync("_site/img", { recursive: true });
    const out = [];
    for (const w of uniq) {
      const name = `${base}-${hash}-${w}.webp`;
      const dest = path.join("_site/img", name);
      if (!fs.existsSync(dest)) await sharp(src).resize({ width: w }).webp({ quality: 72 }).toFile(dest);
      out.push({ w, url: `/img/${name}` });
    }
    const h = Math.round((meta.height * uniq[uniq.length - 1]) / meta.width);
    return { set: out, width: uniq[uniq.length - 1], height: h };
  })();
  imgCache.set(url, job);
  return job;
}
async function replaceAsync(str, re, fn) {
  const jobs = [];
  str.replace(re, (...a) => { jobs.push(fn(...a)); return a[0]; });
  const res = await Promise.all(jobs);
  let i = 0;
  return str.replace(re, () => res[i++]);
}

const md = markdownIt({ html: false, breaks: false, linkify: true, typographer: true });

export default function (eleventyConfig) {
  // Copy static files straight through
  ["src/images", "src/files", "src/styles.css", "src/favicon.svg", "src/robots.txt", "src/_headers", "src/fonts"].forEach((p) =>
    eleventyConfig.addPassthroughCopy(p)
  );

  // Text typed in the editor -> paragraphs. Blank line = new paragraph, *word* = italic, **word** = bold.
  eleventyConfig.addFilter("md", (s) => (s ? md.render(String(s)) : ""));
  eleventyConfig.addFilter("mdInline", (s) => (s ? md.renderInline(String(s)) : ""));

  // YouTube link (any format) -> video id
  eleventyConfig.addFilter("youtubeId", (url) => {
    if (!url) return "";
    const m = String(url).match(/(?:youtu\.be\/|v=|embed\/|shorts\/)([A-Za-z0-9_-]{11})/);
    return m ? m[1] : "";
  });

  eleventyConfig.addFilter("u", (p) => (p ? encodeURI(decodeURI(String(p))) : ""));
  eleventyConfig.addFilter("head", (arr, n) => (arr || []).slice(0, n));
  eleventyConfig.addFilter("isoDate", (d) => new Date(d).toISOString().slice(0, 10));
  eleventyConfig.addFilter("niceDate", (d) =>
    new Date(d).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" })
  );
  eleventyConfig.addFilter("absUrl", (p, base) => (!p ? "" : /^https?:/.test(p) ? p : base.replace(/\/$/, "") + p));

  eleventyConfig.addTransform("fast-images", async function (content) {
    if (!(this.page.outputPath || "").endsWith(".html")) return content;
    // <img src="/images/..."> -> WebP with srcset, width and height
    content = await replaceAsync(content, /<img\b([^>]*?)\bsrc="(\/images\/[^"]+)"([^>]*)>/g, async (m, pre, src, post) => {
      const r = await webpSet(src);
      if (!r) return m;
      const all = pre + post;
      const srcset = r.set.map((x) => `${x.url} ${x.w}w`).join(", ");
      const mid = r.set.find((x) => x.w >= 1080) || r.set[r.set.length - 1];
      let extra = ` srcset="${srcset}"`;
      if (!/\bsizes=/.test(all)) extra += ` sizes="(max-width: 700px) 100vw, 700px"`;
      if (!/\bwidth=/.test(all)) extra += ` width="${r.width}" height="${r.height}"`;
      if (!/\bdecoding=/.test(all)) extra += ` decoding="async"`;
      return `<img${pre}src="${mid.url}"${extra}${post}>`;
    });
    // video posters and CSS backgrounds -> one large WebP
    content = await replaceAsync(content, /poster="(\/images\/[^"]+)"/g, async (m, src) => {
      const r = await webpSet(src);
      return r ? `poster="${r.set[r.set.length - 1].url}"` : m;
    });
    const preloads = [];
    content = await replaceAsync(content, /url\('(\/images\/.+?)'\)/g, async (m, src) => {
      const r = await webpSet(src);
      if (!r) return m;
      const pick = (r.set.find((x) => x.w >= 1080) || r.set[r.set.length - 1]).url;
      preloads.push(pick);
      return `url('${pick}')`;
    });
    // the first background picture is usually the hero: ask for it early
    if (preloads.length) content = content.replace("</head>", `<link rel="preload" as="image" href="${preloads[0]}" fetchpriority="high">\n</head>`);
    return content;
  });

  eleventyConfig.addCollection("news", (api) =>
    api.getFilteredByGlob("src/news/*.md").sort((a, b) => b.date - a.date)
  );

  return {
    dir: { input: "src", output: "_site", includes: "_includes", data: "_data" },
    templateFormats: ["njk", "md"],
    markdownTemplateEngine: "njk",
    htmlTemplateEngine: "njk",
  };
}
