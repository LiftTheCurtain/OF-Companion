/**
 * OnlyFans Companion - page-world interceptor (MAIN world).
 *
 * Injected into the page context by content.js. It does two things:
 *
 *  1. Transparently wraps `window.fetch` and `XMLHttpRequest` so that responses
 *     from the chat-messages endpoint and the posts endpoint are re-broadcast to
 *     the isolated-world content script through a CustomEvent. This avoids
 *     re-issuing signed API requests and keeps the extension perfectly in sync
 *     with what the site renders.
 *
 *  2. Annotates rendered cards with the data the content script cannot read from
 *     the isolated world (it has a separate JS heap, so it cannot see the app's
 *     Vue component instances). Each card gets its authoritative id plus the
 *     per-video durations, read straight from the component props. This is what
 *     makes locked media and posts rendered from the initial page payload work.
 *
 * The same treatment is applied to both kinds of content:
 *   - chat messages  .b-chat__message  (component prop `message` / `item`)
 *   - feed posts     .b-post           (component prop `post`)
 *   - media-library tiles .b-photos__item (component prop `post`)
 */
(function () {
  'use strict';

  if (window.__ofcInterceptorInstalled) return;
  window.__ofcInterceptorInstalled = true;

  // e.g. https://onlyfans.com/api2/v2/chats/112075015/messages?limit=10...
  var MESSAGES_RE = /\/api2\/v2\/chats\/(\d+)\/messages(?:[/?]|$)/;
  // e.g. https://onlyfans.com/api2/v2/posts?limit=10        (timeline / feed)
  //      https://onlyfans.com/api2/v2/users/123/posts?...   (profile feed)
  //      https://onlyfans.com/api2/v2/users/123/posts/medias (media-library grid)
  var POSTS_RE = /\/api2\/v2\/(?:users\/[^/?]+\/)?posts(?:\/medias)?\/?(?:\?|$)/;
  // Every other API response (chat list, single chat, user profile, ...) is only
  // scanned for usernames, so creators can be named in downloaded files.
  var HARVEST_RE = /\/api2\//;

  /**
   * Broadcasts a payload to the isolated-world content script.
   *
   * The payload crosses as a JSON *string*, never a bare object. Firefox
   * content scripts are a separate privileged scope, and handing a page script
   * an object through `CustomEvent.detail` makes the receiver throw
   * "Permission denied to access property": it reads the object as empty.
   * Chrome clones objects across worlds automatically, so this only bites in
   * Firefox - but primitives are shared safely everywhere, so a string works
   * in both. See "Share objects with page scripts" (MDN).
   */
  function dispatch(name, detail) {
    try {
      var payload = typeof detail === 'string' ? detail : JSON.stringify(detail);
      document.dispatchEvent(new CustomEvent(name, { detail: payload }));
    } catch (e) {
      /* never break the host page */
    }
  }

  /** Reverses `dispatch`: accepts either a JSON string or a live object. */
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

  /**
   * Identifies the endpoint a request URL belongs to, returning the event name
   * to broadcast under plus any routing detail. Returns null for anything we do
   * not need to observe.
   */
  function matchEndpoint(url) {
    if (typeof url !== 'string') return null;
    var messages = MESSAGES_RE.exec(url);
    if (messages) return { event: 'ofc:messages', chatId: messages[1] };
    if (POSTS_RE.test(url)) return { event: 'ofc:posts', chatId: null };
    return null;
  }

  // ---------------------------------------------------------------------------
  // Username harvesting
  //
  // The messages endpoint is requested with `skip_users=all`, so `fromUser`
  // carries only an id - no username. To name downloaded files after their
  // creator we pick usernames up wherever the API does expose them (chat list,
  // single-chat header payload, profile, feed authors) and keep an id -> username
  // map. A card's author can then be resolved by its `fromUser`/`author` id.
  // ---------------------------------------------------------------------------

  var USERS_BY_ID = Object.create(null);
  var USER_FIELDS = ['username', 'name'];
  var ID_FIELDS = ['id', 'userId', 'user_id'];

  function rememberUser(obj) {
    if (!obj || typeof obj !== 'object') return false;
    var username = null;
    for (var f = 0; f < USER_FIELDS.length; f++) {
      var candidate = obj[USER_FIELDS[f]];
      if (typeof candidate === 'string' && candidate) {
        username = candidate;
        break;
      }
    }
    if (!username) return false;
    var changed = false;
    for (var i = 0; i < ID_FIELDS.length; i++) {
      var id = obj[ID_FIELDS[i]];
      if (id != null && id !== '') {
        var key = String(id);
        if (USERS_BY_ID[key] !== username) {
          USERS_BY_ID[key] = username;
          changed = true;
        }
      }
    }
    return changed;
  }

  /**
   * Walks any JSON payload and records every { id, username } pair it finds.
   * Returns true when at least one new mapping was learned, so the caller can
   * re-annotate the cards it has already seen.
   */
  function harvestUsers(value, depth) {
    if (!value || typeof value !== 'object' || (depth || 0) > 6) return false;
    if (Array.isArray(value)) {
      var arrayChanged = false;
      for (var i = 0; i < value.length && i < 200; i++) {
        if (harvestUsers(value[i], (depth || 0) + 1)) arrayChanged = true;
      }
      return arrayChanged;
    }
    var changed = rememberUser(value);
    var keys = Object.keys(value);
    for (var k = 0; k < keys.length && k < 60; k++) {
      var child = value[keys[k]];
      if (child && typeof child === 'object') {
        if (harvestUsers(child, (depth || 0) + 1)) changed = true;
      }
    }
    return changed;
  }

  /** Looks up a username for a user object or bare id, or '' when unknown. */
  function usernameFor(userOrId) {
    if (userOrId == null) return '';
    if (typeof userOrId === 'object') {
      for (var f = 0; f < USER_FIELDS.length; f++) {
        var direct = userOrId[USER_FIELDS[f]];
        if (typeof direct === 'string' && direct) return direct;
      }
      for (var i = 0; i < ID_FIELDS.length; i++) {
        var id = userOrId[ID_FIELDS[i]];
        if (id != null && id !== '' && USERS_BY_ID[String(id)]) {
          return USERS_BY_ID[String(id)];
        }
      }
      return '';
    }
    return USERS_BY_ID[String(userOrId)] || '';
  }

  // ---------------------------------------------------------------------------
  // fetch
  // ---------------------------------------------------------------------------
  var originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function (input, init) {
      var url =
        typeof input === 'string'
          ? input
          : input && typeof input.url === 'string'
          ? input.url
          : '';
      var endpoint = matchEndpoint(url);
      var harvest = !endpoint && HARVEST_RE.test(url);
      var promise = originalFetch.apply(this, arguments);
      if (endpoint || harvest) {
        promise
          .then(function (response) {
            try {
              // Clone so we never consume the body the app relies on.
              response
                .clone()
                .json()
                .then(function (data) {
                  var learned = harvestUsers(data, 0);
                  if (endpoint) {
                    dispatch(endpoint.event, {
                      chatId: endpoint.chatId,
                      payload: data,
                    });
                  } else if (learned) {
                    // A newly learned creator name can name cards we already
                    // annotated, so refresh them.
                    scheduleAnnotate();
                  }
                })
                .catch(function () {});
            } catch (e) {
              /* ignore */
            }
            return response;
          })
          .catch(function () {});
      }
      return promise;
    };
  }

  // ---------------------------------------------------------------------------
  // XMLHttpRequest
  // ---------------------------------------------------------------------------
  var XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    var originalOpen = XHR.prototype.open;
    var originalSend = XHR.prototype.send;

    XHR.prototype.open = function (method, url) {
      try {
        this.__ofcEndpoint = matchEndpoint(url);
        this.__ofcHarvest = !this.__ofcEndpoint && HARVEST_RE.test(url);
      } catch (e) {
        this.__ofcEndpoint = null;
        this.__ofcHarvest = false;
      }
      return originalOpen.apply(this, arguments);
    };

    XHR.prototype.send = function () {
      var self = this;
      if (this.__ofcEndpoint || this.__ofcHarvest) {
        this.addEventListener('load', function () {
          try {
            var data;
            if (self.responseType === 'json') {
              data = self.response;
            } else if (
              self.responseType === '' ||
              self.responseType === 'text'
            ) {
              data = JSON.parse(self.responseText);
            } else {
              return;
            }
            var learned = harvestUsers(data, 0);
            if (self.__ofcEndpoint) {
              dispatch(self.__ofcEndpoint.event, {
                chatId: self.__ofcEndpoint.chatId,
                payload: data,
              });
            } else if (learned) {
              scheduleAnnotate();
            }
          } catch (e) {
            /* ignore */
          }
        });
      }
      return originalSend.apply(this, arguments);
    };
  }

  // ---------------------------------------------------------------------------
  // DOM annotation
  //
  // The isolated-world content script cannot read the app's Vue component
  // instances (separate JS heap), so a rendered card cannot always be mapped
  // back to its API payload. The worst cases are fully locked multi-video media
  // (their media URLs are null, so there is no CDN fingerprint to match) and
  // posts rendered from the initial page payload (no matching API response at
  // all). Here, in the page world, we read the authoritative data straight from
  // the component and tag the element with it.
  // ---------------------------------------------------------------------------

  // Each rendered card type, the component prop that carries its content, and
  // the attribute names the content script reads back.
  var TARGETS = [
    { selector: '.b-chat__message', keys: ['message', 'item'] },
    { selector: '.b-post', keys: ['post'] },
    // Media-library grid tiles (`UsersPostGrid`, prop `post`). Each tile is one
    // post; it shares the post/message data shape, so it is annotated the same
    // way and the content script can offer a per-tile download icon.
    { selector: '.b-photos__item', keys: ['post'] },
  ];

  var ID_ATTR = 'data-ofc-id';
  var VIDEOS_ATTR = 'data-ofc-videos';
  var PRICE_ATTR = 'data-ofc-price';
  var FREE_ATTR = 'data-ofc-free';
  var DOWNLOADS_ATTR = 'data-ofc-downloads';
  var DRM_ATTR = 'data-ofc-drm';
  var USERNAME_ATTR = 'data-ofc-username';

  var LAST_ATTR = 'data-ofc-last';

  /** True when an object looks like a post/message payload we care about. */
  function looksLikeContent(value) {
    return (
      !!value &&
      typeof value === 'object' &&
      (value.id != null || Array.isArray(value.media))
    );
  }

  /**
   * Walks the component tree from `node` looking for the content object held in
   * one of `keys` (e.g. `post`, or `message`/`item`).
   */
  function findContent(node, keys) {
    var vm = node.__vue__;
    var depth = 0;
    while (vm && depth++ < 40) {
      var props = vm.props || vm.$props;
      if (props) {
        for (var i = 0; i < keys.length; i++) {
          var candidate = props[keys[i]];
          if (looksLikeContent(candidate)) return candidate;
        }
      }
      vm = vm.parent || vm.$parent;
    }
    return null;
  }

  // Author fields that may carry the card's creator, in order of preference.
  // OnlyFans uses fromUser for chat messages and a `user`-ish field for posts.
  var AUTHOR_KEYS = ['fromUser', 'author', 'user', 'creator', 'from_user'];

  /**
   * Resolves the creator username for a card.
   *
   * `content` is the message/post object; the messages endpoint is fetched with
   * `skip_users=all`, so its `fromUser` only carries an id. We therefore fall
   * back to the author/profile links rendered in the card itself, and - for feed
   * posts only - to a user object on an ancestor component (on a profile feed
   * that ancestor is the profile owner).
   *
   * The ancestor scan is deliberately skipped for chat messages: there the
   * nearest user object can be the *viewer*, which would mislabel every file.
   * Chat creators are instead resolved through the harvested id -> username map
   * (the chat list exposes them), so their `fromUser` id still names the file.
   */
  function resolveUsername(node, content, target) {
    // 1. The content object's own author fields (post author, message sender).
    for (var i = 0; i < AUTHOR_KEYS.length; i++) {
      var author = content && content[AUTHOR_KEYS[i]];
      if (author == null) continue;
      var name = usernameFor(author);
      if (name) return name;
    }

    // 2. A creator link rendered inside the card (avatar / author handle).
    var linked = usernameFromLinks(node);
    if (linked) return linked;

    // 3. A user object on an ancestor component - posts and media-library tiles
    //    only (see above). On a profile feed or media library that ancestor is
    //    the profile owner, so it is the creator. Chat messages are excluded:
    //    there the nearest user object can be the *viewer*.
    if (
      !target ||
      (target.selector !== '.b-post' && target.selector !== '.b-photos__item')
    ) {
      return '';
    }
    var vm = node.__vue__;
    var depth = 0;
    while (vm && depth++ < 40) {
      var props = vm.props || vm.$props;
      if (props) {
        var keys = Object.keys(props);
        for (var k = 0; k < keys.length; k++) {
          var value = props[keys[k]];
          if (!value || typeof value !== 'object') continue;
          // Only trust a user-shaped object, never the post itself.
          if (Array.isArray(value) || value.media) continue;
          if (value.username && (value.id != null || value.userId != null)) {
            return value.username;
          }
        }
      }
      vm = vm.parent || vm.$parent;
    }

    return '';
  }

  /**
   * Reads a creator handle from the profile links OnlyFans renders in a card.
   *
   * Captions frequently contain `@mention` links to *other* users, so those are
   * skipped: only author/avatar links (or links outside the caption text) are
   * trusted. System routes are ignored as well.
   */
  var RESERVED_ROUTES =
    /^(my|settings|help|discover|notifications|messages|explore|search|login|signup|auth|posts|users|api2|terms|privacy|about|faq|support)$/i;
  // Author / avatar link hooks the site uses, tried before any generic link.
  var AUTHOR_LINK_SELECTOR =
    'a.b-username, a.g-user-realname__wrapper, .b-post__user a[href], ' +
    '.g-avatar a[href], a[at-attr="user_name"], a[data-ofc-author-link]';
  // Containers whose links are body copy (mentions), not the author.
  var TEXT_CONTAINER_SELECTOR =
    '.m-editor-fs__default, .b-post__text, .b-chat__message__text';

  function handleFromHref(href) {
    var m = /^\/([a-z0-9_.-]{2,40})\/?(?:[?#]|$)/i.exec(href || '');
    if (!m) return '';
    var handle = m[1];
    // A bare numeric path segment is a post/media id (e.g. /2999378961), never
    // a creator handle, so it must not be mistaken for one.
    if (/^[0-9]+$/.test(handle)) return '';
    return RESERVED_ROUTES.test(handle) ? '' : handle;
  }

  function usernameFromLinks(node) {
    // Prefer an explicit author/avatar link.
    var preferred = node.querySelectorAll(AUTHOR_LINK_SELECTOR);
    for (var p = 0; p < preferred.length; p++) {
      var preferredName = handleFromHref(preferred[p].getAttribute('href'));
      if (preferredName) return preferredName;
    }

    // Otherwise accept a profile link, but never one inside caption text.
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

  /** Collects the durations (in seconds) of every video in a content object. */
  function videoDurations(content) {
    var media = Array.isArray(content && content.media) ? content.media : [];
    var durations = [];
    for (var i = 0; i < media.length; i++) {
      var m = media[i];
      if (m && m.type === 'video' && Number(m.duration) > 0) {
        durations.push(Number(m.duration));
      }
    }
    return durations;
  }

  /**
   * Extracts, for every *viewable* attachment, a directly downloadable URL plus
   * a filename. Locked media (canView false / null url) is skipped, because the
   * CDN gives us nothing to fetch for it.
   *
   * Videos prefer the 720p rendition and fall back to 240p, then to the raw
   * `full` file. Photos use `full` (falling back to `preview`).
   */
  function downloadableMedia(content) {
    var media = Array.isArray(content && content.media) ? content.media : [];
    var out = [];
    for (var i = 0; i < media.length; i++) {
      var m = media[i];
      if (!m || typeof m !== 'object') continue;
      if (m.canView === false) continue;

      var files = m.files || {};
      var url = null;
      var ext = null;

      if (m.type === 'video') {
        var sources = m.videoSources || {};
        url = sources['720'] || sources['240'] || (files.full && files.full.url) || null;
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

  /**
   * Counts attachments that are viewable but delivered only as DRM-protected
   * adaptive streams (Widevine / PlayReady / FairPlay), i.e. `canView` is true
   * yet there is no plain file URL to fetch - only a `files.drm` manifest.
   *
   * These cannot be downloaded by fetching a URL: the segments are CENC /
   * SAMPLE-AES encrypted and the key is only handed out through a license
   * exchange that a plain download must not perform. The content script uses
   * this count to show an honest "DRM protected" note instead of silently
   * offering nothing.
   */
  function drmOnlyMediaCount(content) {
    var media = Array.isArray(content && content.media) ? content.media : [];
    var count = 0;
    for (var i = 0; i < media.length; i++) {
      var m = media[i];
      if (!m || typeof m !== 'object') continue;
      if (m.canView === false) continue;
      var files = m.files || {};
      if (!files.drm) continue;

      var hasPlainUrl = false;
      if (m.type === 'video') {
        var sources = m.videoSources || {};
        hasPlainUrl = !!(sources['720'] || sources['240'] || (files.full && files.full.url));
      } else {
        hasPlainUrl = !!((files.full && files.full.url) || (files.preview && files.preview.url));
      }
      if (!hasPlainUrl) count++;
    }
    return count;
  }

  /**
   * Builds a `signal` for downloadable media, so the content script can tell at
   * a glance whether anything changed without parsing the whole list every pass.
   */
  function downloadsSignature(list) {
    if (!list.length) return '';
    return list
      .map(function (d) {
        return d.id + ':' + d.type;
      })
      .join(',');
  }

  /**
   * Reads a card's component data and writes it onto the element as attributes.
   *
   * This runs on every scan pass rather than once, because Vue recycles DOM
   * elements as the feed virtualises: the same `.b-post` node is reused for a
   * different post. We therefore always re-read the current content and only
   * touch the DOM when the data actually changed, which keeps the page settled
   * (no attribute churn) while staying correct under recycling.
   */
  function annotateNode(node, target) {
    if (!node || node.nodeType !== 1 || !node.setAttribute) return false;
    var content = findContent(node, target.keys);
    if (!content) return false;

    var durations = videoDurations(content);
    var downloads = downloadableMedia(content);
    var drmOnly = drmOnlyMediaCount(content);
    // A card is worth annotating when it has anything we can act on: video
    // durations for the chips, a downloadable file, or DRM-only media that
    // deserves an explicit "not downloadable" note.
    if (!durations.length && !downloads.length && !drmOnly) return false;

    var username = resolveUsername(node, content, target);
    var price = Number(content.price);
    var isFree = content.isFree === true || !(price > 0);
    var signature =
      String(content.id) +
      '|' +
      durations.join(',') +
      '|' +
      (price > 0 ? price : '') +
      '|' +
      (isFree ? '1' : '0') +
      '|' +
      username +
      '|' +
      downloadsSignature(downloads) +
      '|drm:' +
      drmOnly;

    // Nothing changed since the last pass - leave the DOM untouched.
    if (node.getAttribute(LAST_ATTR) === signature) return false;

    if (content.id != null) node.setAttribute(ID_ATTR, String(content.id));
    if (username) {
      node.setAttribute(USERNAME_ATTR, username);
    } else {
      node.removeAttribute(USERNAME_ATTR);
    }
    node.setAttribute(VIDEOS_ATTR, JSON.stringify(durations));
    if (downloads.length) {
      node.setAttribute(DOWNLOADS_ATTR, JSON.stringify(downloads));
    } else {
      node.removeAttribute(DOWNLOADS_ATTR);
    }
    if (drmOnly > 0) {
      node.setAttribute(DRM_ATTR, String(drmOnly));
    } else {
      node.removeAttribute(DRM_ATTR);
    }
    if (price > 0) {
      node.setAttribute(PRICE_ATTR, String(price));
    } else {
      node.removeAttribute(PRICE_ATTR);
    }
    node.setAttribute(FREE_ATTR, isFree ? '1' : '0');
    node.setAttribute(LAST_ATTR, signature);
    return true;
  }

  function annotateAll() {
    var changed = false;
    for (var t = 0; t < TARGETS.length; t++) {
      var nodes = document.querySelectorAll(TARGETS[t].selector);
      for (var i = 0; i < nodes.length; i++) {
        try {
          if (annotateNode(nodes[i], TARGETS[t])) changed = true;
        } catch (e) {
          /* keep scanning */
        }
      }
    }
    // Nudge the content script to rescan now that fresh data is available.
    if (changed) dispatch('ofc:dom', null);
  }

  var annotateScheduled = false;
  function scheduleAnnotate() {
    if (annotateScheduled) return;
    annotateScheduled = true;
    var run = function () {
      annotateScheduled = false;
      annotateAll();
    };
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(run);
    } else {
      setTimeout(run, 16);
    }
  }

  function startAnnotating() {
    annotateAll();
    try {
      new MutationObserver(scheduleAnnotate).observe(
        document.documentElement || document.body,
        { childList: true, subtree: true }
      );
    } catch (e) {
      /* MutationObserver unavailable - annotation still runs on each scan */
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startAnnotating);
  } else {
    startAnnotating();
  }

  // ---------------------------------------------------------------------------
  // Download bridge
  //
  // The signed CDN URLs are served with CORS that trusts the onlyfans.com
  // origin, which is exactly what this page-world script runs as. The isolated
  // content script has no host permission for the CDN, so instead of fetching
  // there we fetch here, turn each response into a blob and hand the browser a
  // synthetic <a download> click. That needs no extra permissions and keeps the
  // cookies off the CDN request (the signature already authorizes it).
  // ---------------------------------------------------------------------------
  var DOWNLOAD_EVENT = 'ofc:download';
  var PROGRESS_EVENT = 'ofc:download-progress';

  // A single file must not spin forever. Without these, a stalled CDN stream
  // leaves the button frozen on 'Downloading 0/1...' with no way out, because
  // `fetch` on a body that never closes never settles. We abort when nothing at
  // all arrives for a while (`IDLE_TIMEOUT_MS`) or when a file takes absurdly
  // long overall (`ITEM_TIMEOUT_MS`).
  var IDLE_TIMEOUT_MS = 45000;
  var ITEM_TIMEOUT_MS = 20 * 60 * 1000;
  // How often byte progress is reported back, so long videos visibly move
  // instead of appearing frozen.
  var PROGRESS_THROTTLE_MS = 250;

  function reportProgress(detail) {
    dispatch(PROGRESS_EVENT, detail);
  }

  /** Builds a safe filename, avoiding anything the filesystem would reject. */
  function safeFilename(name, fallback) {
    var cleaned = String(name || '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim();
    return cleaned || fallback;
  }

  /** Builds an Error that marks a stalled download. */
  function timeoutError() {
    var e = new Error('Timed out - the download stalled');
    e.name = 'TimeoutError';
    return e;
  }

  /**
   * Resolves/rejects with `promise`, but rejects after `ms`.
   *
   * Racing is what guarantees we always settle: relying on an abort signal
   * alone is not enough, because a stalled body may never reject an in-flight
   * `reader.read()` (and some responses ignore the signal entirely). Without
   * this the button would sit on 'Downloading 0/1...' forever.
   */
  function raceTimeout(promise, ms, onTimeout) {
    var timer;
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        if (typeof onTimeout === 'function') onTimeout();
        reject(timeoutError());
      }, ms);
    });
    return Promise.race([promise, timeout]).then(
      function (value) {
        clearTimeout(timer);
        return value;
      },
      function (err) {
        clearTimeout(timer);
        throw err;
      }
    );
  }

  /**
   * Fetches `url` and resolves to a Blob, never hanging.
   *
   * `onProgress(received, total)` is called (throttled) while the body streams
   * in, so the caller can surface progress for large files. `total` is 0 when
   * the server sends no `Content-Length`. Every network step is bounded: the
   * whole file by ITEM_TIMEOUT_MS and each quiet gap by IDLE_TIMEOUT_MS.
   */
  async function fetchToBlob(url, onProgress) {
    var controller =
      typeof AbortController === 'function' ? new AbortController() : null;
    function abort() {
      if (!controller) return;
      try {
        controller.abort();
      } catch (e) {
        /* ignore */
      }
    }

    try {
      var response = await raceTimeout(
        originalFetch.call(window, url, {
          mode: 'cors',
          credentials: 'omit',
          signal: controller ? controller.signal : undefined,
        }),
        ITEM_TIMEOUT_MS,
        abort
      );
      if (!response || !response.ok) {
        throw new Error('HTTP ' + (response ? response.status : '0'));
      }

      // No streaming support: fall back to a plain blob(), still bounded.
      if (!response.body || typeof response.body.getReader !== 'function') {
        return await raceTimeout(response.blob(), ITEM_TIMEOUT_MS, abort);
      }

      var total = Number(response.headers.get('content-length')) || 0;
      var type = response.headers.get('content-type') || '';
      var reader = response.body.getReader();
      var chunks = [];
      var received = 0;
      var lastReport = 0;

      try {
        while (true) {
          var step = await raceTimeout(reader.read(), IDLE_TIMEOUT_MS, abort);
          if (step.done) break;
          var value = step.value;
          if (value && value.length) {
            chunks.push(value);
            received += value.length;
            var now = Date.now();
            if (onProgress && now - lastReport >= PROGRESS_THROTTLE_MS) {
              lastReport = now;
              onProgress(received, total);
            }
          }
        }
      } catch (e) {
        // Release the stalled connection before propagating.
        try {
          reader.cancel();
        } catch (cancelErr) {
          /* ignore */
        }
        throw e;
      }
      if (onProgress) onProgress(received, total);
      return new Blob(chunks, type ? { type: type } : undefined);
    } finally {
      abort();
    }
  }

  function saveBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    // Give the browser a moment to start the save before revoking the URL.
    setTimeout(function () {
      if (a.parentNode) a.parentNode.removeChild(a);
      URL.revokeObjectURL(url);
    }, 60000);
  }

  async function runDownloads(batchId, items) {
    var total = items.length;
    var saved = 0;
    var failed = 0;

    for (var i = 0; i < total; i++) {
      var item = items[i] || {};
      var filename = safeFilename(item.filename, 'onlyfans-media-' + (i + 1));
      try {
        reportProgress({
          batchId: batchId,
          phase: 'start',
          index: i,
          total: total,
          filename: filename,
        });

        var blob = await fetchToBlob(item.url, function (received, size) {
          reportProgress({
            batchId: batchId,
            phase: 'item-progress',
            index: i,
            total: total,
            received: received,
            size: size,
            saved: saved,
            failed: failed,
          });
        });
        saveBlob(blob, filename);
        saved++;
        reportProgress({
          batchId: batchId,
          phase: 'item-done',
          index: i,
          total: total,
          saved: saved,
          failed: failed,
        });
      } catch (e) {
        failed++;
        var aborted =
          e && (e.name === 'AbortError' || String(e.message || '').indexOf('abort') >= 0);
        reportProgress({
          batchId: batchId,
          phase: 'item-error',
          index: i,
          total: total,
          saved: saved,
          failed: failed,
          message: aborted
            ? 'Timed out - the download stalled'
            : String((e && e.message) || e),
        });
      }
    }

    reportProgress({
      batchId: batchId,
      phase: 'done',
      total: total,
      saved: saved,
      failed: failed,
    });
  }

  document.addEventListener(DOWNLOAD_EVENT, function (event) {
    var detail = parseDetail(event && event.detail);
    if (!detail || !Array.isArray(detail.items) || !detail.items.length) return;
    var batchId = String(detail.batchId || Date.now());
    // Fire and forget; progress is reported back through PROGRESS_EVENT. Guard
    // against an unexpected throw so the button can never be left spinning: a
    // terminal 'done' event is always emitted for this batch.
    Promise.resolve()
      .then(function () {
        return runDownloads(batchId, detail.items);
      })
      .catch(function (e) {
        reportProgress({
          batchId: batchId,
          phase: 'done',
          total: detail.items.length,
          saved: 0,
          failed: detail.items.length,
          message: String((e && e.message) || e),
        });
      });
  });
})();
