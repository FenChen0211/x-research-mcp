import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { LRUCache } from "lru-cache";

const upstreamBaseUrl = "https://api.fxtwitter.com";
const port = Number.parseInt(process.env.PORT ?? "8789", 10);
const apiKey = process.env.API_KEY;
const requestLimit = Number.parseInt(process.env.RATE_LIMIT_PER_MINUTE ?? "60", 10);
const maxResponseBytes = Number.parseInt(process.env.MAX_RESPONSE_BYTES ?? "5242880", 10);

if (!apiKey) throw new Error("API_KEY must be set");

const allowedPaths = [
  /^\/2\/status\/[^/]+$/,
  /^\/2\/thread\/[^/]+$/,
  /^\/2\/conversation\/[^/]+$/,
  /^\/2\/search$/,
  /^\/2\/profile\/[^/]+$/,
  /^\/2\/profile\/[^/]+\/statuses$/,
  /^\/2\/profile\/[^/]+\/(followers|following)$/,
  /^\/2\/typeahead$/,
];

type CachedResponse = { body: Uint8Array; contentType: string; status: number };
const cache = new LRUCache<string, CachedResponse>({ max: 500, ttl: 2 * 60_000 });
const rateWindows = new LRUCache<string, { count: number; resetAt: number }>({ max: 10_000 });
let lastUpstreamCheck = { checkedAt: 0, ok: false };

function jsonError(message: string, status: number, code: string) {
  return Response.json({ error: { code, message, retryable: status >= 500 } }, { status });
}

function cacheTtl(path: string) {
  return /^\/2\/(status|thread|profile)\//.test(path) ? 10 * 60_000 : 2 * 60_000;
}

function allowed(path: string) {
  return allowedPaths.some((pattern) => pattern.test(path));
}

function responseBody(body: Uint8Array) {
  return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
}

function authenticate(request: Request) {
  const supplied = request.headers.get("authorization");
  return supplied === `Bearer ${apiKey}`;
}

function rateLimited(request: Request) {
  const identity = request.headers.get("authorization") ?? "anonymous";
  const now = Date.now();
  const current = rateWindows.get(identity);
  if (!current || current.resetAt <= now) {
    rateWindows.set(identity, { count: 1, resetAt: now + 60_000 }, { ttl: 60_000 });
    return false;
  }
  current.count += 1;
  rateWindows.set(identity, current, { ttl: current.resetAt - now });
  return current.count > requestLimit;
}

async function fetchUpstream(pathAndQuery: string) {
  const response = await fetch(new URL(pathAndQuery, upstreamBaseUrl), {
    headers: { accept: "application/json", "user-agent": "x-research-mcp-gateway/1.0" },
    signal: AbortSignal.timeout(15_000),
  });
  const length = Number.parseInt(response.headers.get("content-length") ?? "0", 10);
  if (length > maxResponseBytes) throw new RangeError("Upstream response exceeds configured size limit");
  const body = new Uint8Array(await response.arrayBuffer());
  if (body.byteLength > maxResponseBytes) throw new RangeError("Upstream response exceeds configured size limit");
  return { body, status: response.status, contentType: response.headers.get("content-type") ?? "application/json; charset=utf-8" };
}

const app = new Hono();

app.get("/health", async (c) => {
  const now = Date.now();
  if (now - lastUpstreamCheck.checkedAt > 60_000) {
    try {
      const response = await fetch(`${upstreamBaseUrl}/2/status/20`, { method: "HEAD", signal: AbortSignal.timeout(5_000) });
      lastUpstreamCheck = { checkedAt: now, ok: response.ok };
    } catch { lastUpstreamCheck = { checkedAt: now, ok: false }; }
  }
  return c.json({ status: lastUpstreamCheck.ok ? "ok" : "degraded", upstream: { reachable: lastUpstreamCheck.ok } }, lastUpstreamCheck.ok ? 200 : 503);
});

app.use("/2/*", async (c, next) => {
  if (c.req.method !== "GET") return jsonError("Only GET is allowed", 405, "method_not_allowed");
  if (!allowed(c.req.path)) return jsonError("The requested API path is not allowed", 404, "not_found");
  if (!authenticate(c.req.raw)) return jsonError("A valid Bearer API key is required", 401, "unauthorized");
  if (rateLimited(c.req.raw)) return jsonError("Rate limit exceeded", 429, "rate_limited");
  await next();
});

app.all("/2/*", async (c) => {
  const key = `${c.req.path}${new URL(c.req.url).search}`;
  const hit = cache.get(key);
  if (hit) return new Response(responseBody(hit.body), { status: hit.status, headers: { "content-type": hit.contentType, "cache-control": "private, max-age=60", "x-cache": "HIT" } });
  try {
    const upstream = await fetchUpstream(key);
    if (upstream.status >= 200 && upstream.status < 300) cache.set(key, upstream, { ttl: cacheTtl(c.req.path) });
    return new Response(responseBody(upstream.body), { status: upstream.status, headers: { "content-type": upstream.contentType, "cache-control": "private, max-age=60", "x-cache": "MISS" } });
  } catch (error) {
    if (error instanceof RangeError) return jsonError(error.message, 502, "response_too_large");
    if (error instanceof DOMException && error.name === "TimeoutError") return jsonError("FxTwitter upstream timed out", 504, "upstream_timeout");
    return jsonError("FxTwitter upstream is unavailable", 502, "upstream_unavailable");
  }
});

app.notFound(() => jsonError("Not found", 404, "not_found"));

serve({ fetch: app.fetch, port, hostname: "0.0.0.0" }, (info) => console.log(`FxTwitter gateway listening on ${info.address}:${info.port}`));
