(function (global) {
  'use strict';

  var currentScreen = 'home';
  var screenStack = [];
  var activeFeatured = null;
  var activeDetails = null;
  var providersCache = [];
  var modalOpen = false;
  var modalPrevFocus = null;
  var playerPrevFocus = null;

  function setActiveRailTab(screenId) {
    var btns = document.querySelectorAll('.rail-btn');
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].getAttribute('data-screen') === screenId) {
        btns[i].classList.add('active-tab');
      } else {
        btns[i].classList.remove('active-tab');
      }
    }
  }

  function showScreen(screenId, pushHistory) {
    if (pushHistory && currentScreen && currentScreen !== screenId) {
      screenStack.push(currentScreen);
    }
    var screens = document.querySelectorAll('.screen');
    for (var i = 0; i < screens.length; i++) {
      screens[i].classList.remove('active');
    }
    var target = document.getElementById('screen-' + screenId);
    if (target) {
      target.classList.add('active');
      target.scrollTop = 0;
    }
    currentScreen = screenId;
    if (screenId !== 'details') {
      setActiveRailTab(screenId);
    }

    if (screenId === 'library') renderLibraryScreen();
    if (screenId === 'extensions') renderExtensionsScreen();
    if (screenId === 'settings') renderSettingsScreen();

    setTimeout(function () {
      if (target) {
        global.SpatialNav.focusFirstIn(target);
      }
    }, 30);
  }

  function createPosterCard(item, progressPct, onClick) {
    var card = document.createElement('button');
    card.className = 'poster-card focusable';
    card.setAttribute('data-item-url', item.url || '');

    var img = document.createElement('div');
    img.className = 'poster-card-img';
    if (item.posterUrl) {
      img.style.backgroundImage = 'url("' + item.posterUrl + '")';
    }
    card.appendChild(img);

    if (item.quality || item.type) {
      var badge = document.createElement('div');
      badge.className = 'poster-card-badge';
      badge.textContent = item.quality || item.type;
      card.appendChild(badge);
    }

    if (typeof progressPct === 'number' && progressPct > 0) {
      var pBar = document.createElement('div');
      pBar.className = 'poster-progress-bar';
      var pFill = document.createElement('div');
      pFill.className = 'poster-progress-fill';
      pFill.style.width = Math.min(100, Math.round(progressPct)) + '%';
      pBar.appendChild(pFill);
      card.appendChild(pBar);
    }

    var body = document.createElement('div');
    body.className = 'poster-card-body';

    var title = document.createElement('div');
    title.className = 'poster-card-title';
    title.textContent = item.name || 'Untitled';
    body.appendChild(title);

    var sub = document.createElement('div');
    sub.className = 'poster-card-sub';
    sub.textContent = [item.year, item.type || item.apiName].filter(Boolean).join(' • ');
    body.appendChild(sub);

    card.appendChild(body);
    card._itemData = item;
    card.onclick = function () {
      onClick(item);
    };
    return card;
  }

  function updateHero(item) {
    if (!item) return;
    activeFeatured = item;
    var backdrop = document.getElementById('hero-backdrop');
    var meta = document.getElementById('hero-meta');
    var title = document.getElementById('hero-title');
    var plot = document.getElementById('hero-plot');

    if (backdrop) {
      var bg = item.backdropUrl || item.posterUrl || '';
      backdrop.style.backgroundImage = bg ? 'url("' + bg + '")' : 'none';
    }
    if (meta) {
      meta.textContent = [item.apiName || 'CloudStream', item.type, item.year, item.rating ? ('★ ' + item.rating) : ''].filter(Boolean).join(' • ');
    }
    if (title) title.textContent = item.name || 'CloudStream TV';
    if (plot) plot.textContent = item.plot || 'Select to view details, episodes, and stream sources.';
  }

  function renderHomeScreen() {
    var settings = global.CSCompat.getSettings();
    var providerId = settings.activeProvider || 'OpenMovies';
    var badge = document.getElementById('active-provider-badge');
    if (badge) badge.textContent = providerId;

    var rowsHost = document.getElementById('home-rows');
    rowsHost.innerHTML = '<div class="muted-note">Loading home catalog from ' + providerId + '...</div>';

    global.CSApi.getMainPage(providerId, function (err, data) {
      rowsHost.innerHTML = '';
      if (err || !data) {
        rowsHost.innerHTML = '<div class="muted-note">Failed to load home page: ' + (err ? err.message : 'Unknown error') + '</div>';
        return;
      }

      if (data.featured) {
        updateHero(data.featured);
      } else if (data.items && data.items.length && data.items[0].list && data.items[0].list.length) {
        updateHero(data.items[0].list[0]);
      }

      // Inject Continue Watching row if history exists
      var history = global.CSCompat.getWatchHistory();
      if (history.length) {
        var cwSec = document.createElement('div');
        cwSec.className = 'row-section';
        var cwH = document.createElement('div');
        cwH.className = 'row-title';
        cwH.textContent = 'Continue Watching';
        cwSec.appendChild(cwH);

        var cwScroller = document.createElement('div');
        cwScroller.className = 'row-scroller';
        for (var h = 0; h < Math.min(history.length, 10); h++) {
          var he = history[h];
          var pct = he.durationMs > 0 ? (he.positionMs / he.durationMs) * 100 : 0;
          cwScroller.appendChild(createPosterCard(he, pct, openDetails));
        }
        cwSec.appendChild(cwScroller);
        rowsHost.appendChild(cwSec);
      }

      var rows = data.items || [];
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        var sec = document.createElement('div');
        sec.className = 'row-section';

        var heading = document.createElement('div');
        heading.className = 'row-title';
        heading.textContent = row.name || 'Catalog';
        sec.appendChild(heading);

        var scroller = document.createElement('div');
        scroller.className = 'row-scroller';
        var list = row.list || [];
        for (var j = 0; j < list.length; j++) {
          scroller.appendChild(createPosterCard(list[j], 0, openDetails));
        }
        sec.appendChild(scroller);
        rowsHost.appendChild(sec);
      }
    });
  }

  function openDetails(item) {
    if (!item || !item.url) return;
    var providerId = item.apiName || global.CSCompat.getSettings().activeProvider || 'OpenMovies';

    global.CSApi.load(providerId, item.url, function (err, details) {
      if (err || !details) {
        global.CSCompat.showToast('Could not load details: ' + (err ? err.message : 'error'));
        return;
      }
      activeDetails = details;
      renderDetailsScreen(details);
      showScreen('details', true);
    });
  }

  function renderDetailsScreen(d) {
    var bg = d.backdropUrl || d.posterUrl || '';
    document.getElementById('details-backdrop').style.backgroundImage = bg ? 'url("' + bg + '")' : 'none';
    document.getElementById('details-poster').src = d.posterUrl || '';
    document.getElementById('details-meta').textContent = [d.apiName, d.type, d.year, d.duration ? (d.duration + ' min') : '', d.rating ? ('★ ' + d.rating) : ''].filter(Boolean).join(' • ');
    document.getElementById('details-title').textContent = d.name || '';
    document.getElementById('details-plot').textContent = d.plot || '';

    var tagsEl = document.getElementById('details-tags');
    tagsEl.innerHTML = '';
    var tags = d.tags || [];
    for (var i = 0; i < tags.length; i++) {
      var chip = document.createElement('span');
      chip.className = 'tag-chip';
      chip.textContent = tags[i];
      tagsEl.appendChild(chip);
    }

    updateBookmarkButton();

    var epSec = document.getElementById('details-episodes-section');
    var epList = document.getElementById('details-episodes-list');
    epList.innerHTML = '';
    if (d.episodes && d.episodes.length) {
      epSec.style.display = 'block';
      for (var e = 0; e < d.episodes.length; e++) {
        (function (ep) {
          var btn = document.createElement('button');
          btn.className = 'episode-card focusable';
          var num = document.createElement('div');
          num.className = 'episode-num';
          num.textContent = 'S' + (ep.season || 1) + 'E' + (ep.episode || 1);
          btn.appendChild(num);

          var metaBox = document.createElement('div');
          var t = document.createElement('div');
          t.className = 'episode-meta-title';
          t.textContent = ep.name || ('Episode ' + ep.episode);
          metaBox.appendChild(t);

          if (ep.description) {
            var desc = document.createElement('div');
            desc.className = 'episode-meta-desc';
            desc.textContent = ep.description;
            metaBox.appendChild(desc);
          }
          btn.appendChild(metaBox);
          btn.onclick = function () {
            playItem({
              name: d.name,
              url: d.url,
              dataUrl: ep.data || d.url,
              episodeTitle: 'S' + (ep.season || 1) + 'E' + (ep.episode || 1) + ' — ' + (ep.name || ''),
              apiName: d.apiName,
              type: d.type,
              posterUrl: d.posterUrl,
              backdropUrl: d.backdropUrl
            }, false);
          };
          epList.appendChild(btn);
        })(d.episodes[e]);
      }
    } else {
      epSec.style.display = 'none';
    }
  }

  function updateBookmarkButton() {
    var btn = document.getElementById('details-bookmark-btn');
    if (!btn || !activeDetails) return;
    var saved = global.CSCompat.isBookmarked(activeDetails.url);
    btn.innerHTML = saved ? '&#9733; Bookmarked' : '&#9734; Bookmark';
  }

  function playItem(meta, showPickerFirst) {
    var providerId = meta.apiName || global.CSCompat.getSettings().activeProvider || 'OpenMovies';
    global.CSCompat.showToast('Resolving stream links...');

    global.CSApi.loadLinks(providerId, meta.dataUrl || meta.url, function (err, res) {
      if (err || !res || !res.links || !res.links.length) {
        global.CSCompat.showToast('No playable links returned' + (err ? ': ' + err.message : ''), 3600);
        return;
      }
      if (showPickerFirst) {
        var pickerItems = [];
        for (var i = 0; i < res.links.length; i++) {
          pickerItems.push({
            label: (res.links[i].name || res.links[i].source || ('Source ' + (i + 1))) +
              (res.links[i].quality ? ' (' + res.links[i].quality + 'p)' : ''),
            value: i
          });
        }
        openModal('Choose Stream Source', pickerItems, function (idx) {
          launchPlayer(meta, res.links, res.subtitles || [], idx);
        });
      } else {
        launchPlayer(meta, res.links, res.subtitles || [], 0);
      }
    });
  }

  function launchPlayer(meta, links, subtitles, idx) {
    playerPrevFocus = global.SpatialNav.getCurrent();
    global.CSPlayer.open(meta, links, subtitles, idx);
  }

  // ---- Search Screen ----
  function runSearch() {
    var input = document.getElementById('search-input');
    var q = input ? input.value.trim() : '';
    var status = document.getElementById('search-status');
    var grid = document.getElementById('search-results-grid');
    var providerId = global.CSCompat.getSettings().activeProvider || 'OpenMovies';

    status.textContent = 'Searching ' + providerId + ' for "' + q + '"...';
    grid.innerHTML = '';

    global.CSApi.search(providerId, q, function (err, data) {
      if (err) {
        status.textContent = 'Search error: ' + err.message;
        return;
      }
      var list = (data && data.results) ? data.results : [];
      status.textContent = 'Found ' + list.length + ' result(s) in ' + providerId + '.';
      for (var i = 0; i < list.length; i++) {
        grid.appendChild(createPosterCard(list[i], 0, openDetails));
      }
    });
  }

  // ---- Library Screen ----
  function renderLibraryScreen() {
    var host = document.getElementById('library-content');
    host.innerHTML = '';

    var history = global.CSCompat.getWatchHistory();
    var bookmarks = global.CSCompat.getBookmarks();

    function addSection(title, items, withProgress) {
      var sec = document.createElement('div');
      sec.className = 'row-section';
      var h = document.createElement('div');
      h.className = 'row-title';
      h.textContent = title + ' (' + items.length + ')';
      sec.appendChild(h);

      if (!items.length) {
        var empty = document.createElement('div');
        empty.className = 'muted-note';
        empty.textContent = 'Nothing here yet.';
        sec.appendChild(empty);
      } else {
        var scroller = document.createElement('div');
        scroller.className = 'row-scroller';
        for (var i = 0; i < items.length; i++) {
          var pct = (withProgress && items[i].durationMs > 0)
            ? (items[i].positionMs / items[i].durationMs) * 100
            : 0;
          scroller.appendChild(createPosterCard(items[i], pct, openDetails));
        }
        sec.appendChild(scroller);
      }
      host.appendChild(sec);
    }

    addSection('Continue Watching', history, true);
    addSection('Bookmarks', bookmarks, false);
  }

  // ---- Extensions & Bridge Screen ----
  function renderExtensionsScreen() {
    var settings = global.CSCompat.getSettings();
    document.getElementById('bridge-url-input').value = settings.bridgeUrl || '';
    document.getElementById('torrserver-url-input').value = settings.torrServerUrl || '';

    var listEl = document.getElementById('providers-list');
    listEl.innerHTML = '<div class="muted-note">Loading providers...</div>';

    global.CSApi.getProviders(function (_err, providers) {
      providersCache = providers || [];
      listEl.innerHTML = '';
      for (var i = 0; i < providersCache.length; i++) {
        (function (p) {
          var row = document.createElement('div');
          row.className = 'provider-row';

          var btn = document.createElement('button');
          btn.className = 'list-item-btn focusable' + (p.id === settings.activeProvider ? ' selected' : '');
          var tag = p.source === 'direct' ? 'ON-TV' : (p.source === 'builtin' ? 'BUILT-IN' : 'BRIDGE');
          btn.innerHTML = '<span>' + p.name + '</span><span class="muted-note">' + tag + (p.id === settings.activeProvider ? ' • ACTIVE' : '') + '</span>';
          btn.onclick = function () {
            global.CSCompat.updateSettings({ activeProvider: p.id });
            global.CSCompat.showToast('Switched source to ' + p.name);
            renderExtensionsScreen();
            renderHomeScreen();
          };
          row.appendChild(btn);

          if (p.source === 'direct') {
            var rm = document.createElement('button');
            rm.className = 'btn-remove-small focusable';
            rm.textContent = 'Remove';
            rm.onclick = function () {
              global.CSRepoEngine.removeRepo(p.id);
              if (global.CSCompat.getSettings().activeProvider === p.id) {
                global.CSCompat.updateSettings({ activeProvider: 'OpenMovies' });
                renderHomeScreen();
              }
              global.CSCompat.showToast('Removed repo: ' + p.name);
              renderExtensionsScreen();
            };
            row.appendChild(rm);
          }

          listEl.appendChild(row);
        })(providersCache[i]);
      }
    });
  }

  // ---- Settings Screen ----
  function renderSettingsScreen() {
    var s = global.CSCompat.getSettings();
    document.getElementById('set-engine-btn').textContent = s.playerEngine === 'html5' ? 'Force HTML5 <video>' : 'Auto (AVPlay on TV)';
    document.getElementById('set-sub-size-btn').textContent = s.subSize + 'px';
    document.getElementById('set-sub-bg-btn').textContent = s.subBg === 'none' ? 'Transparent' : (s.subBg === 'solid' ? 'Solid Black' : 'Semi-Transparent');
    document.getElementById('set-seek-step-btn').textContent = s.seekStepSec + ' seconds';
    document.getElementById('tmdb-key-input').value = s.tmdbKey || '';
    document.getElementById('anilist-token-input').value = s.syncToken || '';

    var diag = document.getElementById('runtime-diagnostics');
    diag.textContent = [
      'Runtime: ' + (global.CSCompat.isTizenEnv() ? 'Samsung Tizen TV' : 'Browser Preview'),
      'AVPlay API: ' + (global.CSCompat.hasAVPlay() ? 'Available (webapis.avplay)' : 'Unavailable (HTML5 fallback)'),
      'TizenBrew Service (127.0.0.1:8890): ' + (global.CSApi.isServiceOnline() ? 'ONLINE' : 'OFFLINE'),
      'Companion Bridge: ' + (s.bridgeUrl || 'Not configured'),
      'User-Agent: ' + navigator.userAgent
    ].join('\n');
  }

  // ---- Modal Picker ----
  function openModal(title, items, onSelect) {
    modalPrevFocus = global.SpatialNav.getCurrent();
    modalOpen = true;
    var modal = document.getElementById('tv-modal');
    document.getElementById('tv-modal-title').textContent = title;
    var listEl = document.getElementById('tv-modal-list');
    listEl.innerHTML = '';

    for (var i = 0; i < items.length; i++) {
      (function (entry) {
        var btn = document.createElement('button');
        btn.className = 'list-item-btn focusable' + (entry.selected ? ' selected' : '');
        btn.textContent = entry.label + (entry.selected ? '  ✓' : '');
        btn.onclick = function () {
          closeModal();
          onSelect(entry.value);
        };
        listEl.appendChild(btn);
      })(items[i]);
    }
    modal.style.display = 'flex';
    global.SpatialNav.focusFirstIn(listEl);
  }

  function closeModal() {
    if (!modalOpen) return;
    modalOpen = false;
    document.getElementById('tv-modal').style.display = 'none';
    if (modalPrevFocus) {
      global.SpatialNav.focusElement(modalPrevFocus, true);
    }
  }

  function openProviderSwitcher() {
    global.CSApi.getProviders(function (_err, list) {
      var active = global.CSCompat.getSettings().activeProvider;
      var items = [];
      for (var i = 0; i < list.length; i++) {
        items.push({
          label: list[i].name + ' [' + (list[i].lang || 'en') + ']',
          selected: list[i].id === active,
          value: list[i].id
        });
      }
      openModal('Switch Provider', items, function (pid) {
        global.CSCompat.updateSettings({ activeProvider: pid });
        global.CSCompat.showToast('Active source: ' + pid);
        renderHomeScreen();
      });
    });
  }

  // ---- Global Key Handling (Samsung Tizen 5.5 Remote + Keyboard) ----
  function handleBack() {
    if (modalOpen) {
      closeModal();
      return;
    }
    if (global.CSPlayer.isOpen()) {
      global.CSPlayer.close();
      return;
    }
    if (currentScreen === 'details') {
      var prev = screenStack.pop() || 'home';
      showScreen(prev, false);
      return;
    }
    if (currentScreen !== 'home') {
      showScreen('home', false);
      return;
    }
    // Root Home screen: exit cleanly on Tizen TV
    global.CSCompat.exitApp();
  }

  function onKeyDown(e) {
    var K = global.CSCompat.KEYS;
    var code = e.keyCode;
    var cur = global.SpatialNav.getCurrent();
    var isInputFocused = document.activeElement && document.activeElement.tagName === 'INPUT';

    if (code === K.BACK_TIZEN || code === K.BACK_ESC) {
      e.preventDefault();
      if (isInputFocused) {
        document.activeElement.blur();
        return;
      }
      handleBack();
      return;
    }

    // Let focused text inputs handle typing & Left/Right caret movement natively
    if (isInputFocused) {
      if (code === K.ENTER) {
        e.preventDefault();
        document.activeElement.blur();
        if (document.activeElement.id === 'search-input') {
          runSearch();
        }
        return;
      }
      if (code === K.UP || code === K.DOWN) {
        e.preventDefault();
        document.activeElement.blur();
        global.SpatialNav.move(code === K.UP ? 'up' : 'down');
      }
      return;
    }

    if (global.CSPlayer.isOpen() && !modalOpen) {
      if (global.CSPlayer.handleRemoteKey(code)) {
        e.preventDefault();
        return;
      }
    }

    if (code === K.LEFT) { e.preventDefault(); global.SpatialNav.move('left'); return; }
    if (code === K.RIGHT) { e.preventDefault(); global.SpatialNav.move('right'); return; }
    if (code === K.UP) { e.preventDefault(); global.SpatialNav.move('up'); return; }
    if (code === K.DOWN) { e.preventDefault(); global.SpatialNav.move('down'); return; }

    if (code === K.ENTER) {
      e.preventDefault();
      if (cur) {
        if (cur.tagName === 'INPUT') {
          cur.focus();
        } else {
          cur.click();
        }
      }
    }
  }

  function checkServiceBadge() {
    var pill = document.getElementById('service-status-pill');
    var text = document.getElementById('service-status-text');
    global.CSApi.checkHealth(function (err, info) {
      if (!err && info && info.ok) {
        pill.className = 'status-pill status-ok';
        text.textContent = 'Service Online';
      } else {
        pill.className = 'status-pill status-offline';
        text.textContent = 'Fallback Mode';
      }
    });
  }

  function bindUiEvents() {
    // Rail navigation
    var railBtns = document.querySelectorAll('.rail-btn');
    for (var i = 0; i < railBtns.length; i++) {
      (function (btn) {
        btn.onclick = function () {
          showScreen(btn.getAttribute('data-screen'), false);
        };
      })(railBtns[i]);
    }

    // Hero buttons
    document.getElementById('hero-play-btn').onclick = function () {
      if (activeFeatured) playItem(activeFeatured, false);
    };
    document.getElementById('hero-info-btn').onclick = function () {
      if (activeFeatured) openDetails(activeFeatured);
    };
    document.getElementById('hero-provider-btn').onclick = openProviderSwitcher;

    // Details buttons
    document.getElementById('details-play-btn').onclick = function () {
      if (!activeDetails) return;
      if (activeDetails.episodes && activeDetails.episodes.length) {
        var ep = activeDetails.episodes[0];
        playItem({
          name: activeDetails.name,
          url: activeDetails.url,
          dataUrl: ep.data || activeDetails.url,
          episodeTitle: 'S' + (ep.season || 1) + 'E' + (ep.episode || 1) + ' — ' + (ep.name || ''),
          apiName: activeDetails.apiName,
          type: activeDetails.type,
          posterUrl: activeDetails.posterUrl,
          backdropUrl: activeDetails.backdropUrl
        }, false);
      } else {
        playItem(activeDetails, false);
      }
    };
    document.getElementById('details-sources-btn').onclick = function () {
      if (activeDetails) playItem(activeDetails, true);
    };
    document.getElementById('details-bookmark-btn').onclick = function () {
      if (!activeDetails) return;
      var saved = global.CSCompat.toggleBookmark(activeDetails);
      updateBookmarkButton();
      global.CSCompat.showToast(saved ? 'Added to Bookmarks' : 'Removed from Bookmarks');
    };
    document.getElementById('details-back-btn').onclick = handleBack;

    // Search buttons
    document.getElementById('search-submit-btn').onclick = runSearch;
    document.getElementById('search-clear-btn').onclick = function () {
      document.getElementById('search-input').value = '';
      document.getElementById('search-results-grid').innerHTML = '';
      document.getElementById('search-status').textContent = 'Cleared.';
    };

    // Direct Repo / Addon Manager
    document.getElementById('repo-add-btn').onclick = function () {
      var input = document.getElementById('repo-url-input');
      var status = document.getElementById('repo-add-status');
      var raw = input ? input.value.trim() : '';
      if (!raw) {
        status.textContent = 'Enter a manifest.json, .m3u/.m3u8, or JSON catalog URL.';
        return;
      }
      status.textContent = 'Fetching and detecting repo format...';
      global.CSRepoEngine.addRepoByUrl(raw, '', function (err, repo) {
        if (err) {
          status.textContent = 'Failed: ' + err.message;
          global.CSCompat.showToast('Repo add failed: ' + err.message, 3600);
          return;
        }
        input.value = '';
        status.textContent = 'Added ' + repo.name + ' (' + repo.kind.toUpperCase() + ')!';
        global.CSCompat.updateSettings({ activeProvider: repo.id });
        global.CSCompat.showToast('Added & activated: ' + repo.name);
        renderExtensionsScreen();
        renderHomeScreen();
      });
    };

    // Extensions & Bridge form
    document.getElementById('bridge-save-btn').onclick = function () {
      var val = document.getElementById('bridge-url-input').value.trim();
      var resEl = document.getElementById('bridge-test-result');
      global.CSCompat.updateSettings({ bridgeUrl: val });
      if (!val) {
        resEl.textContent = 'Bridge URL cleared.';
        renderExtensionsScreen();
        return;
      }
      resEl.textContent = 'Testing Companion Bridge at ' + val + '...';
      global.CSApi.testBridge(val, function (err, data) {
        if (err) {
          resEl.textContent = 'Bridge test failed: ' + err.message;
        } else {
          var cnt = (data && data.providers) ? data.providers.length : 0;
          resEl.textContent = 'Connected! Discovered ' + cnt + ' provider(s).';
          renderExtensionsScreen();
        }
      });
    };
    document.getElementById('bridge-clear-btn').onclick = function () {
      global.CSCompat.updateSettings({ bridgeUrl: '', activeProvider: 'OpenMovies' });
      document.getElementById('bridge-url-input').value = '';
      document.getElementById('bridge-test-result').textContent = 'Switched back to built-in OpenMovies.';
      renderExtensionsScreen();
      renderHomeScreen();
    };
    document.getElementById('torrserver-save-btn').onclick = function () {
      var val = document.getElementById('torrserver-url-input').value.trim();
      global.CSCompat.updateSettings({ torrServerUrl: val });
      global.CSCompat.showToast(val ? 'TorrServer URL saved' : 'TorrServer URL cleared');
    };

    // Settings buttons
    document.getElementById('set-engine-btn').onclick = function () {
      var cur = global.CSCompat.getSettings().playerEngine;
      global.CSCompat.updateSettings({ playerEngine: cur === 'auto' ? 'html5' : 'auto' });
      renderSettingsScreen();
    };
    document.getElementById('set-sub-size-btn').onclick = function () {
      var sizes = [34, 44, 54, 64];
      var cur = global.CSCompat.getSettings().subSize;
      var idx = sizes.indexOf(cur);
      var next = sizes[(idx + 1) % sizes.length];
      global.CSCompat.updateSettings({ subSize: next });
      global.CSPlayer.applySubtitleStyle();
      renderSettingsScreen();
    };
    document.getElementById('set-sub-bg-btn').onclick = function () {
      var modes = ['semi', 'solid', 'none'];
      var cur = global.CSCompat.getSettings().subBg;
      var next = modes[(modes.indexOf(cur) + 1) % modes.length];
      global.CSCompat.updateSettings({ subBg: next });
      global.CSPlayer.applySubtitleStyle();
      renderSettingsScreen();
    };
    document.getElementById('set-seek-step-btn').onclick = function () {
      var steps = [10, 15, 30, 60];
      var cur = global.CSCompat.getSettings().seekStepSec;
      var next = steps[(steps.indexOf(cur) + 1) % steps.length];
      global.CSCompat.updateSettings({ seekStepSec: next });
      renderSettingsScreen();
    };
    document.getElementById('set-clear-history-btn').onclick = function () {
      global.CSCompat.clearWatchHistory();
      global.CSCompat.showToast('Watch history cleared');
      renderHomeScreen();
    };
    document.getElementById('sync-save-btn').onclick = function () {
      global.CSCompat.updateSettings({
        tmdbKey: document.getElementById('tmdb-key-input').value.trim(),
        syncToken: document.getElementById('anilist-token-input').value.trim()
      });
      global.CSCompat.showToast('Sync settings saved locally');
    };

    // Update hero banner live when focusing poster cards on Home
    global.SpatialNav.setFocusListener(function (el) {
      if (currentScreen === 'home' && el && el._itemData) {
        updateHero(el._itemData);
      }
    });
  }

  function bootstrap() {
    global.CSCompat.registerTizenKeys();
    bindUiEvents();
    global.CSPlayer.bindControls(function () {
      if (playerPrevFocus) {
        global.SpatialNav.focusElement(playerPrevFocus, true);
      } else {
        global.SpatialNav.focusFirstIn(document.querySelector('.screen.active'));
      }
      if (currentScreen === 'home') renderHomeScreen();
      if (currentScreen === 'library') renderLibraryScreen();
    }, openModal);

    document.addEventListener('keydown', onKeyDown, false);
    checkServiceBadge();
    setActiveRailTab('home');
    renderHomeScreen();

    setTimeout(function () {
      global.SpatialNav.focusElement(document.getElementById('hero-play-btn'), true);
    }, 80);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
})(window);
