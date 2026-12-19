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
})();
