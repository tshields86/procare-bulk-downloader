# Procare Bulk Downloader

Bulk-download all of your children's photos and videos from the
[Procare](https://www.procareconnect.com/) parent portal — including older
media that the app's activity feed no longer shows.

It runs entirely in your own browser, against the same API the Procare website
uses, so nothing is sent anywhere except between you and Procare. There's no
server, no account, and no third party involved.

---

## Why this exists

Procare has no built-in way to download your media in bulk — you can only save
photos and videos one at a time through the app or website, which is miserable
when you have months or years of them. This tool automates that: it talks to
the same gallery endpoints the website uses (`/api/web/parent/photos/` and
`/api/web/parent/videos/`) and walks your whole date range month by month, so
you can pull everything — photos *and* videos — in one go.

---

## What you get

- Every photo and video in the date range you choose, for **all** children on
  your account. A **Media** dropdown lets you grab photos, videos, or both
  (default) in a single run.
- Files named so they sort chronologically: `2025-04-30_100625_ea285b53.jpg`
  (`date_time_shortid.ext`).
- An optional `procare-manifest-YYYY-MM-DD.json` listing everything found
  (handy as a record or to re-run later).
- A small progress panel with a live log — no more guessing whether it's stuck.

---

## How to use it (console method — recommended)

1. **Log in** to Procare in **Google Chrome**: <https://schools.procareconnect.com>
2. Open the developer console:
   - macOS: `Cmd` + `Option` + `J`
   - Windows/Linux: `Ctrl` + `Shift` + `J`
3. If Chrome warns about pasting, type `allow pasting` and press `Enter`.
4. Open [`procare-downloader.js`](./procare-downloader.js), copy the **entire**
   file, paste it into the console, and press `Enter`.
5. A **Procare Bulk Downloader** panel appears in the top-right corner.
6. Pick your **From** and **To** dates, choose **Media** (Photos & Videos by
   default), then click **Download**. (**From** defaults to 2024; set it to your
   child's start month to catch everything, or to skip empty months for speed.)
7. When Chrome asks to *“Download multiple files,”* click **Allow**.
8. Wait for `Done!`. Files land in your normal Downloads folder.

> **Tip:** Doing one big multi-year pull works, but if you have thousands of
> files it's gentler to grab a year at a time.

---

## How to use it (bookmarklet method)

Prefer one click over pasting into the console each time? Make a bookmark that
loads the script via [jsDelivr](https://www.jsdelivr.com/), which serves the
raw file straight from this GitHub repo.

Create a new bookmark whose **URL** is exactly:

```
javascript:(function(){var s=document.createElement('script');s.src='https://cdn.jsdelivr.net/gh/tshields86/procare-bulk-downloader@main/procare-downloader.js';document.body.appendChild(s);})();
```

(If you fork this under a different account, swap `tshields86` for your username.)

Then: log into Procare, click the bookmark, and the panel appears. (jsDelivr
caches files for up to 24h; add `@<commit-sha>` instead of `@main` to pin or
bust the cache.)

---

## Options

These live at the top of `procare-downloader.js` if you want to tweak them:

| Setting             | Default | What it does                                          |
| ------------------- | ------- | ----------------------------------------------------- |
| `concurrency`       | `3`     | How many files download in parallel.                  |
| `requestDelayMs`    | `300`   | Politeness delay between requests.                    |
| `maxRetries`        | `3`     | Retries for real (5xx / network) errors.              |
| `maxRateLimitWaits` | `10`    | Times to pause and retry on rate limiting (HTTP 429). |

If you keep getting rate limited, raise `requestDelayMs` (e.g. `600`) and/or
lower `concurrency` to `2` or `1`.

The **“Also save a JSON manifest”** checkbox in the panel is on by default.

---

## Troubleshooting

- **“Could not find your login.”** You're not logged into Procare in this tab.
  Log in, then re-run.
- **Only recent photos download.** Make sure your **From** date is early enough
  (e.g. your child's start month). The tool reads whatever range you set.
- **“Rate limited by Procare — pausing…”** Normal on big pulls. The tool waits
  it out automatically and continues; just let it run. If it gives up, raise
  `requestDelayMs` and lower `concurrency` (see Options) and re-run.
- **A few files failed with 403.** These are almost always broken on Procare's
  end — the signed URL it hands out points at a CDN host that rejects it, and
  the same photos won't open on the Procare website either. They can't be
  recovered by any tool. (The downloader fetches month by month so genuine
  URL-expiry isn't a factor.)
- **Some files failed.** They're listed in the log and counted in the summary.
  Re-run for that month — transient network/rate-limit errors usually clear.
- **Chrome didn't ask to allow multiple downloads.** Check the download icon in
  the toolbar; you may need to allow automatic multiple downloads for the site.
- **Nothing happens after paste.** Confirm you're on the Procare site (not a
  blank tab) and that the whole file was pasted.

---

## Privacy & safety

- Runs 100% locally in your browser. Your photos and login token never leave
  your machine except in the normal requests to Procare's own servers.
- The included `.gitignore` excludes downloaded media and manifests so you
  don't accidentally commit your kids' photos.
- For your own account only. Be a good citizen: don't hammer the API.

## Disclaimer

Not affiliated with or endorsed by Procare. Provided as-is under the MIT
license. Procare may change their API at any time, which could break this tool.
