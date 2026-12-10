// Google News: the dated headlines of the RSS search, with the outlet named, and each link decoded to the outlet's
// page. Moved from the page readers' browser server's news-search module. The search's links are Google redirects:
// they are decoded the way googlenewsdecoder does it (MIT, https://github.com/SSujitX/google-news-url-decoder): the
// article's /rss/articles/ page carries a signature and a timestamp, and one batchexecute POST turns them into the
// outlet's URL. In Europe Google first shows a visitor its cookie-consent page; every request answers it as "Reject
// all" does in a browser, with Google's SOCS cookie (without it no link decoded). A link that does not decode keeps
// url null; the item still carries google_url. Every request to Google goes through one rate limit the whole daemon
// shares, and backs off on HTTP 429. Pure over an injected fetch, so it is tested without the network.

import { setTimeout } from "node:timers/promises";

export const RSS_SEARCH = "https://news.google.com/rss/search";
export const RSS_ARTICLE = "https://news.google.com/rss/articles/";
export const BATCHEXECUTE = "https://news.google.com/_/DotsSplashUi/data/batchexecute";
const MAX_ITEMS = 50;
const DECODE_CONCURRENCY = 5;
export const CONSENT = { cookie: "SOCS=CAI" };   // Google's cookie-consent page answered "Reject all"

// Each edition's language, country and edition id, as Google News' own edition menu sets them.
export const EDITIONS = {
  CH: ["de", "CH", "CH:de"], US: ["en-US", "US", "US:en"], GB: ["en-GB", "GB", "GB:en"], DE: ["de", "DE", "DE:de"],
  AT: ["de", "AT", "AT:de"], FR: ["fr", "FR", "FR:fr"], HK: ["zh-HK", "HK", "HK:zh-Hant"], CN: ["zh-CN", "CN", "CN:zh-Hans"],
  RU: ["ru", "RU", "RU:ru"],
};

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const unescape = (s) => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, e) => ENTITIES[e]);
const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
  return m ? unescape(m[1].replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")).trim() : null;
};
const nextDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** The RSS search's items between `from` and `to` (YYYY-MM-DD, UTC days), newest first, at most 50. */
export function parseSearch(xml, { from, to }) {
  const items = [];
  for (const [, entry] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const date = new Date(tag(entry, "pubDate") || "");
    if (Number.isNaN(date.getTime())) continue;
    const published = date.toISOString();
    if (published.slice(0, 10) < from || published.slice(0, 10) > to) continue;   // the search's dates are loose
    const outlet = tag(entry, "source");
    let title = tag(entry, "title") || "";
    if (outlet && title.endsWith(` - ${outlet}`)) title = title.slice(0, -(outlet.length + 3));
    const site = entry.match(/<source\s+url="([^"]+)"/)?.[1] ?? null;   // the outlet's own address
    items.push({ title, outlet, site, published, url: null, google_url: tag(entry, "link") });
  }
  return items.sort((a, b) => b.published.localeCompare(a.published)).slice(0, MAX_ITEMS);
}

/** The article id in a Google News link (`…/rss/articles/<id>?oc=5`), or null. */
export function articleId(link) {
  try {
    const url = new URL(link);
    const path = url.pathname.split("/");
    return url.hostname === "news.google.com" && ["articles", "read"].includes(path.at(-2)) ? path.at(-1) || null : null;
  } catch {
    return null;
  }
}

/** The signature and timestamp an article page carries for the decoding, or null. */
export function parseSignature(html) {
  const sg = html.match(/data-n-a-sg="([^"]+)"/);
  const ts = html.match(/data-n-a-ts="([^"]+)"/);
  return sg && ts ? { signature: sg[1], timestamp: ts[1] } : null;
}

// The request context googlenewsdecoder sends with every id; Google answers with the outlet's URL.
const CONTEXT = [["X", "X", ["X", "X"], null, null, 1, 1, "US:en", null, 1, null, null, null, null, null, 0, 1], "X", "X",
  1, [1, 1, 1], 1, 1, null, 0, 0, null, 0];

export function batchBody(pending) {
  const envelopes = pending.map(({ index, id, timestamp, signature }) => ["Fbv4je",
    JSON.stringify(["garturlreq", CONTEXT, id, /^\d+$/.test(timestamp) ? Number(timestamp) : timestamp, signature]), null, String(index)]);
  return `f.req=${encodeURIComponent(JSON.stringify([envelopes]))}`;
}

/** The decoded URLs of a batchexecute answer, by the request id each envelope carried. */
export function parseBatch(text) {
  let body = text.includes("\n\n") ? text.split("\n\n").slice(1).join("\n\n") : text;
  body = body.trimStart();
  if (body.startsWith(")]}'")) body = body.slice(body.indexOf("\n") + 1);
  const urls = new Map();
  for (const row of JSON.parse(body)) {
    if (!Array.isArray(row) || row.length < 3 || row[0] !== "wrb.fr" || typeof row[2] !== "string") continue;
    const payload = JSON.parse(row[2]);
    if (!Array.isArray(payload) || payload[0] !== "garturlres") continue;
    const id = row.slice(3).reverse().find((cell) => cell !== null && cell !== undefined);
    if (id !== undefined) urls.set(String(id), payload[1]);
  }
  return urls;
}

// The shared limit on requests to news.google.com: one budget for every call and caller of the daemon, since Google
// answers a burst with HTTP 429 (a call used to send about 50 requests at once). A starting guess, to tune from the
// notes: about one request a second, in bursts of up to twelve, so one call with the default decode (the search, ten
// article pages and the decoding request) goes out without waiting.
export const RATE = { requests: 12, windowMs: 12_000 };
const RETRIES = 2;          // a search or decoding request answered 429 is sent again at most twice
const BACKOFF_MS = 2_000;   // without Retry-After: 2 s, then 4 s
const MAX_PAUSE_MS = 300_000;   // a Retry-After of a day would stop every news_search until a restart
const ANSWER_MS = 5_000;    // the search and the decoding request are sent this long before the call's limit
const MARGIN_MS = 1_000;    // and a request that has not answered this long before it is given up, so the reply goes out
export const DECODE = 10;   // the links decoded by default: callers keep about 15 items and open a few pages

/** Thrown when the limit frees no request before `by`; freeInMs says when it does, `google` whether a 429's pause is why. */
export class RateLimited extends Error {
  constructor(freeInMs, google) {
    super(`the news.google.com rate limit frees a request in ${Math.ceil(freeInMs / 1000)} s`);
    this.freeInMs = freeInMs;
    this.google = google;
  }
}

const HISTORY_MS = 600_000;   // how far back `recent` counts, for the 429 log lines

/**
 * At most `requests` in any `windowMs`. Over it, a request waits for a free one; after a 429, none goes out until
 * the pause ends. A request that would wait past `by` is not sent: take throws RateLimited at once. A request whose
 * `halt` is stopped while it waits takes no slot: take returns false.
 */
export function rateLimiter({ requests, windowMs }, { now = Date.now, sleep = (ms) => setTimeout(ms) } = {}) {
  const sent = [];
  const history = [];   // every request of the last 10 minutes, so a 429 can be logged with the traffic before it
  let resumeAt = 0;
  const free = () => {
    while (sent.length && sent[0] <= now() - windowMs) sent.shift();
    const t = Math.max(now(), resumeAt);
    return sent.length < requests ? t : Math.max(t, sent[sent.length - requests] + windowMs);
  };
  return {
    now,
    windowMs,
    async take(by, halt) {
      for (;;) {
        if (halt?.stopped) return false;
        const t = free();
        if (t > by) throw new RateLimited(t - now(), resumeAt >= t);
        if (t <= now()) {
          sent.push(now());
          history.push(now());
          while (history[0] <= now() - HISTORY_MS) history.shift();
          return true;
        }
        await sleep(t - now());
      }
    },
    pause(ms) {
      resumeAt = Math.max(resumeAt, now() + ms);
    },
    /** The requests sent in the last `ms` (at most 10 minutes), the one just answered included. */
    recent(ms) {
      return history.filter((t) => t > now() - Math.min(ms, HISTORY_MS)).length;
    },
  };
}

export const NEWS_LIMITER = rateLimiter(RATE);

// Retry-After in seconds or as an HTTP date, in ms; null without one.
function retryAfter(response, now) {
  const value = response.headers?.get?.("retry-after");
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

// One request within the shared limit, sent by `by` at the latest and given up (a TimeoutError) when it has not
// answered by `answerBy`. A 429 pauses every caller's requests for its Retry-After (at most 5 minutes), or else 2 s
// then 4 s, and the request goes again at most `retries` times; the last answer is returned, a 429 included. Each 429
// is logged with the daemon's requests to Google before it, since Google publishes no threshold and the budget is
// tuned from these lines. The call's time spent waiting (wall-clock, its parallel requests counted once) goes to
// ctx.queuedMs. `kind` names the request in the log: search, article or decoding. With `halt`, a request whose turn
// comes after halt.stopped was set is not sent: send returns null.
async function send(ctx, kind, url, init, { by, answerBy, retries = 0, halt }) {
  for (let attempt = 0; ; attempt++) {
    if (ctx.waiting++ === 0) ctx.waitStart = ctx.limiter.now();
    let go;
    try {
      go = await ctx.limiter.take(by, halt);
    } finally {
      if (--ctx.waiting === 0) ctx.queuedMs += ctx.limiter.now() - ctx.waitStart;
    }
    if (!go) return null;
    const response = await ctx.fetchFn(url, { ...init, signal: AbortSignal.timeout(Math.max(0, answerBy - ctx.limiter.now())) });
    if (response.status !== 429) return response;
    const after = retryAfter(response, ctx.limiter.now());
    const pause = Math.min(after ?? BACKOFF_MS * 2 ** attempt, MAX_PAUSE_MS);
    ctx.limiter.pause(pause);
    const { limiter } = ctx;
    ctx.log({ type: "google_429", request: kind, attempt: attempt + 1, retry_after_ms: after, pause_ms: pause,
      sent_in_window: limiter.recent(limiter.windowMs), window_ms: limiter.windowMs,
      sent_last_minute: limiter.recent(60_000), sent_last_10_minutes: limiter.recent(HISTORY_MS) });
    if (attempt >= retries) return response;
  }
}

// An article page that redirects stays on news.google.com for at most three hops; anywhere else (Google's consent page,
// should it come back despite the cookie), the link does not decode. Returns the signature or why not; `stop` when
// the rest should not be asked either; `halted` when another page stopped them while this one waited for the limit.
async function signatureOf(ctx, id, edition, limits) {
  const [hl, gl, ceid] = EDITIONS[edition];
  let url = `${RSS_ARTICLE}${id}?${new URLSearchParams({ hl, gl, ceid })}`;
  for (let hop = 0; hop < 3; hop++) {
    const response = await send(ctx, "article", url, { redirect: "manual", headers: CONSENT }, limits);
    if (!response) return { halted: true };
    const location = response.headers?.get?.("location");
    if (response.status >= 300 && response.status < 400 && location) {
      const next = new URL(location, url);
      if (next.hostname !== "news.google.com") return { reason: `Google sent the article page to ${next.hostname}`, stop: true };
      url = next.href;
      continue;
    }
    if (response.status === 429) return { reason: "an article page answered HTTP 429, so decoding stopped there", stop: true };
    if (!response.ok) return { reason: `the article page answered HTTP ${response.status}` };
    return parseSignature(await response.text()) ?? { reason: "the article page carries no signature" };
  }
  return { reason: "the article page redirected more than three times" };
}

// Decodes the links of items[0 .. count) in place; returns why links did not decode, or []. Once Google sends one
// article page elsewhere, or answers one 429, the rest are not asked, even the pages already waiting for the limit;
// nor are they once the rate limit leaves no time for them. The article pages stop being sent a whole window before
// the decoding request's own cutoff, so for a lone call the budget they used is free again for it; under many
// queued calls, others can take those slots and the decoding request can still be refused. A page that has not
// answered a second before the decoding request's cutoff is given up, so a hung page does not cost the call its
// headlines or the other links.
async function decode(ctx, items, count, edition) {
  const pending = [];
  const reasons = new Set();
  const halt = { stopped: false };
  const pages = { by: ctx.deadline - ANSWER_MS - ctx.limiter.windowMs, answerBy: ctx.deadline - ANSWER_MS - MARGIN_MS, halt };
  let next = 0;
  const worker = async () => {
    while (next < count && !halt.stopped) {
      const index = next++;
      const id = articleId(items[index].google_url);
      let found;
      try {
        found = id ? await signatureOf(ctx, id, edition, pages) : { reason: "a link is not a Google News article" };
      } catch (e) {
        if (e instanceof RateLimited) {
          found = { reason: `${e.google ? "Google's 429 pause" : "the rate limit"} left no time to ask the rest before the call's limit`, stop: true };
        } else {
          found = { reason: e.name === "TimeoutError" ? "an article page did not answer before the call's limit" : String(e.message || e) };
        }
      }
      if (found.signature) pending.push({ index, id, ...found });
      else if (!found.halted) reasons.add(found.reason);
      if (found.stop) halt.stopped = true;
    }
  };
  await Promise.all(Array.from({ length: DECODE_CONCURRENCY }, worker));
  if (!pending.length) return [...reasons];
  let urls;
  try {
    const response = await send(ctx, "decoding", BATCHEXECUTE, { method: "POST", body: batchBody(pending),
      headers: { ...CONSENT, "content-type": "application/x-www-form-urlencoded;charset=UTF-8" } },
    { by: ctx.deadline - ANSWER_MS, answerBy: ctx.deadline - MARGIN_MS, retries: RETRIES });
    if (!response.ok) return [...reasons, `the decoding answered HTTP ${response.status}`];
    urls = parseBatch(await response.text());
  } catch (e) {
    if (e instanceof RateLimited) {
      return [...reasons, `${e.google ? "Google's 429 pause" : "the rate limit"} left no time for the decoding request before the call's limit`];
    }
    if (e.name === "TimeoutError") return [...reasons, "the decoding request did not answer before the call's limit"];
    throw e;
  }
  for (const { index } of pending) items[index].url = urls.get(String(index)) ?? null;
  if (pending.some(({ index }) => !items[index].url)) reasons.add("the decoding gave no URL for some links");
  return [...reasons];
}

/**
 * Google News' headlines for `query` in one edition, published between `from` and `to` (YYYY-MM-DD), the first
 * `decode` links decoded. Every request goes through the shared rate limit and is sent before `deadline` (ms since
 * the epoch, the call's own limit); `log` gets a line for each 429.
 */
export async function googleNews(fetchFn, { query, edition, from, to, decode: count = DECODE }, { deadline, limiter = NEWS_LIMITER, log = () => {} }) {
  if (!Object.hasOwn(EDITIONS, edition)) throw new Error(`no edition ${edition}: one of ${Object.keys(EDITIONS).join(", ")}`);
  if (!Number.isFinite(deadline)) throw new Error("googleNews needs the call's deadline");
  const ctx = { fetchFn, limiter, deadline, log, queuedMs: 0, waiting: 0, waitStart: 0 };
  const [hl, gl, ceid] = EDITIONS[edition];
  const q = `${query} after:${from} before:${nextDay(to)}`;
  let xml;
  try {
    const response = await send(ctx, "search", `${RSS_SEARCH}?${new URLSearchParams({ q, hl, gl, ceid })}`, { headers: CONSENT },
      { by: deadline - ANSWER_MS, answerBy: deadline - MARGIN_MS, retries: RETRIES });
    if (response.status === 429) throw new Error(`Google News answered HTTP 429 (too many requests) ${RETRIES + 1} times: try again later`);
    if (!response.ok) throw new Error(`Google News answered HTTP ${response.status}`);
    xml = await response.text();
  } catch (e) {
    const wait = Math.ceil(e.freeInMs / 1000);
    if (e instanceof RateLimited && e.google) {
      throw new Error(`Google News answered HTTP 429 (too many requests), and this daemon holds every request to it for the pause Google asked: try again in ${wait} s`);
    }
    if (e instanceof RateLimited) {
      throw new Error(`news.google.com is rate-limited for this daemon: no request can go out within this call's limit; try again in ${wait} s`);
    }
    if (e.name === "TimeoutError") throw new Error("Google News did not answer the search before this call's limit");
    throw e;
  }
  const items = parseSearch(xml, { from, to });
  const tried = Math.min(count, items.length);
  const reasons = tried ? await decode(ctx, items, tried, edition).catch((e) => [String(e.message || e)]) : [];
  const decoded = items.filter((i) => i.url).length;
  const out = { query, edition, from, to, decoded: `${decoded} of ${items.length}`, items };
  const note = [];
  if (decoded < tried) note.push(`${tried - decoded} links did not decode (${reasons.join("; ")})`);
  if (tried < items.length) {
    note.push(tried ? `the ${items.length - tried} links after the first ${tried} were not decoded (decode: ${count}; raise it to decode more)`
      : "no link was decoded (decode: 0)");
  }
  if (decoded < items.length) note.push("their url is null, and google_url is Google's redirect, which a reader may not open");
  if (ctx.queuedMs >= 1000) note.push(`the call waited ${Math.round(ctx.queuedMs / 1000)} s for the daemon's news.google.com rate limit`);
  if (note.length) out.note = note.join("; ");
  return out;
}
