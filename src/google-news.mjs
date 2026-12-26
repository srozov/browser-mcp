// Google News: the dated headlines of the RSS search, with the outlet named, and each link decoded to the outlet's
// page. Moved from the page readers' browser server's news-search module. The search's links are Google redirects:
// they are decoded the way googlenewsdecoder does it (MIT, https://github.com/SSujitX/google-news-url-decoder): the
// article's /rss/articles/ page carries a signature and a timestamp, and one batchexecute POST turns them into the
// outlet's URL. In Europe Google first shows a visitor its cookie-consent page; every request answers it as "Reject
// all" does in a browser, with Google's SOCS cookie (without it no link decoded). A link that does not decode keeps
// url null; the item still carries google_url. Each item gets a short id, and links a caller keeps are decoded later
// with googleNewsDecode, by id. Every request to Google goes through one rate limit the whole daemon shares, and backs
// off on HTTP 429. Pure over an injected fetch, so it is tested without the network.

import { randomBytes } from "node:crypto";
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

// The shared limit on requests to news.google.com: one for every call and caller of the daemon. Google answers a burst
// with HTTP 429: most of them came with the 12 s window full, under a limit that let 12 requests go at once. So the
// requests go one at a time, evenly spaced. A starting guess, to tune from the google_answered and google_429 lines.
export const RATE = { intervalMs: 1_200 };
const WINDOW_MS = 12_000;   // the log's sent_in_window: the requests of the last 12 s
const RETRIES = 2;          // a search or decoding request answered 429 is sent again at most twice
const BACKOFF_MS = 2_000;   // without Retry-After: 2 s, then 4 s
const PAGE_PAUSE_MS = 10_000;   // an article page's 429 without Retry-After: the call's first is asked again after it
const MAX_PAUSE_MS = 300_000;   // a Retry-After of a day would stop every news_search until a restart
const ANSWER_MS = 5_000;    // the search and the decoding request are sent this long before the call's limit
const MARGIN_MS = 1_000;    // and a request that has not answered this long before it is given up, so the reply goes out
export const DECODE = 3;    // the links decoded by default: callers open 1 to 3 pages, and decode the others they keep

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
 * A request at least `intervalMs` after the one before, in the order they asked; after a 429, none goes out until the
 * pause ends. A request whose turn would come after `by` (the requests ahead of it, halted ones not counted, each taking an interval) is not
 * sent: take throws RateLimited at once. A request whose `halt` is stopped while it waits is not sent either: take
 * returns false, and the ones behind it move up. Every waiter wakes at each turn, so a halt is seen within one.
 */
export function rateLimiter({ intervalMs }, { now = Date.now, sleep = (ms) => setTimeout(ms) } = {}) {
  let last = -Infinity;
  const queue = [];     // the requests waiting, first come first
  const history = [];   // every request of the last 10 minutes, so a 429 can be logged with the traffic before it
  let resumeAt = 0;
  return {
    now,
    intervalMs,
    async take(by, halt) {
      const me = { halt };
      queue.push(me);
      try {
        for (;;) {
          if (halt?.stopped) return false;
          const next = Math.max(now(), resumeAt, last + intervalMs);
          // A halted waiter ahead will not be sent: it leaves when it wakes, so it takes no turn.
          const ahead = queue.slice(0, queue.indexOf(me)).filter((w) => !w.halt?.stopped).length;
          const t = next + ahead * intervalMs;
          if (t > by) throw new RateLimited(t - now(), resumeAt >= next);
          if (ahead === 0 && t <= now()) {
            last = now();
            history.push(now());
            while (history[0] <= now() - HISTORY_MS) history.shift();
            return true;
          }
          await sleep(Math.max(1, next - now()));   // at least a tick: the one ahead may be due but not yet sent
        }
      } finally {
        queue.splice(queue.indexOf(me), 1);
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

// The items' ids: a caller passes a search's ids to news_decode rather than repeat Google's links, 200 characters and
// more, which language models miscopied. Random, so a mistyped id is unknown rather than another item's; 8 hex
// characters, as a search returns up to 50 and the caller repeats them. Only id → link, edition and title, for some
// hours: never a search's answer.
export const IDS = { ttlMs: 6 * 3_600_000, max: 10_000 };
export const UNKNOWN_ID = `no item has this id: it is mistyped, or older than ${IDS.ttlMs / 3_600_000} hours or than the \
service's last restart; run news_search again and pass its ids`;

/** The ids of the items searched, oldest first: one older than `ttlMs`, or the oldest over `max`, is forgotten. */
export function idMap({ ttlMs, max }, { now = Date.now, draw = () => randomBytes(4).toString("hex") } = {}) {
  const entries = new Map();   // id → { google_url, edition, title, at }, in the order added
  const forget = () => {
    for (const [id, entry] of entries) {
      if (entries.size <= max && entry.at > now() - ttlMs) break;
      entries.delete(id);
    }
  };
  return {
    add({ google_url, edition, title }) {
      let id;
      do id = draw(); while (entries.has(id));
      entries.set(id, { google_url, edition, title, at: now() });
      forget();
      return id;
    },
    get(id) {
      forget();
      return entries.get(id) ?? null;
    },
    get size() {
      return entries.size;
    },
  };
}

export const NEWS_IDS = idMap(IDS);

// Retry-After in seconds or as an HTTP date, in ms; null without one.
function retryAfter(response, now) {
  const value = response.headers?.get?.("retry-after");
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

// One request within the shared limit, sent by `by` at the latest and given up (a TimeoutError) when it has not
// answered by `answerBy`. A 429 pauses every caller's requests for its Retry-After (at most 5 minutes), or else
// `backoffMs` (2 s), then twice that, and the request goes again at most `retries` times; the last answer is returned,
// a 429 included, and ctx.refusals counts the call's 429s. Each 429 is logged with the daemon's requests to Google
// before it, since Google publishes no threshold and the budget is tuned from these lines. The call's time spent
// waiting (wall-clock, its parallel requests counted once) goes to ctx.queuedMs. `kind` names the request in the log:
// search, article or decoding. Every other answer is counted in ctx.answered by kind and by the requests sent in the
// 12 s before, for the call's google_answered line. With `halt`, a request whose turn comes after halt.stopped was set
// is not sent: send returns null.
async function send(ctx, kind, url, init, { by, answerBy, retries = 0, halt, backoffMs = BACKOFF_MS }) {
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
    const { limiter } = ctx;
    if (response.status !== 429) {
      const counts = ctx.answered[kind] ??= {};
      const inWindow = limiter.recent(WINDOW_MS);
      counts[inWindow] = (counts[inWindow] ?? 0) + 1;
      return response;
    }
    ctx.refusals++;
    const after = retryAfter(response, limiter.now());
    const pause = Math.min(after ?? backoffMs * 2 ** attempt, MAX_PAUSE_MS);
    limiter.pause(pause);
    ctx.log({ type: "google_429", request: kind, attempt: attempt + 1, retry_after_ms: after, pause_ms: pause,
      sent_in_window: limiter.recent(WINDOW_MS), window_ms: WINDOW_MS, interval_ms: limiter.intervalMs,
      sent_last_minute: limiter.recent(60_000), sent_last_10_minutes: limiter.recent(HISTORY_MS) });
    if (attempt >= retries) return response;
  }
}

// An article page that redirects stays on news.google.com for at most three hops; anywhere else (Google's consent page,
// should it come back despite the cookie), the link does not decode. A page answered 429 is asked once more, after the
// pause, when that 429 is the call's first; a second 429 in the call stops the decoding. Returns the signature or why
// not; `stop` when the rest should not be asked either; `halted` when another page stopped them while this one waited
// for the limit.
async function signatureOf(ctx, id, edition, limits) {
  const [hl, gl, ceid] = EDITIONS[edition];
  let url = `${RSS_ARTICLE}${id}?${new URLSearchParams({ hl, gl, ceid })}`;
  for (let hop = 0; hop < 3; hop++) {
    const response = await send(ctx, "article", url, { redirect: "manual", headers: CONSENT }, { ...limits, backoffMs: PAGE_PAUSE_MS });
    if (!response) return { halted: true };
    const location = response.headers?.get?.("location");
    if (response.status >= 300 && response.status < 400 && location) {
      const next = new URL(location, url);
      if (next.hostname !== "news.google.com") return { reason: `Google sent the article page to ${next.hostname}`, stop: true };
      url = next.href;
      continue;
    }
    if (response.status === 429 && ctx.refusals === 1) {
      hop--;   // the same page again: the limiter holds it, and every other request, for the pause
      continue;
    }
    if (response.status === 429) return { reason: "a second request in this call answered HTTP 429, so decoding stopped there", stop: true };
    if (response.status === 400) return { reason: "the article page answered HTTP 400: not a link from a search; use the item's id" };
    if (!response.ok) return { reason: `the article page answered HTTP ${response.status}` };
    return parseSignature(await response.text()) ?? { reason: "the article page carries no signature" };
  }
  return { reason: "the article page redirected more than three times" };
}

// Decodes the links of items[0 .. count) in place, each asked in editionOf(index); returns a Map from the index of each
// link left with url null to why, in the order the reasons were found. Once Google sends one article page elsewhere, or
// answers the call's second 429, the rest are not asked, even the pages already waiting for the limit; after its first
// 429 the others go on. Once the rate limit leaves a page no time, the links after it are not asked, while the pages
// ahead of it in the limit's queue still go. A link not asked carries the reason it stopped for. The article pages stop
// being sent one interval before the decoding request's own cutoff, so for a lone call the limit lets the decoding
// request go; under many queued calls, requests queued ahead of it can still push it past its cutoff. A page that has
// not answered a second before the decoding request's cutoff is given up, so a hung page does not cost the call its
// headlines or the other links.
async function decode(ctx, items, count, editionOf) {
  const pending = [];
  const reasons = new Map();
  const halt = { stopped: false };   // the pages waiting for the limit are not sent either
  let stopped = null;                // why no further link is asked
  const pages = { by: ctx.deadline - ANSWER_MS - ctx.limiter.intervalMs, answerBy: ctx.deadline - ANSWER_MS - MARGIN_MS, halt };
  let next = 0;
  const worker = async () => {
    while (next < count && !stopped) {
      const index = next++;
      const id = articleId(items[index].google_url);
      let found;
      try {
        found = id ? await signatureOf(ctx, id, editionOf(index), pages) : { reason: "a link is not a Google News article" };
      } catch (e) {
        if (e instanceof RateLimited) {
          found = { reason: `${e.google ? "Google's 429 pause" : "the rate limit"} left no time to ask the rest before the call's limit`, stop: true, late: true };
        } else {
          found = { reason: e.name === "TimeoutError" ? "an article page did not answer before the call's limit" : String(e.message || e) };
        }
      }
      if (found.signature) pending.push({ index, id, ...found });
      else if (!found.halted) reasons.set(index, found.reason);
      if (found.stop) {
        stopped ??= found.reason;
        if (!found.late) halt.stopped = true;
      }
    }
  };
  await Promise.all(Array.from({ length: DECODE_CONCURRENCY }, worker));
  for (let index = 0; index < count; index++) {
    if (!reasons.has(index) && !pending.some((p) => p.index === index)) reasons.set(index, stopped);
  }
  if (!pending.length) return reasons;
  const failed = (reason) => {
    for (const { index } of pending) reasons.set(index, reason);
    return reasons;
  };
  let urls;
  try {
    const response = await send(ctx, "decoding", BATCHEXECUTE, { method: "POST", body: batchBody(pending),
      headers: { ...CONSENT, "content-type": "application/x-www-form-urlencoded;charset=UTF-8" } },
    { by: ctx.deadline - ANSWER_MS, answerBy: ctx.deadline - MARGIN_MS, retries: RETRIES });
    if (!response.ok) return failed(`the decoding answered HTTP ${response.status}`);
    urls = parseBatch(await response.text());
  } catch (e) {
    if (e instanceof RateLimited) {
      return failed(`${e.google ? "Google's 429 pause" : "the rate limit"} left no time for the decoding request before the call's limit`);
    }
    if (e.name === "TimeoutError") return failed("the decoding request did not answer before the call's limit");
    return failed(String(e.message || e));   // only the links it carried: the others keep their own reasons
  }
  for (const { index } of pending) {
    items[index].url = urls.get(String(index)) ?? null;
    if (!items[index].url) reasons.set(index, "the decoding gave no URL for the link");
  }
  return reasons;
}

// One news call's state: its requests' limit and deadline, its time spent waiting and its answered requests.
function context(fetchFn, { deadline, limiter, log, map }) {
  if (!Number.isFinite(deadline)) throw new Error("a news call needs the call's deadline");
  return { fetchFn, limiter, deadline, log, map, queuedMs: 0, waiting: 0, waitStart: 0, answered: {}, refusals: 0 };
}

// The call's answered requests in one line, by kind and by the requests sent in the 12 s before (as google_429 lines
// count them): the rate of 429s per window size is the google_429 lines over these and them.
function logAnswered(ctx) {
  if (Object.keys(ctx.answered).length) {
    ctx.log({ type: "google_answered", by_sent_in_window: ctx.answered, window_ms: WINDOW_MS, interval_ms: ctx.limiter.intervalMs });
  }
}

const waited = (ctx) => ctx.queuedMs >= 1000 ? [`the call waited ${Math.round(ctx.queuedMs / 1000)} s for the daemon's news.google.com rate limit`] : [];

// Decodes items[0 .. count), where a failure that is not a link's own (an unexpected answer) is every tried link's.
const decodeAll = (ctx, items, count, editionOf) => decode(ctx, items, count, editionOf)
  .catch((e) => new Map(items.slice(0, count).map((_, index) => [index, String(e.message || e)])));

/**
 * Google News' headlines for `query` in one edition, published between `from` and `to` (YYYY-MM-DD), the first
 * `decode` links decoded. Every request goes through the shared rate limit and is sent before `deadline` (ms since
 * the epoch, the call's own limit); `log` gets a line for each 429 and one with the call's answered requests. Each item
 * gets an id in `map`, for googleNewsDecode.
 */
export async function googleNews(fetchFn, { query, edition, from, to, decode: count = DECODE },
  { deadline, limiter = NEWS_LIMITER, log = () => {}, map = NEWS_IDS }) {
  if (!Object.hasOwn(EDITIONS, edition)) throw new Error(`no edition ${edition}: one of ${Object.keys(EDITIONS).join(", ")}`);
  const ctx = context(fetchFn, { deadline, limiter, log, map });
  try {
    return await search(ctx, { query, edition, from, to, count });
  } finally {
    logAnswered(ctx);
  }
}

async function search(ctx, { query, edition, from, to, count }) {
  const [hl, gl, ceid] = EDITIONS[edition];
  const q = `${query} after:${from} before:${nextDay(to)}`;
  let xml;
  try {
    const response = await send(ctx, "search", `${RSS_SEARCH}?${new URLSearchParams({ q, hl, gl, ceid })}`, { headers: CONSENT },
      { by: ctx.deadline - ANSWER_MS, answerBy: ctx.deadline - MARGIN_MS, retries: RETRIES });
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
  const items = parseSearch(xml, { from, to }).map((item) => ({ id: ctx.map.add({ ...item, edition }), ...item }));
  const tried = Math.min(count, items.length);
  const reasons = tried ? await decodeAll(ctx, items, tried, () => edition) : new Map();
  const decoded = items.filter((i) => i.url).length;
  const out = { query, edition, from, to, decoded: `${decoded} of ${items.length}`, items };
  const note = [];
  if (decoded < tried) note.push(`${tried - decoded} links did not decode (${[...new Set(reasons.values())].join("; ")})`);
  if (tried < items.length) {
    note.push(tried ? `the ${items.length - tried} links after the first ${tried} were not decoded (decode: ${count}; pass the ids of the ones you keep to news_decode)`
      : "no link was decoded (decode: 0)");
  }
  if (decoded < items.length) note.push("their url is null, and google_url is Google's redirect, which a reader may not open");
  note.push(...waited(ctx));
  if (note.length) out.note = note.join("; ");
  return out;
}

/**
 * The links a caller keeps decoded to the outlet's pages, as news_search decodes them: through the shared rate limit,
 * before `deadline`, going on after the call's first 429 and stopping at its second. `ids` are news_search items' ids,
 * each asked in its search's edition and answered with the item's title; an id not in `map` gets UNKNOWN_ID and costs
 * no request. `google_urls` are Google News links from elsewhere, asked in `edition`. A link that does not decode has
 * url null and the reason. The links come back in the order given, ids first.
 */
export async function googleNewsDecode(fetchFn, { ids = [], google_urls = [], edition },
  { deadline, limiter = NEWS_LIMITER, log = () => {}, map = NEWS_IDS }) {
  if (!Object.hasOwn(EDITIONS, edition)) throw new Error(`no edition ${edition}: one of ${Object.keys(EDITIONS).join(", ")}`);
  if (!ids.length && !google_urls.length) throw new Error("pass the ids of news_search items, or google_urls");
  const ctx = context(fetchFn, { deadline, limiter, log, map });
  try {
    const links = [];   // the reply's, in the order given
    const asked = [];   // the ones decoded: { google_url, edition, url, link }
    for (const id of ids) {
      const item = map.get(id);
      if (!item) {
        links.push({ id, url: null, reason: UNKNOWN_ID });
        continue;
      }
      const link = { id, title: item.title, url: null };
      links.push(link);
      asked.push({ google_url: item.google_url, edition: item.edition, url: null, link });
    }
    for (const google_url of google_urls) {
      const link = { google_url, url: null };
      links.push(link);
      asked.push({ google_url, edition, url: null, link });
    }
    const reasons = asked.length ? await decodeAll(ctx, asked, asked.length, (index) => asked[index].edition) : new Map();
    asked.forEach(({ url, link }, index) => {
      link.url = url;
      if (reasons.has(index)) link.reason = reasons.get(index);
    });
    const out = { decoded: `${links.filter((l) => l.url).length} of ${links.length}`, links };
    const note = waited(ctx);
    if (note.length) out.note = note.join("; ");
    return out;
  } finally {
    logAnswered(ctx);
  }
}
