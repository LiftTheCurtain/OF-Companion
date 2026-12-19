/**
 * OnlyFans Companion - content script (ISOLATED world).
 *
 * Responsibilities:
 *  1. Inject the page-world interceptor (interceptor.js) so we can observe
 *     chat messages API responses without issuing our own signed requests.
 *  2. Cache per-message media metadata (video durations, price).
 *  3. Scan the chat DOM and inject, for every message with 2+ videos:
 *       - a row of per-video duration chips below the media grid
 *       - a price-per-minute chip inside the message's purchase block
 *     styled to look native to onlyfans.com.
 *
 * Selectors verified against the live site (2026-12):
 *   message      .b-chat__message            [at-attr="chat_message"]
 *   caption      .m-editor-fs__default
 *   media grid   .b-chat__message__media-wrapper
 *   purchase     .m-purchase-chat / .b-subscribe-block
 *
 * The DOM exposes no message id, so API messages are matched to DOM nodes by,
 * in order of reliability:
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

    if (videos.length === 0) return;

    var entry = {
      id: message.id != null ? message.id : null,
      price: Number(message.price) || 0,
      isFree: !!message.isFree,
      mediaCount: Number(message.mediaCount) || media.length,
      videos: videos,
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

  document.addEventListener('ofc:messages', function (event) {
    try {
      handlePayload(event.detail && event.detail.payload);
    } catch (e) {
      /* ignore */
    }
  });

  // The page-world script tags message elements with their authoritative id as
  // it discovers them (async, after Vue renders). Rescan when that happens so
  // previously unmatched messages get their chips.
  document.addEventListener('ofc:dom', function () {
    scheduleScan();
  });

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
  var MESSAGE_SELECTOR = '.b-chat__message';
  var CAPTION_SELECTOR = '.m-editor-fs__default';
  var CONTENT_ICONS_SELECTOR = '.content-icons';

  function findMessageNodes() {
    var nodes = document.querySelectorAll(MESSAGE_SELECTOR);
    if (nodes.length) return nodes;
    return document.querySelectorAll('[at-attr="chat_message"]');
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
    var el = node.querySelector(CAPTION_SELECTOR);
    return el ? normalizeText(el.textContent) : '';
  }

  function domMediaCount(node) {
    var counter = node.querySelector('.b-purchase__list-item__count');
    // The first count in a purchase list is usually the media count.
    var counts = node.querySelectorAll('.b-purchase__list-item__count');
    if (counts.length) {
      var n = parseInt(String(counts[0].textContent).replace(/[^0-9]/g, ''), 10);
      if (!isNaN(n)) return n;
    }
    return node.querySelectorAll('img').length > 0 ? null : null;
  }

  function domPrice(node) {
    var m = /\$(\d+(?:\.\d+)?)/.exec(node.innerText || '');
    return m ? parseFloat(m[1]) : null;
  }

  function resolveEntry(node) {
    // 0. Authoritative id annotated by the page-world script from the app's own
    //    component data (see interceptor.js). This is the most reliable link and
    //    is the only one that works for fully locked media, where the DOM offers
    //    no hash, no caption and a misleading visible media count.
    var idAttr =
      node.getAttribute('data-ofc-message-id') ||
      node.getAttribute('data-message-id') ||
      node.getAttribute('data-id') ||
      node.getAttribute('data-messageid');
    if (idAttr != null) {
      var numericId = Number(idAttr);
      if (!isNaN(numericId) && byId.has(numericId)) return byId.get(numericId);
      if (byId.has(idAttr)) return byId.get(idAttr);
    }

    // 1. media-hash overlap
    var hashes = domHashes(node);
    if (hashes.size) {
      var hit = null;
      hashes.forEach(function (h) {
        if (!hit && byHash.has(h)) hit = byHash.get(h);
      });
      if (hit) return hit;
    }

    // 2. caption text
    var text = domCaption(node);
    if (text && byText.has(text)) return byText.get(text);

    // 3. media count + price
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
        ' videos, ' +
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

  function processMessage(node) {
    var entry = resolveEntry(node);
    if (!entry || entry.videos.length < 2) return;

    var totalSeconds = entry.videos.reduce(function (sum, v) {
      return sum + v.duration;
    }, 0);

    // Inject into the message's native "content-icons" block so the info sits
    // alongside the site's own media/price counters.
    var contentIcons = node.querySelector(CONTENT_ICONS_SELECTOR);
    if (!contentIcons) return;

    // The site's own .b-purchase__list carries `g-text-ellipsis`
    // (overflow:hidden + nowrap + ellipsis). Adding many durations there would
    // silently clip the extras, so the durations and the price-per-minute item
    // live in their own wrapping group (.ofc-group) that is a sibling inside the
    // same .content-icons block. Keeping every injected item in a single
    // left-aligned container makes them line up flush with the native counters
    // instead of being pushed to a new row with a stray left margin.
    contentIcons.classList.add('ofc-content-icons');

    var group = contentIcons.querySelector('.ofc-group');
    if (!group) {
      group = document.createElement('ul');
      group.className = 'ofc-group';
      contentIcons.appendChild(group);
    }

    if (!group.querySelector('.ofc-item--duration')) {
      buildDurationItems(entry.videos).forEach(function (li) {
        li.classList.add('ofc-item--duration');
        group.appendChild(li);
      });
    }

    // Price-per-minute item (paid messages only). It is inserted directly into
    // the native purchase list, immediately after the video-count item, so the
    // chip always renders right next to the number of videos on the same row
    // regardless of how many per-video duration chips precede it.
    if (
      !entry.isFree &&
      entry.price > 0 &&
      !contentIcons.querySelector('.ofc-item--price')
    ) {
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
        } else {
          group.appendChild(priceItem);
        }
      }
    }

    node.setAttribute('data-ofc-done', '1');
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
    var nodes = findMessageNodes();
    for (var i = 0; i < nodes.length; i++) {
      try {
        processMessage(nodes[i]);
      } catch (e) {
        /* keep scanning */
      }
    }
  }

  function isOwnNode(node) {
    return (
      node &&
      node.nodeType === 1 &&
      node.classList &&
      (node.classList.contains('ofc-item') ||
        node.classList.contains('ofc-group'))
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
    if (sawRelevantAdd && document.querySelector(MESSAGE_SELECTOR)) scheduleScan();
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
