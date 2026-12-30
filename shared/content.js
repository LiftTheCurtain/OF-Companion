/**
 * OnlyFans Companion - content script (ISOLATED world).
 *
 * Responsibilities:
 *  1. Inject the page-world interceptor (interceptor.js) so we can observe
 *     chat-messages and posts API responses without issuing our own signed
 *     requests.
 *  2. Cache per-item media metadata (video durations, price).
 *  3. Scan the DOM and inject, for every chat message *or* feed post containing
 *     videos:
 *       - a row of per-video duration chips when there are 2+ videos
 *       - a price-per-minute chip next to the video count for any paid content
 *     and, for any card with viewable attachments, a "Download all" button
 *     styled like the site's own primary button.
 *     styled to look native to onlyfans.com.
 *
 * Chat messages and feed posts share the same data shape and the same
 * `.content-icons` markup, so the same processing path handles both. Two
 * container elements are scanned:
 *   chat message  .b-chat__message
 *   feed post     .b-post
 *
 * Selectors verified against the live site (2026-12):
 *   message      .b-chat__message            [at-attr="chat_message"]
 *   post         .b-post                     (Vue component `UsersPost`)
 *   caption      .m-editor-fs__default       (message) / .b-post__text (post)
 *   media grid   .b-chat__message__media-wrapper / .b-post-media-holder
 *   purchase     .content-icons > .b-purchase__list
 *
 * The isolated world cannot read the app's Vue component instances, so the
 * page-world script annotates each card element with its authoritative data
 * (id, video durations, price). Items are matched to that annotation first, then
 * fall back to the cached API payloads by, in order of reliability:
 *   1. media fingerprints (the 32-hex hash embedded in CDN file URLs)
 *   2. normalized caption text
 *   3. media count + price
 */
(function () {
  'use strict';

  var browserApi =
    typeof browser !== 'undefined' && browser.runtime ? browser : chrome;

  // ---------------------------------------------------------------------------
  // 1. Inject the interceptor into the page world.
  // ---------------------------------------------------------------------------
  function injectInterceptor() {
    // On MV3/Chrome the interceptor is declared as a MAIN-world content script
    // at document_start, so it is already installed. On MV2/Firefox we fall
    // back to injecting a <script> tag pointing at the web-accessible resource.
    try {
      if (window.__ofcInterceptorInstalled) return;
      if (document.querySelector('script[data-ofc-interceptor]')) return;
      var s = document.createElement('script');
      s.setAttribute('data-ofc-interceptor', '1');
      s.src = browserApi.runtime.getURL('interceptor.js');
      (document.head || document.documentElement).appendChild(s);
      s.onload = function () {
        s.remove();
      };
    } catch (e) {
      /* ignore */
    }
  }

  injectInterceptor();

  // ---------------------------------------------------------------------------
  // 2. Message cache (fed by the interceptor).
  // ---------------------------------------------------------------------------

  /**
   * Normalized entry stored per API message id:
   *   { price, isFree, mediaCount, videos: [{id, duration}], hashes: [], text }
   */
  var entries = [];

  /** Map<messageId, entry> for explicit-id lookups. */
  var byId = new Map();
  /** Map<normalizedCaption, entry> */
  var byText = new Map();
  /** Map<mediaHash, entry> */
  var byHash = new Map();

  function normalizeText(text) {
    return String(text || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  /** Extracts the 32-hex CDN fingerprint from a media URL. */
  function mediaHashFromUrl(url) {
    if (typeof url !== 'string') return null;
    var m = /_([0-9a-f]{32})\.(?:jpg|jpeg|png|webp|gif)/i.exec(url);
    return m ? m[1].toLowerCase() : null;
  }

  function hashesFromMessage(message) {
    var set = new Set();
    var media = Array.isArray(message.media) ? message.media : [];
    media.forEach(function (m) {
      var files = m && m.files;
      if (!files) return;
      ['full', 'preview', 'thumb', 'squarePreview'].forEach(function (key) {
        var f = files[key];
        if (!f || !f.url) return;
        var h = mediaHashFromUrl(f.url);
        if (h) set.add(h);
      });
    });
    return set;
  }

  /**
   * Extracts, for every viewable attachment, a directly downloadable URL and a
   * file extension. Mirrors the page-world extractor in interceptor.js (the two
   * worlds cannot share code, so the logic is kept in sync by hand).
   * Locked media (canView false, null url) is skipped.
   */
  function downloadsFromMedia(media) {
    var list = Array.isArray(media) ? media : [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (!m || typeof m !== 'object') continue;
      if (m.canView === false) continue;

      var files = m.files || {};
      var url = null;
      var ext = null;

      if (m.type === 'video') {
        var sources = m.videoSources || {};
        url =
          sources['720'] || sources['240'] || (files.full && files.full.url) || null;
        ext = 'mp4';
      } else {
        var full = files.full || {};
        var preview = files.preview || {};
        url = full.url || preview.url || null;
        if (typeof url === 'string') {
          var match = /\.([a-z0-9]+)(?:\?|$)/i.exec(url);
          ext = match ? match[1].toLowerCase() : 'jpg';
        }
      }

      if (typeof url !== 'string' || !url) continue;
      out.push({
        id: m.id != null ? m.id : null,
        type: m.type || 'file',
        url: url,
        ext: ext || 'bin',
      });
    }
    return out;
  }

  function indexMessage(message) {
    if (!message || typeof message !== 'object') return;
    var media = Array.isArray(message.media) ? message.media : [];
    var videos = media
      .filter(function (m) {
        return m && m.type === 'video' && Number(m.duration) > 0;
      })
      .map(function (m) {
        return { id: m.id, duration: Number(m.duration) };
      });

    var downloads = downloadsFromMedia(media);
    if (videos.length === 0 && downloads.length === 0) return;

    var entry = {
      id: message.id != null ? message.id : null,
      price: Number(message.price) || 0,
      isFree: !!message.isFree,
      mediaCount: Number(message.mediaCount) || media.length,
      videos: videos,
      downloads: downloads,
      hashes: hashesFromMessage(message),
      text: normalizeText(message.text),
    };

    entries.push(entry);
    if (entry.id != null) byId.set(entry.id, entry);
    if (entry.text) byText.set(entry.text, entry);
    entry.hashes.forEach(function (h) {
      if (!byHash.has(h)) byHash.set(h, entry);
    });
  }

  function handlePayload(payload) {
    if (!payload) return;
    var list = Array.isArray(payload.list)
      ? payload.list
      : Array.isArray(payload)
      ? payload
      : [];
    if (list.length === 0) return;
    list.forEach(indexMessage);
    scheduleScan();
  }

  /**
   * Cross-world events arrive as JSON strings, because Firefox denies page
   * scripts access to object-valued `CustomEvent.detail` coming from a content
   * script (and vice versa). Accept a live object too, for safety.
   */
  function parseDetail(detail) {
    if (typeof detail === 'string') {
      try {
        return JSON.parse(detail);
      } catch (e) {
        return null;
      }
    }
    return detail || null;
  }

  document.addEventListener('ofc:messages', function (event) {
    try {
      var detail = parseDetail(event.detail);
      handlePayload(detail && detail.payload);
    } catch (e) {
      /* ignore */
    }
  });

  // Feed posts (timeline and profile feeds) use the same envelope and the same
  // per-item shape as chat messages, so they feed the same cache.
  document.addEventListener('ofc:posts', function (event) {
    try {
      var detail = parseDetail(event.detail);
      handlePayload(detail && detail.payload);
    } catch (e) {
      /* ignore */
    }
  });

  // The page-world script tags card elements with authoritative data as it
  // discovers them (async, after Vue renders). Rescan when that happens so
  // previously unmatched cards get their chips.
  document.addEventListener('ofc:dom', function () {
    scheduleScan();
  });

  // ---------------------------------------------------------------------------
  // 2b. Download batches.
  //
  // The actual fetching happens in the page world (see interceptor.js); here we
  // only track in-flight batches so each button can show progress and then
  // report the outcome. Keyed by the batch id we generated on click.
  // ---------------------------------------------------------------------------
  var activeBatches = Object.create(null);

  /** Enables/disables a button (works for both <button> and the tile <span>). */
  function setButtonDisabled(button, disabled) {
    if ('disabled' in button) button.disabled = disabled;
    if (button.__ofcTileIcon) {
      button.setAttribute('aria-disabled', disabled ? 'true' : 'false');
      button.classList.toggle('ofc-tile-btn--busy', !!disabled);
    }
  }

  /**
   * Writes a transient status label onto a button.
   *
   * A media-library tile button normally shows an icon; a text status would
   * overwrite it, so the icon is kept aside and restored afterwards by
   * `restoreButtonLabel`.
   */
  function setButtonLabel(button, text) {
    if (button.__ofcTileIcon) {
      while (button.firstChild) button.removeChild(button.firstChild);
      button.textContent = text;
    } else {
      button.textContent = text;
    }
  }

  /** Restores a button to its resting label (or icon) once a batch is done. */
  function restoreButtonLabel(button, total) {
    if (button.__ofcTileIcon) {
      while (button.firstChild) button.removeChild(button.firstChild);
      button.appendChild(button.__ofcTileIcon);
      var label = button.__ofcRestLabel || downloadLabel(total);
      button.title = label;
      button.setAttribute('aria-label', label);
    } else {
      button.textContent = downloadLabel(total);
    }
  }

  /** Restores a button to its resting label once a batch is finished. */
  function finishButton(button, batch) {
    setButtonDisabled(button, false);
    var total = batch && batch.total ? batch.total : 1;
    setTimeout(function () {
      if (button.isConnected) restoreButtonLabel(button, total);
    }, 4000);
  }

  /** Drops a batch, clears its timers and restores its button. */
  function releaseButton(batchId, batch) {
    if (!batch) return;
    if (batch.ackTimer) clearTimeout(batch.ackTimer);
    if (batch.watchdog) clearTimeout(batch.watchdog);
    delete activeBatches[batchId];
    finishButton(batch.button, batch);
  }

  document.addEventListener('ofc:download-progress', function (event) {
    var detail = parseDetail(event && event.detail);
    if (!detail || !detail.batchId) return;
    var batch = activeBatches[detail.batchId];
    if (!batch || !batch.button) return;

    // The page world answered, so the bridge is alive: cancel the ack watchdog.
    batch.acked = true;
    if (batch.ackTimer) {
      clearTimeout(batch.ackTimer);
      batch.ackTimer = null;
    }

    var button = batch.button;
    if (detail.phase === 'done') {
      delete activeBatches[detail.batchId];
      if (batch.watchdog) clearTimeout(batch.watchdog);
      setButtonDisabled(button, false);
      if (detail.failed > 0) {
        setButtonLabel(
          button,
          'Downloaded ' + detail.saved + ', failed ' + detail.failed
        );
      } else if (detail.saved === 0) {
        // A highlight can resolve to nothing downloadable (all media locked or
        // DRM-protected); say so instead of claiming a download happened.
        setButtonLabel(button, detail.message || 'Nothing to download');
      } else {
        setButtonLabel(button, detail.saved > 1 ? 'Downloaded all' : 'Downloaded');
      }
      // Restore the normal label shortly after, so the button stays usable.
      setTimeout(function () {
        if (button.isConnected && !activeBatches[detail.batchId]) {
          restoreButtonLabel(button, batch.total);
        }
      }, 4000);
      return;
    }

    // Byte progress for the file currently downloading (large videos).
    if (detail.phase === 'item-progress') {
      var done = (detail.saved || 0) + (detail.failed || 0);
      var label = 'Downloading ' + (done + 1) + '/' + detail.total;
      if (detail.size > 0) {
        var pct = Math.min(99, Math.round((detail.received / detail.size) * 100));
        label += ' (' + pct + '%)';
      } else if (detail.received > 0) {
        label += ' (' + formatBytes(detail.received) + ')';
      }
      setButtonLabel(button, label + '…');
      return;
    }

    if (detail.phase === 'item-done' || detail.phase === 'item-error') {
      var processed = (detail.saved || 0) + (detail.failed || 0);
      setButtonLabel(button, 'Downloading ' + processed + '/' + detail.total + '…');
      return;
    }

    if (detail.phase === 'start') {
      setButtonLabel(button, 'Downloading ' + detail.index + '/' + detail.total + '…');
    }
  });

  /**
   * Human-readable byte size, so a large download that reports no
   * Content-Length still shows forward motion.
   */
  function formatBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  // ---------------------------------------------------------------------------
  // 3. Formatting helpers.
  // ---------------------------------------------------------------------------
  function formatDuration(seconds) {
    var s = Math.max(0, Math.round(seconds));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    if (h > 0) {
      return (
        h + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0')
      );
    }
    return m + ':' + String(sec).padStart(2, '0');
  }

  function formatPricePerMinute(price, totalSeconds) {
    if (!totalSeconds || totalSeconds <= 0) return null;
    var perMinute = price / (totalSeconds / 60);
    return '$' + perMinute.toFixed(2) + '/min';
  }

  // ---------------------------------------------------------------------------
  // 4. DOM scanning + matching.
  // ---------------------------------------------------------------------------

  // Cards we process. Chat messages and feed posts share the same shape and the
  // same `.content-icons` markup, so both are handled by one code path.
  var CHAT_MESSAGE_SELECTOR = '.b-chat__message';
  var POST_SELECTOR = '.b-post';
  var CARD_SELECTOR = CHAT_MESSAGE_SELECTOR + ', ' + POST_SELECTOR;
  // Media-library grid tiles (`/username/media`). Each tile is one post rendered
  // as a square thumbnail; it carries the same annotated data as a post but has
  // no room for a full button, so it gets a compact download icon instead.
  var TILE_SELECTOR = '.b-photos__item';
  // Story-highlight tiles in a profile header (`HighlightWidget`). A tile is a
  // cover thumbnail with a story count; the stories behind it are fetched on
  // demand, so it gets a compact download icon like a media-library tile.
  var STORY_SELECTOR = '.b-story-item';
  // A Reddit search shortcut is added to the profile header's social-links row
  // (the strip of Twitch / X / Tiktok / Instagram chips), which is a
  // `.b-tabs__nav__list` whose links carry `m-tab-social`. When a creator has
  // no social links, that row does not exist, so we build a replica of it
  // (same wrapper and classes) holding just the Reddit chip - keeping the
  // shortcut in the same place and with the same look on every profile.
  var PROFILE_TABS_SELECTOR = '.b-tabs__nav__list';
  var SOCIAL_LINK_SELECTOR = 'a.m-tab-social';
  var PROFILE_HEADER_SELECTOR = '.b-profile__header__user';
  var PROFILE_CONTENT_SELECTOR = '.b-profile__content';
  // Marks the social row we built ourselves, so it is never mistaken for the
  // creator's real one.
  var REPLICA_LIST_CLASS = 'ofc-reddit-list';
  var CAPTION_SELECTORS = ['.m-editor-fs__default', '.b-post__text'];
  var CONTENT_ICONS_SELECTOR = '.content-icons';

  function findCardNodes() {
    var nodes = document.querySelectorAll(CARD_SELECTOR);
    if (nodes.length) return nodes;
    return document.querySelectorAll('[at-attr="chat_message"]');
  }

  function findTileNodes() {
    return document.querySelectorAll(TILE_SELECTOR);
  }

  function findStoryNodes() {
    return document.querySelectorAll(STORY_SELECTOR);
  }

  function domHashes(node) {
    var set = new Set();
    var imgs = node.querySelectorAll('img');
    for (var i = 0; i < imgs.length; i++) {
      var h = mediaHashFromUrl(imgs[i].getAttribute('src'));
      if (h) set.add(h);
    }
    return set;
  }

  function domCaption(node) {
    for (var i = 0; i < CAPTION_SELECTORS.length; i++) {
      var el = node.querySelector(CAPTION_SELECTORS[i]);
      if (el) {
        var text = normalizeText(el.textContent);
        if (text) return text;
      }
    }
    return '';
  }

  function domMediaCount(node) {
    // The first count in a purchase list is usually the media count.
    var counts = node.querySelectorAll('.b-purchase__list-item__count');
    if (counts.length) {
      var n = parseInt(String(counts[0].textContent).replace(/[^0-9]/g, ''), 10);
      if (!isNaN(n)) return n;
    }
    return null;
  }

  function domPrice(node) {
    var m = /\$(\d+(?:\.\d+)?)/.exec(node.innerText || '');
    return m ? parseFloat(m[1]) : null;
  }

  /**
   * Fallback creator handle read from the profile links a card renders. Used
   * when the page-world script could not resolve one from the component data
   * (e.g. a cached API entry whose `fromUser` only carries an id).
   *
   * Captions often contain `@mention` links to other users, so links inside the
   * caption text are skipped; author/avatar links are preferred.
   */
  var RESERVED_ROUTES =
    /^(my|settings|help|discover|notifications|messages|explore|search|login|signup|auth|posts|users|api2|terms|privacy|about|faq|support)$/i;
  var AUTHOR_LINK_SELECTOR =
    'a.b-username, a.g-user-realname__wrapper, .b-post__user a[href], ' +
    '.g-avatar a[href], a[at-attr="user_name"]';
  var TEXT_CONTAINER_SELECTOR =
    '.m-editor-fs__default, .b-post__text, .b-chat__message__text';

  function handleFromHref(href) {
    var m = /^\/([a-z0-9_.-]{2,40})\/?(?:[?#]|$)/i.exec(href || '');
    if (!m) return '';
    return RESERVED_ROUTES.test(m[1]) ? '' : m[1];
  }

  function domUsername(node) {
    var preferred = node.querySelectorAll(AUTHOR_LINK_SELECTOR);
    for (var p = 0; p < preferred.length; p++) {
      var preferredName = handleFromHref(preferred[p].getAttribute('href'));
      if (preferredName) return preferredName;
    }
    var anchors = node.querySelectorAll('a[href]');
    for (var i = 0; i < anchors.length; i++) {
      var anchor = anchors[i];
      if (
        typeof anchor.closest === 'function' &&
        anchor.closest(TEXT_CONTAINER_SELECTOR)
      ) {
        continue;
      }
      var handle = handleFromHref(anchor.getAttribute('href'));
      if (handle) return handle;
    }
    return '';
  }

  /**
   * Builds an entry directly from the data the page-world script annotated onto
   * the element (see interceptor.js). This is the authoritative source: it is
   * read straight from the app's own component props, so it works even for
   * fully locked media and for posts rendered from the initial page payload with
   * no matching API response.
   */
  function entryFromAnnotation(node) {
    var raw = node.getAttribute('data-ofc-videos');
    var rawDownloads = node.getAttribute('data-ofc-downloads');
    var drmOnly = Number(node.getAttribute('data-ofc-drm')) || 0;
    if (!raw && !rawDownloads && !drmOnly) return null;

    var durations = [];
    if (raw) {
      try {
        var parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) durations = parsed;
      } catch (e) {
        durations = [];
      }
    }

    var downloads = [];
    if (rawDownloads) {
      try {
        var parsedDownloads = JSON.parse(rawDownloads);
        if (Array.isArray(parsedDownloads)) downloads = parsedDownloads;
      } catch (e) {
        downloads = [];
      }
    }

    if (!durations.length && !downloads.length && !drmOnly) return null;

    var idAttr = node.getAttribute('data-ofc-id');
    var priceRaw = node.getAttribute('data-ofc-price');
    var price = priceRaw != null ? Number(priceRaw) : 0;
    if (!(price > 0)) price = 0;

    return {
      id: idAttr != null && idAttr !== '' ? idAttr : null,
      username: node.getAttribute('data-ofc-username') || '',
      price: price,
      isFree: node.getAttribute('data-ofc-free') === '1' || price <= 0,
      mediaCount: durations.length,
      videos: durations.map(function (d) {
        return { id: null, duration: Number(d) };
      }),
      downloads: downloads,
      drmOnly: drmOnly,
      hashes: new Set(),
      text: '',
    };
  }

  function resolveEntry(node) {
    // 0. Authoritative data annotated by the page-world script from the app's
    //    own component data (see interceptor.js). This is the most reliable
    //    source and is the only one that works for fully locked media, where the
    //    DOM offers no hash, no caption and a misleading visible media count.
    var annotated = entryFromAnnotation(node);
    if (annotated) return annotated;

    // 1. cached id (from an API payload) - covers the same id space.
    var idAttr =
      node.getAttribute('data-message-id') ||
      node.getAttribute('data-id') ||
      node.getAttribute('data-messageid');
    if (idAttr != null) {
      var numericId = Number(idAttr);
      if (!isNaN(numericId) && byId.has(numericId)) return byId.get(numericId);
      if (byId.has(idAttr)) return byId.get(idAttr);
    }

    // 2. media-hash overlap
    var hashes = domHashes(node);
    if (hashes.size) {
      var hit = null;
      hashes.forEach(function (h) {
        if (!hit && byHash.has(h)) hit = byHash.get(h);
      });
      if (hit) return hit;
    }

    // 3. caption text
    var text = domCaption(node);
    if (text && byText.has(text)) return byText.get(text);

    // 4. media count + price
    var count = domMediaCount(node);
    var price = domPrice(node);
    if (count != null) {
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        if (e.mediaCount === count && (price == null || e.price === price)) {
          return e;
        }
      }
    }
    return null;
  }

  /**
   * Builds a native-style `<li class="b-purchase__list-item">` reusing the
   * site's own icon sprite so the injected info is indistinguishable from the
   * items onlyfans.com renders itself.
   */
  function buildIconItem(iconName, label, title) {
    var li = document.createElement('li');
    li.className = 'b-purchase__list-item ofc-item';
    if (title) li.title = title;

    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'm-icon-extra-sm m-aligned-top g-icon');
    svg.setAttribute('data-icon-name', iconName);
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#' + iconName);
    use.setAttributeNS(
      'http://www.w3.org/1999/xlink',
      'xlink:href',
      '#' + iconName
    );
    svg.appendChild(use);

    var span = document.createElement('span');
    span.className = 'b-purchase__list-item__count ofc-count';
    span.textContent = ' ' + label + ' ';

    li.appendChild(svg);
    li.appendChild(span);
    return li;
  }

  function buildDurationItems(videos) {
    return videos.map(function (v, idx) {
      return buildIconItem(
        'icon-video',
        formatDuration(v.duration),
        'Video ' + (idx + 1) + ' of ' + videos.length
      );
    });
  }

  function buildPriceItem(price, totalSeconds, videoCount) {
    var label = formatPricePerMinute(price, totalSeconds);
    if (!label) return null;
    var li = buildIconItem(
      'icon-locked',
      label,
      videoCount +
        (videoCount === 1 ? ' video, ' : ' videos, ') +
        formatDuration(totalSeconds) +
        ' total for $' +
        price
    );
    // Mirror the native price block's classes so it sits in the row the same way.
    if (li) li.classList.add('g-semibold', 'g-sm-text', 'g-nowrap');
    return li;
  }

  /**
   * Finds the native list item that shows the number of videos (the `li`
   * holding the `#icon-video` sprite) inside a message's purchase list.
   * The price-per-minute chip is inserted right after it so it always renders
   * directly next to the video count, on the same row.
   */
  function findVideoCountItem(contentIcons) {
    if (!contentIcons) return null;
    var items = contentIcons.querySelectorAll('.b-purchase__list > li');
    for (var i = 0; i < items.length; i++) {
      var icon = items[i].querySelector('svg[data-icon-name="icon-video"]');
      if (icon) return items[i];
    }
    return null;
  }

  /**
   * Returns the element the injected chips should be appended to.
   *
   * Native chat messages and *paid* posts already render a `.content-icons`
   * block holding the site's own media and price counters; we reuse it so the
   * injected info lands exactly where onlyfans.com puts its own. *Free* posts
   * render no such block, so we create one and insert it straight after the
   * media grid, mirroring where the native block sits in paid posts.
   */
  /**
   * Picks the element the injected content should be placed after.
   *
   * Chat messages nest `.b-post-media-holder` inside `.b-chat__message__media`,
   * a fixed-aspect box with `overflow: hidden`; anything injected inside it is
   * clipped and never paints (no "Download all" button, no chips). The media
   * *wrapper* is its unclipped, body-level sibling, so it is preferred. Feed
   * posts have no such wrapper, and their `.b-post-media-holder` sits in a
   * plain, visible container.
   */
  function mediaAnchor(node) {
    return (
      node.querySelector('.b-chat__message__media-wrapper') ||
      node.querySelector('.b-post-media-holder') ||
      node.querySelector('.post_media')
    );
  }

  function ensureChipContainer(node) {
    var native = node.querySelector(CONTENT_ICONS_SELECTOR);
    if (native) return native;

    // Reuse the container we created on an earlier pass, if still attached.
    var existing = node.querySelector('.ofc-chips');
    if (existing && existing.parentNode) return existing;

    var media = mediaAnchor(node);
    if (!media || !media.parentNode) return null;

    var container = document.createElement('div');
    container.className = 'ofc-chips';
    media.parentNode.insertBefore(container, media.nextSibling);
    return container;
  }

  /** Removes any chips or buttons we injected into a card (before a rebuild). */
  function clearInjected(node) {
    var injected = node.querySelectorAll(
      '.ofc-item, .ofc-group, .ofc-chips, .ofc-download-btn, .ofc-download-row, .ofc-drm-note'
    );
    for (var i = 0; i < injected.length; i++) {
      if (injected[i].parentNode) injected[i].parentNode.removeChild(injected[i]);
    }
    var marked = node.querySelectorAll('.ofc-content-icons');
    for (var j = 0; j < marked.length; j++) {
      marked[j].classList.remove('ofc-content-icons');
    }
  }

  /**
   * Processes a single media-library tile (`/username/media`).
   *
   * A tile is one post shown as a square thumbnail. It has no room for the
   * full-width button, so a compact icon button is placed in the tile's corner
   * instead. Tiles are recycled by the virtual scroller exactly like cards, so
   * the same signature/rebuild discipline applies.
   */
  function processTile(node) {
    var entry = resolveEntry(node);
    var downloads = entry && Array.isArray(entry.downloads) ? entry.downloads : [];
    var canDownload = downloads.length > 0;
    var drmOnly = entry && entry.drmOnly ? entry.drmOnly : 0;

    var username = entry ? entry.username || '' : '';
    var signature =
      canDownload || drmOnly
        ? String(entry.id) +
          '|' +
          downloads.length +
          '|drm:' +
          drmOnly +
          '|' +
          username +
          ':' +
          entry.id
        : '';

    if (node.getAttribute('data-ofc-tile') === signature) return;

    clearTileInjected(node);

    if (!canDownload && !drmOnly) {
      node.setAttribute('data-ofc-tile', signature);
      return;
    }

    if (canDownload) renderTileButton(node, entry);
    else renderTileDrmBadge(node, entry);

    node.setAttribute('data-ofc-tile', signature);
  }

  /** Removes any icon button or badge we injected into a tile. */
  function clearTileInjected(node) {
    var injected = node.querySelectorAll('.ofc-tile-btn, .ofc-tile-drm');
    for (var i = 0; i < injected.length; i++) {
      if (injected[i].parentNode) injected[i].parentNode.removeChild(injected[i]);
    }
  }

  /**
   * Builds a download icon for a media-library tile, styled to match the site's
   * own over-thumbnail controls (`.b-photos__item__play-btn`: 36px circle, 40%
   * black, centered glyph). It sits in the tile's top-right corner, opposite the
   * play button, so the two never overlap.
   *
   * The tile itself is an `<a>`, and interactive content (a `<button>`) must not
   * be nested inside an anchor. The site solves this the same way for its play
   * control: a `<span role="button">` with its own click/keyboard handling, and
   * navigation is suppressed on activation.
   */
  function renderTileButton(node, entry) {
    var label = downloadLabel(entry.downloads.length);
    var button = document.createElement('span');
    button.className = 'ofc-tile-btn';
    button.setAttribute('role', 'button');
    button.setAttribute('tabindex', '0');
    button.title = label;
    button.setAttribute('aria-label', label);
    button.__ofcRestLabel = label;

    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'g-icon');
    svg.setAttribute('data-icon-name', 'icon-download');
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#icon-download');
    use.setAttributeNS(
      'http://www.w3.org/1999/xlink',
      'xlink:href',
      '#icon-download'
    );
    svg.appendChild(use);
    button.appendChild(svg);
    // Keep the icon aside so a progress label can be shown and then replaced by
    // the icon again (see setButtonLabel / restoreButtonLabel).
    button.__ofcTileIcon = svg;

    function activate(event) {
      // The tile itself is an <a> to the post: never let the click navigate.
      event.preventDefault();
      event.stopPropagation();
      if (button.getAttribute('aria-disabled') === 'true') return;
      startDownload(node, button, entry);
    }

    button.addEventListener('click', activate);
    button.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
        activate(event);
      }
    });

    node.appendChild(button);
  }

  /** Marks a tile whose media is DRM-only, so the missing icon is explained. */
  function renderTileDrmBadge(node, entry) {
    var badge = document.createElement('span');
    badge.className = 'ofc-tile-drm';
    badge.title =
      entry.drmOnly +
      (entry.drmOnly === 1 ? ' attachment is' : ' attachments are') +
      ' DRM-protected and cannot be downloaded';
    badge.setAttribute('aria-label', 'DRM protected');
    badge.textContent = 'DRM';
    node.appendChild(badge);
  }

  /**
   * Processes a single story-highlight tile in a profile header.
   *
   * Unlike a media-library tile, a highlight tile carries no media of its own -
   * only a cover and a story count (annotated by the page-world script as
   * `data-ofc-highlight` / `data-ofc-highlight-count`). The stories are fetched
   * on demand when the icon is clicked, so there is nothing to test for here
   * beyond the presence of a highlight id. Tiles are recycled like everything
   * else, hence the same signature/rebuild discipline.
   */
  function processStoryTile(node) {
    var highlightId = node.getAttribute('data-ofc-highlight');
    var userId = node.getAttribute('data-ofc-story-user');
    // A tile is either a saved highlight (highlight id) or the creator's live
    // stories (user id); either one is enough to offer a download.
    if (!highlightId && !userId) {
      // Not (yet) annotated; clear anything we may have injected earlier.
      if (node.getAttribute('data-ofc-story')) {
        clearStoryInjected(node);
        node.removeAttribute('data-ofc-story');
      }
      return;
    }

    var username = node.getAttribute('data-ofc-username') || '';
    var count = Number(node.getAttribute('data-ofc-highlight-count')) || 0;
    var signature =
      (highlightId || '') + '|' + (userId || '') + '|' + count + '|' + username;

    if (node.getAttribute('data-ofc-story') === signature) return;

    clearStoryInjected(node);
    renderStoryButton(node, {
      highlightId: highlightId || null,
      userId: userId || null,
      username: username,
      count: count,
    });
    node.setAttribute('data-ofc-story', signature);
  }

  /** Removes any icon button we injected into a story tile. */
  function clearStoryInjected(node) {
    var injected = node.querySelectorAll('.ofc-story-btn');
    for (var i = 0; i < injected.length; i++) {
      if (injected[i].parentNode) injected[i].parentNode.removeChild(injected[i]);
    }
    node.classList.remove('ofc-story-host');
  }

  /**
   * Builds the download icon for a story-highlight tile.
   *
   * The tile is a `<button>` that opens the story viewer, so the icon is a
   * nested `<span role="button">` (a `<button>` cannot contain another button)
   * whose activation suppresses the viewer. It mirrors the media-library icon:
   * a 36px circle, 40% black, with the site's own download glyph.
   */
  function renderStoryButton(node, story) {
    var label = story.count > 1
      ? 'Download all ' + story.count + ' stories'
      : 'Download story';
    var button = document.createElement('span');
    button.className = 'ofc-story-btn';
    button.setAttribute('role', 'button');
    button.setAttribute('tabindex', '0');
    button.title = label;
    button.setAttribute('aria-label', label);
    // Kept so restoring the icon after progress reuses this button's own
    // wording ("Download all N stories") instead of the generic download label.
    button.__ofcRestLabel = label;

    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'g-icon');
    svg.setAttribute('data-icon-name', 'icon-download');
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#icon-download');
    use.setAttributeNS(
      'http://www.w3.org/1999/xlink',
      'xlink:href',
      '#icon-download'
    );
    svg.appendChild(use);
    button.appendChild(svg);
    // Reused by setButtonLabel / restoreButtonLabel to show progress and then
    // put the icon back.
    button.__ofcTileIcon = svg;

    function activate(event) {
      // Never let the click reach the tile: it would open the story viewer.
      event.preventDefault();
      event.stopPropagation();
      if (button.getAttribute('aria-disabled') === 'true') return;
      startStoryDownload(node, button, story);
    }

    button.addEventListener('click', activate);
    button.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
        activate(event);
      }
    });

    // The tile may be statically positioned; give it a positioning context so
    // the absolutely-placed icon anchors to it (scoped to tiles we touched).
    node.classList.add('ofc-story-host');
    node.appendChild(button);
  }

  /**
   * Kicks off a story-tile download. Unlike cards and tiles, there is no local
   * item list to send: the page world resolves the tile's stories first
   * (through the app's own signed request) and downloads them from there.
   */
  function startStoryDownload(node, button, story) {
    var batchId = 'ofc-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    var total = story.count || 1;

    activeBatches[batchId] = {
      button: button,
      total: total,
      acked: false,
      ackTimer: null,
      watchdog: null,
    };
    setButtonDisabled(button, true);
    setButtonLabel(button, 'Downloading 0/' + total + '…');

    // Same ack/watchdog safety net as the regular download path: a bridge that
    // never answers must not leave the icon stuck.
    activeBatches[batchId].ackTimer = setTimeout(function () {
      var batch = activeBatches[batchId];
      if (!batch || batch.acked) return;
      releaseButton(batchId, batch);
      setButtonLabel(button, 'Download failed');
      setTimeout(function () {
        if (button.isConnected) restoreButtonLabel(button, total);
      }, 4000);
    }, 20000);

    activeBatches[batchId].watchdog = setTimeout(function () {
      releaseButton(batchId, activeBatches[batchId]);
    }, 25 * 60 * 1000);

    document.dispatchEvent(
      new CustomEvent('ofc:download', {
        detail: JSON.stringify({
          batchId: batchId,
          highlightId: story.highlightId || null,
          userId: story.userId || null,
          username: story.username,
          count: story.count,
        }),
      })
    );
  }

  // ---------------------------------------------------------------------------
  // Reddit search shortcut on the profile tab strip.
  // ---------------------------------------------------------------------------
  // The site's SVG sprite ships no Reddit glyph, so the tab carries its own
  // inline logo (simple-icons' Reddit mark, viewBox 0 0 24 24).
  var REDDIT_ICON_PATH =
    'M12 0C5.373 0 0 5.373 0 12c0 3.314 1.343 6.314 3.515 8.485l-2.286 ' +
    '2.286C.775 23.225 1.097 24 1.738 24H12c6.627 0 12-5.373 12-12S18.627 0 ' +
    '12 0Zm4.388 3.199c1.104 0 1.999.895 1.999 1.999 0 1.105-.895 2-1.999 ' +
    '2-.946 0-1.739-.657-1.947-1.539v.002c-1.147.162-2.032 1.15-2.032 ' +
    '2.341v.007c1.776.067 3.4.567 4.686 1.363.473-.363 1.064-.58 ' +
    '1.707-.58 1.547 0 2.802 1.254 2.802 2.802 0 1.117-.655 2.081-1.601 ' +
    '2.531-.088 3.256-3.637 5.876-7.997 5.876-4.361 ' +
    '0-7.905-2.617-7.998-5.87-.954-.447-1.614-1.415-1.614-2.538 ' +
    '0-1.548 1.255-2.802 2.803-2.802.645 0 1.239.218 1.712.585 ' +
    '1.275-.79 2.881-1.291 4.64-1.365v-.01c0-1.663 1.263-3.034 ' +
    '2.88-3.207.188-.911.993-1.595 1.959-1.595Zm-8.085 8.376c-.784 ' +
    '0-1.459.78-1.506 1.797-.047 1.016.64 1.429 1.426 1.429.786 0 ' +
    '1.371-.369 1.418-1.385.047-1.017-.553-1.841-1.338-1.841Zm7.406 ' +
    '0c-.786 0-1.385.824-1.338 1.841.047 1.017.634 1.385 1.418 ' +
    '1.385.785 0 1.473-.413 1.426-1.429-.046-1.017-.721-1.797-1.506-1.797Zm' +
    '-3.703 4.013c-.974 0-1.907.048-2.77.135-.147.015-.241.168-.183.305.483 ' +
    '1.154 1.622 1.964 2.953 1.964 1.33 0 2.47-.81 ' +
    '2.953-1.964.057-.137-.037-.29-.184-.305-.863-.087-1.795-.135-2.769-.135Z';

  /**
   * The handle of the profile currently being viewed, taken from the URL
   * (profiles live at `/username`). Reserved app routes are rejected.
   */
  function profileUsername() {
    return handleFromHref(location.pathname);
  }

  /**
   * Builds the Reddit shortcut item (an `<li>` holding an `<a>`).
   *
   * It reuses the site's own social-chip classes (`m-tab-social`, with the icon
   * in a `.b-tabs__nav__icon` box), so it looks and behaves exactly like the
   * Twitch / X / Tiktok / Instagram chips. Only the logo needs an inline SVG,
   * because the site's static assets ship no Reddit logo (its `reddit.svg`
   * returns 403).
   */
  function buildRedditItem(username) {
    var href =
      'https://www.reddit.com/search/?q=' + encodeURIComponent(username);

    var item = document.createElement('li');
    item.className = 'b-tabs__nav__item ofc-reddit-tab';

    var link = document.createElement('a');
    link.className =
      'b-tabs__nav__link m-reset-wcag-link-focus m-tab-social ofc-reddit-link';
    link.setAttribute('href', href);
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'nofollow noopener noreferrer');
    link.setAttribute('tabindex', '0');
    link.title = 'Search @' + username + ' on Reddit';
    link.setAttribute('aria-label', link.title);

    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', REDDIT_ICON_PATH);
    svg.appendChild(path);

    // The social chips wrap their icon in `.b-tabs__nav__icon` (a 24px box with
    // `m-mr-6`, the same box the native `<img>` icons use).
    var icon = document.createElement('div');
    icon.className = 'b-tabs__nav__icon m-mr-6 m-round-svg ofc-reddit-icon';
    icon.appendChild(svg);

    var text = document.createElement('span');
    text.className = 'b-tabs__nav__text';
    text.textContent = 'Reddit';

    link.appendChild(icon);
    link.appendChild(text);
    item.appendChild(link);
    return { item: item, link: link, href: href };
  }

  /**
   * Builds a replica of the profile's social-links row when the creator has no
   * social links of their own.
   *
   * The native row is `.b-profile__content > .b-tabs__nav.m-nv > ul.b-tabs__nav__list`
   * and sits between the bio (`.b-user-info`) and the stories (`.stories-list`).
   * Recreating that wrapper - with the site's own classes - makes the Reddit
   * chip appear in the same place, with the same pill shape, as it does for a
   * creator who does have social links. The chip itself is added by the caller,
   * so both paths share one insertion point.
   */
  function buildSocialRowReplica() {
    var nav = document.createElement('div');
    nav.className =
      'b-tabs__nav m-nv m-tab-rounded m-multiple-current m-mb-9 ofc-reddit-nav';

    var list = document.createElement('ul');
    list.className =
      'b-dragscroll m-native-custom-scrollbar m-scrollbar-x ' +
      'm-invisible-scrollbar b-tabs__nav__list m-scroll-behavior ' +
      'm-reset-overscroll m-gaps-inside m-gaps-outside ' + REPLICA_LIST_CLASS;

    nav.appendChild(list);
    return nav;
  }

  /**
   * Adds (or refreshes) the Reddit shortcut on a profile.
   *
   * When the creator has a social-links row, the chip is appended to it. When
   * they have none, a replica of that row is inserted between the bio and the
   * stories so the chip still shows up in the same place. Runs against the
   * profile header only, and is idempotent: re-running just refreshes the link.
   */
  function processProfileReddit() {
    var username = profileUsername();
    var header = document.querySelector(PROFILE_HEADER_SELECTOR);
    if (!username || !header) return;

    var content = header.querySelector(PROFILE_CONTENT_SELECTOR);
    // Look only for the creator's *own* social row: our replica also contains an
    // `a.m-tab-social`, so it must be excluded or it would be mistaken for the
    // real one (and then deleted and rebuilt on every scan).
    var socialLinks = content
      ? content.querySelectorAll(SOCIAL_LINK_SELECTOR)
      : [];
    var socialStrip = null;
    for (var s = 0; s < socialLinks.length; s++) {
      var strip = socialLinks[s].closest(PROFILE_TABS_SELECTOR);
      if (strip && !strip.classList.contains(REPLICA_LIST_CLASS)) {
        socialStrip = strip;
        break;
      }
    }

    // A replica we built earlier may survive an SPA navigation to a creator who
    // does have social links; drop it so the chip is not shown twice.
    if (socialStrip) {
      var staleReplica = document.querySelectorAll('.ofc-reddit-nav');
      for (var i = 0; i < staleReplica.length; i++) {
        if (staleReplica[i].parentNode) {
          staleReplica[i].parentNode.removeChild(staleReplica[i]);
        }
      }
    }

    // Prefer the creator's real social row; otherwise fall back to a replica.
    var target = socialStrip;
    if (!target) {
      var replica = content ? content.querySelector('.ofc-reddit-nav') : null;
      if (!replica && content) {
        replica = buildSocialRowReplica();
        var stories = content.querySelector('.stories-list');
        if (stories) content.insertBefore(replica, stories);
        else content.appendChild(replica);
      }
      if (!replica) return;
      target = replica.querySelector(PROFILE_TABS_SELECTOR);
    }
    if (!target) return;

    var href =
      'https://www.reddit.com/search/?q=' + encodeURIComponent(username);
    var existing = target.querySelector('.ofc-reddit-tab');
    if (existing) {
      // Handle can change when Vue recycles the header across profiles.
      var existingLink = existing.querySelector('.ofc-reddit-link');
      if (existingLink && existingLink.getAttribute('href') !== href) {
        existingLink.setAttribute('href', href);
        existingLink.title = 'Search @' + username + ' on Reddit';
        existingLink.setAttribute('aria-label', existingLink.title);
      }
      return;
    }

    target.appendChild(buildRedditItem(username).item);
  }

  /**
   * Processes a single card - a chat message or a feed post.
   *
   * Vue recycles card elements as feeds virtualise, so the same node can later
   * represent different content. We therefore compute a signature for what we
   * rendered and rebuild (rather than only inject once) whenever it changes, and
   * clear the chips entirely when the card no longer qualifies.
   */
  function processCard(node) {
    var entry = resolveEntry(node);

    // A card qualifies for chips when we have something useful to show:
    //  - 2+ videos: per-video duration chips (the native UI only shows the
    //    count, so the individual durations are missing).
    //  - 1+ videos in paid content: a price-per-minute chip. Native UI shows a
    //    single video's own duration, so no duration chips are needed, but the
    //    price-per-minute hint is still valuable.
    var hasMultipleVideos = !!entry && entry.videos.length >= 2;
    var hasPricePerMinute =
      !!entry && entry.videos.length >= 1 && !entry.isFree && entry.price > 0;
    var qualifies = hasMultipleVideos || hasPricePerMinute;

    // Downloading is independent of the chips: any card with viewable
    // attachments can offer the button, even a single free photo.
    var downloads = entry && Array.isArray(entry.downloads) ? entry.downloads : [];
    var canDownload = downloads.length > 0;

    // Media that is viewable but only delivered as a DRM-protected adaptive
    // stream has no fetchable URL. We cannot offer a download for it, but we do
    // surface an explicit note so its absence is explained rather than silent.
    var drmOnly = entry && entry.drmOnly ? entry.drmOnly : 0;
    var showDrmNote = drmOnly > 0;

    // The username is part of the signature so a name that only becomes known
    // later (it is harvested from an API response the app fetches after the
    // card first paints) rebuilds the card and its download button, instead of
    // leaving filenames without a creator prefix.
    var username = entry ? entry.username || '' : '';
    var signature =
      qualifies || canDownload || showDrmNote
        ? String(entry.id) +
          '|' +
          entry.videos
            .map(function (v) {
              return v.duration;
            })
            .join(',') +
          '|' +
          (entry.price > 0 ? entry.price : '') +
          '|' +
          (entry.isFree ? '1' : '0') +
          '|' +
          username +
          '|' +
          downloads.length +
          '|drm:' +
          drmOnly +
          ':' +
          entry.id
        : '';

    // Already rendered for exactly this content - nothing to do.
    if (node.getAttribute('data-ofc-rendered') === signature) return;

    // Drop whatever we rendered last time before rebuilding (or before leaving
    // the card alone when it no longer qualifies).
    clearInjected(node);

    if (!qualifies && !canDownload && !showDrmNote) {
      node.setAttribute('data-ofc-rendered', signature);
      return;
    }

    if (canDownload) renderDownloadButton(node, entry);
    if (showDrmNote) renderDrmNote(node, entry);

    if (qualifies) {
      var contentIcons = ensureChipContainer(node);
      if (contentIcons) {
        renderChips(node, entry, contentIcons, hasMultipleVideos, hasPricePerMinute);
      }
    }

    node.setAttribute('data-ofc-rendered', signature);
  }

  /** Injects the duration and price-per-minute chips into a card. */
  function renderChips(node, entry, contentIcons, hasMultipleVideos, hasPricePerMinute) {
    var totalSeconds = entry.videos.reduce(function (sum, v) {
      return sum + v.duration;
    }, 0);

    // The site's own .b-purchase__list carries `g-text-ellipsis`
    // (overflow:hidden + nowrap + ellipsis). Adding many durations there would
    // silently clip the extras, so the durations live in their own wrapping
    // group (.ofc-group) that is a sibling inside the same .content-icons block.
    // Keeping every injected item in a single left-aligned container makes them
    // line up flush with the native counters instead of being pushed to a new
    // row with a stray left margin.
    contentIcons.classList.add('ofc-content-icons');

    // Per-video duration chips are only meaningful when more than one video is
    // attached (the native UI already shows a lone video's own duration).
    var group = null;
    if (hasMultipleVideos) {
      group = document.createElement('ul');
      group.className = 'ofc-group';
      buildDurationItems(entry.videos).forEach(function (li) {
        li.classList.add('ofc-item--duration');
        group.appendChild(li);
      });
      contentIcons.appendChild(group);
    }

    // Price-per-minute item (paid content only, one or many videos). It is
    // inserted directly into the native purchase list, immediately after the
    // video-count item, so the chip always renders right next to the number of
    // videos on the same row.
    if (hasPricePerMinute) {
      var priceItem = buildPriceItem(
        entry.price,
        totalSeconds,
        entry.videos.length
      );
      if (priceItem) {
        priceItem.classList.add('ofc-item--price');
        var videoCountItem = findVideoCountItem(contentIcons);
        if (videoCountItem && videoCountItem.parentNode) {
          videoCountItem.parentNode.insertBefore(
            priceItem,
            videoCountItem.nextSibling
          );
        } else if (group) {
          group.appendChild(priceItem);
        } else {
          contentIcons.appendChild(priceItem);
        }
      }
    }
  }

  /**
   * Builds and places the "Download all" button.
   *
   * Placement mirrors the native unlock button: when the card is paid and locked
   * there is a `.b-subscribe-block` whose own primary button we sit directly
   * above. Otherwise (free or already unlocked) there is no such block, so the
   * button goes straight after the media grid / counters.
   */
  function renderDownloadButton(node, entry) {
    var downloads = entry.downloads;
    var existing = node.querySelector('.ofc-download-btn');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

    var button = document.createElement('button');
    button.type = 'button';
    // Reuse onlyfans.com's own classes so the button is pixel-identical to the
    // native primary button (same brand colour, pill radius, uppercase text).
    button.className =
      'g-btn m-rounded m-uppercase m-block mt-1 ofc-download-btn';
    button.textContent = downloadLabel(downloads.length);
    button.addEventListener('click', function () {
      startDownload(node, button, entry);
    });

    var subscribeBlock = node.querySelector('.b-subscribe-block');
    var nativeBtn = subscribeBlock
      ? subscribeBlock.querySelector('.post-subscribe-btn')
      : null;
    if (nativeBtn && nativeBtn.parentNode) {
      // Directly above the unlock button, as requested.
      nativeBtn.parentNode.insertBefore(button, nativeBtn);
      return;
    }

    if (subscribeBlock) {
      subscribeBlock.appendChild(button);
      return;
    }

    var anchor =
      node.querySelector('.ofc-chips') ||
      node.querySelector(CONTENT_ICONS_SELECTOR) ||
      mediaAnchor(node);
    if (!anchor) return;

    var container = document.createElement('div');
    container.className = 'ofc-download-row';
    container.appendChild(button);
    anchor.parentNode.insertBefore(container, anchor.nextSibling);
  }

  /**
   * Explains, in place of a download button, why DRM-protected media cannot be
   * downloaded.
   *
   * Some purchased or viewable attachments are delivered only as Widevine /
   * PlayReady / FairPlay adaptive streams: they have no plain file URL, so a
   * direct fetch-download is impossible (the key comes from a license exchange
   * a download must not perform). Rather than silently offering nothing, we
   * place a small, non-interactive note where the button would sit, so the
   * absence is explained.
   *
   * Uses the same placement as the download button: above the native unlock
   * button when there is a `.b-subscribe-block`, otherwise right after the
   * media grid / counters.
   */
  function renderDrmNote(node, entry) {
    var hasDownloads =
      Array.isArray(entry.downloads) && entry.downloads.length > 0;
    var note = document.createElement('div');
    note.className = 'ofc-drm-note';
    note.title =
      entry.drmOnly +
      (entry.drmOnly === 1 ? ' attachment is' : ' attachments are') +
      ' DRM-protected (Widevine/PlayReady/FairPlay) and cannot be downloaded' +
      ' directly.';
    // When the card also has downloadable media, say how many items are
    // excluded, so the note complements the button instead of contradicting it.
    note.textContent = hasDownloads
      ? entry.drmOnly +
        (entry.drmOnly === 1 ? ' item is' : ' items are') +
        ' DRM-protected \u00b7 cannot be downloaded'
      : 'DRM protected \u00b7 cannot be downloaded';

    var subscribeBlock = node.querySelector('.b-subscribe-block');
    var nativeBtn = subscribeBlock
      ? subscribeBlock.querySelector('.post-subscribe-btn')
      : null;
    if (nativeBtn && nativeBtn.parentNode) {
      nativeBtn.parentNode.insertBefore(note, nativeBtn);
      return;
    }

    if (subscribeBlock) {
      subscribeBlock.appendChild(note);
      return;
    }

    // When a download button was placed just above, share its row so the two
    // lines sit together with a single, consistent gap instead of two padded
    // rows stacked on top of each other.
    var existingRow = node.querySelector('.ofc-download-row');
    if (existingRow && existingRow.querySelector('.ofc-download-btn')) {
      note.classList.add('ofc-drm-note--with-btn');
      existingRow.appendChild(note);
      return;
    }

    var anchor =
      node.querySelector('.ofc-chips') ||
      node.querySelector(CONTENT_ICONS_SELECTOR) ||
      mediaAnchor(node);
    if (!anchor) return;

    var container = document.createElement('div');
    container.className = 'ofc-download-row';
    container.appendChild(note);
    anchor.parentNode.insertBefore(container, anchor.nextSibling);
  }

  /** "Download all (3)" / "Download all", so the count is always visible. */
  function downloadLabel(count) {
    return count > 1 ? 'Download all (' + count + ')' : 'Download';
  }

  /** Kicks off a batch download through the page-world bridge. */
  function startDownload(node, button, entry) {
    var downloads = entry.downloads;
    if (!downloads.length) return;

    var batchId = 'ofc-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    var base = filenameBase(entry, node);
    var items = downloads.map(function (d, index) {
      return {
        url: d.url,
        filename: base + '-' + String(index + 1).padStart(2, '0') + '.' + d.ext,
      };
    });

    activeBatches[batchId] = {
      button: button,
      total: items.length,
      acked: false,
      ackTimer: null,
      watchdog: null,
    };
    setButtonDisabled(button, true);
    setButtonLabel(button, 'Downloading 0/' + items.length + '…');

    // If the page world never acknowledges the request at all (bridge missing
    // or the event was lost), re-enable the button so it cannot hang. Once the
    // page world answers, this is cancelled and the per-file timeouts govern.
    activeBatches[batchId].ackTimer = setTimeout(function () {
      var batch = activeBatches[batchId];
      if (!batch || batch.acked) return;
      releaseButton(batchId, batch);
      setButtonLabel(button, 'Download failed');
      setTimeout(function () {
        if (button.isConnected) restoreButtonLabel(button, items.length);
      }, 4000);
    }, 15000);

    // Absolute safety net for a batch that stops reporting entirely.
    activeBatches[batchId].watchdog = setTimeout(function () {
      releaseButton(batchId, activeBatches[batchId]);
    }, 25 * 60 * 1000);

    document.dispatchEvent(
      new CustomEvent('ofc:download', {
        // Cross the world boundary as a JSON string: Firefox denies page
        // scripts access to object details from a content script (see
        // dispatch() in interceptor.js).
        detail: JSON.stringify({ batchId: batchId, items: items }),
      })
    );
  }

  /**
   * A short, human-readable base filename, prefixed with the creator's username
   * when one can be resolved, e.g. "jill.hardener-ofc-12616134430038".
   */
  function filenameBase(entry, node) {
    var id = entry.id != null && entry.id !== '' ? String(entry.id) : 'media';
    var safeId = String(id).replace(/[^a-z0-9]/gi, '').slice(0, 24);
    var username = entry.username || domAuthorFallback(node);
    var prefix = cleanUsername(username);
    return (prefix ? prefix + '-' : '') + 'ofc-' + safeId;
  }

  /**
   * Fallback creator handle for a card whose annotation carried no username.
   *
   * Only feed posts read their author from the DOM: a `.b-post` renders its
   * author's link explicitly. Chat message rows may show the *viewer's* avatar,
   * so resolving from a chat row's links could mislabel a file; on chat pages we
   * rely solely on the username annotated from harvested component data.
   */
  function domAuthorFallback(node) {
    if (!node || !node.matches || !node.matches(POST_SELECTOR)) return '';
    return domUsername(node);
  }

  /**
   * Sanitises a handle for use in a filename, or '' when unusable. Dots become
   * underscores, so "jill.hardener" cannot be mistaken for a file extension.
   */
  function cleanUsername(username) {
    return String(username || '')
      .trim()
      .replace(/^@+/, '')
      .replace(/[^a-z0-9._-]/gi, '')
      .replace(/\./g, '_')
      .slice(0, 40);
  }

  // ---------------------------------------------------------------------------
  // 5. Debounced scan loop driven by a MutationObserver.
  // ---------------------------------------------------------------------------
  var scanScheduled = false;
  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    requestAnimationFrame(function () {
      scanScheduled = false;
      scan();
    });
  }

  function scan() {
    var nodes = findCardNodes();
    for (var i = 0; i < nodes.length; i++) {
      try {
        processCard(nodes[i]);
      } catch (e) {
        /* keep scanning */
      }
    }
    var tiles = findTileNodes();
    for (var t = 0; t < tiles.length; t++) {
      try {
        processTile(tiles[t]);
      } catch (e) {
        /* keep scanning */
      }
    }
    var stories = findStoryNodes();
    for (var s = 0; s < stories.length; s++) {
      try {
        processStoryTile(stories[s]);
      } catch (e) {
        /* keep scanning */
      }
    }
    try {
      processProfileReddit();
    } catch (e) {
      /* keep scanning */
    }
  }

  function isOwnNode(node) {
    return (
      node &&
      node.nodeType === 1 &&
      node.classList &&
      (node.classList.contains('ofc-item') ||
        node.classList.contains('ofc-group') ||
        node.classList.contains('ofc-chips') ||
        node.classList.contains('ofc-download-btn') ||
        node.classList.contains('ofc-drm-note') ||
        node.classList.contains('ofc-tile-btn') ||
        node.classList.contains('ofc-tile-drm') ||
        node.classList.contains('ofc-story-btn') ||
        node.classList.contains('ofc-reddit-tab') ||
        node.classList.contains('ofc-reddit-nav') ||
        node.classList.contains(REPLICA_LIST_CLASS) ||
        node.classList.contains('ofc-download-row'))
    );
  }

  var observer = new MutationObserver(function (mutations) {
    // Ignore mutations caused solely by our own chip injection (scan loop).
    var sawRelevantAdd = false;
    for (var i = 0; i < mutations.length && !sawRelevantAdd; i++) {
      var added = mutations[i].addedNodes;
      for (var j = 0; j < added.length; j++) {
        if (!isOwnNode(added[j])) {
          sawRelevantAdd = true;
          break;
        }
      }
    }
    if (
      sawRelevantAdd &&
      (document.querySelector(CARD_SELECTOR) ||
        document.querySelector(TILE_SELECTOR) ||
        document.querySelector(STORY_SELECTOR) ||
        document.querySelector(PROFILE_TABS_SELECTOR))
    ) {
      scheduleScan();
    }
  });

  function start() {
    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
    });
    scheduleScan();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
