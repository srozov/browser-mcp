# browser-mcp

A local browser service for agents. One daemon on `127.0.0.1` speaks MCP over Streamable HTTP and keeps a real,
headed Chrome (patchright, on its own Xvfb display) for every caller. A caller calls `start`, gets a handle, and
passes it to every other call, so concurrent agents never see, lose or wait for each other's pages.

## Prerequisites

Node 24, Google Chrome, Xvfb and poppler (`pdftotext`, `pdftoppm`, `pdfinfo`; Debian's `poppler-utils`), which
`acquire` uses for a PDF's page texts and images.

## Install

```
npm ci
```

## Configure

The daemon reads its environment and refuses to start without the five variables.

| Variable | Meaning |
|---|---|
| `BROWSER_PORT` | TCP port on 127.0.0.1 |
| `BROWSER_BASE_PROFILE` | an existing directory: the template profile every browser starts from (a copy) |
| `BROWSER_STATE_DIR` | the daemon's directory: `profiles/<handle>/` (copies), `downloads/<handle>/` (a download until it is saved) and `logs/<handle>.jsonl` (audit log) |
| `BROWSER_PROFILE_ROOT` | an existing directory of named profiles, one subdirectory each; it must not be, contain or sit inside the base profile or the state directory's `profiles/` |
| `BROWSER_MINIMAX_KEY` | the MiniMax API key for `search`; it is in no reply and no log |

`BROWSER_TEST_*` variables exist for the tests only.

### The base profile

Run `google-chrome --user-data-dir=<dir>` on the desktop, set the profile up, quit Chrome, and point
`BROWSER_BASE_PROFILE` at `<dir>`. Each `start` without a `profile` copies it; the copy is deleted when its
browser ends.

### Named profiles

A named profile is a caller's own, a signed-in one say. To make one, run
`google-chrome --user-data-dir=<BROWSER_PROFILE_ROOT>/<name>` on the desktop, sign in, then quit Chrome (Chrome
allows one process per profile, so quit any desktop Chrome on it before a `start`). The daemon's browsers run on
invisible displays, so sign in on the desktop, not through the daemon. `start {profile: "<name>"}` runs on it
directly: it is never copied or deleted, and the browser holds it until it ends. The daemon never creates a named
profile. The `profiles` tool lists them: the root's directories, so a new one shows up as soon as it is made.

## Run as a service

Copy `deploy/browser-mcp.service` to `~/.config/systemd/user/`, edit its `ExecStart` path, write the five
variables to `~/.config/browser-mcp/env`, then:

```
systemctl --user enable --now browser-mcp
```

The unit's `KillMode=control-group` kills a crashed daemon's Chrome and Xvfb; a restarted daemon deletes the
copies it left.

## Use

A client's MCP config:

```json
{"mcpServers": {"browser": {"type": "http", "url": "http://127.0.0.1:<port>/mcp"}}}
```

Tools:

- `start {profile?, save_dir?}`: a browser of your own; returns `{browser}`. With `profile` it runs on that named
  profile; while its browser is open a second `start` on it fails at once, naming the holder. At most 4 run at once;
  at the cap it fails at once. `save_dir` is where `acquire` saves: an absolute path to an existing, writable
  directory, checked here; the daemon writes there only under `sources/`. Without it nothing is saved.
  Chrome launches on the first `browse`.
- `browse {browser, action, ...}`, on the browser's current tab. A call over its 120 s limit fails and restarts
  that browser, which keeps its cookies. Documents (PDF, spreadsheets) are not read here: `open` of one goes back to
  the page it was on and says to acquire it. The actions:
  - `open {url}`: open a web page;
  - `observe`: the page's accessibility outline, each element a line with a ref (`[ref=e12]`), at most 6000
    characters; `observe {query, page?}`: the lines holding every word of the query, each with its path;
    `observe {ref, page?}`: one element whole (a table, a list, a form, a select's options);
  - `text {page?}`: the visible text, in pages of 6000 characters;
  - `click {ref}`: a link, button or tab; a checkbox, radio or switch is toggled;
  - `select {ref, value}`: an option by its label;
  - `type {ref, value, submit?}`: fill a field (a date part is typed key by key); `submit` presses Enter;
  - `back`, `scroll`;
  - `tabs`, `switch_tab {tab}`: this browser's tabs only;
  - `screenshot`: an image of the current view, in the reply, never written to disk.

  An action takes only its own arguments; any other is refused by name. A ref that is malformed or no longer on
  the page fails with "observe again". A click, select or type that stays on the page replies with the lines
  that changed; one that navigates, even a moment later, replies with the new page. A new tab it opens becomes
  the current tab and is reported; one to a refused address is closed. A document a click opens in a new tab, or
  downloads, is saved by code and reported with that reply (`downloads`), or with the next call
  (`downloads_finished_since_last_call`) when it finishes later; without a `save_dir` it is reported as not saved.
  A click that another element covers (a cookie banner) fails, saying to dismiss it; nothing is clicked through it.
- `acquire {browser, url | ref | current_page}`: save a document, an observed link's target or the open page into
  `<save_dir>/sources/<source_id>/`. A document is fetched with the browser's request client, each redirect hop
  checked by the source policy; a host that refuses that client (403) is fetched through the browser. A web page is
  opened and saved as `original.html`, `text.txt` and `page.png` (no image above 40,000 px or when it times out). A
  PDF is kept as `original.pdf` with `pages/NNNN.txt` (layout text), `pages/NNNN.png` and `reading/NNNN.txt` (the
  page's text in reading order, which keeps a column's sentences together) per page; an xlsx as `original.xlsx`
  with one `pages/NNNN.txt` per sheet in workbook order. A PDF saved before `reading/` existed has none, and its reply
  lists no `files.reading`. The reply gives the source_id, the files' paths, the final URL, the parent page and the
  publication evidence (HTTP `Last-Modified`, the PDF's dates, the link's context). Source ids come from the
  content's hash: the same bytes keep their source_id. `sources/registry.jsonl` gets a line per save, with the
  provenance: requested and final URL, redirects, parent page, link text and context, fetch time and hash. Several
  browsers can share a `save_dir`: each save is prepared in a staging directory of its own under
  `sources/.staging/`, then moved into place and registered one at a time. 6-minute limit; a call over it fails
  without restarting the browser.
- `browser_eval {browser, code}`: the code console. `code` (at most 32,000 characters) is the body of an async
  function with `page` (the browser's current tab), `context` and `snapshot(page?)` (the outline `observe` shows,
  refused for a page off the source policy) in scope. It runs in a child process of the daemon per browser, which
  is connected over CDP to that browser alone through its debugging port (on 127.0.0.1, never in a reply), one call
  at a time. The reply is `{truncated: false, value, browser}`, the value up to 12,000 characters of JSON; over that it
  is `{truncated: true, value_chars, value_preview}`, and the audit log has it whole. `undefined` comes back as
  `null`; a value that is not JSON-serializable fails. `browser` gives the current tab and URL, the tabs the script
  opened or closed, and `downloads`: the documents and downloads it caused, saved by code as with `browse`. A script
  that throws fails with its message, and its reply still carries `browser`. A call over its limit (120 s) kills the
  child and that browser before the reply; the browser restarts on the next call, keeping its handle, profile and
  `save_dir`. A child that dies fails the call, and the next call starts a new one. The code, its result and its
  errors go to the browser's audit log.

  The console is fenced by its description, not sandboxed: the child runs as the daemon's user, without the
  daemon's `BROWSER_*` settings. Caller code is told to stay in the browser: no filesystem, imports, process,
  shell, environment, `context.request` or network client of its own. Every request the browser makes still
  passes the source policy. It guards against accidental cross-talk between callers, not against a hostile one.
- `close {browser}`: ends the browser. A throwaway profile copy is deleted; a named profile stays.
- `profiles`: the named profiles' names (the profile root's plain directories), sorted; one a browser holds is
  listed too. No browser.
- `search {query}`: up to 10 web results (title, url, snippet, date) through MiniMax; 30 s limit; no browser.
- `news_search {query, from, to, edition?, decode?}`: Google News headlines in the day range, newest first, at most
  50, each with a short `id` (8 hex characters) and its `google_url`; the first `decode` (default 3, at most 50) also
  with the outlet's decoded URL, the others with `url: null`. Editions: CH, US, GB, DE, AT, FR, HK, CN, RU (default
  US); 60 s limit; no browser.
- `news_decode {ids?, google_urls?, edition?}`: decodes up to 50 links in all to the outlet's pages: the `id`s of the
  items a caller keeps from `news_search` (each answered with its `title`), or Google News links from elsewhere
  (asked in `edition`, default US). Per link `url`, or `url: null` and the `reason`; an unknown id is not asked, and
  its reason says to search again. 60 s limit; no browser.

  The daemon keeps each id's link, edition and title in memory for 6 hours, at most 10,000 ids (the oldest go first),
  and forgets them on a restart. Callers repeat an id rather than Google's link, 200 characters and more, which
  language models miscopied. No search or decoding is answered from it.

  Every request to news.google.com, from either tool, goes through one rate limit the whole daemon shares: one
  request at a time, at least 1.2 s after the one before, in the order they asked, so a default `news_search` (the
  search, 3 article pages, the decoding request) spends about 5 s on it. A request waits for its turn within the
  call's limit; one whose turn would come too late is not sent. A 429 pauses every request for its `Retry-After` (at
  most 5 minutes), or else 2 s then 4 s for the search and the decoding request, which are sent again at most twice.
  An article page answered 429 pauses every request for 10 s (or its `Retry-After`); if it is the call's first 429,
  the page is asked once more and the others go on, and a second 429 in the call stops its decoding. A request that
  has not answered shortly before the call's limit is given up, so a hung article page or decoding request leaves
  the headlines. The note says how long the call waited and why links were not decoded. Nothing is cached.

Neither search needs `start`. A search result is never evidence: open the page itself. Search calls are logged to
`logs/search-YYYY-MM-DD.jsonl`, and so is each 429 from Google (`type: "google_429"`): which request it was
(`search`, `article` or `decoding`), the attempt, the `Retry-After` and the pause, the interval, and the daemon's
requests to Google before it (`sent_in_window`, the last 12 s; `sent_last_minute`, `sent_last_10_minutes`), the one
answered included. Each news call also logs one `google_answered` line: its other answers, counted by request and by
`sent_in_window` (`{"article": {"3": 2}}`: two article pages answered with 3 requests in the 12 s before). Google
publishes no limit: the 429s per window size, from these two lines, are how the interval is tuned.

## Source policy

Browsers open public http(s) sites only. Local, private, loopback and link-local hosts are refused, by name and by
the addresses a name resolves to; so are non-http schemes and credentials in a URL. Every request, redirect hop and
WebSocket goes through a policy proxy of the browser's own, which connects to the address it checked; WebRTC is
limited to that proxy. A refusal is a `rejected` line in the browser's audit log, and `open` fails with
`<url> is blocked (<reason>)`.

A browser also ends after 10 idle minutes and when the daemon stops. An unknown handle fails with a message
saying so.

## Test

`scripts/verify` installs from the lock file, checks every module parses and runs the tests, which use a local
fixture site as the policy proxy's upstream. `BROWSER_TEST_HOSTS` (tests only; JSON `{name: [addresses]}`) replaces
DNS and needs `BROWSER_TEST_PROXY`.
