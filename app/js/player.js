(function (global) {
  'use strict';

  /**
   * Dual-Engine Video Player mirroring CloudStream's IPlayer / CS3IPlayer contract:
   * - Primary on Samsung Tizen 5.5: webapis.avplay (hardware HLS/DASH/HEVC/MP4/MKV)
   * - Fallback in browser preview: HTML5 <video>
   * - Supports custom SRT/VTT overlay, subtitle styling, aspect resize, track selection,
   *   resume positions, and mandatory Tizen 5.5 visibilitychange suspend/restore.
   */

  var activeEngine = 'html5'; // 'avplay' | 'html5'
  var isOpen = false;
  var isPlaying = false;
  var currentPositionMs = 0;
  var currentDurationMs = 0;
  var currentMeta = null;
  var currentLinks = [];
  var currentLinkIndex = 0;
  var currentSubtitles = [];
  var activeSubCues = [];
  var activeSubIndex = -1;
  var subOffsetMs = 0;
  var aspectModes = ['LETTER_BOX', 'FULL_SCREEN', 'AUTO_ASPECT_RATIO'];
  var aspectIndex = 0;

  var hudTimer = null;
  var progressSaveTimer = null;
  var onExitCallback = null;
  var onOpenPickerCallback = null;

  var dom = {};

  function initDom() {
    dom.overlay = document.getElementById('player-overlay');
    dom.avObj = document.getElementById('av-player');
    dom.video = document.getElementById('html5-player');
    dom.hud = document.getElementById('player-hud');
    dom.spinner = document.getElementById('player-spinner');
    dom.spinnerText = document.getElementById('player-spinner-text');
    dom.title = document.getElementById('hud-title');
    dom.subtitle = document.getElementById('hud-subtitle');
    dom.timeCur = document.getElementById('hud-time-current');
    dom.timeDur = document.getElementById('hud-time-duration');
    dom.progressFill = document.getElementById('hud-progress-fill');
    dom.playPauseBtn = document.getElementById('ctrl-playpause');
    dom.subText = document.getElementById('subtitle-text');
  }

  function chooseEngine() {
    var settings = global.CSCompat.getSettings();
    if (settings.playerEngine === 'html5') return 'html5';
    if (global.CSCompat.hasAVPlay()) return 'avplay';
    return 'html5';
  }

  function applySubtitleStyle() {
    if (!dom.subText) return;
    var s = global.CSCompat.getSettings();
    dom.subText.style.fontSize = (s.subSize || 44) + 'px';
    if (s.subBg === 'none') {
      dom.subText.style.backgroundColor = 'transparent';
    } else if (s.subBg === 'solid') {
      dom.subText.style.backgroundColor = 'rgba(0, 0, 0, 0.92)';
    } else {
      dom.subText.style.backgroundColor = 'rgba(0, 0, 0, 0.62)';
    }
  }

  function setBuffering(visible, text) {
    if (!dom.spinner) return;
    dom.spinner.style.display = visible ? 'block' : 'none';
    if (text && dom.spinnerText) {
      dom.spinnerText.textContent = text;
    }
  }

  function showHud(autoHide) {
    if (!dom.hud) return;
    dom.hud.classList.remove('hud-hidden');
    if (hudTimer) clearTimeout(hudTimer);
    if (autoHide !== false) {
      hudTimer = setTimeout(function () {
        if (isPlaying && isOpen) {
          dom.hud.classList.add('hud-hidden');
        }
      }, 5000);
    }
  }

  function toggleHud() {
    if (!dom.hud) return;
    if (dom.hud.classList.contains('hud-hidden')) {
      showHud(true);
    } else {
      dom.hud.classList.add('hud-hidden');
    }
  }

  function updateProgressUi() {
    if (dom.timeCur) dom.timeCur.textContent = global.CSCompat.formatTime(currentPositionMs);
    if (dom.timeDur) dom.timeDur.textContent = global.CSCompat.formatTime(currentDurationMs);
    if (dom.progressFill) {
      var pct = currentDurationMs > 0 ? Math.min(100, (currentPositionMs / currentDurationMs) * 100) : 0;
      dom.progressFill.style.width = pct.toFixed(2) + '%';
    }
    if (dom.playPauseBtn) {
      dom.playPauseBtn.innerHTML = isPlaying ? '&#10074;&#10074; Pause' : '&#9654; Play';
    }
    renderSubtitleCue(currentPositionMs);
  }

  function persistProgress() {
    if (!currentMeta || currentDurationMs <= 0) return;
    global.CSCompat.saveWatchProgress({
      name: currentMeta.name,
      url: currentMeta.url,
      dataUrl: currentMeta.dataUrl || currentMeta.url,
      episodeTitle: currentMeta.episodeTitle || '',
      apiName: currentMeta.apiName || 'OpenMovies',
      type: currentMeta.type || 'Movie',
      posterUrl: currentMeta.posterUrl || '',
      backdropUrl: currentMeta.backdropUrl || '',
      positionMs: currentPositionMs,
      durationMs: currentDurationMs
    });
  }

  // ---- Minimal SRT / WebVTT Parser for Chromium M69 ----
  function parseTimestampToMs(ts) {
    var clean = ts.trim().replace(',', '.');
    var parts = clean.split(':');
    var hrs = 0, mins = 0, secs = 0;
    if (parts.length === 3) {
      hrs = parseInt(parts[0], 10) || 0;
      mins = parseInt(parts[1], 10) || 0;
      secs = parseFloat(parts[2]) || 0;
    } else if (parts.length === 2) {
      mins = parseInt(parts[0], 10) || 0;
      secs = parseFloat(parts[1]) || 0;
    }
    return Math.round((hrs * 3600 + mins * 60 + secs) * 1000);
  }

  function parseSubtitles(rawText) {
    var cues = [];
    var blocks = String(rawText || '').replace(/\r/g, '').split('\n\n');
    for (var i = 0; i < blocks.length; i++) {
      var lines = blocks[i].split('\n');
      var timeLineIdx = -1;
      for (var j = 0; j < lines.length; j++) {
        if (lines[j].indexOf('-->') >= 0) {
          timeLineIdx = j;
          break;
        }
      }
      if (timeLineIdx < 0) continue;
      var times = lines[timeLineIdx].split('-->');
      if (times.length < 2) continue;
      var startMs = parseTimestampToMs(times[0]);
      var endMs = parseTimestampToMs(times[1].split(' ')[0]);
      var text = lines.slice(timeLineIdx + 1).join('\n').replace(/<[^>]+>/g, '').trim();
      if (text) {
        cues.push({ start: startMs, end: endMs, text: text });
      }
    }
    return cues;
  }

  function renderSubtitleCue(posMs) {
    if (!dom.subText) return;
    if (!activeSubCues.length) return;
    var t = posMs + subOffsetMs;
    var found = '';
    for (var i = 0; i < activeSubCues.length; i++) {
      if (t >= activeSubCues[i].start && t <= activeSubCues[i].end) {
        found = activeSubCues[i].text;
        break;
      }
    }
    if (dom.subText.textContent !== found) {
      dom.subText.textContent = found;
    }
  }

  function loadExternalSubtitle(subItem) {
    activeSubCues = [];
    if (dom.subText) dom.subText.textContent = '';
    if (!subItem || !subItem.url) return;

    var fetchUrl = subItem.url;
    if (global.CSApi.isServiceOnline()) {
      fetchUrl = global.CSApi.SERVICE_BASE + '/proxy?url=' + encodeURIComponent(subItem.url);
    }
    var xhr = new XMLHttpRequest();
    xhr.open('GET', fetchUrl, true);
    xhr.onreadystatechange = function () {
      if (xhr.readyState === 4 && xhr.status >= 200 && xhr.status < 300) {
        activeSubCues = parseSubtitles(xhr.responseText);
        global.CSCompat.showToast('Subtitles loaded (' + activeSubCues.length + ' cues)');
      }
    };
    xhr.send();
  }

  // ---- Engine Start / Stop ----
  function stopActiveEngine() {
    if (progressSaveTimer) {
      clearInterval(progressSaveTimer);
      progressSaveTimer = null;
    }
    isPlaying = false;
    if (activeEngine === 'avplay' && global.CSCompat.hasAVPlay()) {
      try {
        var avp = global.webapis.avplay;
        var st = avp.getState();
        if (st === 'PLAYING' || st === 'PAUSED' || st === 'READY') {
          avp.stop();
        }
        avp.close();
      } catch (e) {
        console.warn('[CSPlayer] AVPlay stop/close warning:', e);
      }
    } else if (dom.video) {
      try {
        dom.video.pause();
        dom.video.removeAttribute('src');
        dom.video.load();
      } catch (e2) {}
    }
  }

  function startLink(linkIndex, resumeMs) {
    if (!currentLinks.length) {
      global.CSCompat.showToast('No playable links available');
      return;
    }
    currentLinkIndex = linkIndex >= 0 && linkIndex < currentLinks.length ? linkIndex : 0;
    var link = currentLinks[currentLinkIndex];
    stopActiveEngine();

    activeEngine = chooseEngine();
    currentPositionMs = resumeMs || 0;
    currentDurationMs = 0;

    if (dom.title) {
      dom.title.textContent = currentMeta.episodeTitle
        ? (currentMeta.name + ' — ' + currentMeta.episodeTitle)
        : currentMeta.name;
    }
    if (dom.subtitle) {
      dom.subtitle.textContent = (link.name || link.source || 'Stream') +
        ' • ' + (activeEngine === 'avplay' ? 'Samsung AVPlay (Tizen 5.5)' : 'HTML5 Video') +
        (link.proxied ? ' • Local Header Proxy' : '');
    }

    setBuffering(true, 'Connecting to stream...');
    showHud(true);

    if (activeEngine === 'avplay') {
      startAVPlay(link, resumeMs || 0);
    } else {
      startHtml5(link, resumeMs || 0);
    }

    progressSaveTimer = setInterval(persistProgress, 5000);
  }

  function startAVPlay(link, resumeMs) {
    dom.avObj.style.display = 'block';
    dom.video.style.display = 'none';
    var avp = global.webapis.avplay;

    try {
      avp.open(link.url);
      avp.setDisplayRect(0, 0, 1920, 1080);
      avp.setDisplayMethod('PLAYER_DISPLAY_MODE_' + aspectModes[aspectIndex]);

      // Apply headers directly if not already proxied by TizenBrew local service
      if (!link.proxied && link.headers) {
        if (link.headers['User-Agent']) {
          try { avp.setStreamingProperty('USER_AGENT', link.headers['User-Agent']); } catch (e1) {}
        }
        if (link.headers['Cookie']) {
          try { avp.setStreamingProperty('COOKIE', link.headers['Cookie']); } catch (e2) {}
        }
      }

      avp.setListener({
        onbufferingstart: function () {
          setBuffering(true, 'Buffering...');
        },
        onbufferingprogress: function (percent) {
          setBuffering(true, 'Buffering ' + percent + '%');
        },
        onbufferingcomplete: function () {
          setBuffering(false);
        },
        oncurrentplaytime: function (ms) {
          currentPositionMs = ms || 0;
          updateProgressUi();
        },
        onstreamcompleted: function () {
          persistProgress();
          global.CSCompat.showToast('Playback completed');
          close();
        },
        onsubtitlechange: function (_duration, text) {
          if (!activeSubCues.length && dom.subText) {
            dom.subText.textContent = String(text || '').replace(/<[^>]+>/g, '');
          }
        },
        onerror: function (errType) {
          setBuffering(false);
          global.CSCompat.showToast('AVPlay error: ' + errType, 4000);
          showHud(false);
        }
      });

      avp.prepareAsync(function () {
        setBuffering(false);
        try {
          currentDurationMs = avp.getDuration() || 0;
          if (resumeMs > 3000 && currentDurationMs > 0 && resumeMs < currentDurationMs - 5000) {
            avp.seekTo(resumeMs);
          }
          avp.play();
          isPlaying = true;
          updateProgressUi();
          showHud(true);
        } catch (playErr) {
          global.CSCompat.showToast('AVPlay start failed: ' + playErr.message, 4000);
        }
      }, function (prepErr) {
        setBuffering(false);
        global.CSCompat.showToast('AVPlay prepare failed: ' + (prepErr ? prepErr.message : 'unknown'), 4000);
      });
    } catch (e) {
      setBuffering(false);
      global.CSCompat.showToast('AVPlay open error: ' + e.message, 4000);
    }
  }

  function startHtml5(link, resumeMs) {
    dom.avObj.style.display = 'none';
    dom.video.style.display = 'block';
    var v = dom.video;

    v.onwaiting = function () { setBuffering(true, 'Buffering...'); };
    v.onplaying = function () {
      setBuffering(false);
      isPlaying = true;
      updateProgressUi();
      showHud(true);
    };
    v.onpause = function () {
      isPlaying = false;
      updateProgressUi();
      showHud(false);
    };
    v.onloadedmetadata = function () {
      currentDurationMs = Math.round((v.duration || 0) * 1000);
      if (resumeMs > 3000 && currentDurationMs > 0 && resumeMs < currentDurationMs - 5000) {
        v.currentTime = resumeMs / 1000;
      }
      updateProgressUi();
    };
    v.ontimeupdate = function () {
      currentPositionMs = Math.round((v.currentTime || 0) * 1000);
      if (v.duration && !isNaN(v.duration)) {
        currentDurationMs = Math.round(v.duration * 1000);
      }
      updateProgressUi();
    };
    v.onended = function () {
      persistProgress();
      global.CSCompat.showToast('Playback completed');
      close();
    };
    v.onerror = function () {
      setBuffering(false);
      global.CSCompat.showToast('HTML5 playback failed (try MP4 or run on Tizen 5.5 AVPlay)', 4000);
      showHud(false);
    };

    v.src = link.url;
    var playPromise = v.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(function () {
        setBuffering(false);
        showHud(false);
      });
    }
  }

  // ---- Public IPlayer Methods ----
  function open(meta, links, subtitles, preferredLinkIndex) {
    initDom();
    currentMeta = meta;
    currentLinks = links || [];
    currentSubtitles = subtitles || [];
    activeSubCues = [];
    activeSubIndex = -1;
    if (dom.subText) dom.subText.textContent = '';
    applySubtitleStyle();

    isOpen = true;
    dom.overlay.style.display = 'block';
    var resumeMs = global.CSCompat.getResumePosition(meta.dataUrl || meta.url);
    startLink(preferredLinkIndex || 0, resumeMs);
    global.SpatialNav.focusElement(dom.playPauseBtn, true);
  }

  function close() {
    if (!isOpen) return;
    persistProgress();
    stopActiveEngine();
    isOpen = false;
    if (hudTimer) clearTimeout(hudTimer);
    if (dom.overlay) dom.overlay.style.display = 'none';
    if (typeof onExitCallback === 'function') {
      onExitCallback();
    }
  }

  function play() {
    if (!isOpen) return;
    if (activeEngine === 'avplay' && global.CSCompat.hasAVPlay()) {
      try {
        global.webapis.avplay.play();
        isPlaying = true;
      } catch (e) {}
    } else if (dom.video) {
      dom.video.play();
      isPlaying = true;
    }
    updateProgressUi();
    showHud(true);
  }

  function pause() {
    if (!isOpen) return;
    if (activeEngine === 'avplay' && global.CSCompat.hasAVPlay()) {
      try {
        global.webapis.avplay.pause();
        isPlaying = false;
      } catch (e) {}
    } else if (dom.video) {
      dom.video.pause();
      isPlaying = false;
    }
    persistProgress();
    updateProgressUi();
    showHud(false);
  }

  function togglePlayPause() {
    if (isPlaying) pause();
    else play();
  }

  function seekDelta(deltaSec) {
    if (!isOpen) return;
    var target = currentPositionMs + deltaSec * 1000;
    if (target < 0) target = 0;
    if (currentDurationMs > 0 && target > currentDurationMs - 1000) {
      target = currentDurationMs - 1000;
    }
    seekTo(target);
  }

  function seekTo(targetMs) {
    if (activeEngine === 'avplay' && global.CSCompat.hasAVPlay()) {
      try {
        var st = global.webapis.avplay.getState();
        if (st === 'PLAYING' || st === 'PAUSED' || st === 'READY') {
          global.webapis.avplay.seekTo(targetMs, function () {
            currentPositionMs = targetMs;
            updateProgressUi();
          }, function () {});
        }
      } catch (e) {}
    } else if (dom.video) {
      dom.video.currentTime = targetMs / 1000;
      currentPositionMs = targetMs;
      updateProgressUi();
    }
    showHud(true);
  }

  function cycleAspect() {
    aspectIndex = (aspectIndex + 1) % aspectModes.length;
    var mode = aspectModes[aspectIndex];
    if (activeEngine === 'avplay' && global.CSCompat.hasAVPlay()) {
      try {
        global.webapis.avplay.setDisplayMethod('PLAYER_DISPLAY_MODE_' + mode);
      } catch (e) {}
    } else if (dom.video) {
      dom.video.style.objectFit = mode === 'FULL_SCREEN' ? 'cover' : (mode === 'AUTO_ASPECT_RATIO' ? 'fill' : 'contain');
    }
    global.CSCompat.showToast('Aspect: ' + mode.replace(/_/g, ' '));
    showHud(true);
  }

  function openSourcePicker() {
    if (typeof onOpenPickerCallback !== 'function') return;
    var items = [];
    for (var i = 0; i < currentLinks.length; i++) {
      items.push({
        label: (currentLinks[i].name || currentLinks[i].source || ('Source ' + (i + 1))) +
          (currentLinks[i].quality ? ' (' + currentLinks[i].quality + 'p)' : ''),
        selected: i === currentLinkIndex,
        value: i
      });
    }
    onOpenPickerCallback('Select Video Source', items, function (idx) {
      startLink(idx, currentPositionMs);
    });
  }

  function openAudioPicker() {
    if (typeof onOpenPickerCallback !== 'function') return;
    var items = [];
    if (activeEngine === 'avplay' && global.CSCompat.hasAVPlay()) {
      try {
        var tracks = global.webapis.avplay.getTotalTrackInfo() || [];
        for (var i = 0; i < tracks.length; i++) {
          if (tracks[i].type === 'AUDIO') {
            var extra = {};
            try { extra = JSON.parse(tracks[i].extra_info || '{}'); } catch (e) {}
            items.push({
              label: 'Track #' + tracks[i].index + (extra.language ? ' — ' + extra.language : ''),
              value: tracks[i].index
            });
          }
        }
      } catch (e2) {}
    }
    if (!items.length) {
      global.CSCompat.showToast('No alternate audio tracks detected');
      return;
    }
    onOpenPickerCallback('Select Audio Track', items, function (trackIdx) {
      try {
        global.webapis.avplay.setSelectTrack('AUDIO', trackIdx);
        global.CSCompat.showToast('Audio track switched');
      } catch (e) {
        global.CSCompat.showToast('Track switch failed');
      }
    });
  }

  function openSubtitlePicker() {
    if (typeof onOpenPickerCallback !== 'function') return;
    var items = [{ label: 'Off (Disable Subtitles)', selected: activeSubIndex === -1, value: { kind: 'off' } }];
    var i;
    for (i = 0; i < currentSubtitles.length; i++) {
      items.push({
        label: '[External] ' + (currentSubtitles[i].lang || 'Subtitle ' + (i + 1)),
        selected: activeSubIndex === i,
        value: { kind: 'ext', index: i, sub: currentSubtitles[i] }
      });
    }
    if (activeEngine === 'avplay' && global.CSCompat.hasAVPlay()) {
      try {
        var tracks = global.webapis.avplay.getTotalTrackInfo() || [];
        for (i = 0; i < tracks.length; i++) {
          if (tracks[i].type === 'TEXT') {
            var extra = {};
            try { extra = JSON.parse(tracks[i].extra_info || '{}'); } catch (e) {}
            items.push({
              label: '[Embedded] Track #' + tracks[i].index + (extra.track_lang ? ' — ' + extra.track_lang : ''),
              value: { kind: 'embedded', index: tracks[i].index }
            });
          }
        }
      } catch (e2) {}
    }
    onOpenPickerCallback('Select Subtitles', items, function (choice) {
      if (choice.kind === 'off') {
        activeSubIndex = -1;
        activeSubCues = [];
        if (dom.subText) dom.subText.textContent = '';
        if (activeEngine === 'avplay' && global.CSCompat.hasAVPlay()) {
          try { global.webapis.avplay.setSilentSubtitle(true); } catch (e) {}
        }
        global.CSCompat.showToast('Subtitles disabled');
      } else if (choice.kind === 'ext') {
        activeSubIndex = choice.index;
        loadExternalSubtitle(choice.sub);
      } else if (choice.kind === 'embedded' && global.CSCompat.hasAVPlay()) {
        activeSubCues = [];
        try {
          global.webapis.avplay.setSilentSubtitle(false);
          global.webapis.avplay.setSelectTrack('TEXT', choice.index);
          global.CSCompat.showToast('Embedded subtitles enabled');
        } catch (e) {}
      }
    });
  }

  function handleRemoteKey(keyCode) {
    if (!isOpen) return false;
    var K = global.CSCompat.KEYS;
    var step = global.CSCompat.getSettings().seekStepSec || 10;

    if (keyCode === K.PLAY) { play(); return true; }
    if (keyCode === K.PAUSE) { pause(); return true; }
    if (keyCode === K.PLAY_PAUSE) { togglePlayPause(); return true; }
    if (keyCode === K.STOP) { close(); return true; }
    if (keyCode === K.REWIND) { seekDelta(-step); return true; }
    if (keyCode === K.FAST_FORWARD) { seekDelta(step); return true; }
    if (keyCode === K.RED) { openSourcePicker(); return true; }
    if (keyCode === K.GREEN) { openSubtitlePicker(); return true; }
    if (keyCode === K.YELLOW) { openAudioPicker(); return true; }
    if (keyCode === K.BLUE) { cycleAspect(); return true; }

    // When HUD is hidden, Left/Right seek directly and Up/Down/Enter reveal HUD
    if (dom.hud && dom.hud.classList.contains('hud-hidden')) {
      if (keyCode === K.LEFT) { seekDelta(-step); return true; }
      if (keyCode === K.RIGHT) { seekDelta(step); return true; }
      if (keyCode === K.ENTER || keyCode === K.UP || keyCode === K.DOWN) {
        showHud(true);
        global.SpatialNav.focusElement(dom.playPauseBtn, true);
        return true;
      }
    } else {
      showHud(true);
    }
    return false;
  }

  // Mandatory Samsung Tizen 5.5 Multitasking Lifecycle Handler
  document.addEventListener('visibilitychange', function () {
    if (!isOpen || activeEngine !== 'avplay' || !global.CSCompat.hasAVPlay()) return;
    try {
      if (document.hidden) {
        persistProgress();
        global.webapis.avplay.suspend();
      } else {
        global.webapis.avplay.restore();
      }
    } catch (e) {}
  });

  function bindControls(onExit, onOpenPicker) {
    initDom();
    onExitCallback = onExit;
    onOpenPickerCallback = onOpenPicker;

    document.getElementById('ctrl-rew').onclick = function () {
      seekDelta(-(global.CSCompat.getSettings().seekStepSec || 10));
    };
    document.getElementById('ctrl-playpause').onclick = togglePlayPause;
    document.getElementById('ctrl-fwd').onclick = function () {
      seekDelta(global.CSCompat.getSettings().seekStepSec || 10);
    };
    document.getElementById('ctrl-sources').onclick = openSourcePicker;
    document.getElementById('ctrl-audio').onclick = openAudioPicker;
    document.getElementById('ctrl-subs').onclick = openSubtitlePicker;
    document.getElementById('ctrl-aspect').onclick = cycleAspect;
    document.getElementById('ctrl-exit').onclick = close;
  }

  global.CSPlayer = {
    bindControls: bindControls,
    open: open,
    close: close,
    isOpen: function () { return isOpen; },
    toggleHud: toggleHud,
    handleRemoteKey: handleRemoteKey,
    applySubtitleStyle: applySubtitleStyle
  };
})(window);
