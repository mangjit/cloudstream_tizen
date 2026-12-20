(function (global) {
  'use strict';

  /**
   * CloudStream MainAPI Client for Tizen 5.5
   * Talks to the local TizenBrew Node.js service (http://127.0.0.1:8890),
   * forwarding X-Bridge-Url when a LAN Companion Bridge is configured.
   */
  var SERVICE_BASE = 'http://127.0.0.1:8890';
  var serviceOnline = false;

  // Offline fallback catalog if running index.html directly without the TizenBrew service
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
      plot: 'A lonely young woman searches for a baby dragon she calls Scales. (Local fallback mode — start TizenBrew service for proxy & bridge support.)',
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

  function getProviders(cb) {
    global.CSCompat.requestJson(SERVICE_BASE + '/api/providers', {
      headers: getHeaders()
    }, function (err, data) {
      if (err || !data || !data.providers) {
        cb(null, [
          { id: 'OpenMovies', name: 'Open Movies (Built-in)', lang: 'en', hasMainPage: true, supportedTypes: ['Movie', 'TvSeries'], source: 'builtin' }
        ]);
        return;
      }
      cb(null, data.providers);
    });
  }

  function getMainPage(providerId, cb) {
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
    var url = SERVICE_BASE + '/api/search?provider=' + encodeURIComponent(providerId || 'OpenMovies') +
      '&q=' + encodeURIComponent(query || '');
    global.CSCompat.requestJson(url, { headers: getHeaders() }, cb);
  }

  function load(providerId, itemUrl, cb) {
    var url = SERVICE_BASE + '/api/load?provider=' + encodeURIComponent(providerId || 'OpenMovies') +
      '&url=' + encodeURIComponent(itemUrl || '');
    global.CSCompat.requestJson(url, { headers: getHeaders() }, cb);
  }

  function loadLinks(providerId, dataUrl, cb) {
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
    getProviders: getProviders,
    getMainPage: getMainPage,
    search: search,
    load: load,
    loadLinks: loadLinks,
    testBridge: testBridge
  };
})(window);
