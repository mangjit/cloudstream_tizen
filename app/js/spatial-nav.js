(function (global) {
  'use strict';

  /**
   * 2D Spatial Navigation Engine for Samsung Tizen 5.5 D-Pad Remotes
   * - Chromium M69 safe (ES5/ES6 subset without optional chaining or nullish coalescing)
   * - Scopes focus automatically to active layer: Modal > Player HUD > Active Screen + Rail
   */
  var currentEl = null;
  var onFocusChanged = null;

  function isVisible(el) {
    if (!el || el.disabled) return false;
    var rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function getActiveScopeElements() {
    var modal = document.getElementById('tv-modal');
    if (modal && modal.style.display !== 'none') {
      return toVisibleArray(modal.querySelectorAll('.focusable'));
    }
    var player = document.getElementById('player-overlay');
    if (player && player.style.display !== 'none') {
      return toVisibleArray(player.querySelectorAll('.focusable'));
    }
    var activeScreen = document.querySelector('.screen.active');
    var list = [];
    var rail = document.getElementById('nav-rail');
    // On details screen, keep focus inside details so Back exits cleanly
    if (activeScreen && activeScreen.id !== 'screen-details' && rail) {
      list = list.concat(toVisibleArray(rail.querySelectorAll('.focusable')));
    }
    if (activeScreen) {
      list = list.concat(toVisibleArray(activeScreen.querySelectorAll('.focusable')));
    }
    return list;
  }

  function toVisibleArray(nodeList) {
    var arr = [];
    for (var i = 0; i < nodeList.length; i++) {
      if (isVisible(nodeList[i])) {
        arr.push(nodeList[i]);
      }
    }
    return arr;
  }

  function focusElement(el, preventScroll) {
    if (!el || !isVisible(el)) return false;
    if (currentEl && currentEl !== el) {
      currentEl.classList.remove('tv-focused');
      if (currentEl.tagName === 'INPUT') {
        currentEl.blur();
      }
    }
    currentEl = el;
    currentEl.classList.add('tv-focused');

    if (currentEl.tagName !== 'INPUT') {
      try {
        currentEl.focus();
      } catch (e) {}
    }

    if (!preventScroll) {
      scrollElementIntoView(currentEl);
    }
    if (typeof onFocusChanged === 'function') {
      onFocusChanged(currentEl);
    }
    return true;
  }

  function scrollElementIntoView(el) {
    try {
      // Horizontal row scroller alignment
      var parent = el.parentElement;
      if (parent && parent.classList && parent.classList.contains('row-scroller')) {
        var elLeft = el.offsetLeft;
        var targetLeft = elLeft - 48;
        parent.scrollLeft = targetLeft > 0 ? targetLeft : 0;
      }
      // Vertical screen alignment
      var screen = el.closest ? el.closest('.screen') : null;
      if (screen) {
        var sRect = screen.getBoundingClientRect();
        var eRect = el.getBoundingClientRect();
        if (eRect.bottom > sRect.bottom - 48) {
          screen.scrollTop += (eRect.bottom - sRect.bottom) + 90;
        } else if (eRect.top < sRect.top + 48) {
          screen.scrollTop -= (sRect.top - eRect.top) + 90;
        }
      }
    } catch (e) {}
  }

  function findNextCandidate(fromEl, dir) {
    var candidates = getActiveScopeElements();
    if (!candidates.length) return null;
    if (!fromEl || candidates.indexOf(fromEl) === -1) {
      return candidates[0];
    }

    var a = fromEl.getBoundingClientRect();
    var ax = a.left + a.width / 2;
    var ay = a.top + a.height / 2;
    var best = null;
    var bestScore = Infinity;

    for (var i = 0; i < candidates.length; i++) {
      var cand = candidates[i];
      if (cand === fromEl) continue;
      var b = cand.getBoundingClientRect();
      var bx = b.left + b.width / 2;
      var by = b.top + b.height / 2;
      var dx = bx - ax;
      var dy = by - ay;

      var primary = 0;
      var secondary = 0;
      var inDir = false;

      if (dir === 'left' && dx < -6) {
        inDir = true;
        primary = -dx;
        secondary = Math.abs(dy);
      } else if (dir === 'right' && dx > 6) {
        inDir = true;
        primary = dx;
        secondary = Math.abs(dy);
      } else if (dir === 'up' && dy < -6) {
        inDir = true;
        primary = -dy;
        secondary = Math.abs(dx);
      } else if (dir === 'down' && dy > 6) {
        inDir = true;
        primary = dy;
        secondary = Math.abs(dx);
      }

      if (!inDir) continue;

      // Penalize off-axis drift so rows and columns feel crisp and predictable on TV
      var score = primary + secondary * 2.6;
      if (score < bestScore) {
        bestScore = score;
        best = cand;
      }
    }
    return best;
  }

  function move(dir) {
    var next = findNextCandidate(currentEl, dir);
    if (next) {
      focusElement(next);
      return true;
    }
    return false;
  }

  function focusFirstIn(container) {
    if (!container) return false;
    var items = toVisibleArray(container.querySelectorAll('.focusable'));
    if (items.length) {
      return focusElement(items[0]);
    }
    return false;
  }

  function getCurrent() {
    return currentEl;
  }

  function setFocusListener(fn) {
    onFocusChanged = fn;
  }

  global.SpatialNav = {
    focusElement: focusElement,
    focusFirstIn: focusFirstIn,
    move: move,
    getCurrent: getCurrent,
    setFocusListener: setFocusListener
  };
})(window);
