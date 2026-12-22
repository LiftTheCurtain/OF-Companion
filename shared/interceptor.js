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
 */
(function () {
  'use strict';

  if (window.__ofcInterceptorInstalled) return;
  window.__ofcInterceptorInstalled = true;

  // e.g. https://onlyfans.com/api2/v2/chats/112075015/messages?limit=10...
  var MESSAGES_RE = /\/api2\/v2\/chats\/(\d+)\/messages(?:[/?]|$)/;
  // e.g. https://onlyfans.com/api2/v2/posts?limit=10      (timeline / feed)
  //      https://onlyfans.com/api2/v2/users/123/posts?... (profile feed)
  var POSTS_RE = /\/api2\/v2\/(?:users\/[^/?]+\/)?posts\/?(?:\?|$)/;

  function dispatch(name, detail) {
    try {
      document.dispatchEvent(new CustomEvent(name, { detail: detail }));
    } catch (e) {
      /* never break the host page */
    }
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
      var promise = originalFetch.apply(this, arguments);
      if (endpoint) {
        promise
          .then(function (response) {
            try {
              // Clone so we never consume the body the app relies on.
              response
                .clone()
                .json()
                .then(function (data) {
                  dispatch(endpoint.event, {
                    chatId: endpoint.chatId,
                    payload: data,
                  });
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
      } catch (e) {
        this.__ofcEndpoint = null;
      }
      return originalOpen.apply(this, arguments);
    };

    XHR.prototype.send = function () {
      var self = this;
      if (this.__ofcEndpoint) {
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
            dispatch(self.__ofcEndpoint.event, {
              chatId: self.__ofcEndpoint.chatId,
              payload: data,
            });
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
  ];

  var ID_ATTR = 'data-ofc-id';
  var VIDEOS_ATTR = 'data-ofc-videos';
  var PRICE_ATTR = 'data-ofc-price';
  var FREE_ATTR = 'data-ofc-free';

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
    if (!durations.length) return false;

    var price = Number(content.price);
    var isFree = content.isFree === true || !(price > 0);
    var signature =
      String(content.id) +
      '|' +
      durations.join(',') +
      '|' +
      (price > 0 ? price : '') +
      '|' +
      (isFree ? '1' : '0');

    // Nothing changed since the last pass - leave the DOM untouched.
    if (node.getAttribute(LAST_ATTR) === signature) return false;

    if (content.id != null) node.setAttribute(ID_ATTR, String(content.id));
    node.setAttribute(VIDEOS_ATTR, JSON.stringify(durations));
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
})();
