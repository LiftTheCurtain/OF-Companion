/**
 * OnlyFans Companion - page-world interceptor (MAIN world).
 *
 * Injected into the page context by content.js. It transparently wraps
 * `window.fetch` and `XMLHttpRequest` so that responses from the chat
 * messages endpoint are re-broadcast to the isolated-world content script
 * through a CustomEvent. This avoids re-issuing signed API requests and
 * keeps the extension perfectly in sync with what the site renders.
 */
(function () {
  'use strict';

  if (window.__ofcInterceptorInstalled) return;
  window.__ofcInterceptorInstalled = true;

  // e.g. https://onlyfans.com/api2/v2/chats/112075015/messages?limit=10...
  var MESSAGES_RE = /\/api2\/v2\/chats\/(\d+)\/messages(?:[/?]|$)/;

  function notify(chatId, payload) {
    try {
      document.dispatchEvent(
        new CustomEvent('ofc:messages', {
          detail: { chatId: chatId, payload: payload },
        })
      );
    } catch (e) {
      /* never break the host page */
    }
  }

  function matchChatId(url) {
    if (typeof url !== 'string') return null;
    var m = MESSAGES_RE.exec(url);
    return m ? m[1] : null;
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
      var chatId = matchChatId(url);
      var promise = originalFetch.apply(this, arguments);
      if (chatId) {
        promise
          .then(function (response) {
            try {
              // Clone so we never consume the body the app relies on.
              response
                .clone()
                .json()
                .then(function (data) {
                  notify(chatId, data);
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
        this.__ofcChatId = matchChatId(url);
      } catch (e) {
        this.__ofcChatId = null;
      }
      return originalOpen.apply(this, arguments);
    };

    XHR.prototype.send = function () {
      var self = this;
      if (this.__ofcChatId) {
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
            notify(self.__ofcChatId, data);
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
  // instances (separate JS heap), so a rendered message element cannot always
  // be mapped back to its API message. Fully locked multi-video messages are
  // the worst case: their media URLs are null (no CDN fingerprint), they may
  // carry no caption, and the visible media count differs from the advertised
  // `mediaCount`. Here, in the page world, we read the authoritative message id
  // straight from the component and tag the element with it, giving the content
  // script an exact match key.
  // ---------------------------------------------------------------------------
  var MESSAGE_SELECTOR = '.b-chat__message';
  var ID_ATTR = 'data-ofc-message-id';

  function messageIdFromNode(node) {
    var vm = node.__vue__;
    var depth = 0;
    while (vm && depth++ < 40) {
      var props = vm.props || vm.$props;
      if (props) {
        if (props.message && props.message.id != null) return props.message.id;
        if (props.item && props.item.id != null) return props.item.id;
      }
      vm = vm.parent || vm.$parent;
    }
    return null;
  }

  function annotateNode(node) {
    if (!node || node.nodeType !== 1 || !node.setAttribute) return false;
    if (node.hasAttribute(ID_ATTR)) return false;
    var id = messageIdFromNode(node);
    if (id == null) return false;
    node.setAttribute(ID_ATTR, String(id));
    return true;
  }

  function annotateAll() {
    var nodes;
    try {
      nodes = document.querySelectorAll(
        MESSAGE_SELECTOR + ':not([' + ID_ATTR + '])'
      );
    } catch (e) {
      nodes = document.querySelectorAll(MESSAGE_SELECTOR);
    }
    var changed = false;
    for (var i = 0; i < nodes.length; i++) {
      if (annotateNode(nodes[i])) changed = true;
    }
    // Nudge the content script to rescan now that fresh ids are available.
    if (changed) {
      try {
        document.dispatchEvent(new CustomEvent('ofc:dom'));
      } catch (e) {
        /* never break the host page */
      }
    }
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
