import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { BATCHEXECUTE, CONSENT, DECODE, RATE, RSS_ARTICLE, RSS_SEARCH, RateLimited, UNKNOWN_ID, articleId, batchBody, googleNews, googleNewsDecode, idMap, parseBatch, rateLimiter } from "../src/google-news.mjs";

// Google News' RSS search for "Example Widgets AG" (recorded 2026-11-19, names invented), cut to three items: 17 Nov (WSJ), 16 Nov (Reuters), 12 Nov (NPR).
const RSS = readFileSync(resolve(import.meta.dirname, "./fixtures/news/google-news-search.xml"), "utf8");
const ids = [...RSS.matchAll(/<link>https:\/\/news\.google\.com\/rss\/articles\/([^?<]+)/g)].map((m) => m[1]);
const WSJ = "https://www.wsj.com/tech/example-widgets-regulator-probe-sample-departure";
// A batchexecute answer in the shape googlenewsdecoder's parser reads: an anti-JSON prefix, then one wrb.fr envelope per
// id with its request id last. Built by hand, as the decoding answers 2026-11-19 were not recorded.
const batch = (pairs) => `)]}'\n\n${JSON.stringify([...pairs.map(([id, url]) => ["wrb.fr", "Fbv4je",
  JSON.stringify(["garturlres", url, 1]), null, null, null, id]), ["di", 42]])}`;

// A clock that sleeping moves on, so waits for the rate limit take no real time: a sleep ends at its own target time.
// It first lets the answers already due arrive (a fetch the test answers at once), as they would within a real wait.
function clock() {
  let t = 1_000_000;
  const now = () => t;
  const sleep = async (ms) => {
    const target = now() + ms;
    await new Promise((ok) => setImmediate(ok));
    t = Math.max(t, target);
  };
  return { now, sleep };
}
// A limiter on a clock of its own, with the deadline a 60 s call would have, and an id map of its own.
function limits(rate = { intervalMs: 1 }) {
  const c = clock();
  const limiter = rateLimiter(rate, c);
  return { limiter, deadline: c.now() + 60_000, map: idMap({ ttlMs: 3_600_000, max: 100 }, c) };
}
const tooMany = (headers = {}) => ({ ok: false, status: 429, headers: new Headers(headers), text: async () => "" });
// A decoding answer with an outlet URL for every article id the request carried: https://outlet.test/<id>.
const echoBatch = (init) => {
  const [envelopes] = JSON.parse(decodeURIComponent(init.body.replace(/^f\.req=/, "")));
  const pairs = envelopes.map((e) => [e[3], `https://outlet.test/${JSON.parse(e[1])[2]}`]);
  return { ok: true, status: 200, headers: new Headers(), text: async () => batch(pairs) };
};
// The article id of a request to an article page.
const pageId = (c) => new URL(c.url).pathname.split("/").at(-1);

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

test("only the first decode links are decoded, three by default; decode 0 asks Google for nothing but the search", async () => {
  // A default call (the search, its pages and the decoding request) spends under 10 s of its 60 s on the spacing.
  assert.ok((1 + DECODE + 1 - 1) * RATE.intervalMs < 10_000);
  let g = google({ rss: manyItems(30) });
  let out = await googleNews(g.fetchFn, RANGE, limits());
  assert.equal(out.items.length, 30);
  assert.deepEqual(articles(g.calls).map((c) => new URL(c.url).pathname.split("/").at(-1)), ["CBMi0000", "CBMi0001", "CBMi0002"]);
  assert.match(out.note, /the 27 links after the first 3 were not decoded \(decode: 3; pass the ids of the ones you keep to news_decode\)/);
  g = google({ rss: manyItems(30) });
  out = await googleNews(g.fetchFn, { ...RANGE, decode: 10 }, limits());
  assert.equal(articles(g.calls).length, 10);
  g = google({ rss: manyItems(30) });
  out = await googleNews(g.fetchFn, { ...RANGE, decode: 0 }, limits());
  assert.equal(g.calls.length, 1);
  assert.equal(out.decoded, "0 of 30");
  assert.match(out.note, /^no link was decoded \(decode: 0\); their url is null/);
});

test("the limit: a request waits one interval after the one before, a 429's pause holds every request, and one that would wait past its time is refused", async () => {
  const c = clock();
  const limiter = rateLimiter({ intervalMs: 1000 }, c);
  const start = c.now();
  await limiter.take(start + 9000);
  assert.equal(c.now(), start, "the first goes at once");
  await limiter.take(start + 9000);
  assert.equal(c.now(), start + 1000);
  limiter.pause(3000);
  await limiter.take(start + 9000);
  assert.equal(c.now(), start + 4000);
  await assert.rejects(limiter.take(c.now() + 100), (e) => e instanceof RateLimited && e.freeInMs === 1000);
  assert.equal(c.now(), start + 4000, "a refused request waits for nothing");
});

test("the limit serves requests in the order they asked, and refuses at once one whose turn would come too late", async () => {
  const c = clock();
  const limiter = rateLimiter({ intervalMs: 1000 }, c);
  const start = c.now();
  const order = [];
  const asks = [0, 1, 2].map((i) => limiter.take(start + 9000).then(() => order.push([i, c.now() - start])));
  // Two still wait, so this one's turn is at 3 s: refused now, though the next turn alone (1 s) would be in time.
  await assert.rejects(limiter.take(start + 2500), (e) => e instanceof RateLimited && e.freeInMs === 3000);
  await Promise.all(asks);
  assert.deepEqual(order, [[0, 0], [1, 1000], [2, 2000]]);
});

test("the limit does not count halted requests ahead of a request: they take no turn", async () => {
  const c = clock();
  const limiter = rateLimiter({ intervalMs: 1000 }, c);
  const start = c.now();
  await limiter.take(start + 9000);   // the next turn is at 1 s
  const halt = { stopped: false };
  const halted = [0, 1, 2].map(() => limiter.take(start + 60_000, halt));
  halt.stopped = true;   // another call's pages, stopped while they wait
  assert.equal(await limiter.take(start + 2500), true);
  assert.equal(c.now() - start, 1000);
  assert.deepEqual(await Promise.all(halted), [false, false, false]);
});

test("calls at once share the limit: no two requests go closer together than the interval, a 429's retry included, and the waits are in the notes", async () => {
  const c = clock();
  const limiter = rateLimiter({ intervalMs: 1200 }, c);
  const deadline = c.now() + 60_000;
  const at = [];
  // The first request for one page is answered 429: it is asked again after the pause, within the spacing.
  const fetchFn = google({ rss: manyItems(5), answer: (url, calls) => url.includes("CBMi0001")
    && calls.filter((x) => x.url.includes("CBMi0001")).length === 1 ? tooMany() : null }).fetchFn;
  const timed = (url, init) => { at.push(c.now()); return fetchFn(url, init); };
  const link = (i) => `https://news.google.com/rss/articles/CBMi000${i}?oc=5`;
  const [a, b, d] = await Promise.all([
    googleNews(timed, RANGE, { limiter, deadline }),
    googleNews(timed, { ...RANGE, decode: 5 }, { limiter, deadline }),
    googleNewsDecode(timed, { google_urls: [link(3), link(4)], edition: "US" }, { limiter, deadline }),
  ]);
  assert.equal(at.length, (1 + 3 + 1) + (1 + 5 + 1) + (2 + 1) + 1);
  const gaps = at.slice(1).map((t, i) => t - at[i]);
  assert.ok(gaps.every((g) => g >= 1200), `gaps ${gaps}`);
  for (const out of [a, b, d]) assert.match(out.note, /the call waited \d+ s for the daemon's news\.google\.com rate limit/);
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

test("one article page answered 429 in a call: it is asked again after the 10 s pause, the others go on, and every link decodes", async () => {
  const c = clock();
  const limiter = rateLimiter({ intervalMs: 1000 }, c);
  const at = new Map();
  let refusedAt;
  const g = google({ rss: manyItems(6), answer: (url, calls, init) => {
    at.set(calls.length - 1, c.now());
    if (url === BATCHEXECUTE) return echoBatch(init);
    if (url.includes("CBMi0002") && refusedAt === undefined) {
      refusedAt = c.now();
      return tooMany();
    }
    return null;
  } });
  const out = await googleNews(g.fetchFn, { ...RANGE, decode: 6 }, { limiter, deadline: c.now() + 60_000, map: idMap({ ttlMs: 3_600_000, max: 100 }, c) });
  const pages = articles(g.calls).map(pageId);
  assert.equal(pages.length, 7);
  assert.deepEqual(pages.filter((id) => id === "CBMi0002").length, 2, "the refused page was asked once more");
  const retried = g.calls.findLastIndex((x) => x.url.includes("CBMi0002"));
  assert.ok(at.get(retried) - refusedAt >= 10_000, "after the pause");
  assert.deepEqual(out.items.map((i) => i.url), out.items.map((i) => `https://outlet.test/${articleId(i.google_url)}`));
  assert.equal(out.decoded, "6 of 6");
  assert.doesNotMatch(out.note, /did not decode/);
});

test("a second 429 in a call stops the decoding: the pages still waiting for the limit are not sent", async () => {
  // The search goes at once and the first page 300 ms later; the other workers wait their turn. The first page
  // answers 429 (Retry-After 0, so the test does not sit out the pause) and goes to the back of the queue; the next
  // page answers 429 too, and then no waiting page, the first one's retry included, may be asked.
  const limiter = rateLimiter({ intervalMs: 300 });
  const g = google({ rss: manyItems(10), answer: (url) => /CBMi000[01]/.test(url) ? tooMany({ "retry-after": "0" }) : null });
  const out = await googleNews(g.fetchFn, { ...RANGE, decode: 10 }, { limiter, deadline: Date.now() + 60_000 });
  assert.deepEqual(articles(g.calls).map(pageId), ["CBMi0000", "CBMi0001"]);
  assert.ok(!g.calls.some((x) => x.url === BATCHEXECUTE));
  assert.equal(limiter.recent(60_000), 3, "the pages not sent took no turn: the search and two pages did");
  assert.match(out.note, /^10 links did not decode \(a second request in this call answered HTTP 429, so decoding stopped there\)/);
});

test("an article page answered HTTP 400 says the link is not a search's, and the others still decode", async () => {
  const g = google({ rss: manyItems(2), answer: (url, calls, init) => url === BATCHEXECUTE ? echoBatch(init)
    : url.includes("CBMi0000") ? { ok: false, status: 400, headers: new Headers(), text: async () => "" } : null });
  const out = await googleNews(g.fetchFn, { ...RANGE, decode: 2 }, limits());
  assert.deepEqual(out.items.map((i) => i.url), [null, "https://outlet.test/CBMi0001"]);
  assert.match(out.note, /^1 links did not decode \(the article page answered HTTP 400: not a link from a search; use the item's id\)/);
});

test("a search the limit cannot fit before the call's limit fails at once; decoding stops when time runs short", async () => {
  const { limiter, deadline } = limits({ intervalMs: 60_000 });
  await limiter.take(deadline);
  await assert.rejects(googleNews(google().fetchFn, RANGE, { limiter, deadline }), /rate-limited for this daemon.*try again in 60 s/);
  // A request every 15 s and 60 s to go: the search now, two pages at 15 s and 30 s; a third page at 45 s would pass
  // the pages' cutoff (an interval before the decoding request's, at 55 s), and the decoding request goes at 45 s.
  const tight = limits({ intervalMs: 15_000 });
  const g = google({ rss: manyItems(10) });
  const out = await googleNews(g.fetchFn, { ...RANGE, decode: 10 }, tight);
  assert.equal(articles(g.calls).length, 2);
  assert.ok(g.calls.some((c) => c.url === BATCHEXECUTE));
  assert.match(out.note, /^9 links did not decode \(the rate limit left no time to ask the rest before the call's limit; the decoding gave no URL for the link\)/);
  assert.match(out.note, /waited 45 s/);
});

test("each 429 is logged with which request it was and the daemon's requests to Google before it; a search's 429 counts toward the call's two", async () => {
  const lines = [];
  const { limiter, deadline } = limits({ intervalMs: 1000 });
  const g = google({ rss: manyItems(3), answer: (url, calls) => (url.startsWith(RSS_SEARCH) && calls.length === 1)
    || url.includes("CBMi0000") ? tooMany(url.startsWith(RSS_SEARCH) ? { "retry-after": "3" } : {}) : null });
  await googleNews(g.fetchFn, { ...RANGE, decode: 1 }, { limiter, deadline, log: (line) => lines.push(line) });
  assert.deepEqual(lines, [
    { type: "google_429", request: "search", attempt: 1, retry_after_ms: 3000, pause_ms: 3000,
      sent_in_window: 1, window_ms: 12_000, interval_ms: 1000, sent_last_minute: 1, sent_last_10_minutes: 1 },
    { type: "google_429", request: "article", attempt: 1, retry_after_ms: null, pause_ms: 10_000,
      sent_in_window: 3, window_ms: 12_000, interval_ms: 1000, sent_last_minute: 3, sent_last_10_minutes: 3 },
    { type: "google_answered", by_sent_in_window: { search: { 2: 1 } }, window_ms: 12_000, interval_ms: 1000 },
  ]);
});

test("each call logs its answered requests once, by kind and by the requests sent in the 12 s before, a failed call too", async () => {
  const lines = [];
  const log = (line) => lines.push(line);
  // A request every 5 s: the search, two pages and the decoding request see 1, 2, 3 and 3 sent in the last 12 s.
  let { limiter, deadline } = limits({ intervalMs: 5000 });
  await googleNews(google({ rss: manyItems(2) }).fetchFn, RANGE, { limiter, deadline, log });
  assert.deepEqual(lines, [{ type: "google_answered", window_ms: 12_000, interval_ms: 5000,
    by_sent_in_window: { search: { 1: 1 }, article: { 2: 1, 3: 1 }, decoding: { 3: 1 } } }]);
  lines.length = 0;
  ({ limiter, deadline } = limits());
  await assert.rejects(googleNews(google({ fail: true }).fetchFn, RANGE, { limiter, deadline, log }), /HTTP 503/);
  assert.deepEqual(lines.map((l) => [l.type, l.by_sent_in_window]), [["google_answered", { search: { 1: 1 } }]]);
  lines.length = 0;
  await googleNewsDecode(google().fetchFn, { google_urls: [`https://news.google.com/rss/articles/${ids[0]}`], edition: "US" }, { limiter, deadline, log });
  assert.deepEqual(lines.map((l) => [l.type, l.by_sent_in_window]), [["google_answered", { article: { 2: 1 }, decoding: { 3: 1 } }]]);
});

test("an article page that hangs is given up before the call's limit: the headlines come back, the other link decodes", async () => {
  // A real clock: pages go out by 2.8 s, must answer by 2 s; the decoding request goes out by 3 s.
  const limiter = rateLimiter({ intervalMs: 200 });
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

test("news_decode returns each link's outlet URL, or null and the reason, asking only Google News articles", async () => {
  const link = (id) => `https://news.google.com/rss/articles/${id}?oc=5`;
  const g = google({ consent: [ids[1]] });
  const out = await googleNewsDecode(g.fetchFn, { google_urls: [link(ids[0]), "https://www.wsj.com/x", link(ids[1])], edition: "GB" }, limits());
  assert.deepEqual(out.links, [
    { google_url: link(ids[0]), url: WSJ },
    { google_url: "https://www.wsj.com/x", url: null, reason: "a link is not a Google News article" },
    { google_url: link(ids[1]), url: null, reason: "Google sent the article page to consent.google.com" },
  ]);
  assert.equal(out.decoded, "1 of 3");
  assert.equal(out.note, undefined);
  assert.equal(articles(g.calls).length, 2, "the outlet's own link was not sent to Google");
  assert.equal(new URL(articles(g.calls)[0].url).searchParams.get("ceid"), "GB:en");
});

test("news_decode: a decoding request that fails gives its reason to the links it carried, the others keep their own", async () => {
  const link = `https://news.google.com/rss/articles/${ids[0]}?oc=5`;
  const g = google({ answer: (url) => { if (url === BATCHEXECUTE) throw new TypeError("fetch failed"); } });
  const out = await googleNewsDecode(g.fetchFn, { google_urls: ["https://www.wsj.com/x", link], edition: "US" }, limits());
  assert.deepEqual(out.links, [
    { google_url: "https://www.wsj.com/x", url: null, reason: "a link is not a Google News article" },
    { google_url: link, url: null, reason: "fetch failed" },
  ]);
});

test("news_decode stops at a call's second 429: the links not asked carry its reason, the waiting pages are not sent", async () => {
  // A request every second: the first page's 429 pauses everything 10 s and sends it to the back of the queue; the
  // second page, next in the queue, answers 429 too.
  const links = Array.from({ length: 6 }, (_, i) => `https://news.google.com/rss/articles/CBMi000${i}?oc=5`);
  const g = google({ answer: (url) => /CBMi000[01]/.test(url) ? tooMany() : null });
  const out = await googleNewsDecode(g.fetchFn, { google_urls: links, edition: "US" }, limits({ intervalMs: 1000 }));
  assert.deepEqual(articles(g.calls).map(pageId), ["CBMi0000", "CBMi0001"]);
  assert.ok(!g.calls.some((c) => c.url === BATCHEXECUTE));
  assert.deepEqual(out.links.map((l) => [l.url, l.reason]), links.map(() => [null, "a second request in this call answered HTTP 429, so decoding stopped there"]));
});

test("a search's ids decode to the same outlet URLs as its google_urls, each with its item's title, in the search's edition", async () => {
  const opts = limits();
  const g = google({ rss: manyItems(4), answer: (url, calls, init) => url === BATCHEXECUTE ? echoBatch(init) : null });
  const found = await googleNews(g.fetchFn, { ...RANGE, edition: "DE", decode: 0 }, opts);
  assert.ok(found.items.every((i) => /^[0-9a-f]{8}$/.test(i.id)));
  assert.equal(new Set(found.items.map((i) => i.id)).size, 4);
  assert.deepEqual(Object.keys(found.items[0]), ["id", "title", "outlet", "site", "published", "url", "google_url"]);
  const [byId, byLink] = [await googleNewsDecode(g.fetchFn, { ids: found.items.map((i) => i.id), edition: "US" }, opts),
    await googleNewsDecode(g.fetchFn, { google_urls: found.items.map((i) => i.google_url), edition: "DE" }, opts)];
  assert.deepEqual(byId.links.map((l) => l.url), byLink.links.map((l) => l.url));
  assert.ok(byId.links.every((l) => l.url?.startsWith("https://outlet.test/CBMi")));
  assert.deepEqual(byId.links, found.items.map((i) => ({ id: i.id, title: i.title, url: `https://outlet.test/${articleId(i.google_url)}` })));
  assert.equal(byId.decoded, "4 of 4");
  // The ids' pages were asked in the search's edition, not the call's.
  assert.ok(articles(g.calls).every((x) => new URL(x.url).searchParams.get("ceid") === "DE:de"));
});

test("an unknown id, or one with a character changed, gets the search-again reason and costs no request", async () => {
  const opts = limits();
  const g = google({ rss: manyItems(2), answer: (url, calls, init) => url === BATCHEXECUTE ? echoBatch(init) : null });
  const [kept] = (await googleNews(g.fetchFn, { ...RANGE, decode: 0 }, opts)).items;
  const changed = kept.id.slice(0, -1) + (kept.id.at(-1) === "0" ? "1" : "0");
  const before = g.calls.length;
  const none = await googleNewsDecode(g.fetchFn, { ids: [changed, "a7"], edition: "US" }, opts);
  assert.equal(g.calls.length, before, "nothing was asked of Google");
  assert.deepEqual(none.links, [{ id: changed, url: null, reason: UNKNOWN_ID }, { id: "a7", url: null, reason: UNKNOWN_ID }]);
  assert.match(UNKNOWN_ID, /run news_search again/);
  const mixed = await googleNewsDecode(g.fetchFn, { ids: [changed, kept.id], edition: "US" }, opts);
  assert.deepEqual(mixed.links.map((l) => [l.id, l.url]), [[changed, null], [kept.id, "https://outlet.test/CBMi0000"]]);
  assert.equal(articles(g.calls.slice(before)).length, 1);
  await assert.rejects(googleNewsDecode(g.fetchFn, { edition: "US" }, opts), /pass the ids of news_search items, or google_urls/);
});

test("the id map forgets the oldest ids over its limit and those past their time, and draws again an id in use", () => {
  const c = clock();
  let t = 0;
  const map = idMap({ ttlMs: 10_000, max: 3 }, { now: c.now, draw: () => ["aaaaaaaa", "aaaaaaaa", "bbbbbbbb", "cccccccc", "dddddddd"][t++] });
  const add = (n) => map.add({ google_url: `https://news.google.com/rss/articles/CBMi${n}`, edition: "US", title: `Story ${n}` });
  assert.deepEqual([add(1), add(2)], ["aaaaaaaa", "bbbbbbbb"], "the second draw was in use, so it was drawn again");
  add(3);
  assert.deepEqual(map.get("aaaaaaaa"), { google_url: "https://news.google.com/rss/articles/CBMi1", edition: "US", title: "Story 1", at: c.now() });
  add(4);
  assert.equal(map.size, 3);
  assert.equal(map.get("aaaaaaaa"), null, "the oldest went over the limit");
  assert.equal(map.get("bbbbbbbb").title, "Story 2");
  const d = clock();
  const timed = idMap({ ttlMs: 10_000, max: 3 }, d);
  const id = timed.add({ google_url: "x", edition: "US", title: "Old" });
  return d.sleep(10_000).then(() => {
    assert.equal(timed.get(id), null, "past its time");
    assert.equal(timed.size, 0);
  });
});

test("news_decode keeps the call's limit: a page the limit would send past it is not sent, and its reason says why", async () => {
  // A request every 20 s and 60 s to go: pages may go until 35 s (an interval before the decoding request's 55 s
  // cutoff), so the first page at once, the second at 20 s; the third would be at 40 s.
  const links = Array.from({ length: 4 }, (_, i) => `https://news.google.com/rss/articles/CBMi000${i}?oc=5`);
  const g = google({ answer: (url) => url === BATCHEXECUTE
    ? { ok: true, status: 200, headers: new Headers(), text: async () => batch([["0", WSJ], ["1", WSJ]]) } : null });
  const out = await googleNewsDecode(g.fetchFn, { google_urls: links, edition: "US" }, limits({ intervalMs: 20_000 }));
  assert.equal(articles(g.calls).length, 2);
  assert.deepEqual(out.links.map((l) => l.url), [WSJ, WSJ, null, null]);
  assert.deepEqual(out.links.slice(2).map((l) => l.reason), Array(2).fill("the rate limit left no time to ask the rest before the call's limit"));
  assert.match(out.note, /the call waited 40 s/);
});
