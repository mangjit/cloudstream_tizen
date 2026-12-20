(function (global) {
  'use strict';

  /**
   * Unified CloudStream MainAPI Client for Tizen 5.5
   * Combines three provider sources transparently:
   *   1. Built-in OpenMovies (via TizenBrew service :8890 or offline fallback)
   *   2. Direct On-TV Repos (Addon manifest.json, M3U playlists, JSON repos via CSRepoEngine)
   *   3. LAN Companion Bridge Server (when configured via X-Bridge-Url)
   */
  var SERVICE_BASE = 'http://127.0.0.1:8890';
  var serviceOnline = false;

  var FALLBACK_HOME = {
    provider: 'OpenMovies',
    featured: {
      id: 'sintel',
      name: 'Sintel',
      url: 'demo://sintel',
      apiName: 'OpenMovies',
      type: 'Movie',
      year: 2010,
      duration: 15,
      rating: 8.6,
      posterUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/8/8f/Sintel_poster.jpg/440px-Sintel_poster.jpg',
      backdropUrl: 'https://durian.blender.org/wp-content/uploads/2010/09/sintel_wallpaper_1920.jpg',
      plot: 'A lonely young woman searches for a baby dragon she calls Scales. (Local fallback mode.)',
      tags: ['Fantasy', 'Open Movie', 'HLS']
    },
    items: [
      {
        name: 'Featured Open Movies (Direct Fallback)',
        list: [
          {
            name: 'Big Buck Bunny',
            url: 'demo://big-buck-bunny',
            apiName: 'OpenMovies',
            type: 'Movie',
            year: 2008,
            posterUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/c/c5/Big_buck_bunny_poster_big.jpg/440px-Big_buck_bunny_poster_big.jpg',
            backdropUrl: 'https://peach.blender.org/wp-content/uploads/title_anouncement.jpg',
            quality: '1080p'
          },
          {
            name: 'Sintel',
            url: 'demo://sintel',
            apiName: 'OpenMovies',
            type: 'Movie',
            year: 2010,
            posterUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/8/8f/Sintel_poster.jpg/440px-Sintel_poster.jpg',
            backdropUrl: 'https://durian.blender.org/wp-content/uploads/2010/09/sintel_wallpaper_1920.jpg',
            quality: 'HLS'
          }
        ]
      }
    ]
  };

  function getHeaders() {
    var settings = global.CSCompat.getSettings();
    var headers = {};
    if (settings.bridgeUrl) {
      headers['X-Bridge-Url'] = settings.bridgeUrl;
    }
    return headers;
  }

  function checkHealth(cb) {
    global.CSCompat.requestJson(SERVICE_BASE + '/health', { timeout: 3500 }, function (err, data) {
      if (!err && data && data.ok) {
        serviceOnline = true;
        cb(null, data);
      } else {
        serviceOnline = false;
        cb(err || new Error('Service offline'));
      }
    });
  }

  function isServiceOnline() {
    return serviceOnline;
  }

  function proxyFetch(targetUrl, cb) {
    if (serviceOnline) {
      global.CSCompat.requestJson(SERVICE_BASE + '/api/fetch', {
        method: 'POST',
        timeout: 20000,
        body: { url: targetUrl, method: 'GET' }
      }, cb);
      return;
    }
    // Fallback direct XHR if running outside TizenBrew
    var xhr = new XMLHttpRequest();
    xhr.open('GET', targetUrl, true);
    xhr.timeout = 15000;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      cb(null, { status: xhr.status, body: xhr.responseText || '' });
    };
    xhr.onerror = function () { cb(new Error('Network/CORS error fetching ' + targetUrl)); };
    xhr.ontimeout = function () { cb(new Error('Timed out fetching ' + targetUrl)); };
    xhr.send();
  }

  function getDirectRepo(providerId) {
    if (!global.CSRepoEngine || !providerId) return null;
    return global.CSRepoEngine.getRepoById(providerId);
  }

  function getProviders(cb) {
    var directRepos = global.CSRepoEngine ? global.CSRepoEngine.loadRepos() : [];
    var mappedDirect = [];
    for (var i = 0; i < directRepos.length; i++) {
      mappedDirect.push({
        id: directRepos[i].id,
        name: directRepos[i].name + ' [' + directRepos[i].kind.toUpperCase() + ']',
        lang: directRepos[i].lang || 'en',
        hasMainPage: true,
        supportedTypes: directRepos[i].supportedTypes || ['Movie'],
        source: 'direct'
      });
    }

    global.CSCompat.requestJson(SERVICE_BASE + '/api/providers', {
      headers: getHeaders()
    }, function (err, data) {
      var remoteList = (!err && data && Array.isArray(data.providers)) ? data.providers : [
        { id: 'OpenMovies', name: 'Open Movies (Built-in)', lang: 'en', hasMainPage: true, supportedTypes: ['Movie', 'TvSeries'], source: 'builtin' }
      ];
      // Ensure Built-in OpenMovies is always available even when a LAN bridge is connected
      var hasBuiltin = false;
      for (var k = 0; k < remoteList.length; k++) {
        if (remoteList[k].id === 'OpenMovies') { hasBuiltin = true; break; }
      }
      if (!hasBuiltin) {
        remoteList.push({
          id: 'OpenMovies',
          name: 'Open Movies (Built-in)',
          lang: 'en',
          hasMainPage: true,
          supportedTypes: ['Movie', 'TvSeries'],
          source: 'builtin'
        });
      }
      cb(null, mappedDirect.concat(remoteList));
    });
  }

  function getMainPage(providerId, cb) {
    var direct = getDirectRepo(providerId);
    if (direct) {
      global.CSRepoEngine.getMainPage(direct, cb);
      return;
    }
    var url = SERVICE_BASE + '/api/home?provider=' + encodeURIComponent(providerId || 'OpenMovies');
    global.CSCompat.requestJson(url, { headers: getHeaders() }, function (err, data) {
      if (err) {
        if (!providerId || providerId === 'OpenMovies') {
          cb(null, FALLBACK_HOME);
        } else {
          cb(err);
        }
        return;
      }
      cb(null, data);
    });
  }

  function search(providerId, query, cb) {
    var direct = getDirectRepo(providerId);
    if (direct) {
      global.CSRepoEngine.search(direct, query, cb);
      return;
    }
    var url = SERVICE_BASE + '/api/search?provider=' + encodeURIComponent(providerId || 'OpenMovies') +
      '&q=' + encodeURIComponent(query || '');
    global.CSCompat.requestJson(url, { headers: getHeaders() }, cb);
  }

  function load(providerId, itemUrl, cb) {
    var direct = getDirectRepo(providerId);
    if (direct) {
      global.CSRepoEngine.load(direct, itemUrl, cb);
      return;
    }
    var url = SERVICE_BASE + '/api/load?provider=' + encodeURIComponent(providerId || 'OpenMovies') +
      '&url=' + encodeURIComponent(itemUrl || '');
    global.CSCompat.requestJson(url, { headers: getHeaders() }, cb);
  }

  function loadLinks(providerId, dataUrl, cb) {
    var direct = getDirectRepo(providerId);
    if (direct) {
      global.CSRepoEngine.loadLinks(direct, dataUrl, cb);
      return;
    }
    var url = SERVICE_BASE + '/api/links?provider=' + encodeURIComponent(providerId || 'OpenMovies');
    global.CSCompat.requestJson(url, {
      method: 'POST',
      headers: getHeaders(),
      body: { data: dataUrl, url: dataUrl }
    }, cb);
  }

  function testBridge(bridgeUrl, cb) {
    var clean = String(bridgeUrl || '').replace(/\/+$/, '');
    if (!clean) {
      cb(new Error('Empty Bridge URL'));
      return;
    }
    if (serviceOnline) {
      global.CSCompat.requestJson(SERVICE_BASE + '/api/fetch', {
        method: 'POST',
        body: { url: clean + '/api/providers', method: 'GET' }
      }, function (err, res) {
        if (err) {
          cb(err);
          return;
        }
        if (res.status >= 200 && res.status < 300) {
          try {
            cb(null, JSON.parse(res.body));
          } catch (e) {
            cb(new Error('Bridge returned non-JSON response'));
          }
        } else {
          cb(new Error('Bridge HTTP ' + res.status));
        }
      });
    } else {
      global.CSCompat.requestJson(clean + '/api/providers', { timeout: 6000 }, cb);
    }
  }

  global.CSApi = {
    SERVICE_BASE: SERVICE_BASE,
    checkHealth: checkHealth,
    isServiceOnline: isServiceOnline,
    proxyFetch: proxyFetch,
    getProviders: getProviders,
    getMainPage: getMainPage,
    search: search,
    load: load,
    loadLinks: loadLinks,
    testBridge: testBridge
  };
})(window);
