import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { BATCHEXECUTE, CONSENT, DECODE, RATE, RSS_ARTICLE, RSS_SEARCH, RateLimited, articleId, batchBody, googleNews, parseBatch, rateLimiter } from "../src/google-news.mjs";

// Google News' RSS search for "Example Widgets AG" (recorded 2026-11-19, names invented), cut to three items: 17 Nov (WSJ), 16 Nov (Reuters), 12 Nov (NPR).
const RSS = readFileSync(resolve(import.meta.dirname, "./fixtures/news/google-news-search.xml"), "utf8");
const ids = [...RSS.matchAll(/<link>https:\/\/news\.google\.com\/rss\/articles\/([^?<]+)/g)].map((m) => m[1]);
const WSJ = "https://www.wsj.com/tech/example-widgets-regulator-probe-sample-departure";
// A batchexecute answer in the shape googlenewsdecoder's parser reads: an anti-JSON prefix, then one wrb.fr envelope per
// id with its request id last. Built by hand, as the decoding answers 2026-11-19 were not recorded.
const batch = (pairs) => `)]}'\n\n${JSON.stringify([...pairs.map(([id, url]) => ["wrb.fr", "Fbv4je",
  JSON.stringify(["garturlres", url, 1]), null, null, null, id]), ["di", 42]])}`;

// A clock that sleeping moves on, so waits for the rate limit take no real time: a sleep ends at its own target time.
function clock() {
  let t = 1_000_000;
  const now = () => t;
  const sleep = async (ms) => { t = Math.max(t, now() + ms); };
  return { now, sleep };
}
// A limiter on a clock of its own, with the deadline a 60 s call would have.
function limits(rate = { requests: 1000, windowMs: 1000 }) {
  const c = clock();
  const limiter = rateLimiter(rate, c);
  return { limiter, deadline: c.now() + 60_000 };
}
const tooMany = (headers = {}) => ({ ok: false, status: 429, headers: new Headers(headers), text: async () => "" });

function google({ consent = [], fail = false, rss = RSS, answer } = {}) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, init });
    const headers = new Headers();
    const special = answer?.(url, calls, init);
    if (special) return special;
    if (url.startsWith(RSS_SEARCH)) return { ok: !fail, status: fail ? 503 : 200, headers, text: async () => rss };
    if (url.startsWith(RSS_ARTICLE)) {
      const id = new URL(url).pathname.split("/").at(-1);
      if (consent.includes(id)) {
        headers.set("location", `https://consent.google.com/m?continue=${encodeURIComponent(url)}`);
        return { ok: false, status: 302, headers, text: async () => "" };
      }
      return { ok: true, status: 200, headers,
        text: async () => `<c-wiz><div jscontroller="x" data-n-a-sg="sig-${id.slice(-4)}" data-n-a-ts="1763400000"></div></c-wiz>` };
    }
    if (url === BATCHEXECUTE) return { ok: true, status: 200, headers, text: async () => batch([["0", WSJ]]) };
    throw new Error(`unexpected ${url}`);
  };
  return { fetchFn, calls };
}

test("lists the window's headlines with outlet and time, decodes a link and keeps one that does not decode", async () => {
  const { fetchFn, calls } = google({ consent: [ids[1]] });
  const out = await googleNews(fetchFn, { query: "Example Widgets AG", edition: "US", from: "2026-11-13", to: "2026-11-18" }, limits());
  assert.deepEqual(out.items.map((i) => [i.outlet, i.published.slice(0, 10)]), [["WSJ", "2026-11-17"], ["Reuters", "2026-11-16"]]);   // 12 Nov is outside
  assert.equal(out.items[0].title, "Exclusive | Regulator Is Probing Example Widgets AG Amid Departure of Alex Sample");   // the " - WSJ" suffix goes
  assert.equal(out.items[0].site, "https://www.wsj.com");
  assert.equal(out.items[0].url, WSJ);
  assert.equal(out.items[1].url, null);
  assert.match(out.items[1].google_url, /^https:\/\/news\.google\.com\/rss\/articles\//);
  assert.equal(out.decoded, "1 of 2");
  assert.match(out.note, /^1 links did not decode \(Google sent the article page to consent\.google\.com\); their url is null/);
  const search = new URL(calls[0].url).searchParams;
  assert.deepEqual([search.get("q"), search.get("hl"), search.get("gl"), search.get("ceid")],
    ["Example Widgets AG after:2026-11-13 before:2026-11-19", "en-US", "US", "US:en"]);
  const article = calls.find((c) => c.url.startsWith(RSS_ARTICLE));
  assert.equal(article.init.redirect, "manual");   // a redirect off news.google.com is read, never followed
  // Every request answers Google's cookie-consent page "Reject all", as a browser does once asked.
  assert.ok(calls.every((c) => c.init.headers?.cookie === "SOCS=CAI") && CONSENT.cookie === "SOCS=CAI");
  const post = calls.find((c) => c.url === BATCHEXECUTE);
  const [[envelope]] = JSON.parse(decodeURIComponent(post.init.body.replace(/^f\.req=/, "")));
  assert.deepEqual(JSON.parse(envelope[1]).slice(2), [ids[0], 1763400000, `sig-${ids[0].slice(-4)}`]);
  assert.equal(envelope[3], "0");
});

test("no link decodes should Google send every article page to its consent page, and the search still answers", async () => {
  const { fetchFn, calls } = google({ consent: ids });
  const out = await googleNews(fetchFn, { query: "Example Widgets AG", edition: "CH", from: "2026-11-13", to: "2026-11-18" }, limits());
  assert.equal(out.decoded, "0 of 2");
  assert.ok(out.items.every((i) => i.url === null && i.google_url));
  assert.ok(!calls.some((c) => c.url === BATCHEXECUTE));
  assert.equal(new URL(calls[0].url).searchParams.get("ceid"), "CH:de");
});

test("a search that fails is an error; an unknown edition is refused", async () => {
  await assert.rejects(googleNews(google({ fail: true }).fetchFn, { query: "Example Widgets AG", edition: "US", from: "2026-11-13", to: "2026-11-18" }, limits()), /HTTP 503/);
  await assert.rejects(googleNews(google().fetchFn, { query: "Example Widgets AG", edition: "XX", from: "2026-11-13", to: "2026-11-18" }, limits()), /no edition XX/);
  await assert.rejects(googleNews(google().fetchFn, { query: "Example Widgets AG", edition: "US", from: "2026-11-13", to: "2026-11-18" }, {}), /deadline/);
});

test("the decoding's pieces: an article id, the request body and the answer by request id", () => {
  assert.equal(articleId(`https://news.google.com/rss/articles/${ids[0]}?oc=5`), ids[0]);
  assert.equal(articleId("https://www.wsj.com/x"), null);
  const body = batchBody([{ index: 3, id: "CBMiX", timestamp: "17", signature: "s" }]);
  assert.match(decodeURIComponent(body), /^f\.req=\[\[\["Fbv4je","\[\\"garturlreq\\",/);
  assert.deepEqual([...parseBatch(batch([["3", "https://a.test/x"], ["5", "https://b.test/y"]]))],
    [["3", "https://a.test/x"], ["5", "https://b.test/y"]]);
});

// An RSS search of `n` items, a day apart from 18 Nov 2026 back, each with its own article id.
function manyItems(n) {
  const items = Array.from({ length: n }, (_, i) => `<item><title>Story ${i} - Outlet</title>
<link>https://news.google.com/rss/articles/CBMi${String(i).padStart(4, "0")}?oc=5</link>
<pubDate>${new Date(Date.UTC(2026, 10, 18, 12) - i * 3_600_000).toUTCString()}</pubDate>
<source url="https://outlet.test">Outlet</source></item>`);
  return `<rss><channel>${items.join("")}</channel></rss>`;
}
const RANGE = { query: "Example Widgets AG", edition: "US", from: "2026-11-01", to: "2026-11-18" };
const articles = (calls) => calls.filter((c) => c.url.startsWith(RSS_ARTICLE));

test("only the first decode links are decoded, ten by default; decode 0 asks Google for nothing but the search", async () => {
  assert.ok(RATE.requests >= 1 + DECODE + 1, "one call with the default decode fits the budget's burst");
  let g = google({ rss: manyItems(30) });
  let out = await googleNews(g.fetchFn, RANGE, limits());
  assert.equal(out.items.length, 30);
  assert.equal(articles(g.calls).length, 10);
  assert.match(out.note, /the 20 links after the first 10 were not decoded \(decode: 10; raise it to decode more\)/);
  g = google({ rss: manyItems(30) });
  out = await googleNews(g.fetchFn, { ...RANGE, decode: 3 }, limits());
  assert.deepEqual(articles(g.calls).map((c) => new URL(c.url).pathname.split("/").at(-1)), ["CBMi0000", "CBMi0001", "CBMi0002"]);
  g = google({ rss: manyItems(30) });
  out = await googleNews(g.fetchFn, { ...RANGE, decode: 0 }, limits());
  assert.equal(g.calls.length, 1);
  assert.equal(out.decoded, "0 of 30");
  assert.match(out.note, /^no link was decoded \(decode: 0\); their url is null/);
});

test("the limit: a request over the budget waits for a free one, a 429's pause holds every request, and one that would wait past its time is refused", async () => {
  const c = clock();
  const limiter = rateLimiter({ requests: 2, windowMs: 1000 }, c);
  const start = c.now();
  await limiter.take(start + 5000);
  await limiter.take(start + 5000);
  assert.equal(c.now(), start);
  await limiter.take(start + 5000);
  assert.equal(c.now(), start + 1000);   // the third waits for the first to leave the window
  limiter.pause(3000);
  await limiter.take(start + 5000);
  assert.equal(c.now(), start + 4000);
  await limiter.take(start + 5000);   // the budget is full again until start + 5000
  await assert.rejects(limiter.take(c.now() + 100), (e) => e instanceof RateLimited && e.freeInMs === 1000);
  assert.equal(c.now(), start + 4000, "a refused request waits for nothing");
});

test("two calls share one budget: the second waits, and its note says so", async () => {
  const { limiter, deadline } = limits({ requests: 3, windowMs: 10_000 });
  const first = await googleNews(google({ rss: manyItems(1) }).fetchFn, RANGE, { limiter, deadline });   // search, page, decoding
  assert.equal(first.note, undefined);
  const before = limiter.now();
  const second = await googleNews(google({ rss: manyItems(1) }).fetchFn, RANGE, { limiter, deadline: deadline + 60_000 });
  assert.equal(limiter.now() - before, 10_000);
  assert.match(second.note, /the call waited 10 s for the daemon's news\.google\.com rate limit/);
});

test("a search answered 429 waits out Retry-After and goes again; three 429s fail the call", async () => {
  let { limiter, deadline } = limits();
  let g = google({ answer: (url, calls) => url.startsWith(RSS_SEARCH) && calls.length === 1 ? tooMany({ "retry-after": "7" }) : null });
  const start = limiter.now();
  const out = await googleNews(g.fetchFn, { ...RANGE, decode: 0 }, { limiter, deadline });
  assert.equal(g.calls.length, 2);
  assert.equal(limiter.now() - start, 7000);
  assert.match(out.note, /waited 7 s/);
  ({ limiter, deadline } = limits());
  g = google({ answer: (url) => url.startsWith(RSS_SEARCH) ? tooMany() : null });
  await assert.rejects(googleNews(g.fetchFn, RANGE, { limiter, deadline }), /HTTP 429 \(too many requests\) 3 times/);
  assert.equal(g.calls.length, 3);   // without Retry-After: 2 s, then 4 s
});

test("an article page answered 429 stops the decoding: the rest are not asked, the ones found still decode", async () => {
  const g = google({ rss: manyItems(20), answer: (url) => url.includes("CBMi0000") ? tooMany() : null });
  const out = await googleNews(g.fetchFn, { ...RANGE, decode: 20 }, limits());
  assert.ok(articles(g.calls).length <= 5, `${articles(g.calls).length} pages asked`);   // only those already in flight
  assert.ok(g.calls.some((c) => c.url === BATCHEXECUTE), "the signatures found are still decoded");
  assert.match(out.note, /an article page answered HTTP 429, so decoding stopped there/);
});

test("an article page answered 429 stops the pages still waiting for the limit: none of them goes out after it", async () => {
  // A budget of two: the search and the first page go at once, the other workers wait for the window. The first page
  // answers 429 (Retry-After 0, so the test does not sit out the pause); the waiting pages must then not be asked.
  const limiter = rateLimiter({ requests: 2, windowMs: 300 });
  const g = google({ rss: manyItems(10), answer: (url) => url.includes("CBMi0000") ? tooMany({ "retry-after": "0" }) : null });
  const out = await googleNews(g.fetchFn, { ...RANGE, decode: 10 }, { limiter, deadline: Date.now() + 60_000 });
  assert.deepEqual(articles(g.calls).map((c) => new URL(c.url).pathname.split("/").at(-1)), ["CBMi0000"]);
  assert.equal(limiter.recent(60_000), 2, "the pages not sent took no slot: the search and the first page did");
  assert.match(out.note, /^10 links did not decode \(an article page answered HTTP 429, so decoding stopped there\)/);
});

test("a search the limit cannot fit before the call's limit fails at once; decoding stops when time runs short", async () => {
  const { limiter, deadline } = limits({ requests: 1, windowMs: 60_000 });
  await limiter.take(deadline);
  await assert.rejects(googleNews(google().fetchFn, RANGE, { limiter, deadline }), /rate-limited for this daemon.*try again in 60 s/);
  // Three requests in 30 s and 60 s to go: the search and two pages now; a third page would pass the pages' cutoff
  // (a window before the decoding request's), and the decoding request goes once the window frees.
  const tight = limits({ requests: 3, windowMs: 30_000 });
  const g = google({ rss: manyItems(10) });
  const out = await googleNews(g.fetchFn, { ...RANGE, decode: 10 }, tight);
  assert.equal(articles(g.calls).length, 2);
  assert.ok(g.calls.some((c) => c.url === BATCHEXECUTE));
  assert.match(out.note, /^9 links did not decode \(the rate limit left no time to ask the rest before the call's limit;/);
  assert.match(out.note, /waited 30 s/);
});

test("each 429 is logged with which request it was and the daemon's requests to Google before it", async () => {
  const lines = [];
  const { limiter, deadline } = limits({ requests: 100, windowMs: 12_000 });
  const g = google({ rss: manyItems(3), answer: (url, calls) => (url.startsWith(RSS_SEARCH) && calls.length === 1)
    || url.includes("CBMi0000") ? tooMany(url.startsWith(RSS_SEARCH) ? { "retry-after": "3" } : {}) : null });
  await googleNews(g.fetchFn, { ...RANGE, decode: 1 }, { limiter, deadline, log: (line) => lines.push(line) });
  assert.deepEqual(lines, [
    { type: "google_429", request: "search", attempt: 1, retry_after_ms: 3000, pause_ms: 3000,
      sent_in_window: 1, window_ms: 12_000, sent_last_minute: 1, sent_last_10_minutes: 1 },
    { type: "google_429", request: "article", attempt: 1, retry_after_ms: null, pause_ms: 2000,
      sent_in_window: 3, window_ms: 12_000, sent_last_minute: 3, sent_last_10_minutes: 3 },
  ]);
});

test("an article page that hangs is given up before the call's limit: the headlines come back, the other link decodes", async () => {
  // A real clock: pages go out by 1 s, must answer by 2 s; the decoding request goes out by 3 s.
  const limiter = rateLimiter({ requests: 100, windowMs: 2000 });
  const started = Date.now();
  const hang = (init) => new Promise((_, fail) => init.signal.addEventListener("abort", () => fail(init.signal.reason)));
  const g = google({ rss: manyItems(2), answer: (url, calls, init) => url.includes("CBMi0000") ? hang(init)
    : url === BATCHEXECUTE ? { ok: true, status: 200, headers: new Headers(), text: async () => batch([["1", WSJ]]) } : null });
  const out = await googleNews(g.fetchFn, { ...RANGE, decode: 2 }, { limiter, deadline: started + 8000 });
  assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);
  assert.deepEqual(out.items.map((i) => i.url), [null, WSJ]);
  assert.match(out.note, /an article page did not answer before the call's limit/);
});

test("Google's Retry-After pauses the daemon for at most 5 minutes, and the error says the wait is Google's", async () => {
  const lines = [];
  const { limiter, deadline } = limits();
  const g = google({ answer: (url, calls) => calls.length === 1 ? tooMany({ "retry-after": "86400" }) : null });
  await assert.rejects(googleNews(g.fetchFn, RANGE, { limiter, deadline, log: (line) => lines.push(line) }),
    /Google News answered HTTP 429 \(too many requests\), and this daemon holds every request to it for the pause Google asked: try again in 300 s/);
  assert.deepEqual([lines[0].retry_after_ms, lines[0].pause_ms], [86_400_000, 300_000]);
  const later = await googleNews(g.fetchFn, { ...RANGE, decode: 0 }, { limiter, deadline: limiter.now() + 400_000 });
  assert.equal(later.items.length, 3);   // the 12 Nov item is in RANGE too
});
