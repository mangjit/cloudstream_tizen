(function (global) {
  'use strict';

  /**
   * Direct On-TV Repository & Addon Engine (Chromium M69 / Tizen 5.5 safe)
   * Supports:
   *   1. Stremio-protocol HTTP Addon Manifests (https://.../manifest.json)
   *   2. M3U / M3U8 Live TV & VOD Playlists (#EXTM3U / #EXTINF + #EXTVLCOPT headers)
   *   3. Custom CloudStream TV JSON Catalog Repos ({ name, items: [...] })
   *
   * Uses the TV's TizenBrew service (http://127.0.0.1:8890/api/fetch & /proxy)
   * for CORS-free fetching and custom-header AVPlay playback.
   */

  var STORAGE_KEY = 'cs3_tizen_direct_repos';
  var m3uCache = {};
  var jsonCache = {};

  function loadRepos() {
    try {
      var raw = global.localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      return [];
    }
  }

  function saveRepos(list) {
    try {
      global.localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    } catch (e) {}
  }

  function getRepoById(id) {
    var list = loadRepos();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  function removeRepo(id) {
    var list = loadRepos();
    var out = [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id !== id) out.push(list[i]);
    }
    saveRepos(out);
    delete m3uCache[id];
    delete jsonCache[id];
    return out;
  }

  function hashId(str) {
    var h = 5381;
    for (var i = 0; i < str.length; i++) {
      h = ((h << 5) + h) + str.charCodeAt(i);
      h = h & 0x7fffffff;
    }
    return 'repo_' + h.toString(36);
  }

  function normalizeRepoUrl(raw) {
    var u = String(raw || '').trim();
    if (u.indexOf('stremio://') === 0) {
      u = 'https://' + u.substring(10);
    }
    return u;
  }

  function base64Encode(str) {
    try {
      return global.btoa(unescape(encodeURIComponent(str)));
    } catch (e) {
      return global.btoa(str);
    }
  }

  function wrapStreamUrl(streamUrl, headers, isM3u8) {
    var hdrs = headers || {};
    var hasHeaders = Object.keys(hdrs).length > 0;
    if (hasHeaders && global.CSApi && global.CSApi.isServiceOnline()) {
      var route = (isM3u8 || String(streamUrl).indexOf('.m3u8') >= 0) ? '/proxy/m3u8' : '/proxy';
      return {
        url: global.CSApi.SERVICE_BASE + route +
          '?url=' + encodeURIComponent(streamUrl) +
          '&headers=' + encodeURIComponent(base64Encode(JSON.stringify(hdrs))),
        proxied: true
      };
    }
    return { url: streamUrl, proxied: false };
  }

  function fetchText(url, cb) {
    if (global.CSApi && typeof global.CSApi.proxyFetch === 'function') {
      global.CSApi.proxyFetch(url, function (err, res) {
        if (err) {
          cb(err);
          return;
        }
        if (res.status >= 200 && res.status < 300) {
          cb(null, res.body || '');
        } else {
          cb(new Error('HTTP ' + res.status + ' fetching ' + url));
        }
      });
      return;
    }
    var xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.timeout = 15000;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        cb(null, xhr.responseText || '');
      } else {
        cb(new Error('HTTP ' + xhr.status));
      }
    };
    xhr.onerror = function () { cb(new Error('Network error')); };
    xhr.ontimeout = function () { cb(new Error('Request timed out')); };
    xhr.send();
  }

  function fetchJson(url, cb) {
    fetchText(url, function (err, text) {
      if (err) { cb(err); return; }
      try {
        cb(null, JSON.parse(text));
      } catch (e) {
        cb(new Error('Invalid JSON from ' + url));
      }
    });
  }

  // ---- M3U / M3U8 Playlist Parser ----
  function parseM3uPlaylist(text, repo) {
    var lines = String(text || '').split(/\r?\n/);
    var entries = [];
    var current = null;
    var i, line, trimmed;

    function extractAttr(src, key) {
      var re = new RegExp(key + '="([^"]*)"', 'i');
      var m = re.exec(src);
      return m ? m[1] : '';
    }

    for (i = 0; i < lines.length; i++) {
      line = lines[i];
      trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed.indexOf('#EXTINF:') === 0) {
        var commaIdx = trimmed.lastIndexOf(',');
        var title = commaIdx >= 0 ? trimmed.substring(commaIdx + 1).trim() : 'Stream';
        var logo = extractAttr(trimmed, 'tvg-logo');
        var group = extractAttr(trimmed, 'group-title') || 'Playlist';
        var tvgName = extractAttr(trimmed, 'tvg-name');
        current = {
          index: entries.length,
          name: title || tvgName || ('Item ' + (entries.length + 1)),
          group: group,
          posterUrl: logo,
          headers: {},
          streamUrl: ''
        };
      } else if (trimmed.indexOf('#EXTVLCOPT:') === 0 && current) {
        var opt = trimmed.substring(11);
        if (opt.indexOf('http-referrer=') === 0) {
          current.headers['Referer'] = opt.substring(14).trim();
        } else if (opt.indexOf('http-user-agent=') === 0) {
          current.headers['User-Agent'] = opt.substring(16).trim();
        }
      } else if (trimmed.charAt(0) !== '#') {
        if (!current) {
          current = {
            index: entries.length,
            name: 'Stream ' + (entries.length + 1),
            group: 'Playlist',
            posterUrl: '',
            headers: {},
            streamUrl: ''
          };
        }
        current.streamUrl = trimmed;
        current.url = 'm3u://' + repo.id + '/' + current.index;
        current.apiName = repo.id;
        current.type = 'Live';
        entries.push(current);
        current = null;
      }
    }
    return entries;
  }

  function getM3uEntries(repo, cb) {
    if (m3uCache[repo.id]) {
      cb(null, m3uCache[repo.id]);
      return;
    }
    fetchText(repo.url, function (err, text) {
      if (err) { cb(err); return; }
      var parsed = parseM3uPlaylist(text, repo);
      m3uCache[repo.id] = parsed;
      cb(null, parsed);
    });
  }

  // ---- Add Repository / Auto-Detect Format ----
  function addRepoByUrl(rawUrl, customName, cb) {
    var url = normalizeRepoUrl(rawUrl);
    if (!url || (url.indexOf('http://') !== 0 && url.indexOf('https://') !== 0)) {
      cb(new Error('URL must start with http:// or https:// (or stremio://)'));
      return;
    }

    fetchText(url, function (err, text) {
      if (err) {
        cb(err);
        return;
      }
      var trimmed = String(text || '').trim();
      var repo = null;
      var hostMatch = /^https?:\/\/([^\/]+)/i.exec(url);
      var hostName = hostMatch ? hostMatch[1] : 'Custom Repo';

      // 1. M3U / M3U8 Playlist
      if (trimmed.indexOf('#EXTM3U') === 0 || trimmed.indexOf('#EXTINF:') >= 0) {
        repo = {
          id: hashId('m3u:' + url),
          kind: 'm3u',
          name: customName || (hostName + ' (M3U)'),
          url: url,
          lang: 'en',
          hasMainPage: true,
          supportedTypes: ['Live', 'Movie'],
          addedAt: Date.now()
        };
        m3uCache[repo.id] = parseM3uPlaylist(trimmed, repo);
      } else {
        // 2. JSON — Addon manifest.json or Custom JSON Catalog Repo
        var parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch (parseErr) {
          cb(new Error('Unrecognized repo format (not M3U playlist or valid JSON)'));
          return;
        }

        if (parsed && (Array.isArray(parsed.catalogs) || Array.isArray(parsed.resources))) {
          var baseUrl = url.replace(/\/manifest\.json(\?.*)?$/i, '').replace(/\/+$/, '');
          repo = {
            id: hashId('addon:' + url),
            kind: 'addon',
            name: customName || parsed.name || hostName,
            description: parsed.description || '',
            url: url,
            baseUrl: baseUrl,
            lang: 'en',
            hasMainPage: true,
            catalogs: parsed.catalogs || [],
            resources: parsed.resources || [],
            supportedTypes: parsed.types || ['movie', 'series'],
            addedAt: Date.now()
          };
        } else if (parsed && (Array.isArray(parsed.items) || Array.isArray(parsed.rows))) {
          repo = {
            id: hashId('json:' + url),
            kind: 'json',
            name: customName || parsed.name || (hostName + ' (JSON)'),
            url: url,
            lang: parsed.lang || 'en',
            hasMainPage: true,
            supportedTypes: ['Movie', 'TvSeries'],
            addedAt: Date.now()
          };
          jsonCache[repo.id] = parsed;
        } else {
          cb(new Error('JSON must be an Addon manifest.json (catalogs/resources) or JSON catalog repo (items/rows)'));
          return;
        }
      }

      var list = loadRepos();
      var replaced = false;
      for (var i = 0; i < list.length; i++) {
        if (list[i].id === repo.id) {
          list[i] = repo;
          replaced = true;
          break;
        }
      }
      if (!replaced) list.push(repo);
      saveRepos(list);
      cb(null, repo);
    });
  }

  // ---- MainAPI: getMainPage ----
  function getMainPage(repo, cb) {
    if (repo.kind === 'm3u') {
      getM3uEntries(repo, function (err, entries) {
        if (err) { cb(err); return; }
        var groups = {};
        var groupOrder = [];
        var i, item, g;
        for (i = 0; i < entries.length; i++) {
          item = entries[i];
          g = item.group || 'Playlist';
          if (!groups[g]) {
            groups[g] = [];
            groupOrder.push(g);
          }
          if (groups[g].length < 40) {
            groups[g].push({
              name: item.name,
              url: item.url,
              apiName: repo.id,
              type: 'Live',
              posterUrl: item.posterUrl || '',
              quality: 'M3U'
            });
          }
        }
        var rows = [];
        for (i = 0; i < Math.min(groupOrder.length, 14); i++) {
          rows.push({ name: groupOrder[i], list: groups[groupOrder[i]] });
        }
        cb(null, {
          provider: repo.id,
          featured: entries.length ? {
            name: entries[0].name,
            url: entries[0].url,
            apiName: repo.id,
            type: 'Live',
            posterUrl: entries[0].posterUrl || '',
            plot: repo.name + ' — ' + entries.length + ' channels/items loaded from M3U playlist.'
          } : null,
          items: rows
        });
      });
      return;
    }

    if (repo.kind === 'json') {
      var renderJson = function (data) {
        var rows = [];
        if (Array.isArray(data.rows)) {
          rows = data.rows;
        } else if (Array.isArray(data.items)) {
          rows = [{ name: data.name || repo.name, list: data.items }];
        }
        var normRows = [];
        var firstItem = null;
        for (var i = 0; i < rows.length; i++) {
          var rowItems = [];
          var srcList = rows[i].list || [];
          for (var j = 0; j < srcList.length; j++) {
            var it = srcList[j];
            var entry = {
              name: it.name || it.title || 'Untitled',
              url: 'json://' + repo.id + '/' + encodeURIComponent(it.id || it.url || (i + '_' + j)),
              apiName: repo.id,
              type: it.type || 'Movie',
              year: it.year || '',
              posterUrl: it.posterUrl || it.poster || '',
              backdropUrl: it.backdropUrl || it.background || '',
              plot: it.plot || it.description || '',
              quality: it.quality || 'HD'
            };
            if (!firstItem) firstItem = entry;
            rowItems.push(entry);
          }
          normRows.push({ name: rows[i].name || 'Catalog', list: rowItems });
        }
        cb(null, { provider: repo.id, featured: firstItem, items: normRows });
      };
      if (jsonCache[repo.id]) {
        renderJson(jsonCache[repo.id]);
      } else {
        fetchJson(repo.url, function (err, data) {
          if (err) { cb(err); return; }
          jsonCache[repo.id] = data;
          renderJson(data);
        });
      }
      return;
    }

    if (repo.kind === 'addon') {
      var catalogs = [];
      var i, cat, requiresExtra;
      for (i = 0; i < (repo.catalogs || []).length; i++) {
        cat = repo.catalogs[i];
        requiresExtra = false;
        if (Array.isArray(cat.extra)) {
          for (var e = 0; e < cat.extra.length; e++) {
            if (cat.extra[e].isRequired) {
              requiresExtra = true;
              break;
            }
          }
        }
        if (!requiresExtra) {
          catalogs.push(cat);
        }
        if (catalogs.length >= 4) break;
      }
      if (!catalogs.length) {
        cb(null, { provider: repo.id, featured: null, items: [] });
        return;
      }

      var rowsOut = new Array(catalogs.length);
      var completed = 0;
      var featuredItem = null;

      for (i = 0; i < catalogs.length; i++) {
        (function (idx, c) {
          var catUrl = repo.baseUrl + '/catalog/' + encodeURIComponent(c.type) + '/' + encodeURIComponent(c.id) + '.json';
          fetchJson(catUrl, function (_err, data) {
            var metas = (data && Array.isArray(data.metas)) ? data.metas : [];
            var mapped = [];
            for (var m = 0; m < Math.min(metas.length, 30); m++) {
              var meta = metas[m];
              var sr = {
                name: meta.name || meta.id,
                url: 'addon://' + repo.id + '/' + encodeURIComponent(meta.type || c.type) + '/' + encodeURIComponent(meta.id),
                apiName: repo.id,
                type: (meta.type || c.type) === 'series' ? 'TvSeries' : 'Movie',
                year: meta.releaseInfo || meta.year || '',
                posterUrl: meta.poster || '',
                backdropUrl: meta.background || meta.poster || '',
                plot: meta.description || '',
                rating: meta.imdbRating || ''
              };
              if (!featuredItem && m === 0) featuredItem = sr;
              mapped.push(sr);
            }
            rowsOut[idx] = {
              name: (c.name || c.id) + ' (' + c.type + ')',
              list: mapped
            };
            completed += 1;
            if (completed === catalogs.length) {
              var nonEmpty = [];
              for (var k = 0; k < rowsOut.length; k++) {
                if (rowsOut[k] && rowsOut[k].list.length) nonEmpty.push(rowsOut[k]);
              }
              cb(null, { provider: repo.id, featured: featuredItem, items: nonEmpty });
            }
          });
        })(i, catalogs[i]);
      }
      return;
    }

    cb(new Error('Unsupported repo kind'));
  }

  // ---- MainAPI: search ----
  function search(repo, query, cb) {
    var q = String(query || '').trim();
    var qLower = q.toLowerCase();

    if (repo.kind === 'm3u') {
      getM3uEntries(repo, function (err, entries) {
        if (err) { cb(err); return; }
        var out = [];
        for (var i = 0; i < entries.length; i++) {
          if (!qLower || entries[i].name.toLowerCase().indexOf(qLower) >= 0 || entries[i].group.toLowerCase().indexOf(qLower) >= 0) {
            out.push({
              name: entries[i].name,
              url: entries[i].url,
              apiName: repo.id,
              type: 'Live',
              posterUrl: entries[i].posterUrl || '',
              quality: entries[i].group || 'M3U'
            });
            if (out.length >= 60) break;
          }
        }
        cb(null, { query: q, results: out });
      });
      return;
    }

    if (repo.kind === 'json') {
      getMainPage(repo, function (err, home) {
        if (err) { cb(err); return; }
        var out = [];
        var rows = home.items || [];
        for (var i = 0; i < rows.length; i++) {
          var list = rows[i].list || [];
          for (var j = 0; j < list.length; j++) {
            if (!qLower || String(list[j].name || '').toLowerCase().indexOf(qLower) >= 0) {
              out.push(list[j]);
            }
          }
        }
        cb(null, { query: q, results: out });
      });
      return;
    }

    if (repo.kind === 'addon') {
      var searchable = [];
      for (var i = 0; i < (repo.catalogs || []).length; i++) {
        var c = repo.catalogs[i];
        var hasSearch = false;
        if (Array.isArray(c.extra)) {
          for (var e = 0; e < c.extra.length; e++) {
            if (c.extra[e].name === 'search') hasSearch = true;
          }
        }
        if (Array.isArray(c.extraSupported) && c.extraSupported.indexOf('search') >= 0) {
          hasSearch = true;
        }
        if (hasSearch) searchable.push(c);
        if (searchable.length >= 2) break;
      }
      if (!searchable.length) {
        cb(null, { query: q, results: [] });
        return;
      }
      var allResults = [];
      var done = 0;
      for (var s = 0; s < searchable.length; s++) {
        (function (cat) {
          var searchUrl = repo.baseUrl + '/catalog/' + encodeURIComponent(cat.type) + '/' +
            encodeURIComponent(cat.id) + '/search=' + encodeURIComponent(q) + '.json';
          fetchJson(searchUrl, function (_err, data) {
            var metas = (data && Array.isArray(data.metas)) ? data.metas : [];
            for (var m = 0; m < metas.length; m++) {
              var meta = metas[m];
              allResults.push({
                name: meta.name || meta.id,
                url: 'addon://' + repo.id + '/' + encodeURIComponent(meta.type || cat.type) + '/' + encodeURIComponent(meta.id),
                apiName: repo.id,
                type: (meta.type || cat.type) === 'series' ? 'TvSeries' : 'Movie',
                year: meta.releaseInfo || '',
                posterUrl: meta.poster || '',
                backdropUrl: meta.background || meta.poster || ''
              });
            }
            done += 1;
            if (done === searchable.length) {
              cb(null, { query: q, results: allResults });
            }
          });
        })(searchable[s]);
      }
      return;
    }

    cb(null, { query: q, results: [] });
  }

  // ---- MainAPI: load ----
  function load(repo, itemUrl, cb) {
    if (repo.kind === 'm3u') {
      getM3uEntries(repo, function (err, entries) {
        if (err) { cb(err); return; }
        var idx = parseInt(itemUrl.split('/').pop(), 10);
        var entry = entries[idx];
        if (!entry) { cb(new Error('Playlist entry not found')); return; }
        cb(null, {
          name: entry.name,
          url: entry.url,
          dataUrl: entry.url,
          apiName: repo.id,
          type: 'Live',
          posterUrl: entry.posterUrl || '',
          backdropUrl: entry.posterUrl || '',
          plot: 'Group: ' + (entry.group || 'Playlist') + '\nStream: ' + entry.streamUrl,
          tags: [entry.group || 'M3U', 'Direct Stream'],
          episodes: null
        });
      });
      return;
    }

    if (repo.kind === 'json') {
      var resolveJson = function (data) {
        var key = decodeURIComponent(itemUrl.split('/').pop() || '');
        var rows = Array.isArray(data.rows) ? data.rows : [{ list: data.items || [] }];
        for (var i = 0; i < rows.length; i++) {
          var list = rows[i].list || [];
          for (var j = 0; j < list.length; j++) {
            var it = list[j];
            var candidateKey = String(it.id || it.url || (i + '_' + j));
            if (candidateKey === key) {
              cb(null, {
                name: it.name || it.title,
                url: itemUrl,
                dataUrl: itemUrl,
                apiName: repo.id,
                type: it.type || 'Movie',
                year: it.year || '',
                posterUrl: it.posterUrl || it.poster || '',
                backdropUrl: it.backdropUrl || it.background || '',
                plot: it.plot || it.description || '',
                tags: it.tags || [],
                episodes: it.episodes || null
              });
              return;
            }
          }
        }
        cb(new Error('JSON catalog item not found'));
      };
      if (jsonCache[repo.id]) resolveJson(jsonCache[repo.id]);
      else fetchJson(repo.url, function (e, d) { if (e) cb(e); else { jsonCache[repo.id] = d; resolveJson(d); } });
      return;
    }

    if (repo.kind === 'addon') {
      var parts = itemUrl.replace('addon://' + repo.id + '/', '').split('/');
      var mType = decodeURIComponent(parts[0] || 'movie');
      var mId = decodeURIComponent(parts.slice(1).join('/'));
      var metaUrl = repo.baseUrl + '/meta/' + encodeURIComponent(mType) + '/' + encodeURIComponent(mId) + '.json';

      fetchJson(metaUrl, function (err, data) {
        var meta = (data && data.meta) ? data.meta : { id: mId, type: mType, name: mId };
        var episodes = null;
        if (Array.isArray(meta.videos) && meta.videos.length) {
          episodes = [];
          for (var i = 0; i < meta.videos.length; i++) {
            var v = meta.videos[i];
            episodes.push({
              name: v.title || v.name || ('Episode ' + (v.episode || (i + 1))),
              season: v.season || 1,
              episode: v.episode || (i + 1),
              description: v.overview || v.description || '',
              posterUrl: v.thumbnail || meta.poster || '',
              data: 'addon-stream://' + repo.id + '/' + encodeURIComponent(mType) + '/' + encodeURIComponent(v.id)
            });
          }
        }
        cb(null, {
          name: meta.name || mId,
          url: itemUrl,
          dataUrl: 'addon-stream://' + repo.id + '/' + encodeURIComponent(mType) + '/' + encodeURIComponent(mId),
          apiName: repo.id,
          type: mType === 'series' ? 'TvSeries' : 'Movie',
          year: meta.releaseInfo || meta.year || '',
          rating: meta.imdbRating || '',
          posterUrl: meta.poster || '',
          backdropUrl: meta.background || meta.poster || '',
          plot: meta.description || (err ? ('Metadata note: ' + err.message) : ''),
          tags: meta.genres || [mType],
          episodes: episodes
        });
      });
      return;
    }

    cb(new Error('Unsupported repo kind'));
  }

  // ---- MainAPI: loadLinks ----
  function loadLinks(repo, dataUrl, cb) {
    if (repo.kind === 'm3u') {
      getM3uEntries(repo, function (err, entries) {
        if (err) { cb(err); return; }
        var idx = parseInt(dataUrl.split('/').pop(), 10);
        var entry = entries[idx];
        if (!entry || !entry.streamUrl) { cb(new Error('Stream URL missing')); return; }
        var isHls = entry.streamUrl.indexOf('.m3u8') >= 0;
        var wrapped = wrapStreamUrl(entry.streamUrl, entry.headers, isHls);
        cb(null, {
          links: [{
            name: entry.name,
            source: repo.name,
            url: wrapped.url,
            directUrl: entry.streamUrl,
            headers: entry.headers || {},
            proxied: wrapped.proxied,
            quality: 1080,
            type: isHls ? 'M3U8' : 'VIDEO'
          }],
          subtitles: []
        });
      });
      return;
    }

    if (repo.kind === 'json') {
      var resolveJsonLinks = function (data) {
        var key = decodeURIComponent(dataUrl.split('/').pop() || '');
        var rows = Array.isArray(data.rows) ? data.rows : [{ list: data.items || [] }];
        for (var i = 0; i < rows.length; i++) {
          var list = rows[i].list || [];
          for (var j = 0; j < list.length; j++) {
            var it = list[j];
            if (String(it.id || it.url || (i + '_' + j)) === key) {
              var outLinks = [];
              var rawLinks = it.links || (it.streamUrl ? [{ name: it.name, url: it.streamUrl }] : []);
              for (var k = 0; k < rawLinks.length; k++) {
                var rl = rawLinks[k];
                var hdrs = rl.headers || {};
                if (rl.referer && !hdrs['Referer']) hdrs['Referer'] = rl.referer;
                var isHls = rl.type === 'M3U8' || String(rl.url || '').indexOf('.m3u8') >= 0;
                var w = wrapStreamUrl(rl.url, hdrs, isHls);
                outLinks.push({
                  name: rl.name || 'Stream ' + (k + 1),
                  source: repo.name,
                  url: w.url,
                  directUrl: rl.url,
                  headers: hdrs,
                  proxied: w.proxied,
                  quality: rl.quality || 0,
                  type: isHls ? 'M3U8' : 'VIDEO'
                });
              }
              cb(null, { links: outLinks, subtitles: it.subtitles || [] });
              return;
            }
          }
        }
        cb(new Error('No links found in JSON catalog'));
      };
      if (jsonCache[repo.id]) resolveJsonLinks(jsonCache[repo.id]);
      else fetchJson(repo.url, function (e, d) { if (e) cb(e); else { jsonCache[repo.id] = d; resolveJsonLinks(d); } });
      return;
    }

    if (repo.kind === 'addon') {
      var cleaned = dataUrl.replace('addon-stream://' + repo.id + '/', '').replace('addon://' + repo.id + '/', '');
      var parts = cleaned.split('/');
      var sType = decodeURIComponent(parts[0] || 'movie');
      var sId = decodeURIComponent(parts.slice(1).join('/'));
      var streamUrl = repo.baseUrl + '/stream/' + encodeURIComponent(sType) + '/' + encodeURIComponent(sId) + '.json';

      fetchJson(streamUrl, function (err, data) {
        if (err) { cb(err); return; }
        var streams = (data && Array.isArray(data.streams)) ? data.streams : [];
        var links = [];
        var subtitles = [];
        for (var i = 0; i < streams.length; i++) {
          var st = streams[i];
          if (!st.url) continue;
          var reqHeaders = {};
          if (st.behaviorHints && st.behaviorHints.proxyHeaders && st.behaviorHints.proxyHeaders.request) {
            reqHeaders = st.behaviorHints.proxyHeaders.request;
          }
          var isHls = String(st.url).indexOf('.m3u8') >= 0;
          var wrapped = wrapStreamUrl(st.url, reqHeaders, isHls);
          links.push({
            name: (st.name ? (st.name + ' — ') : '') + (st.title || st.description || ('Stream ' + (i + 1))).replace(/\n/g, ' '),
            source: repo.name,
            url: wrapped.url,
            directUrl: st.url,
            headers: reqHeaders,
            proxied: wrapped.proxied,
            quality: 0,
            type: isHls ? 'M3U8' : 'VIDEO'
          });
          if (Array.isArray(st.subtitles)) {
            for (var sb = 0; sb < st.subtitles.length; sb++) {
              if (st.subtitles[sb].url) {
                subtitles.push({
                  lang: st.subtitles[sb].lang || 'Subtitle',
                  url: st.subtitles[sb].url
                });
              }
            }
          }
        }
        cb(null, { links: links, subtitles: subtitles });
      });
      return;
    }

    cb(new Error('Unsupported repo kind'));
  }

  global.CSRepoEngine = {
    loadRepos: loadRepos,
    getRepoById: getRepoById,
    addRepoByUrl: addRepoByUrl,
    removeRepo: removeRepo,
    getMainPage: getMainPage,
    search: search,
    load: load,
    loadLinks: loadLinks
  };
})(window);
