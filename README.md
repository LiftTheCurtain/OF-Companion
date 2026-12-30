# OnlyFans Companion

A browser extension for Chrome and Firefox that adds information onlyfans.com
does not show for chat messages and feed posts that contain videos, and lets you
download their attachments:

- the duration of **each** video when a message or post has **multiple** videos
- the **price per minute** across all videos, for **any** paid message or post
  (including ones with a single video)
- a **Download all** button that saves every viewable photo and video
- a **download icon** on each tile of a creator's **media library**
  (`onlyfans.com/<username>/media`), saving that post's attachments
- a **download icon** on each **story highlight** in a creator's profile header,
  saving every story in that highlight
- a **download icon** on each **story** in the home-feed stories strip, saving
  that creator's current stories
- a **Reddit** chip in a creator's profile header social-links row that opens a
  Reddit search for that creator's handle (`reddit.com/search/?q=<username>`) in
  a new tab
- an explicit **DRM protected** note on any attachment that cannot be downloaded
  because it is delivered as a DRM-protected stream

The added information is embedded into the page so it looks like it was
rendered by onlyfans.com itself.

## License

[MIT](./LICENSE) © 2026 LiftTheCurtain

## How it works

The extension never issues its own API requests. Instead:

1. A tiny page-world script (`interceptor.js`) wraps `fetch` and
   `XMLHttpRequest` and broadcasts responses from the chat messages endpoint
   (`/api2/v2/chats/{id}/messages`), the posts endpoint
   (`/api2/v2/posts`, `/api2/v2/users/{id}/posts`), the media-library
   endpoint (`/api2/v2/users/{id}/posts/medias`) and the story-highlight detail
   endpoint (`/api2/v2/stories/highlights/{id}`) via a `CustomEvent`. It also
   reads the per-video durations straight from the page's own component data, so
   even fully locked media and posts rendered from the initial page payload are
   covered. The same pass counts any viewable media that is DRM-protected and
   has no plain URL (see [DRM-protected media](#drm-protected-media)).
2. The content script (`content.js`) caches the durations, prices and
   downloadable media URLs from those responses and injects the duration chips,
   the price-per-minute chip, the **Download all** button, the media-library and
   story download icons, the profile **Reddit** chip and the DRM note into the
   matching chat message, post, library tile, story tile or profile header,
   re-applying them as the SPA re-renders.
   Story tiles carry no media of their own, so when one is clicked and its
   stories are not cached yet, the page-world script drives the app's own Vuex
   action (`stories/fetchHighlightsById` for a saved highlight,
   `stories/fetchUserStories` for live/feed stories) to make the signed request
   and then downloads the resolved stories.
3. Downloads are carried out in the page world: the CDN serves its signed media
   URLs with CORS that trusts the onlyfans.com origin, so the page-world script
   fetches each attachment into a blob and triggers a synthetic download. No
   extra browser permission is needed, and the CDN request is made without
   cookies (the URL signature alone authorizes it).

Because the extension observes the site's own requests, it stays in sync with
what is displayed and does not need to compute any signed request headers.

Only media the account can actually view is offered for download; locked
attachments are skipped, since the CDN returns no URL for them.

## DRM-protected media

Some viewable attachments - even purchased ones - are delivered only as
adaptive streams (HLS `/…m3u8` or DASH `/…mpd`) protected by **Widevine**,
**PlayReady** or **FairPlay** DRM. For these, every plain file URL in the API
response is `null`; the only manifest points at CENC / SAMPLE-AES encrypted
segments whose decryption key is handed out through a license exchange.

Such attachments **cannot be downloaded directly**, because there is no URL to
fetch and the key is not available to a plain download. When the extension
detects this it does not silently do nothing - it shows a
`DRM protected · cannot be downloaded` note where the download button would be.
If a message or post also holds downloadable media, the note states how many
items are excluded (for example, `2 items are DRM-protected`), so the
**Download all** button and the note always agree.

Bypassing this protection (for example, by extracting the DRM keys through a
license exchange) is deliberately **not** implemented: it is circumvention of an
effective technical protection measure, illegal in many jurisdictions even for
content you have paid for, and against OnlyFans' terms of service.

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
should show a `$X.XX/min` chip next to the video count. Any message or post with
viewable attachments gets a **Download all** button, placed directly above the
native unlock button (or after the media grid when there is no unlock button).
Attachments that are DRM-protected instead show a **DRM protected** note (see
above) rather than a button.

On a creator's media library (`onlyfans.com/<username>/media`) every tile whose
post has viewable attachments shows a download icon in its top-right corner;
hovering a tile reveals it (it is always visible on touch devices). Clicking it
saves that post's attachments and does not open the post. Tiles whose media is
DRM-only show a small **DRM** badge instead.

On a creator's profile, each **story highlight** in the header shows the same
download icon in its top-right corner; hovering the highlight reveals it.
Clicking it downloads every story in that highlight (the stories are fetched
on demand, since the tiles only carry a cover and a count) and does not open the
story viewer.

The same icon appears on each story in the **home feed's** stories strip (the
row of avatars at the top of `onlyfans.com/`), downloading that creator's
current stories. The first tile of a profile's story strip — the creator's live
stories, rather than a saved highlight — is covered too.

A creator's **profile header** gains one extra **Reddit** chip. It is added to
the creator's row of social links (Twitch / X / Tiktok / Instagram) when they
have one, and otherwise to a replica of that row we insert between the bio and
the stories - so the chip appears in the same place on every profile. It looks
like the native chips and opens a Reddit search for that creator's handle
(`https://www.reddit.com/search/?q=<username>`) in a new tab. The handle is read
from the profile URL. The media-library filter bar, which shares the same
`b-tabs__nav__list` markup, is left alone.