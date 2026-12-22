# OnlyFans Companion

A browser extension for Chrome and Firefox that adds information onlyfans.com
does not show for chat messages and feed posts that contain videos:

- the duration of **each** video when a message or post has **multiple** videos
- the **price per minute** across all videos, for **any** paid message or post
  (including ones with a single video)

The added information is embedded into the page so it looks like it was
rendered by onlyfans.com itself.

## License

[MIT](./LICENSE) © 2026 LiftTheCurtain

## How it works

The extension never issues its own API requests. Instead:

1. A tiny page-world script (`interceptor.js`) wraps `fetch` and
   `XMLHttpRequest` and broadcasts responses from the chat messages endpoint
   (`/api2/v2/chats/{id}/messages`) and the posts endpoint
   (`/api2/v2/posts`, `/api2/v2/users/{id}/posts`) via a `CustomEvent`. It also
   reads the per-video durations straight from the page's own component data, so
   even fully locked media and posts rendered from the initial page payload are
   covered.
2. The content script (`content.js`) caches the durations and prices from those
   responses and injects the duration chips and the price-per-minute chip into
   the matching chat message or post elements, re-applying them as the SPA
   re-renders.

Because the extension observes the site's own requests, it stays in sync with
what is displayed and does not need to compute any signed request headers.

## Project layout

```
shared/       Source of truth for content-script assets
  interceptor.js   MAIN-world fetch/XHR hook
  content.js       DOM injector + message cache
  styles.css       Native-looking chip styling
chrome/       Chrome (Manifest V3) extension
firefox/      Firefox (Manifest V2) add-on
build.mjs     Copies shared/ assets into chrome/ and firefox/
package.mjs   Builds both and zips them into dist/
```

`chrome/` and `firefox/` must be self-contained to be loaded as unpacked
extensions, so run the build step after editing anything in `shared/`:

```
node build.mjs
```

## Build the packages

```
node package.mjs
```

This refreshes `chrome/` and `firefox/` from `shared/` and writes two loadable
ZIPs:

```
dist/of-companion-chrome.zip    # Chrome
dist/of-companion-firefox.zip   # Firefox
```

## Install (development)

### Chrome

1. Run `node build.mjs` (or `node package.mjs`).
2. Open `chrome://extensions`.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the `chrome/` folder.
   - Alternatively, unzip `dist/of-companion-chrome.zip` and load that folder.

### Firefox

1. Run `node build.mjs` (or `node package.mjs`).
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on...** and select `firefox/manifest.json`.
   - Alternatively, select `dist/of-companion-firefox.zip` directly.

## Testing

Sign in at onlyfans.com, then open either a chat containing a message with
videos, or a feed post with videos. Messages and posts with multiple videos
should show an `m:ss` duration chip per video; paid content of any video count
should show a `$X.XX/min` chip next to the video count.