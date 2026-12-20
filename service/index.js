'use strict';

/**
 * CloudStream TV — TizenBrew Background Service
 *
 * IMPORTANT: TizenBrew executes serviceFile inside vm.runInContext on Tizen's
 * bundled Node.js runtime (Node v4.4.3 on Tizen 5.5). Therefore this file uses
 * ONLY strict ES5 syntax and Node.js core modules (http, https, url).
 *
 * Local endpoints exposed on http://127.0.0.1:8890:
 *   GET  /health                     - Service liveness & runtime info
 *   GET  /api/providers              - List built-in + companion bridge + addon providers
 *   GET  /api/home?provider=ID       - CloudStream MainAPI.getMainPage equivalent
 *   GET  /api/search?provider=&q=    - CloudStream MainAPI.search equivalent
 *   GET  /api/load?provider=&url=    - CloudStream MainAPI.load equivalent
 *   POST /api/links                  - CloudStream MainAPI.loadLinks equivalent (auto-proxies headers)
 *   POST /api/fetch                  - CORS-free HTTP fetch proxy (for Sync/Subtitles/JSON addons)
 *   GET  /proxy?url=&headers=        - Streaming HTTP/HTTPS proxy (injects Referer/UA/Cookie for AVPlay)
 *   GET  /proxy/m3u8?url=&headers=   - HLS playlist rewriter routing keys & segments through /proxy
 */

var http = require('http');
var https = require('https');
var urlMod = require('url');

var SERVICE_PORT = 8890;
var SERVICE_HOST = '127.0.0.1';
var MAX_REDIRECTS = 5;

// Built-in public-domain catalog (Blender Open Movies & HLS reference streams)
// so CloudStream TV is immediately usable and testable on Tizen 5.5 without external servers.
var DEMO_CATALOG = [
  {
    id: 'big-buck-bunny',
    name: 'Big Buck Bunny',
    url: 'demo://big-buck-bunny',
    apiName: 'OpenMovies',
    type: 'Movie',
    year: 2008,
    duration: 10,
    rating: 8.2,
    posterUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/c/c5/Big_buck_bunny_poster_big.jpg/440px-Big_buck_bunny_poster_big.jpg',
    backdropUrl: 'https://peach.blender.org/wp-content/uploads/title_anouncement.jpg',
    plot: 'A giant, gentle rabbit deals with three bullying rodents in this Blender Foundation open-source animated short film.',
    tags: ['Animation', 'Comedy', 'Open Movie', '1080p'],
    links: [
      {
        name: 'HLS Adaptive (Mux Test Stream)',
        source: 'OpenMovies',
        url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
        referer: '',
        headers: {},
        quality: 1080,
        type: 'M3U8'
      },
      {
        name: 'MP4 Direct 1080p (Google Cloud)',
        source: 'OpenMovies',
        url: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4',
        referer: '',
        headers: {},
        quality: 1080,
        type: 'VIDEO'
      }
    ],
    subtitles: []
  },
  {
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
    plot: 'A lonely young woman searches for a baby dragon she calls Scales in a richly detailed fantasy world.',
    tags: ['Fantasy', 'Adventure', 'Open Movie', 'HLS'],
    links: [
      {
        name: 'HLS Multi-Audio/Subtitles (Bitmovin)',
        source: 'OpenMovies',
        url: 'https://bitdash-a.akamaihd.net/content/sintel/hls/playlist.m3u8',
        referer: '',
        headers: {},
        quality: 1080,
        type: 'M3U8'
      },
      {
        name: 'MP4 Direct (Google Cloud)',
        source: 'OpenMovies',
        url: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Sintel.mp4',
        referer: '',
        headers: {},
        quality: 720,
        type: 'VIDEO'
      }
    ],
    subtitles: []
  },
  {
    id: 'tears-of-steel',
    name: 'Tears of Steel',
    url: 'demo://tears-of-steel',
    apiName: 'OpenMovies',
    type: 'Movie',
    year: 2012,
    duration: 12,
    rating: 7.9,
    posterUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/7/70/Tears_of_Steel_poster.jpg/440px-Tears_of_Steel_poster.jpg',
    backdropUrl: 'https://mango.blender.org/wp-content/uploads/2012/09/01_thom_celia_bridge.jpg',
    plot: 'In a dystopian Amsterdam, a group of warriors and scientists attempt to reverse a destructive robotic takeover.',
    tags: ['Sci-Fi', 'Action', 'Open Movie', '1080p'],
    links: [
      {
        name: 'HLS Adaptive (Unified Streaming)',
        source: 'OpenMovies',
        url: 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8',
        referer: '',
        headers: {},
        quality: 1080,
        type: 'M3U8'
      },
      {
        name: 'MP4 Direct (Google Cloud)',
        source: 'OpenMovies',
        url: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4',
        referer: '',
        headers: {},
        quality: 720,
        type: 'VIDEO'
      }
    ],
    subtitles: []
  },
  {
    id: 'elephants-dream',
    name: 'Elephants Dream',
    url: 'demo://elephants-dream',
    apiName: 'OpenMovies',
    type: 'TvSeries',
    year: 2006,
    duration: 11,
    rating: 7.4,
    posterUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/0/0c/Elephants_Dream_poster.jpg/440px-Elephants_Dream_poster.jpg',
    backdropUrl: 'https://orange.blender.org/wp-content/themes/orange/images/media/gallery/s1_proog.jpg',
    plot: 'Two strange characters explore a surreal, seemingly infinite mechanical world. Structured here as a multi-chapter series to test season/episode TV navigation.',
    tags: ['Sci-Fi', 'Surreal', 'Series Demo'],
    episodes: [
      {
        name: 'Chapter 1: The Machine',
        season: 1,
        episode: 1,
        data: 'demo://elephants-dream/ep1',
        description: 'Proog introduces Emo to the vast surreal machine.',
        posterUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/0/0c/Elephants_Dream_poster.jpg/440px-Elephants_Dream_poster.jpg'
      },
      {
        name: 'Chapter 2: The Wires',
        season: 1,
        episode: 2,
        data: 'demo://elephants-dream/ep2',
        description: 'Tensions rise as Emo questions Proog\'s reality.',
        posterUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/0/0c/Elephants_Dream_poster.jpg/440px-Elephants_Dream_poster.jpg'
      }
    ],
    links: [
      {
        name: 'MP4 Direct (Google Cloud)',
        source: 'OpenMovies',
        url: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4',
        referer: '',
        headers: {},
        quality: 720,
        type: 'VIDEO'
      }
    ],
    subtitles: []
  }
];

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Bridge-Url');
}

function sendJson(res, statusCode, payload) {
  setCorsHeaders(res);
  var body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readRequestBody(req, maxBytes, cb) {
  var chunks = [];
  var total = 0;
  var done = false;
  req.on('data', function (chunk) {
    if (done) return;
    total += chunk.length;
    if (total > maxBytes) {
      done = true;
      cb(new Error('Request body too large'));
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', function () {
    if (done) return;
    done = true;
    cb(null, Buffer.concat(chunks).toString('utf8'));
  });
  req.on('error', function (err) {
    if (done) return;
    done = true;
    cb(err);
  });
}

function parseHeadersParam(raw) {
  if (!raw) return {};
  try {
    var decoded = new Buffer(raw, 'base64').toString('utf8');
    var parsed = JSON.parse(decoded);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    try {
      var direct = JSON.parse(raw);
      return direct && typeof direct === 'object' ? direct : {};
    } catch (e2) {
      return {};
    }
  }
}

function encodeHeadersParam(obj) {
  if (!obj) return '';
  return new Buffer(JSON.stringify(obj), 'utf8').toString('base64');
}

function isAllowedTargetUrl(targetUrl) {
  if (!targetUrl || typeof targetUrl !== 'string') return false;
  var parsed = urlMod.parse(targetUrl);
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

function performHttpRequest(options, bodyStr, redirectCount, cb) {
  if (redirectCount > MAX_REDIRECTS) {
    cb(new Error('Too many redirects'));
    return;
  }
  var parsed = urlMod.parse(options.url);
  var client = parsed.protocol === 'https:' ? https : http;
  var reqHeaders = {};
  var k;
  if (options.headers) {
    for (k in options.headers) {
      if (options.headers.hasOwnProperty(k) && options.headers[k] !== undefined && options.headers[k] !== null) {
        reqHeaders[k] = String(options.headers[k]);
      }
    }
  }
  if (!reqHeaders['User-Agent'] && !reqHeaders['user-agent']) {
    reqHeaders['User-Agent'] = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 5.5) AppleWebKit/537.36 (KHTML, like Gecko) 69.0.3497.106.1/5.5 TV Safari/537.36';
  }
  if (bodyStr && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
    reqHeaders['Content-Length'] = Buffer.byteLength(bodyStr);
  }

  var reqOpts = {
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: parsed.path || '/',
    method: options.method || 'GET',
    headers: reqHeaders,
    rejectUnauthorized: false
  };

  var upstreamReq = client.request(reqOpts, function (upstreamRes) {
    var status = upstreamRes.statusCode || 200;
    if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && upstreamRes.headers.location) {
      upstreamRes.resume();
      var nextUrl = urlMod.resolve(options.url, upstreamRes.headers.location);
      performHttpRequest({
        url: nextUrl,
        method: status === 303 ? 'GET' : (options.method || 'GET'),
        headers: options.headers
      }, status === 303 ? null : bodyStr, redirectCount + 1, cb);
      return;
    }
    cb(null, upstreamRes, options.url);
  });

  upstreamReq.setTimeout(20000, function () {
    upstreamReq.abort();
  });

  upstreamReq.on('error', function (err) {
    cb(err);
  });

  if (bodyStr) {
    upstreamReq.write(bodyStr);
  }
  upstreamReq.end();
}

function handleStreamProxy(req, res, query) {
  var targetUrl = query.url;
  if (!isAllowedTargetUrl(targetUrl)) {
    sendJson(res, 400, { error: 'Invalid or missing target url' });
    return;
  }
  var customHeaders = parseHeadersParam(query.headers);
  if (req.headers.range) {
    customHeaders['Range'] = req.headers.range;
  }

  performHttpRequest({
    url: targetUrl,
    method: req.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: customHeaders
  }, null, 0, function (err, upstreamRes) {
    if (err) {
      sendJson(res, 502, { error: 'Upstream proxy error: ' + err.message });
      return;
    }
    setCorsHeaders(res);
    var outHeaders = {};
    var passthrough = [
      'content-type', 'content-length', 'content-range',
      'accept-ranges', 'etag', 'last-modified', 'cache-control'
    ];
    var i, h;
    for (i = 0; i < passthrough.length; i++) {
      h = passthrough[i];
      if (upstreamRes.headers[h]) {
        outHeaders[h] = upstreamRes.headers[h];
      }
    }
    res.writeHead(upstreamRes.statusCode || 200, outHeaders);
    if (req.method === 'HEAD') {
      upstreamRes.resume();
      res.end();
      return;
    }
    upstreamRes.pipe(res);
    req.on('close', function () {
      upstreamRes.destroy();
    });
  });
}

function rewriteM3u8Content(content, baseUrl, encodedHeaders) {
  var lines = content.split(/\r?\n/);
  var out = [];
  var i, line, trimmed, resolved, isNestedPlaylist;

  function makeProxyUrl(absUrl, nested) {
    var route = nested ? '/proxy/m3u8' : '/proxy';
    var q = '?url=' + encodeURIComponent(absUrl);
    if (encodedHeaders) {
      q += '&headers=' + encodeURIComponent(encodedHeaders);
    }
    return 'http://' + SERVICE_HOST + ':' + SERVICE_PORT + route + q;
  }

  for (i = 0; i < lines.length; i++) {
    line = lines[i];
    trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }
    if (trimmed.charAt(0) === '#') {
      // Rewrite URI="..." attributes inside #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA
      if (trimmed.indexOf('URI="') >= 0) {
        line = line.replace(/URI="([^"]+)"/g, function (_m, uriVal) {
          var absUri = urlMod.resolve(baseUrl, uriVal);
          var nested = absUri.indexOf('.m3u8') >= 0;
          return 'URI="' + makeProxyUrl(absUri, nested) + '"';
        });
      }
      out.push(line);
    } else {
      resolved = urlMod.resolve(baseUrl, trimmed);
      isNestedPlaylist = resolved.indexOf('.m3u8') >= 0;
      out.push(makeProxyUrl(resolved, isNestedPlaylist));
    }
  }
  return out.join('\n');
}

function handleM3u8Proxy(req, res, query) {
  var targetUrl = query.url;
  if (!isAllowedTargetUrl(targetUrl)) {
    sendJson(res, 400, { error: 'Invalid or missing m3u8 url' });
    return;
  }
  var customHeaders = parseHeadersParam(query.headers);
  var encodedHeaders = query.headers || '';

  performHttpRequest({
    url: targetUrl,
    method: 'GET',
    headers: customHeaders
  }, null, 0, function (err, upstreamRes, finalUrl) {
    if (err) {
      sendJson(res, 502, { error: 'Upstream M3U8 error: ' + err.message });
      return;
    }
    var chunks = [];
    upstreamRes.on('data', function (c) { chunks.push(c); });
    upstreamRes.on('end', function () {
      var text = Buffer.concat(chunks).toString('utf8');
      var rewritten = rewriteM3u8Content(text, finalUrl || targetUrl, encodedHeaders);
      setCorsHeaders(res);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Content-Length': Buffer.byteLength(rewritten)
      });
      res.end(rewritten);
    });
    upstreamRes.on('error', function (rErr) {
      sendJson(res, 502, { error: rErr.message });
    });
  });
}

function forwardToBridge(bridgeBaseUrl, pathAndQuery, method, bodyStr, res) {
  var cleanBase = bridgeBaseUrl.replace(/\/+$/, '');
  var target = cleanBase + pathAndQuery;
  if (!isAllowedTargetUrl(target)) {
    sendJson(res, 400, { error: 'Invalid bridge URL' });
    return;
  }
  var headers = { 'Accept': 'application/json' };
  if (bodyStr) {
    headers['Content-Type'] = 'application/json';
  }
  performHttpRequest({
    url: target,
    method: method,
    headers: headers
  }, bodyStr, 0, function (err, upstreamRes) {
    if (err) {
      sendJson(res, 502, { error: 'Companion Bridge unreachable: ' + err.message });
      return;
    }
    var chunks = [];
    upstreamRes.on('data', function (c) { chunks.push(c); });
    upstreamRes.on('end', function () {
      var raw = Buffer.concat(chunks).toString('utf8');
      setCorsHeaders(res);
      res.writeHead(upstreamRes.statusCode || 200, {
        'Content-Type': upstreamRes.headers['content-type'] || 'application/json; charset=utf-8'
      });
      res.end(raw);
    });
  });
}

function wrapLinksForTizen(links) {
  var out = [];
  var i, item, copy, headers, needsProxy, encoded, route;
  for (i = 0; i < links.length; i++) {
    item = links[i];
    copy = {
      name: item.name,
      source: item.source,
      url: item.url,
      directUrl: item.url,
      referer: item.referer || '',
      headers: item.headers || {},
      quality: item.quality || 0,
      type: item.type || 'VIDEO'
    };
    headers = {};
    var k;
    for (k in copy.headers) {
      if (copy.headers.hasOwnProperty(k)) {
        headers[k] = copy.headers[k];
      }
    }
    if (copy.referer && !headers['Referer'] && !headers['referer']) {
      headers['Referer'] = copy.referer;
    }
    needsProxy = Object.keys(headers).length > 0;
    if (needsProxy && isAllowedTargetUrl(copy.url)) {
      encoded = encodeHeadersParam(headers);
      route = (copy.type === 'M3U8' || copy.url.indexOf('.m3u8') >= 0) ? '/proxy/m3u8' : '/proxy';
      copy.url = 'http://' + SERVICE_HOST + ':' + SERVICE_PORT + route +
        '?url=' + encodeURIComponent(copy.url) +
        '&headers=' + encodeURIComponent(encoded);
      copy.proxied = true;
    }
    out.push(copy);
  }
  return out;
}

function findDemoItem(itemUrl) {
  var i;
  for (i = 0; i < DEMO_CATALOG.length; i++) {
    if (itemUrl.indexOf(DEMO_CATALOG[i].url) === 0) {
      return DEMO_CATALOG[i];
    }
  }
  return null;
}

function toSearchResponse(item) {
  return {
    name: item.name,
    url: item.url,
    apiName: item.apiName,
    type: item.type,
    year: item.year,
    posterUrl: item.posterUrl,
    backdropUrl: item.backdropUrl,
    rating: item.rating,
    quality: item.tags && item.tags.length ? item.tags[item.tags.length - 1] : 'HD'
  };
}

function handleRequest(req, res) {
  if (req.method === 'OPTIONS') {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  var parsed = urlMod.parse(req.url, true);
  var pathname = parsed.pathname || '/';
  var query = parsed.query || {};
  var bridgeUrl = req.headers['x-bridge-url'] || query.bridge || '';

  if (pathname === '/health') {
    sendJson(res, 200, {
      ok: true,
      service: 'cloudstream-tizenbrew',
      version: '1.0.0',
      nodeVersion: process.version,
      port: SERVICE_PORT
    });
    return;
  }

  if (pathname === '/proxy') {
    handleStreamProxy(req, res, query);
    return;
  }

  if (pathname === '/proxy/m3u8') {
    handleM3u8Proxy(req, res, query);
    return;
  }

  if (pathname === '/api/fetch' && req.method === 'POST') {
    readRequestBody(req, 512 * 1024, function (err, rawBody) {
      if (err) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      var payload;
      try {
        payload = JSON.parse(rawBody || '{}');
      } catch (e) {
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return;
      }
      if (!isAllowedTargetUrl(payload.url)) {
        sendJson(res, 400, { error: 'Invalid target URL' });
        return;
      }
      var bodyOut = payload.body ? (typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body)) : null;
      performHttpRequest({
        url: payload.url,
        method: payload.method || 'GET',
        headers: payload.headers || {}
      }, bodyOut, 0, function (reqErr, upRes) {
        if (reqErr) {
          sendJson(res, 502, { error: reqErr.message });
          return;
        }
        var chunks = [];
        upRes.on('data', function (c) { chunks.push(c); });
        upRes.on('end', function () {
          sendJson(res, 200, {
            status: upRes.statusCode || 200,
            headers: upRes.headers,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      });
    });
    return;
  }

  // Forward MainAPI routes to a LAN Companion Bridge when configured and provider != OpenMovies
  var providerId = query.provider || 'OpenMovies';
  if (bridgeUrl && providerId !== 'OpenMovies' && pathname.indexOf('/api/') === 0) {
    if (req.method === 'POST') {
      readRequestBody(req, 512 * 1024, function (err, rawBody) {
        if (err) {
          sendJson(res, 400, { error: err.message });
          return;
        }
        forwardToBridge(bridgeUrl, req.url, 'POST', rawBody, res);
      });
    } else {
      forwardToBridge(bridgeUrl, req.url, 'GET', null, res);
    }
    return;
  }

  if (pathname === '/api/providers') {
    var builtIn = [
      {
        id: 'OpenMovies',
        name: 'Open Movies (Built-in)',
        lang: 'en',
        hasMainPage: true,
        supportedTypes: ['Movie', 'TvSeries'],
        source: 'builtin'
      }
    ];
    if (bridgeUrl) {
      forwardToBridge(bridgeUrl, '/api/providers', 'GET', null, res);
      return;
    }
    sendJson(res, 200, { providers: builtIn });
    return;
  }

  if (pathname === '/api/home') {
    var movies = [];
    var series = [];
    var allItems = [];
    var i;
    for (i = 0; i < DEMO_CATALOG.length; i++) {
      var sr = toSearchResponse(DEMO_CATALOG[i]);
      allItems.push(sr);
      if (DEMO_CATALOG[i].type === 'TvSeries') {
        series.push(sr);
      } else {
        movies.push(sr);
      }
    }
    sendJson(res, 200, {
      provider: 'OpenMovies',
      featured: DEMO_CATALOG[1],
      items: [
        { name: 'Featured Open Movies (HLS & 1080p)', list: allItems },
        { name: 'Animated & Sci-Fi Shorts', list: movies },
        { name: 'Series / Multi-Chapter Demo', list: series }
      ]
    });
    return;
  }

  if (pathname === '/api/search') {
    var q = String(query.q || '').toLowerCase().trim();
    var matches = [];
    var j, item;
    for (j = 0; j < DEMO_CATALOG.length; j++) {
      item = DEMO_CATALOG[j];
      if (!q || item.name.toLowerCase().indexOf(q) >= 0 || item.plot.toLowerCase().indexOf(q) >= 0) {
        matches.push(toSearchResponse(item));
      }
    }
    sendJson(res, 200, { query: query.q || '', results: matches });
    return;
  }

  if (pathname === '/api/load') {
    var found = findDemoItem(query.url || '');
    if (!found) {
      sendJson(res, 404, { error: 'Item not found' });
      return;
    }
    sendJson(res, 200, {
      name: found.name,
      url: found.url,
      apiName: found.apiName,
      type: found.type,
      year: found.year,
      duration: found.duration,
      rating: found.rating,
      posterUrl: found.posterUrl,
      backdropUrl: found.backdropUrl,
      plot: found.plot,
      tags: found.tags,
      episodes: found.episodes || null,
      dataUrl: found.url
    });
    return;
  }

  if (pathname === '/api/links' && req.method === 'POST') {
    readRequestBody(req, 128 * 1024, function (err, rawBody) {
      if (err) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      var body = {};
      try {
        body = JSON.parse(rawBody || '{}');
      } catch (e) {
        sendJson(res, 400, { error: 'Invalid JSON' });
        return;
      }
      var item = findDemoItem(body.data || body.url || '');
      if (!item) {
        sendJson(res, 404, { error: 'No links for item' });
        return;
      }
      sendJson(res, 200, {
        links: wrapLinksForTizen(item.links || []),
        subtitles: item.subtitles || []
      });
    });
    return;
  }

  sendJson(res, 404, { error: 'Not found: ' + pathname });
}

var server = http.createServer(handleRequest);
server.on('error', function (err) {
  if (err && err.code === 'EADDRINUSE') {
    console.log('[CloudStream Service] Already listening on ' + SERVICE_HOST + ':' + SERVICE_PORT);
  } else {
    console.error('[CloudStream Service] Error:', err);
  }
});

server.listen(SERVICE_PORT, SERVICE_HOST, function () {
  console.log('[CloudStream Service] Running on http://' + SERVICE_HOST + ':' + SERVICE_PORT + ' (Node ' + process.version + ')');
});
