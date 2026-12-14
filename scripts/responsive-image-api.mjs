import { createHash } from "node:crypto";
import path from "node:path";
import { createIPX, createIPXNodeServer, ipxFSStorage } from "ipx";

const DEFAULT_MAX_AGE = 24 * 60 * 60;
// The app asks for screen-sized images; anything larger is refused so a request can't make sharp allocate huge canvases.
const MAX_DIMENSION = 4096;
const MAX_CACHE_ENTRIES = 128;
const MAX_CACHE_ITEM_BYTES = 2 * 1024 * 1024;

// True when the modifiers segment of /_ipx/<modifiers>/<path> names a size above MAX_DIMENSION.
export const oversized = (url = "") => (url.split("?")[0].split("/")[1]?.match(/\d+/g) || []).some((value) => Number(value) > MAX_DIMENSION);

function acceptBucket(accept = "") {
  if (accept.includes("image/avif")) return "avif";
  if (accept.includes("image/webp")) return "webp";
  return "default";
}

export function responsiveImageApi(options = {}) {
  let handler;
  const cache = new Map();
  const inflight = new Map();

  const serveCached = (req, res, entry) => {
    res.statusCode = 200;
    if (entry.contentType) res.setHeader("Content-Type", entry.contentType);
    if (entry.cacheControl) res.setHeader("Cache-Control", entry.cacheControl);
    res.setHeader("ETag", entry.etag);
    if (req.headers["if-none-match"] === entry.etag) {
      res.statusCode = 304;
      return res.end();
    }
    res.setHeader("Content-Length", entry.body.length);
    return res.end(entry.body);
  };

  const attach = (server) => {
    server.middlewares.use("/_ipx", (req, res, next) => {
      if (!handler) return next();
      if (oversized(req.url)) {
        res.statusCode = 400;
        return res.end("Image size too large");
      }
      if (req.method !== "GET" && req.method !== "HEAD") return handler(req, res);

      const key = `${acceptBucket(req.headers.accept)}:${req.url}`;
      const hit = cache.get(key);
      if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return serveCached(req, res, hit);
      }

      const pending = inflight.get(key);
      if (pending) {
        pending.then((entry) => {
          if (entry) serveCached(req, res, entry);
          else handler(req, res);
        }).catch(() => {
          if (!res.headersSent) { res.statusCode = 500; res.end(); }
        });
        return;
      }

      let resolveInflight;
      const promise = new Promise((resolve) => { resolveInflight = resolve; });
      inflight.set(key, promise);

      const chunks = [];
      let totalBytes = 0;
      let cacheable = true;
      const origWrite = res.write.bind(res);
      const origEnd = res.end.bind(res);

      res.write = (chunk, encoding, cb) => {
        if (cacheable && chunk) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined);
          totalBytes += buf.length;
          if (totalBytes <= MAX_CACHE_ITEM_BYTES) chunks.push(buf);
          else { cacheable = false; chunks.length = 0; }
        }
        return origWrite(chunk, encoding, cb);
      };

      res.end = (chunk, encoding, cb) => {
        if (cacheable && chunk && typeof chunk !== "function") {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined);
          totalBytes += buf.length;
          if (totalBytes <= MAX_CACHE_ITEM_BYTES) chunks.push(buf);
          else { cacheable = false; chunks.length = 0; }
        }
        let entry = null;
        if (cacheable && res.statusCode === 200 && chunks.length) {
          const body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
          const etag = res.getHeader("etag") || `W/"${createHash("sha1").update(body).digest("base64url")}"`;
          entry = {
            body,
            contentType: res.getHeader("content-type"),
            cacheControl: res.getHeader("cache-control") || `public, max-age=${options.maxAge || DEFAULT_MAX_AGE}`,
            etag: String(etag),
          };
          cache.set(key, entry);
          if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
        }
        inflight.delete(key);
        resolveInflight(entry);
        return origEnd(chunk, encoding, cb);
      };

      return handler(req, res);
    });
  };

  return {
    name: "wardrobe-responsive-images",
    apply: "serve",
    configResolved(config) {
      const publicDir = path.resolve(config.publicDir || path.join(config.root, "public"));
      const buildDir = path.resolve(config.root, config.build.outDir || "dist");
      const storage = ipxFSStorage({
        dir: [publicDir, buildDir],
        maxAge: options.maxAge || DEFAULT_MAX_AGE,
      });
      const ipx = createIPX({
        storage,
      });
      handler = createIPXNodeServer(ipx);
    },
    configureServer: attach,
    configurePreviewServer: attach,
  };
}
