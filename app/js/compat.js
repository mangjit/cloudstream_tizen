(function (global) {
  'use strict';

  var STORAGE_PREFIX = 'cs3_tizen_';

  var KEYS = {
    LEFT: 37,
    UP: 38,
    RIGHT: 39,
    DOWN: 40,
    ENTER: 13,
    BACK_TIZEN: 10009,
    BACK_ESC: 27,
    BACK_SPACE: 8,
    PLAY: 415,
    PAUSE: 19,
    PLAY_PAUSE: 10252,
    STOP: 413,
    REWIND: 412,
    FAST_FORWARD: 417,
    PREV: 10232,
    NEXT: 10233,
    RED: 403,
    GREEN: 404,
    YELLOW: 405,
    BLUE: 406
  };

  var DEFAULT_SETTINGS = {
    bridgeUrl: '',
    torrServerUrl: '',
    activeProvider: 'OpenMovies',
    playerEngine: 'auto',
    subSize: 44,
    subBg: 'semi',
    seekStepSec: 10,
    tmdbKey: '',
    syncToken: ''
  };

  function isTizenEnv() {
    return typeof global.tizen !== 'undefined';
  }

  function hasAVPlay() {
    return typeof global.webapis !== 'undefined' &&
      global.webapis &&
      typeof global.webapis.avplay !== 'undefined';
  }

  function registerTizenKeys() {
    if (!isTizenEnv() || !global.tizen.tvinputdevice) {
      return;
    }
    var keyNames = [
      'MediaPlay', 'MediaPause', 'MediaPlayPause', 'MediaStop',
      'MediaRewind', 'MediaFastForward', 'MediaTrackPrevious', 'MediaTrackNext',
      'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue'
    ];
    try {
      if (typeof global.tizen.tvinputdevice.registerKeyBatch === 'function') {
        global.tizen.tvinputdevice.registerKeyBatch(keyNames);
      } else {
        for (var i = 0; i < keyNames.length; i++) {
          try {
            global.tizen.tvinputdevice.registerKey(keyNames[i]);
          } catch (e) {}
        }
      }
    } catch (err) {
      console.warn('[CSCompat] Key registration warning:', err);
    }
  }

  function exitApp() {
    if (isTizenEnv() && global.tizen.application) {
      try {
        global.tizen.application.getCurrentApplication().exit();
      } catch (e) {}
    }
  }

  function loadJson(key, fallback) {
    try {
      var raw = global.localStorage.getItem(STORAGE_PREFIX + key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch (e) {
      return fallback;
    }
  }

  function saveJson(key, value) {
    try {
      global.localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
    } catch (e) {
      console.warn('[CSCompat] Storage write failed:', e);
    }
  }

  function getSettings() {
    var stored = loadJson('settings', {});
    var merged = {};
    var k;
    for (k in DEFAULT_SETTINGS) {
      if (DEFAULT_SETTINGS.hasOwnProperty(k)) {
        merged[k] = stored.hasOwnProperty(k) ? stored[k] : DEFAULT_SETTINGS[k];
      }
    }
    return merged;
  }

  function updateSettings(patch) {
    var current = getSettings();
    var k;
    for (k in patch) {
      if (patch.hasOwnProperty(k)) {
        current[k] = patch[k];
      }
    }
    saveJson('settings', current);
    return current;
  }

  function getBookmarks() {
    return loadJson('bookmarks', []);
  }

  function isBookmarked(itemUrl) {
    var list = getBookmarks();
    for (var i = 0; i < list.length; i++) {
      if (list[i].url === itemUrl) return true;
    }
    return false;
  }

  function toggleBookmark(item) {
    var list = getBookmarks();
    var out = [];
    var removed = false;
    for (var i = 0; i < list.length; i++) {
      if (list[i].url === item.url) {
        removed = true;
      } else {
        out.push(list[i]);
      }
    }
    if (!removed) {
      out.unshift({
        name: item.name,
        url: item.url,
        apiName: item.apiName || 'OpenMovies',
        type: item.type || 'Movie',
        year: item.year || '',
        posterUrl: item.posterUrl || '',
        backdropUrl: item.backdropUrl || '',
        savedAt: Date.now()
      });
    }
    saveJson('bookmarks', out.slice(0, 120));
    return !removed;
  }

  function getWatchHistory() {
    return loadJson('history', []);
  }

  function saveWatchProgress(entry) {
    var list = getWatchHistory();
    var out = [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].url !== entry.url) {
        out.push(list[i]);
      }
    }
    out.unshift({
      name: entry.name,
      url: entry.url,
      episodeTitle: entry.episodeTitle || '',
      dataUrl: entry.dataUrl || entry.url,
      apiName: entry.apiName || 'OpenMovies',
      type: entry.type || 'Movie',
      posterUrl: entry.posterUrl || '',
      backdropUrl: entry.backdropUrl || '',
      positionMs: entry.positionMs || 0,
      durationMs: entry.durationMs || 0,
      updatedAt: Date.now()
    });
    saveJson('history', out.slice(0, 60));
  }

  function getResumePosition(dataUrl) {
    var list = getWatchHistory();
    for (var i = 0; i < list.length; i++) {
      if (list[i].dataUrl === dataUrl || list[i].url === dataUrl) {
        if (list[i].durationMs > 0 && list[i].positionMs / list[i].durationMs > 0.94) {
          return 0;
        }
        return list[i].positionMs || 0;
      }
    }
    return 0;
  }

  function clearWatchHistory() {
    saveJson('history', []);
  }

  function formatTime(ms) {
    if (!ms || ms < 0 || isNaN(ms)) return '00:00';
    var totalSec = Math.floor(ms / 1000);
    var hrs = Math.floor(totalSec / 3600);
    var mins = Math.floor((totalSec % 3600) / 60);
    var secs = totalSec % 60;
    function pad(n) { return n < 10 ? '0' + n : String(n); }
    if (hrs > 0) {
      return hrs + ':' + pad(mins) + ':' + pad(secs);
    }
    return pad(mins) + ':' + pad(secs);
  }

  var toastTimer = null;
  function showToast(msg, durationMs) {
    var el = document.getElementById('tv-toast');
    if (!el) return;
    el.textContent = msg;
    el.style.display = 'block';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.style.display = 'none';
    }, durationMs || 2800);
  }

  function requestJson(url, opts, cb) {
    var xhr = new XMLHttpRequest();
    var method = (opts && opts.method) ? opts.method : 'GET';
    xhr.open(method, url, true);
    xhr.timeout = (opts && opts.timeout) ? opts.timeout : 15000;
    if (opts && opts.headers) {
      for (var h in opts.headers) {
        if (opts.headers.hasOwnProperty(h) && opts.headers[h]) {
          xhr.setRequestHeader(h, opts.headers[h]);
        }
      }
    }
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          cb(null, JSON.parse(xhr.responseText));
        } catch (e) {
          cb(new Error('Invalid JSON response from ' + url));
        }
      } else {
        cb(new Error('HTTP ' + xhr.status + ' from ' + url));
      }
    };
    xhr.ontimeout = function () {
      cb(new Error('Request timed out: ' + url));
    };
    xhr.onerror = function () {
      cb(new Error('Network error: ' + url));
    };
    if (opts && opts.body) {
      xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.send(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));
    } else {
      xhr.send();
    }
  }

  global.CSCompat = {
    KEYS: KEYS,
    isTizenEnv: isTizenEnv,
    hasAVPlay: hasAVPlay,
    registerTizenKeys: registerTizenKeys,
    exitApp: exitApp,
    getSettings: getSettings,
    updateSettings: updateSettings,
    getBookmarks: getBookmarks,
    isBookmarked: isBookmarked,
    toggleBookmark: toggleBookmark,
    getWatchHistory: getWatchHistory,
    saveWatchProgress: saveWatchProgress,
    getResumePosition: getResumePosition,
    clearWatchHistory: clearWatchHistory,
    formatTime: formatTime,
    showToast: showToast,
    requestJson: requestJson
  };
})(window);
