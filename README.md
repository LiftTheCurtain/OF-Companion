# OnlyFans Companion

A browser extension for Chrome and Firefox that adds information onlyfans.com
does not show for messages with **multiple** videos:

- the duration of **each** video in a message
- the **price per minute** across all videos in a message

The added information is embedded into the page so it looks like it was
rendered by onlyfans.com itself.

## License

[MIT](./LICENSE) © 2026 LiftTheCurtain

## How it works

The extension never issues its own API requests. Instead:

1. A tiny page-world script (`interceptor.js`) wraps `fetch` and
   `XMLHttpRequest` and broadcasts responses from the chat messages endpoint
   (`/api2/v2/chats/{id}/messages`) via a `CustomEvent`.
2. The content script (`content.js`) caches the durations and prices from those
   responses and injects the duration chips and the price-per-minute chip into
   the matching message elements, re-applying them as the SPA re-renders.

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

Sign in at onlyfans.com and open a chat that contains a message with multiple
videos. Each video should show a `m:ss` duration chip and, for paid messages, a
`$X.XX/min` chip next to the price.
