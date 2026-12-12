/**
 * 2027 考研全科双轨随身背诵手卷 · 核心交互引擎 (全科金石朱墨专研版)
 * 深度集成 807 专业课、706 专业课 与 考研英语写作听力磨耳库
 * 支持纯本地离线 (ZERO-CORS) 瞬时加载与全量 176 音轨毫秒级点读对齐
 */

(function () {
  'use strict';
  const listenTracker = window.KaoyanListen;

  // 安全前置初始化同步补偿量 (保留用户显式设置，默认 0.15s 灵敏合拍)
  let initialSyncOffset = 0.15;
  try {
    const rawSync = localStorage.getItem('kaoyan_sync_offset');
    const savedSync = rawSync !== null ? parseFloat(rawSync) : NaN;
    if (!isNaN(savedSync) && savedSync >= -0.2 && savedSync <= 0.35) {
      initialSyncOffset = savedSync;
    } else {
      initialSyncOffset = 0.15;
      localStorage.setItem('kaoyan_sync_offset', '0.15');
    }
  } catch (e) {
    initialSyncOffset = 0.15;
  }

  const state = {
    allData: null,
    currentSubject: '807', // '807' | '706' | 'pol' | 'en'
    polSubMode: localStorage.getItem('kaoyan_pol_submode') || 'recite47', // 'recite47' | 'xutao16' | 'tuijie11' | 'sprint5'
    polCategory: localStorage.getItem('kaoyan_pol_cat') || 'all', // 'all' | 'my' | 'mzt' | 'xsx' | 'sg' | 'sx'
    polXtVoice: localStorage.getItem('kaoyan_pol_xt_voice') || 'anlang', // 'anlang' | 'voice'
    polSubCardId: localStorage.getItem('kaoyan_pol_subcard_id') || null,
    polData: null,
    currentTrack: 1, // 1: 考场直接答题/中英磨耳, 2: 答题版逻辑精解/替换仿写
    activeItemId: null,
    activeItem: null,
    activeSentences: [],
    currentSentIndex: -1,
    
    // 播放状态
    isPlaying: false,
    speed: 1.0,
    playMode: 'sequence', // 'sequence', 'item', 'section', 'loop3', 'sentence', 'range'
    clozeMode: 'off', // 'off' | 'keyword' | 'body'
    clozeFilterMode: (function () {
      try {
        const saved = localStorage.getItem('kaoyan_cloze_filter');
        return (saved === 'skeleton' || saved === 'scoring' || saved === 'all') ? saved : 'all';
      } catch (e) { return 'all'; }
    })(),
    reciteMode: 'normal',
    relayMode: (function () {
      try {
        const saved = localStorage.getItem('kaoyan_relay_mode');
        return ['full', 'pile', 'reverse', 'kw'].includes(saved) ? saved : 'full';
      } catch (e) { return 'full'; }
    })(),
    relayShowGlue: (function () {
      try {
        return localStorage.getItem('kaoyan_relay_glue') !== '0';
      } catch (e) { return true; }
    })(),
    loopCount: 0,
    sentenceRepeatCount: 3, // 2..10
    sectionRepeatCount: 0,  // 0 (∞) | 2..10
    rangeRepeatCount: 0,    // 0 (∞) | 2..10
    rangeSelection: { itemKey: '', startIdx: -1, endIdx: -1, step: 'idle', completed: false }, // step: 'idle' | 'pick-start' | 'pick-end' | 'ready'
    loopGapMs: 500,         // 0 | 500 | 800 | 1200
    fontSize: 17,
    theme: 'parchment',
    
    // 筛选条件
    tierFilter: 'all',
    masteryFilter: 'all', // 'all' | 'unlearned' | 'familiar' | 'mastered'
    scoreFilter: 'all',
    searchQuery: '',
    
    // 研学掌握度与打卡数据 (localStorage 持久化)
    masteryState: {}, // itemId -> 'unlearned' | 'familiar' | 'mastered'
    studyLogs: { dates: [], totalCardsCompleted: 0 },

    lastUserScrollTime: 0,
    syncOffset: initialSyncOffset,
    mediaTrackMode: (function () {
      try {
        return localStorage.getItem('kaoyan_media_track_mode') === 'sentence' ? 'sentence' : 'item';
      } catch (e) { return 'item'; }
    })(),
    sleepTimerMode: 'off', // 'off' | 'end_of_item' | '15m' | '30m' | '45m'
    sleepTimerEndAt: 0
  };

  const SLEEP_TIMER_OPTIONS = [
    { id: 'off', label: '关闭', mins: 0 },
    { id: 'end_of_item', label: '播完本篇', mins: -1 },
    { id: '15m', label: '15分钟', mins: 15 },
    { id: '30m', label: '30分钟', mins: 30 },
    { id: '45m', label: '45分钟', mins: 45 }
  ];

  let sleepTimerInterval = null;
  let dockSwipeBlockedByProgress = false;
  let wasPlayingBeforeHidden = false;
  let interruptedWhileHidden = false;
  let userInitiatedPauseAt = 0;
  let userPausedExplicitly = false;
  let hiddenAtTs = 0;
  let lockRecoveryAttempted = false;
  let isResumingPlayback = false;
  let resumingPlaybackTimer = null;
  let track2PrefixSkipped = false;
  let track2ManualExtraSpan = null; // { partGroup: 'prefix'|'suffix', start, end, endIdx } | null

  let isPolDataLoading = false;
  let polDataLoadPromise = null;
  let syncRafId = null;
  let lastRafRunTs = 0;
  let lastMediaPosSyncTs = 0;
  let lastSpotlightEl = null;
  let lastSpotlightEls = [];
  let lastLinkedClickInfo = null; // { el, box, idx, ts }
  let lastAudioErrorRecoverSrc = '';
  let isProgrammaticScrolling = false;
  let programmaticScrollTimer = null;
  let seekToken = 0;
  let audioTrackGen = 0;
  let activeSeekListeners = null;
  let lastMediaSessionKey = '';
  let lastHudSectionKey = '';
  let lastHudTrackKey = '';
  let lastHudTitleText = '';
  let xtIntroAutoSkipped = false;
  let playModeCloseTimer = null;
  let playModeOpenRaf = null;
  let speedModalCloseTimer = null;
  let lastListenSaveTs = 0;
  let listenAnchor = null;
  let listenContext = null;
  let listenLogsDirty = false;
  let rangePractice = null;

  // 严密循环闭环与寻音防重入锁引擎 (Anti-Reentry & Drift-Prevention Engine)
  let isLoopSeeking = false;
  let loopSeekTimer = null;
  let loopSeekTargetTime = null;
  let lastSeekTs = 0;
  let manualSeekEpoch = 0;
  let isLoopGapWaiting = false;
  let loopGapTimer = null;
  let loopGapEpoch = 0;
  let loopGapAudioCtx = null;
  let loopGapKeepaliveNode = null;
  let bgBoundaryTimer = null;
  let bgWatchdogTimer = null;
  let isSwitchingAudioSrc = false;
  let switchingSrcTimer = null;
  let prefetchAudioEl = null;
  let prefetchedAudioUrl = '';
  const muteLockReasons = new Map();
  let muteBaselineMuted = false;
  let lastLiveRepeatText = '';
  let lastLiveRepeatHost = null;
  let lastLiveRepeatWaiting = false;
  let liveRepeatBadgeEl = null;
  let pendingSeekTarget = null; // { token, time, idx, startedAt, mutedForSeek }
  let pendingSeekTimer = null;
  let lastClickedSentGuard = null; // { idx, time, until }

  function isIOSLikeEnv() {
    if (typeof navigator === 'undefined') return false;
    return (
      /iPad|iPhone|iPod/.test(navigator.userAgent || '') ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ||
      navigator.standalone === true
    );
  }

  function isMobileOrStandalonePWA() {
    if (isIOSLikeEnv()) return true;
    if (typeof navigator !== 'undefined' && /Android|Mobile|HarmonyOS|MicroMessenger/i.test(navigator.userAgent || '')) {
      return true;
    }
    try {
      if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) {
        return true;
      }
    } catch (e) {}
    return false;
  }

  function clearBgBoundaryTimer() {
    if (bgBoundaryTimer) {
      clearTimeout(bgBoundaryTimer);
      bgBoundaryTimer = null;
    }
  }

  function clearBgWatchdogTimer() {
    if (bgWatchdogTimer) {
      clearInterval(bgWatchdogTimer);
      bgWatchdogTimer = null;
    }
  }

  function clearSwitchingAudioSrc() {
    isSwitchingAudioSrc = false;
    if (switchingSrcTimer) {
      clearTimeout(switchingSrcTimer);
      switchingSrcTimer = null;
    }
  }

  function withAudioVersion(url) {
    const raw = String(url || '').trim();
    if (!raw) return '';
    if (/^(blob:|data:)/i.test(raw)) return raw;
    if (/[?&]v=/.test(raw)) return raw;
    const ver = (typeof APP_BUILD_ID !== 'undefined' && APP_BUILD_ID) ? APP_BUILD_ID : '3.5.12';
    return raw + (raw.includes('?') ? '&' : '?') + 'v=' + encodeURIComponent(ver);
  }

  function assignAudioSource(url, autoPlay = false) {
    const versioned = withAudioVersion(url);
    if (!versioned) return;
    ensureMainAudioMounted();
    clearSwitchingAudioSrc();
    if (autoPlay) {
      isSwitchingAudioSrc = true;
      switchingSrcTimer = setTimeout(() => {
        isSwitchingAudioSrc = false;
        switchingSrcTimer = null;
      }, 2200);
    }
    audio.preload = 'auto';
    audio.src = versioned;
    if (!autoPlay) {
      try { audio.load(); } catch (e) {}
    }
    audio.playbackRate = state.speed;
  }

  function getNextTrackAudioUrl() {
    try {
      if (state.currentSubject === 'pol' && state.polSubMode === 'recite47' && state.currentTrack === 2 && state.activeItem?.track2?.subCards?.length > 1) {
        const subCards = state.activeItem.track2.subCards;
        const curIdx = subCards.findIndex(c => c.cardId === state.polSubCardId);
        if (curIdx >= 0 && curIdx < subCards.length - 1) {
          return subCards[curIdx + 1]?.audio || '';
        }
      }
      const list = getCurrentItemsList();
      const currIdx = Array.isArray(list) ? list.findIndex(x => x.id === state.activeItemId) : -1;
      if (currIdx === -1 || currIdx >= list.length - 1) return '';
      const nextItem = list[currIdx + 1];
      if (!nextItem) return '';
      if (state.currentSubject === 'pol') {
        if (state.polSubMode === 'xutao16') {
          return state.polXtVoice === 'anlang' ? (nextItem.anlang_audio || '') : (nextItem.voice_audio || '');
        }
        if (state.polSubMode === 'tuijie11' || state.polSubMode === 'sprint5') {
          return nextItem.audio || '';
        }
        if (state.currentTrack === 1) {
          return nextItem.track1?.audio || '';
        }
        return nextItem.track2?.subCards?.[0]?.audio || '';
      }
      const tr = state.currentTrack === 1 ? nextItem.track1 : nextItem.track2;
      return tr?.audio || '';
    } catch (e) {
      return '';
    }
  }

  function scheduleNextTrackPrefetch() {
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (state.playMode !== 'sequence') return;
      const nextRaw = getNextTrackAudioUrl();
      const nextUrl = withAudioVersion(nextRaw);
      if (!nextUrl || nextUrl === prefetchedAudioUrl) return;
      prefetchedAudioUrl = nextUrl;
      // 第一性原理：严禁在文档内创建第二枚 <audio muted> 预加载节点，避免 iOS WebKit 多媒体实例竞争导致锁屏停播与耳机控制失焦
      if (typeof fetch === 'function') {
        const resolved = new URL(nextUrl, window.location.href).href;
        if (/^https?:/i.test(resolved)) {
          fetch(resolved, {
            method: 'GET',
            headers: { Range: 'bytes=0-131071' },
            credentials: 'same-origin'
          }).catch(() => {});
        }
      }
    } catch (e) {}
  }

  function syncAudioMutedFromLocks() {
    try {
      if ((typeof document !== 'undefined' && document.hidden) || isIOSLikeEnv()) {
        if (muteLockReasons.size > 0) {
          muteLockReasons.forEach(t => { if (t) clearTimeout(t); });
          muteLockReasons.clear();
        }
        audio.muted = false;
        return;
      }
      audio.muted = muteLockReasons.size > 0;
    } catch (e) {}
  }

  function setInternalMuteLock(reason, maxMs = 0) {
    if ((typeof document !== 'undefined' && document.hidden) || isIOSLikeEnv()) {
      releaseAllInternalMuteLocks();
      return;
    }
    muteBaselineMuted = false;
    const prevTimer = muteLockReasons.get(reason);
    if (prevTimer) clearTimeout(prevTimer);
    let timerId = 0;
    if (maxMs > 0) {
      timerId = setTimeout(() => releaseInternalMuteLock(reason), maxMs);
    }
    muteLockReasons.set(reason, timerId);
    syncAudioMutedFromLocks();
  }

  function releaseInternalMuteLock(reason) {
    if (!muteLockReasons.has(reason)) return;
    const t = muteLockReasons.get(reason);
    if (t) clearTimeout(t);
    muteLockReasons.delete(reason);
    syncAudioMutedFromLocks();
  }

  function releaseAllInternalMuteLocks() {
    muteLockReasons.forEach(t => { if (t) clearTimeout(t); });
    muteLockReasons.clear();
    muteBaselineMuted = false;
    try { audio.muted = false; } catch (e) {}
  }

  function reconcileStaleMuteLocks() {
    if (typeof document !== 'undefined' && document.hidden) {
      releaseAllInternalMuteLocks();
      return;
    }
    const hasActiveSeek = Boolean(pendingSeekTarget && pendingSeekTarget.token === seekToken);
    if (!hasActiveSeek) releaseInternalMuteLock('pendingSeek');
    if (!isLoopGapWaiting && !isLoopSeeking) releaseInternalMuteLock('loopGuard');
    if (!isLoopGapWaiting) releaseInternalMuteLock('loopGap');
    if (muteLockReasons.size === 0 && audio.muted) {
      syncAudioMutedFromLocks();
    }
  }

  function detachActiveSeekListeners() {
    if (!activeSeekListeners) return;
    try {
      audio.removeEventListener('loadedmetadata', activeSeekListeners);
      audio.removeEventListener('canplay', activeSeekListeners);
    } catch (e) {}
    activeSeekListeners = null;
  }

  function clearPendingSeek(restoreMute = true) {
    detachActiveSeekListeners();
    if (pendingSeekTimer) {
      clearTimeout(pendingSeekTimer);
      pendingSeekTimer = null;
    }
    if (pendingSeekTarget && restoreMute && pendingSeekTarget.mutedForSeek) {
      releaseInternalMuteLock('pendingSeek');
    }
    pendingSeekTarget = null;
  }

  function findSectionIndexAtTime(time) {
    if (!currentFrameworkSections || currentFrameworkSections.length === 0) return -1;
    const t = Math.max(0, typeof time === 'number' ? time : parseFloat(time || 0));
    if (t < currentFrameworkSections[0].start) return 0;
    let matched = 0;
    for (let i = 0; i < currentFrameworkSections.length; i++) {
      if (t >= currentFrameworkSections[i].start - 0.02) {
        matched = i;
      }
    }
    return matched;
  }

  function getLoopCutoff(start, end, nextStart) {
    const safeStart = typeof start === 'number' && !isNaN(start) ? start : 0;
    const hasEnd = typeof end === 'number' && !isNaN(end) && end > safeStart;
    const hasNext = typeof nextStart === 'number' && isFinite(nextStart) && nextStart > safeStart;
    const safeEnd = hasEnd ? end : (hasNext ? nextStart : Infinity);
    if (!isFinite(safeEnd)) return Infinity;
    const span = Math.max(0, safeEnd - safeStart);
    const rate = Math.max(0.8, Math.min(2.5, Number((typeof audio !== 'undefined' && audio && audio.playbackRate) || (state && state.speed) || 1)));
    const isHiddenBg = typeof document !== 'undefined' && document.hidden;
    // 按倍速自适应预留 DAC 硬件输出缓冲与 RAF/timeupdate 帧间隔，后台态适当放大前瞻以防锁屏 timeupdate 节流冲界
    const endGuard = isHiddenBg
      ? Math.min(0.24, 0.11 * rate, span * 0.25)
      : Math.min(0.16, 0.065 * rate, span * 0.22);
    const nextGuard = isHiddenBg
      ? Math.min(0.36, 0.20 * rate, span * 0.30)
      : Math.min(0.26, 0.145 * rate, span * 0.28);
    const rawCutoff = hasNext
      ? Math.min(safeEnd - endGuard, nextStart - nextGuard)
      : (safeEnd - endGuard);
    return Math.max(safeStart + 0.06, rawCutoff);
  }

  function getCardTimedSentences(card) {
    if (!card) return [];
    const candidates = card.querySelectorAll('[data-sent-idx], [data-sent-id], [data-start], .recite-sent, .recite-sent-item, .recite-sentence, .tj-sent-span, .tj-point-card');
    const filtered = Array.from(candidates).filter(node => {
      if (node.dataset.sentIdx !== undefined && node.dataset.sentIdx !== '') return true;
      if (node.dataset.sentId !== undefined && node.dataset.sentId !== '') return true;
      if (node.dataset.start !== undefined && node.dataset.start !== '' && !isNaN(parseFloat(node.dataset.start))) return true;
      if (node.classList.contains('tj-point-card') && node.dataset.pointId) return true;
      return false;
    });
    const primaryFiltered = filtered.filter(node => !node.classList.contains('t1-linked-sent') && node.dataset.linkedSentIdx === undefined);
    const effective = primaryFiltered.length > 0 ? primaryFiltered : filtered;
    // 按 0-based sentIdx / 物理起始时间排序，消除政治 47 章卡首徽章与音频栏 DOM 倒序造成的跳句错位
    return effective
      .map((node, domOrder) => {
        const idxNum = node.dataset.sentIdx !== undefined ? parseInt(node.dataset.sentIdx, 10) : NaN;
        const startNum = node.dataset.start !== undefined ? parseFloat(node.dataset.start) : NaN;
        return { node, domOrder, idxNum, startNum };
      })
      .sort((a, b) => {
        const aHasIdx = !isNaN(a.idxNum);
        const bHasIdx = !isNaN(b.idxNum);
        if (aHasIdx && bHasIdx && a.idxNum !== b.idxNum) return a.idxNum - b.idxNum;
        const aHasStart = !isNaN(a.startNum);
        const bHasStart = !isNaN(b.startNum);
        if (aHasStart && bHasStart && Math.abs(a.startNum - b.startNum) > 1e-4) return a.startNum - b.startNum;
        return a.domOrder - b.domOrder;
      })
      .map(item => item.node);
  }

  function clearLoopSeekLock() {
    isLoopSeeking = false;
    loopSeekTargetTime = null;
    if (loopSeekTimer) {
      clearTimeout(loopSeekTimer);
      loopSeekTimer = null;
    }
  }

  function isLoopSeekInFlight(cur) {
    if (!isLoopSeeking) return false;
    const age = Date.now() - lastSeekTs;
    if (age >= 850) {
      clearLoopSeekLock();
      return false;
    }
    if (
      !audio.seeking &&
      audio.readyState >= 2 &&
      loopSeekTargetTime !== null &&
      typeof cur === 'number' &&
      Math.abs(cur - loopSeekTargetTime) <= 0.38 &&
      age >= 35
    ) {
      clearLoopSeekLock();
      return false;
    }
    return true;
  }

  function triggerLoopSeek(targetTime, targetSentIdx = null) {
    const now = Date.now();
    if (isLoopSeeking && (now - lastSeekTs < 150)) {
      return;
    }
    isLoopSeeking = true;
    loopSeekTargetTime = targetTime;
    lastSeekTs = now;
    try {
      setAudioPosition(targetTime);
    } catch (err) {
      console.warn('Seek error:', err);
    }
    if (targetSentIdx !== null && typeof targetSentIdx === 'number' && state.activeSentences && targetSentIdx >= 0 && targetSentIdx < state.activeSentences.length) {
      state.currentSentIndex = targetSentIdx;
      highlightSentence(targetSentIdx);
    }
    if (loopSeekTimer) clearTimeout(loopSeekTimer);
    loopSeekTimer = setTimeout(() => {
      isLoopSeeking = false;
      loopSeekTargetTime = null;
      loopSeekTimer = null;
    }, 850);
  }

  const audio = new Audio();
  audio.id = 'kaoyanMainAudio';
  audio.preload = 'auto';
  try {
    audio.setAttribute('playsinline', '');
    audio.setAttribute('webkit-playsinline', '');
    audio.style.display = 'none';
  } catch (e) {}
  window.state = state;
  window.audio = audio;

  function ensureMainAudioMounted() {
    try {
      if (typeof document !== 'undefined' && document.body && !audio.parentNode) {
        document.body.appendChild(audio);
      }
    } catch (e) {}
  }

  const el = {};

  function engageLoopMuteGuard(maxMs = 150) {
    if ((typeof document !== 'undefined' && document.hidden) || isIOSLikeEnv()) return;
    setInternalMuteLock('loopGuard', maxMs);
  }

  function releaseLoopMuteGuard() {
    releaseInternalMuteLock('loopGuard');
  }

  function ensureAudioContextWarmed() {
    // iOS/iPadOS Safari 与独立 PWA 下严禁空闲激活 AudioContext，避免锁屏切换时与 <audio> 争夺 AVAudioSession 中断态
    if (isIOSLikeEnv()) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!loopGapAudioCtx) loopGapAudioCtx = new Ctx();
      if (loopGapAudioCtx.state === 'suspended' || loopGapAudioCtx.state === 'interrupted') {
        loopGapAudioCtx.resume().catch(() => {});
      }
    } catch (e) {}
  }

  function markResumingPlayback(ms = 900) {
    isResumingPlayback = true;
    if (resumingPlaybackTimer) clearTimeout(resumingPlaybackTimer);
    resumingPlaybackTimer = setTimeout(() => {
      isResumingPlayback = false;
      resumingPlaybackTimer = null;
    }, ms);
  }

  function clearResumingPlayback() {
    isResumingPlayback = false;
    if (resumingPlaybackTimer) {
      clearTimeout(resumingPlaybackTimer);
      resumingPlaybackTimer = null;
    }
  }

  function playAudioWithStateSync(label = 'Play', allowCanplayRetry = false) {
    ensureMainAudioMounted();
    if ((typeof document !== 'undefined' && document.hidden) || isIOSLikeEnv()) {
      releaseAllInternalMuteLocks();
    }
    userPausedExplicitly = false;
    audio.playbackRate = state.speed;
    if (audio.error && hasAudioSource()) {
      const curSrc = audio.getAttribute('src') || audio.src;
      if (curSrc) {
        try {
          audio.src = curSrc;
          audio.load();
        } catch (e) {}
      }
    } else if (audio.readyState === 0 && audio.networkState === 3 && hasAudioSource()) {
      try { audio.load(); } catch (e) {}
    }
    const playGen = audioTrackGen;
    markResumingPlayback(1200);
    const retryPlayOnReady = () => {
      let retried = false;
      const onReady = () => {
        if (retried) return;
        retried = true;
        audio.removeEventListener('canplay', onReady);
        audio.removeEventListener('loadeddata', onReady);
        if (playGen !== audioTrackGen || !hasAudioSource() || audio.error || !audio.paused) return;
        // 直接在 canplay 事件回调内同步拉起 play()，严禁套 setTimeout 丢失 iOS 后台媒体激活令牌
        audio.play().catch(err2 => {
          if (playGen !== audioTrackGen) return;
          if (err2 && err2.name === 'AbortError') return;
          clearResumingPlayback();
          if (document.hidden) interruptedWhileHidden = true;
          state.isPlaying = false;
          updatePlayBtnUI();
          updateMediaSessionState(true);
        });
      };
      if (audio.readyState >= 2) {
        onReady();
      } else {
        audio.addEventListener('canplay', onReady, { once: true });
        audio.addEventListener('loadeddata', onReady, { once: true });
      }
    };
    const playPromise = audio.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(err => {
        if (playGen !== audioTrackGen) return;
        const isAbort = Boolean(err && err.name === 'AbortError');
        if (isAbort) {
          if (allowCanplayRetry && hasAudioSource() && !audio.error) {
            retryPlayOnReady();
          } else {
            clearResumingPlayback();
          }
          return;
        }
        console.log(label + ' failed:', err);
        if (allowCanplayRetry && hasAudioSource() && !audio.error && audio.readyState < 2) {
          retryPlayOnReady();
          return;
        }
        clearResumingPlayback();
        if (audio.paused) {
          if (document.hidden && (Date.now() - userInitiatedPauseAt > 800)) {
            interruptedWhileHidden = true;
          }
          state.isPlaying = false;
          updatePlayBtnUI();
          updateMediaSessionState(true);
        }
      });
    }
    return playPromise;
  }

  function startLoopGapKeepalive() {
    if (isMobileOrStandalonePWA()) return;
    try {
      ensureAudioContextWarmed();
      if (!loopGapAudioCtx) return;
      if (loopGapKeepaliveNode) return;
      const osc = loopGapAudioCtx.createOscillator();
      const gain = loopGapAudioCtx.createGain();
      gain.gain.value = 0.00015;
      osc.frequency.value = 220;
      osc.connect(gain);
      gain.connect(loopGapAudioCtx.destination);
      osc.start();
      loopGapKeepaliveNode = { osc, gain };
    } catch (e) {}
  }

  function stopLoopGapKeepalive() {
    if (!loopGapKeepaliveNode) return;
    try { loopGapKeepaliveNode.osc.stop(); } catch (e) {}
    try { loopGapKeepaliveNode.osc.disconnect(); } catch (e) {}
    try { loopGapKeepaliveNode.gain.disconnect(); } catch (e) {}
    loopGapKeepaliveNode = null;
  }

  function cancelLoopGapWait() {
    isLoopGapWaiting = false;
    loopGapEpoch++;
    if (loopGapTimer) {
      clearTimeout(loopGapTimer);
      loopGapTimer = null;
    }
    stopLoopGapKeepalive();
    releaseInternalMuteLock('loopGap');
    releaseLoopMuteGuard();
  }

  function pauseDuringGapWait() {
    cancelLoopGapWait();
    clearResumingPlayback();
    userPausedExplicitly = true;
    wasPlayingBeforeHidden = false;
    interruptedWhileHidden = false;
    state.isPlaying = false;
    try {
      if (!audio.paused) audio.pause();
    } catch (e) {}
    if (syncRafId) {
      cancelAnimationFrame(syncRafId);
      syncRafId = null;
    }
    updatePlayBtnUI();
    updateHUDDisplay(audio.currentTime || 0);
    updateMediaSessionState(true);
  }

  function resetAudioTrackPlayback(autoPlay = false) {
    audioTrackGen++;
    seekToken++;
    manualSeekEpoch++;
    clearBgBoundaryTimer();
    accumulateListeningTime(true);
    listenAnchor = null;
    listenContext = null;
    rangePractice = null;
    cancelLoopGapWait();
    clearPendingSeek(true);
    isLoopSeeking = false;
    if (loopSeekTimer) {
      clearTimeout(loopSeekTimer);
      loopSeekTimer = null;
    }
    xtIntroAutoSkipped = false;
    track2PrefixSkipped = false;
    track2ManualExtraSpan = null;
    lastAudioErrorRecoverSrc = '';
    clearResumingPlayback();
    if (!autoPlay) {
      userPausedExplicitly = true;
      wasPlayingBeforeHidden = false;
      interruptedWhileHidden = false;
      try {
        if (!audio.paused) audio.pause();
      } catch (e) {}
      state.isPlaying = false;
      if (syncRafId) {
        cancelAnimationFrame(syncRafId);
        syncRafId = null;
      }
    }
  }

  const TRACK2_BODY_PARTS = new Set([
    'intro',
    'section_title',
    'step',
    'noun_title',
    'noun_s1',
    'noun_s2',
    'noun_s3',
    'conclusion'
  ]);

  function isTrack2RelayMicroActive() {
    return Boolean(
      state.currentTrack === 2 &&
      state.currentSubject !== 'en' &&
      state.currentSubject !== 'pol' &&
      state.activeItem &&
      state.activeItem.relay_micro &&
      state.activeItem.track2 &&
      Array.isArray(state.activeItem.track2.micro_slots) &&
      state.activeItem.track2.micro_slots.length > 0 &&
      state.activeSentences &&
      state.activeSentences.length > 0
    );
  }

  function getTrack2SlotPartMap() {
    const partBySentId = new Map();
    if (!isTrack2RelayMicroActive()) return partBySentId;
    state.activeItem.track2.micro_slots.forEach(sl => {
      const part = sl && sl.part ? String(sl.part) : '';
      (sl && Array.isArray(sl.clauses) ? sl.clauses : []).forEach(c => {
        if (c && c.sent_id !== undefined && c.sent_id !== null) {
          partBySentId.set(String(c.sent_id), part);
        }
      });
    });
    return partBySentId;
  }

  /**
   * 计算轨道二逻辑微缩的“正式正文”边界（严格从“引”到主体各点/“结”，排除标题、“记忆串讲/串线”与尾端“防混/抽查”）
   */
  function getTrack2BodyBounds() {
    if (!isTrack2RelayMicroActive()) return null;
    const partBySentId = getTrack2SlotPartMap();
    const sents = state.activeSentences;
    let firstIdx = -1;
    let lastIdx = -1;
    const bodySentences = [];
    for (let i = 0; i < sents.length; i++) {
      const s = sents[i];
      const part = partBySentId.get(String(s.id)) || '';
      if (TRACK2_BODY_PARTS.has(part)) {
        if (firstIdx === -1) firstIdx = i;
        lastIdx = i;
        bodySentences.push(s);
      }
    }
    if (firstIdx === -1 || lastIdx < firstIdx) return null;
    const firstSent = sents[firstIdx];
    const lastSent = sents[lastIdx];
    const afterSent = (lastIdx + 1 < sents.length) ? sents[lastIdx + 1] : null;
    const startTime = typeof firstSent.start === 'number' ? firstSent.start : parseFloat(firstSent.start || 0);
    const endTime = typeof lastSent.end === 'number' ? lastSent.end : parseFloat(lastSent.end || (afterSent ? afterSent.start : Infinity));
    const afterStart = afterSent ? (typeof afterSent.start === 'number' ? afterSent.start : parseFloat(afterSent.start)) : Infinity;
    const cutoff = getLoopCutoff(startTime, endTime, afterStart);
    return {
      startIdx: firstIdx,
      endIdx: lastIdx,
      startTime,
      endTime,
      afterStart,
      cutoff,
      bodySentences,
      partBySentId
    };
  }

  function maybeSkipTrack2Prefix(cur) {
    if (isLoopSeeking) return false;
    if (pendingSeekTarget && pendingSeekTarget.token === seekToken) return false;
    if (track2ManualExtraSpan) return false;
    const bounds = getTrack2BodyBounds();
    if (!bounds || bounds.startTime <= 0.15) return false;
    if (cur >= bounds.startTime - 0.12) {
      track2PrefixSkipped = true;
      return false;
    }
    if (track2PrefixSkipped && state.playMode !== 'item' && state.playMode !== 'sequence') {
      return false;
    }
    if (audio.readyState < 1) return false;
    track2PrefixSkipped = true;
    triggerLoopSeek(bounds.startTime, bounds.startIdx);
    return true;
  }

  function maybeSkipXutaoIntro(cur) {
    if (xtIntroAutoSkipped || isLoopSeeking) return false;
    if (pendingSeekTarget && pendingSeekTarget.token === seekToken) return false;
    if (state.currentSubject !== 'pol' || state.polSubMode !== 'xutao16') return false;
    const firstPoint = state.activeSentences && state.activeSentences[0];
    if (!firstPoint || typeof firstPoint.start !== 'number' || firstPoint.start <= 0.5) return false;
    if (cur >= firstPoint.start - 0.3) {
      xtIntroAutoSkipped = true;
      return false;
    }
    if (audio.readyState < 1) return false;
    xtIntroAutoSkipped = true;
    triggerLoopSeek(firstPoint.start, 0);
    return true;
  }

  /**
   * 统一闭环跳转/推进控制器：立即落位指针与高光，并按用户配置的停顿气口延迟复播
   */
  function performLoopTransition(targetTime, options = {}) {
    const {
      targetSentIdx = null,
      targetSecIdx = null,
      shouldResume = true,
      useGap = false
    } = options;

    cancelLoopGapWait();
    if (typeof targetSecIdx === 'number' && targetSecIdx >= 0 && targetSecIdx < currentFrameworkSections.length) {
      currentActiveSectionIndex = targetSecIdx;
    }

    if (el.timeCurrent) el.timeCurrent.textContent = formatTime(targetTime);
    const dur = audio.duration || 0;
    if (dur > 0 && el.progressFill) {
      el.progressFill.style.width = Math.min(100, (targetTime / dur) * 100) + '%';
    }

    const gapMs = (useGap && !document.hidden) ? (Number(state.loopGapMs) || 0) : 0;
    if (gapMs > 0 && shouldResume && hasAudioSource()) {
      const myEpoch = ++loopGapEpoch;
      isLoopGapWaiting = true;
      state.isPlaying = true;
      // 第一性原理：前台停顿气口期间先暂停再寻音至 targetTime（包括 iOS 禁静音环境），
      // 彻底杜绝边播边等待导致放完前两个字后二次回跳复读！若中途锁屏，visibilitychange 会立刻无感续播
      if (!isIOSLikeEnv()) {
        engageLoopMuteGuard(Math.max(180, Math.min(300, gapMs)));
      }
      try {
        if (!audio.paused) audio.pause();
      } catch (e) {}
      startLoopGapKeepalive();
      triggerLoopSeek(targetTime, targetSentIdx);
      updatePlayBtnUI();
      updateHUDDisplay(targetTime);
      updateMediaSessionState(true);
      loopGapTimer = setTimeout(() => {
        if (myEpoch !== loopGapEpoch) return;
        isLoopGapWaiting = false;
        loopGapTimer = null;
        stopLoopGapKeepalive();
        if (!state.isPlaying || !hasAudioSource()) {
          releaseInternalMuteLock('loopGap');
          releaseLoopMuteGuard();
          return;
        }
        const needReseek = Math.abs((audio.currentTime || 0) - targetTime) > 0.08;
        const startPlayCleanly = () => {
          if (myEpoch !== loopGapEpoch || !state.isPlaying || !hasAudioSource()) {
            releaseInternalMuteLock('loopGap');
            releaseLoopMuteGuard();
            return;
          }
          updateHUDDisplay(audio.currentTime || targetTime);
          releaseInternalMuteLock('loopGap');
          releaseLoopMuteGuard();
          if (audio.paused) {
            playAudioWithStateSync('Loop gap resume', true);
          }
        };
        if (needReseek || audio.seeking) {
          if (!document.hidden && !isIOSLikeEnv()) engageLoopMuteGuard(220);
          releaseInternalMuteLock('loopGap');
          if (needReseek) {
            try { setAudioPosition(targetTime); } catch (e) {}
          }
          if (audio.seeking && audio.readyState >= 1) {
            let started = false;
            const onSettled = () => {
              if (started) return;
              started = true;
              audio.removeEventListener('seeked', onSettled);
              clearTimeout(fbTimer);
              startPlayCleanly();
            };
            const fbTimer = setTimeout(onSettled, 140);
            audio.addEventListener('seeked', onSettled, { once: true });
          } else {
            startPlayCleanly();
          }
        } else {
          startPlayCleanly();
        }
      }, gapMs);
    } else {
      if (!document.hidden) {
        engageLoopMuteGuard(200);
      } else {
        releaseAllInternalMuteLocks();
      }
      triggerLoopSeek(targetTime, targetSentIdx);
      updateHUDDisplay(targetTime);
      if (shouldResume && audio.paused) {
        playAudioWithStateSync('Loop transition play', true);
      }
    }
  }

  const REPEAT_COUNT_OPTIONS = [2, 3, 4, 5, 6, 7, 8, 9, 10];
  const SPEED_OPTIONS = [0.8, 0.9, 1.0, 1.1, 1.2, 1.4, 1.5, 2.0];
  const LOOP_GAP_OPTIONS = [
    { ms: 0, label: '0s 无停顿' },
    { ms: 500, label: '0.5s 微喘气' },
    { ms: 800, label: '0.8s 默念缓冲' },
    { ms: 1200, label: '1.2s 完整复述' }
  ];

  function getActiveRepeatTarget() {
    if (state.playMode === 'loop3') {
      return Math.max(2, Number(state.sentenceRepeatCount) || 3);
    }
    if (state.playMode === 'section') {
      const secReps = Number(state.sectionRepeatCount) || 0;
      return secReps >= 2 ? secReps : Infinity;
    }
    if (state.playMode === 'range') {
      const rReps = Number(state.rangeRepeatCount) || 0;
      return rReps >= 2 ? rReps : Infinity;
    }
    if (state.playMode === 'sentence') {
      return Infinity;
    }
    return 1;
  }

  // ==========================================
  // 听读背诵循环模式配置 (按顺序依次播放 / 完全循环 / 单段循环 / 单句循环 / 区间循环)
  // ==========================================
  const PLAY_MODES = [
    {
      id: 'sequence',
      label: '顺播',
      name: '按顺序依次播放',
      badge: '顺序播放',
      desc: '顺序通读全篇大题，播完自动进入下一个知识点',
      toast: '已设置为【按顺序依次播放】· 顺畅通读全篇大题',
      iconSvg: '<polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path>'
    },
    {
      id: 'item',
      label: '全篇',
      name: '完全循环（整个知识点循环）',
      badge: '整题循环',
      desc: '当前整道考题反复循环播放，播完自动从头重播',
      toast: '已开启【完全循环】· 当前整道考题将反复循环朗读',
      iconSvg: '<polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path><circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none"></circle>'
    },
    {
      id: 'section',
      label: '单段',
      name: '单段循环',
      badge: '分论点循环',
      desc: '在当前分论点/板块内循环背诵，选哪段就循环哪段',
      toast: '已开启【单段循环】· 将在当前板块内无限循环背诵',
      iconSvg: '<polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path><rect x="8.5" y="9.5" width="7" height="5" rx="1.2"></rect>'
    },
    {
      id: 'loop3',
      label: '句×3',
      name: '单句精听（三遍推进）',
      badge: '多遍精听',
      desc: '每句连续朗读设定遍数后自动推进下一句，兼顾巩固与通篇进度',
      toast: '已开启【单句精听 · 3遍推进】· 每句连读三遍后自动下行',
      iconSvg: '<polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path><circle cx="9.2" cy="12" r="1.25" fill="currentColor" stroke="none"></circle><circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none"></circle><circle cx="14.8" cy="12" r="1.25" fill="currentColor" stroke="none"></circle>'
    },
    {
      id: 'sentence',
      label: '单句',
      name: '单句循环',
      badge: '逐句循环',
      desc: '在当前单句内循环跟读背诵，点击任意句子即可循环该句',
      toast: '已开启【单句循环】· 点击任意句子即无限循环朗读',
      iconSvg: '<polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path><line x1="12" y1="9.2" x2="12" y2="14.8"></line>'
    },
    {
      id: 'range',
      label: '区间',
      name: '区间循环（框选连续分句）',
      badge: 'A-B 区间',
      desc: '自由点选起始句 A 与结束句 B，整句包络无限或 2~10 遍复读',
      toast: '已进入【区间循环】· 请在正文依次点选起始分句 A 与结束分句 B',
      iconSvg: '<path d="M8 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3"></path><path d="M16 3h3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-3"></path><polyline points="9 12 12 9 15 12"></polyline><line x1="12" y1="9" x2="12" y2="16"></line>'
    }
  ];

  function hasAudioSource() {
    const srcAttr = audio.getAttribute('src');
    return Boolean(srcAttr && srcAttr.trim() !== '');
  }

  function clearAudioSource() {
    audioTrackGen++;
    seekToken++;
    manualSeekEpoch++;
    clearBgBoundaryTimer();
    clearBgWatchdogTimer();
    clearSwitchingAudioSrc();
    cancelLoopGapWait();
    clearPendingSeek(true);
    releaseAllInternalMuteLocks();
    isLoopSeeking = false;
    if (loopSeekTimer) {
      clearTimeout(loopSeekTimer);
      loopSeekTimer = null;
    }
    lastAudioErrorRecoverSrc = '';
    state.isPlaying = false;
    if (syncRafId) {
      cancelAnimationFrame(syncRafId);
      syncRafId = null;
    }
    try {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    } catch (e) {}
  }

  function resetAudioProgressUI() {
    if (el.timeCurrent) el.timeCurrent.textContent = '00:00';
    if (el.timeTotal) el.timeTotal.textContent = '00:00';
    if (el.progressFill) el.progressFill.style.width = '0%';
    if (el.progressBar) {
      const barBg = el.progressBar.querySelector('.progress-bar-bg');
      if (barBg) barBg.querySelectorAll('.progress-sec-tick').forEach(t => t.remove());
    }
    lastHudSectionKey = '';
    lastHudTrackKey = '';
    lastHudTitleText = '';
    lastMediaSessionKey = '';
  }

  function getPlaybackTimeKey(trackOverride = null) {
    const tr = (trackOverride !== null && trackOverride !== undefined) ? trackOverride : state.currentTrack;
    const base = `${state.currentSubject}_${state.activeItemId}_${tr}`;
    if (state.currentSubject === 'pol') {
      if (state.polSubMode === 'xutao16') {
        return `${base}_xt_${state.polXtVoice || 'anlang'}`;
      }
      if (state.polSubMode === 'recite47' && Number(tr) === 2 && state.polSubCardId) {
        return `${base}_card_${state.polSubCardId}`;
      }
      if (state.polSubMode === 'tuijie11') {
        return `${base}_tj`;
      }
      if (state.polSubMode === 'sprint5') {
        return `${base}_sp`;
      }
    }
    return base;
  }

  function flushPlaybackPosition(timeOverride = null) {
    if (!state.activeItemId || !hasAudioSource()) return;
    const t = (typeof timeOverride === 'number' && !isNaN(timeOverride)) ? timeOverride : (audio.currentTime || 0);
    if (!(t > 1)) return;
    try {
      localStorage.setItem('kaoyan_last_time', String(t));
      localStorage.setItem('kaoyan_last_time_key', getPlaybackTimeKey());
    } catch (e) {}
  }

  function tryRestoreAudioTime(restoreTime, expectedKey) {
    if (!restoreTime) return;
    try {
      const targetKey = expectedKey || getPlaybackTimeKey();
      const storedKey = localStorage.getItem('kaoyan_last_time_key');
      const legacyBase = `${state.currentSubject}_${state.activeItemId}_${state.currentTrack}`;
      if (storedKey !== targetKey && storedKey !== legacyBase) return;
      const savedTime = parseFloat(localStorage.getItem('kaoyan_last_time') || '0');
      if (!(savedTime > 1)) return;
      const restoreEpoch = manualSeekEpoch;
      const restoreGen = audioTrackGen;
      const applyRestored = () => {
        if (restoreGen !== audioTrackGen || restoreEpoch !== manualSeekEpoch || (pendingSeekTarget && Date.now() - pendingSeekTarget.startedAt < 5000)) return;
        xtIntroAutoSkipped = true;
        const dur = audio.duration || 0;
        const safeTime = dur > 0 ? Math.min(savedTime, Math.max(0, dur - 0.5)) : savedTime;
        try { setAudioPosition(safeTime); } catch (err) {}
        audio.playbackRate = state.speed;
        if (el.timeCurrent) el.timeCurrent.textContent = formatTime(safeTime);
        if (dur > 0 && el.progressFill) {
          el.progressFill.style.width = Math.min(100, (safeTime / dur) * 100) + '%';
        }
        updateHUDDisplay(safeTime);
        if (state.activeSentences && state.activeSentences.length > 0) {
          const activeIdx = findActiveSentenceIndex(safeTime);
          if (activeIdx !== -1) {
            state.currentSentIndex = activeIdx;
            highlightSentence(activeIdx);
          }
        }
      };
      if (audio.readyState >= 1) applyRestored();
      else audio.addEventListener('loadedmetadata', applyRestored, { once: true });
    } catch (e) {}
  }

  function getEffectivePlayModeDisplay() {
    const modeConfig = PLAY_MODES.find(m => m.id === state.playMode) || PLAY_MODES[0];
    if (state.playMode === 'loop3') {
      const reps = Math.max(2, Number(state.sentenceRepeatCount) || 3);
      return {
        ...modeConfig,
        label: `句×${reps}`,
        name: `单句 / 考点精听（${reps}遍推进）`,
        toast: `已开启【单句/考点 ×${reps}遍推进】· 本篇循环连读 ${reps} 遍/句，不跨篇跳转`,
        iconSvg: '<polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path><circle cx="9.2" cy="12" r="1.25" fill="currentColor" stroke="none"></circle><circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none"></circle><circle cx="14.8" cy="12" r="1.25" fill="currentColor" stroke="none"></circle>'
      };
    }
    if (state.playMode === 'section') {
      const secReps = Number(state.sectionRepeatCount) || 0;
      if (secReps >= 2) {
        return {
          ...modeConfig,
          label: `段×${secReps}`,
          name: `单段精听（${secReps}遍推进）`,
          toast: `已开启【单段 ×${secReps}遍推进】· 本篇循环连读 ${secReps} 遍/段，不跨篇跳转`,
          iconSvg: '<polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path><rect x="8.5" y="9.5" width="7" height="5" rx="1.2"></rect>'
        };
      }
    }
    if (state.playMode === 'range') {
      const rReps = Number(state.rangeRepeatCount) || 0;
      return {
        ...modeConfig,
        label: rReps >= 2 ? `区间×${rReps}` : '区间∞',
        name: rReps >= 2 ? `分句区间循环（${rReps}遍）` : '分句区间循环（∞ 无限）',
        toast: rReps >= 2
          ? `已开启【区间循环 · ${rReps}遍】· 播完自动停在当前区间`
          : '已开启【区间循环 · ∞ 无限】· 将在框选分句内循环复读'
      };
    }
    return modeConfig;
  }

  function getCurrentRangeItemKey() {
    const subKey = (state.currentSubject === 'pol' && state.polSubMode === 'recite47' && Number(state.currentTrack) === 2)
      ? `_${state.polSubCardId || ''}`
      : '';
    return `${state.currentSubject || ''}_${state.polSubMode || ''}_${state.activeItemId || ''}_${state.currentTrack || 1}${subKey}`;
  }

  function hasValidRangeSelection() {
    const rs = state.rangeSelection;
    return Boolean(
      rs &&
      rs.step === 'ready' &&
      rs.itemKey === getCurrentRangeItemKey() &&
      rs.startIdx >= 0 &&
      rs.endIdx >= rs.startIdx &&
      state.activeSentences &&
      rs.endIdx < state.activeSentences.length
    );
  }

  function applyRangeHighlightToDOM() {
    if (!el.paperContent) return;
    const rs = state.rangeSelection;
    const isPicking = rs && (rs.step === 'pick-start' || rs.step === 'pick-end');
    el.paperContent.classList.toggle('range-picking-active', Boolean(isPicking));

    el.paperContent.querySelectorAll('.range-loop-selected, .range-anchor-start, .range-anchor-end').forEach(node => {
      node.classList.remove('range-loop-selected', 'range-anchor-start', 'range-anchor-end');
    });

    if (!rs || rs.itemKey !== getCurrentRangeItemKey() || rs.step === 'idle' || rs.startIdx < 0) {
      return;
    }

    const startIdx = rs.startIdx;
    const endIdx = (rs.step === 'ready' && rs.endIdx >= startIdx) ? rs.endIdx : startIdx;
    const matchSel = (idx) => `[data-sent-idx="${idx}"], [data-linked-sent-idx="${idx}"]`;

    for (let idx = startIdx; idx <= endIdx; idx++) {
      el.paperContent.querySelectorAll(matchSel(idx)).forEach(node => {
        node.classList.add('range-loop-selected');
        if (idx === startIdx) node.classList.add('range-anchor-start');
        if (idx === endIdx && rs.step === 'ready') node.classList.add('range-anchor-end');
      });
    }
  }

  function renderRangeLoopUI() {
    const bar = document.getElementById('rangeLoopBar');
    const statusText = document.getElementById('rangeLoopStatusText');
    const repickBtn = document.getElementById('btn-range-repick');
    const exitBtn = document.getElementById('btn-range-exit');
    const repsRow = document.getElementById('rangeLoopRepsRow');
    const repsPills = document.getElementById('rangeLoopRepsPills');
    const triggerBtn = document.getElementById('btn-range-pick');
    const triggerLabel = document.getElementById('rangePickBtnLabel');

    const rs = state.rangeSelection;
    const active = rs && rs.step !== 'idle' && rs.itemKey === getCurrentRangeItemKey();
    const isPicking = active && (rs.step === 'pick-start' || rs.step === 'pick-end');
    const isReady = active && rs.step === 'ready' && hasValidRangeSelection();

    if (triggerBtn) {
      triggerBtn.classList.toggle('is-picking', Boolean(isPicking));
      triggerBtn.classList.toggle('is-active', Boolean(isReady && state.playMode === 'range'));
    }
    if (triggerLabel) {
      if (isPicking) triggerLabel.textContent = '选句中…';
      else if (isReady && state.playMode === 'range') triggerLabel.textContent = `区间 ${rs.startIdx + 1}~${rs.endIdx + 1}`;
      else triggerLabel.textContent = '区间循环';
    }

    if (!bar) return;
    if (!active) {
      bar.hidden = true;
      applyRangeHighlightToDOM();
      return;
    }

    bar.hidden = false;
    if (rs.step === 'pick-start') {
      if (statusText) statusText.textContent = '① 请轻点正文【起始分句 A】';
      if (repickBtn) repickBtn.hidden = true;
      if (exitBtn) exitBtn.textContent = '取消';
      if (repsRow) repsRow.hidden = true;
    } else if (rs.step === 'pick-end') {
      if (statusText) statusText.textContent = `② 已定起点 第 ${rs.startIdx + 1} 句 · 请轻点【结束分句 B】`;
      if (repickBtn) {
        repickBtn.hidden = false;
        repickBtn.textContent = '重选起点';
      }
      if (exitBtn) exitBtn.textContent = '取消';
      if (repsRow) repsRow.hidden = true;
    } else if (isReady) {
      const spanCount = rs.endIdx - rs.startIdx + 1;
      const rReps = Number(state.rangeRepeatCount) || 0;
      const curRepText = rReps >= 2 ? `${rReps}遍` : '∞ 无限';
      if (statusText) {
        statusText.textContent = `区间循环：第 ${rs.startIdx + 1}~${rs.endIdx + 1} 句（共 ${spanCount} 句 · ${curRepText}）`;
      }
      if (repickBtn) {
        repickBtn.hidden = false;
        repickBtn.textContent = '重选区间';
      }
      if (exitBtn) exitBtn.textContent = '退出区间';
      if (repsRow && repsPills) {
        repsRow.hidden = false;
        const opts = [{ val: 0, label: '∞ 无限' }, ...REPEAT_COUNT_OPTIONS.map(n => ({ val: n, label: `${n}遍` }))];
        repsPills.innerHTML = opts.map(o =>
          `<button type="button" class="range-loop-rep-pill ${rReps === o.val ? 'active' : ''}" data-range-rep="${o.val}">${o.label}</button>`
        ).join('');
        repsPills.querySelectorAll('.range-loop-rep-pill').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const v = parseInt(btn.dataset.rangeRep, 10);
            state.rangeRepeatCount = isNaN(v) ? 0 : v;
            state.loopCount = 0;
            if (state.rangeSelection) state.rangeSelection.completed = false;
            localStorage.setItem('kaoyan_range_repeat_count', String(state.rangeRepeatCount));
            if (state.playMode !== 'range') {
              state.playMode = 'range';
              localStorage.setItem('kaoyan_play_mode', 'range');
            }
            updatePlayModeUI(false);
            renderRangeLoopUI();
            updateHUDDisplay(audio.currentTime || 0);
          });
        });
      }
    }
    applyRangeHighlightToDOM();
  }

  function clearRangeLoop(restoreMode = true) {
    state.rangeSelection = { itemKey: '', startIdx: -1, endIdx: -1, step: 'idle', completed: false };
    if (restoreMode && state.playMode === 'range') {
      state.playMode = 'sequence';
      state.loopCount = 0;
      localStorage.setItem('kaoyan_play_mode', 'sequence');
      updatePlayModeUI(false);
    }
    renderRangeLoopUI();
  }

  function startRangePicking() {
    if (!state.activeSentences || state.activeSentences.length === 0) {
      showToast('当前篇目暂无可框选的分句音频', 2000);
      return;
    }
    if (isLoopGapWaiting) {
      pauseDuringGapWait();
    } else {
      cancelLoopGapWait();
    }
    state.rangeSelection = {
      itemKey: getCurrentRangeItemKey(),
      startIdx: -1,
      endIdx: -1,
      step: 'pick-start',
      completed: false
    };
    renderRangeLoopUI();
    showToast('请依次点击起始分句 A 与结束分句 B', 2200);
  }

  function handleRangeSentencePick(sentIdx) {
    const len = state.activeSentences ? state.activeSentences.length : 0;
    if (sentIdx < 0 || sentIdx >= len) return;
    const rs = state.rangeSelection;
    if (!rs || rs.itemKey !== getCurrentRangeItemKey()) return;

    if (rs.step === 'pick-start') {
      rs.startIdx = sentIdx;
      rs.endIdx = sentIdx;
      rs.step = 'pick-end';
      rs.completed = false;
      renderRangeLoopUI();
      return;
    }

    if (rs.step === 'pick-end') {
      const a = Math.min(rs.startIdx, sentIdx);
      const b = Math.max(rs.startIdx, sentIdx);
      rs.startIdx = a;
      rs.endIdx = b;
      rs.step = 'ready';
      rs.completed = false;
      state.playMode = 'range';
      state.loopCount = 0;
      localStorage.setItem('kaoyan_play_mode', 'range');
      updatePlayModeUI(false);
      renderRangeLoopUI();
      const targetSent = state.activeSentences[a];
      seekToSentence(a, targetSent ? targetSent.start : 0);
      const spanCount = b - a + 1;
      const rReps = Number(state.rangeRepeatCount) || 0;
      showToast(`已锁定第 ${a + 1}~${b + 1} 句（共 ${spanCount} 句）· ${rReps >= 2 ? `${rReps}遍循环` : '∞ 无限循环'}`, 2400);
    }
  }

  function updatePlayModeUI(showToastNotice = false) {
    if (!el.loopModeBtn) return;
    const modeConfig = getEffectivePlayModeDisplay();
    el.loopModeBtn.classList.toggle('active', state.playMode !== 'sequence');
    el.loopModeBtn.title = `听读模式：${modeConfig.name}（点击打开选择列表）`;

    const iconEl = el.loopModeBtn.querySelector('svg');
    if (iconEl) iconEl.innerHTML = modeConfig.iconSvg;
    const textEl = el.loopModeBtn.querySelector('.mode-text') || el.loopModeBtn.querySelector('span');
    if (textEl) textEl.textContent = modeConfig.label;

    if (showToastNotice) {
      showToast(modeConfig.toast, 2500);
    }
    updateHUDDisplay(audio.currentTime || 0);
  }

  function setPlayMode(modeId, showToastNotice = true) {
    const wasGapWaiting = isLoopGapWaiting;
    cancelLoopGapWait();
    if (modeId !== 'range' && state.rangeSelection && state.rangeSelection.step !== 'idle') {
      state.rangeSelection = { itemKey: '', startIdx: -1, endIdx: -1, step: 'idle', completed: false };
      renderRangeLoopUI();
    }
    state.playMode = modeId;
    state.loopCount = 0;
    track2ManualExtraSpan = null;
    track2PrefixSkipped = false;
    localStorage.setItem('kaoyan_play_mode', modeId);
    updatePlayModeUI(showToastNotice);
    if (modeId === 'range' && !hasValidRangeSelection()) {
      if (wasGapWaiting) {
        state.isPlaying = false;
        updatePlayBtnUI();
      }
      startRangePicking();
      return;
    }
    if (wasGapWaiting) {
      if (hasAudioSource()) {
        state.isPlaying = true;
        updatePlayBtnUI();
        playAudioWithStateSync('Loop mode change resume', true);
      } else {
        state.isPlaying = false;
        updatePlayBtnUI();
      }
    }

    // 轨道二切换为完全循环/顺序模式时，若光标仍位于“记忆串讲”前导区或尾端“防混/抽查”区，立即回归正式正文起点（“引”或第 1 题）
    if (modeId === 'item' || modeId === 'sequence') {
      const t2Bounds = getTrack2BodyBounds();
      const curPos = audio.currentTime || 0;
      if (t2Bounds && (curPos < t2Bounds.startTime - 0.12 || curPos > t2Bounds.endTime + 0.12)) {
        track2PrefixSkipped = true;
        if (hasAudioSource() && audio.readyState >= 1) {
          triggerLoopSeek(t2Bounds.startTime, t2Bounds.startIdx);
          updateHUDDisplay(t2Bounds.startTime);
        } else {
          state.currentSentIndex = t2Bounds.startIdx;
          highlightSentence(t2Bounds.startIdx);
        }
      }
    }

    // 智能校准当前高光与指针
    if (state.activeSentences && state.activeSentences.length > 0) {
      if (state.currentSentIndex === -1 || !state.activeSentences[state.currentSentIndex]) {
        state.currentSentIndex = findActiveSentenceIndex(audio.currentTime || 0);
      }
      if (state.currentSentIndex !== -1 && state.activeSentences[state.currentSentIndex]) {
        highlightSentence(state.currentSentIndex);
      }
    }

    if (modeId === 'section' && currentFrameworkSections.length > 0) {
      const matchedSecIdx = findSectionIndexAtTime(audio.currentTime || 0);
      currentActiveSectionIndex = matchedSecIdx !== -1 ? matchedSecIdx : 0;
    }
    updateHUDDisplay(audio.currentTime || 0);
  }

  // ==========================================
  // 移动端抽屉滚动穿透锁与触摸隔离管理器 (Touch Isolation & Scroll Lock Manager)
  // ==========================================
  const activeDrawers = new Set();

  let suppressSyncHook = false;

  function hasActiveTextSelection() {
    try {
      const sel = window.getSelection ? window.getSelection() : null;
      return Boolean(sel && !sel.isCollapsed && String(sel).trim().length > 0);
    } catch (e) {
      return false;
    }
  }

  function notifyPaperRendered() {
    try {
      if (typeof updatePaperBottomPager === 'function') {
        updatePaperBottomPager();
      }
      if (typeof updateFloatingQuickStack === 'function') {
        updateFloatingQuickStack();
      }
      if (window.__kaoyanAiHooks && typeof window.__kaoyanAiHooks.onPaperRendered === 'function') {
        window.__kaoyanAiHooks.onPaperRendered({
          item: state.activeItem,
          itemId: state.activeItemId,
          subject: state.currentSubject,
          polSubMode: state.polSubMode,
          track: state.currentTrack,
          sentences: state.activeSentences || []
        });
      }
    } catch (e) {
      console.warn('onPaperRendered hook error:', e);
    }
  }

  function hasAnyOpenDrawer() {
    const isSidebarOpenAsDrawer = !!(el.sidebar && el.sidebar.classList.contains('open') && isSidebarDrawerMode());
    if (isSidebarOpenAsDrawer) return true;

    const drawerElements = [
      el.outlineDrawer,
      el.playModeDrawer,
      el.studyDashboardDrawer,
      document.getElementById('settingsDrawer'),
      document.getElementById('aiAssistantDrawer'),
      document.getElementById('speedModal'),
      document.getElementById('updateModal'),
      document.querySelector('.appearance-drawer')
    ];

    for (const d of drawerElements) {
      if (d && d.classList.contains('open')) {
        return true;
      }
    }
    return false;
  }

  function syncBodyScrollLock() {
    const trulyOpen = hasAnyOpenDrawer();
    if (trulyOpen) {
      document.documentElement.classList.add('drawer-scroll-locked');
      document.body.classList.add('drawer-scroll-locked');
    } else {
      activeDrawers.clear();
      document.documentElement.classList.remove('drawer-scroll-locked');
      document.body.classList.remove('drawer-scroll-locked');
    }
    if (typeof updateFloatingQuickStack === 'function') {
      updateFloatingQuickStack();
    }
    if (typeof updateReturnActivePill === 'function') {
      updateReturnActivePill();
    }
  }

  function lockBodyScroll(drawerName = 'drawer') {
    const key = (typeof drawerName === 'string') ? drawerName : (drawerName?.id || drawerName?.className || 'drawer');
    activeDrawers.add(key);
    document.documentElement.classList.add('drawer-scroll-locked');
    document.body.classList.add('drawer-scroll-locked');
  }

  function unlockBodyScroll(drawerName = 'drawer') {
    const key = (typeof drawerName === 'string') ? drawerName : (drawerName?.id || drawerName?.className || 'drawer');
    activeDrawers.delete(key);
    syncBodyScrollLock();
  }

  function isBodyScrollLocked() {
    return hasAnyOpenDrawer() || (activeDrawers.size > 0 && document.body.classList.contains('drawer-scroll-locked'));
  }

  function isSidebarDrawerMode() {
    return (window.innerWidth <= 834 || (window.innerWidth <= 1024 && window.innerHeight > window.innerWidth) || (window.innerHeight <= 500 && window.innerWidth > window.innerHeight));
  }

  function getActiveSidebarCard() {
    if (!el.itemList || !state.activeItemId) return null;
    const cards = el.itemList.querySelectorAll('.question-card-item');
    for (let i = 0; i < cards.length; i++) {
      if (cards[i].dataset.id === state.activeItemId) {
        return cards[i];
      }
    }
    return el.itemList.querySelector('.question-card-item.active');
  }

  function scrollActiveSidebarItemIntoView(behavior = 'auto', { onlyIfNeeded = false } = {}) {
    const listEl = el.itemList;
    const card = getActiveSidebarCard();
    if (!listEl || !card) return false;
    const listRect = listEl.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    if (listRect.height <= 0) return false;

    if (onlyIfNeeded) {
      const topGap = cardRect.top - listRect.top;
      const bottomGap = cardRect.bottom - listRect.bottom;
      if (topGap >= 16 && bottomGap <= -16) {
        return true;
      }
    }

    const offsetWithinList = (cardRect.top - listRect.top) + listEl.scrollTop;
    const maxScroll = Math.max(0, listEl.scrollHeight - listEl.clientHeight);
    const targetTop = Math.max(0, Math.min(maxScroll, offsetWithinList - (listEl.clientHeight / 2) + (cardRect.height / 2)));
    try {
      listEl.scrollTo({ top: targetTop, behavior });
    } catch (e) {
      listEl.scrollTop = targetTop;
    }
    return true;
  }

  function getMainStageScrollTop() {
    const mainStage = document.querySelector('.main-stage');
    if (mainStage && mainStage.scrollHeight > mainStage.clientHeight + 2) {
      return mainStage.scrollTop || 0;
    }
    return window.scrollY || document.documentElement.scrollTop || 0;
  }

  function scrollMainStageToTop(behavior = 'auto') {
    try {
      const mainStage = document.querySelector('.main-stage');
      if (mainStage && mainStage.scrollHeight > mainStage.clientHeight + 2) {
        mainStage.scrollTo({ top: 0, behavior });
      } else {
        window.scrollTo({ top: 0, behavior });
      }
    } catch (e) {
      const mainStage = document.querySelector('.main-stage');
      if (mainStage) mainStage.scrollTop = 0;
      window.scrollTo(0, 0);
    }
  }

  function getReadingSectionElements() {
    if (!el.paperContent) return [];
    const selector = state.currentSubject === 'en' && el.paperContent.querySelector('.en-essay-para')
      ? '.en-essay-para'
      : '.exam-section-card, .logic-block-card, .relay-node-card, .xt-part-box, .stream-card, .xt-day-point-card, .tj-handbook-card';
    return Array.from(el.paperContent.querySelectorAll(selector));
  }

  function captureCurrentReadingSectionIndex() {
    if (getMainStageScrollTop() <= 140) return -1;
    const blocks = getReadingSectionElements();
    if (!blocks.length) return -1;
    const focusY = 150;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < blocks.length; i++) {
      const r = blocks[i].getBoundingClientRect();
      if (r.height <= 0) continue;
      if (r.top <= focusY && r.bottom >= focusY) {
        return i;
      }
      const dist = Math.min(Math.abs(r.top - focusY), Math.abs(r.bottom - focusY));
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function restoreReadingSectionIndex(secIdx) {
    if (secIdx < 0) return;
    const blocks = getReadingSectionElements();
    if (!blocks.length) return;
    const targetBlock = blocks[Math.min(secIdx, blocks.length - 1)];
    if (!targetBlock) return;
    requestAnimationFrame(() => {
      try {
        isProgrammaticScrolling = true;
        targetBlock.scrollIntoView({ behavior: 'auto', block: 'start' });
        setTimeout(() => { isProgrammaticScrolling = false; }, 120);
      } catch (e) {
        isProgrammaticScrolling = false;
      }
    });
  }

  function openSidebar() {
    if (!el.sidebar) return;
    el.sidebar.classList.add('open');
    if (el.backdrop) el.backdrop.classList.add('open');
    lockBodyScroll('sidebar');
    setPlayerDockReceded(true);
    setBottomNavActiveTab('syllabus');
    requestAnimationFrame(() => {
      scrollActiveSidebarItemIntoView('auto');
      setTimeout(() => scrollActiveSidebarItemIntoView('auto', { onlyIfNeeded: true }), 220);
    });
  }

  function closeSidebar() {
    if (!el.sidebar) return;
    el.sidebar.classList.remove('open');
    if (el.backdrop) el.backdrop.classList.remove('open');
    unlockBodyScroll('sidebar');
    setPlayerDockReceded(false);
    setBottomNavActiveTab('');
  }

  function toggleSidebar() {
    if (!el.sidebar) return;
    if (el.sidebar.classList.contains('open')) {
      closeSidebar();
    } else {
      openSidebar();
    }
  }

  let lastPlayModeTrigger = null;
  function openPlayModeDrawer() {
    if (!el.playModeDrawer || !el.playModeList) return;
    if (playModeCloseTimer) {
      clearTimeout(playModeCloseTimer);
      playModeCloseTimer = null;
    }
    if (playModeOpenRaf) {
      cancelAnimationFrame(playModeOpenRaf);
      playModeOpenRaf = null;
    }
    lastPlayModeTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    renderPlayModeList();
    setPlayerDockReceded(true);
    if (el.playModeBackdrop) el.playModeBackdrop.style.display = 'block';
    playModeOpenRaf = requestAnimationFrame(() => {
      playModeOpenRaf = null;
      el.playModeDrawer.classList.add('open');
      el.playModeDrawer.setAttribute('aria-hidden', 'false');
    });
    lockBodyScroll('playModeDrawer');
  }

  function closePlayModeDrawer() {
    if (!el.playModeDrawer) return;
    if (playModeOpenRaf) {
      cancelAnimationFrame(playModeOpenRaf);
      playModeOpenRaf = null;
    }
    if (playModeCloseTimer) clearTimeout(playModeCloseTimer);
    el.playModeDrawer.classList.remove('open');
    el.playModeDrawer.setAttribute('aria-hidden', 'true');
    playModeCloseTimer = setTimeout(() => {
      if (el.playModeBackdrop && !el.playModeDrawer.classList.contains('open')) {
        el.playModeBackdrop.style.display = 'none';
      }
      playModeCloseTimer = null;
    }, 280);
    unlockBodyScroll('playModeDrawer');
    setPlayerDockReceded(false);
    if (lastPlayModeTrigger && typeof lastPlayModeTrigger.focus === 'function' && document.body.contains(lastPlayModeTrigger)) {
      try { lastPlayModeTrigger.focus({ preventScroll: true }); } catch (e) {}
    }
    lastPlayModeTrigger = null;
  }

  function renderPlayModeList() {
    if (!el.playModeList) return;
    el.playModeList.innerHTML = '';

    const secMode = PLAY_MODES.find(m => m.id === 'section');
    const seqMode = PLAY_MODES.find(m => m.id === 'sequence');
    const itemMode = PLAY_MODES.find(m => m.id === 'item');
    const loop3Mode = PLAY_MODES.find(m => m.id === 'loop3');
    const rangeMode = PLAY_MODES.find(m => m.id === 'range');

    const sentReps = Math.max(2, Number(state.sentenceRepeatCount) || 3);
    const secReps = Number(state.sectionRepeatCount) || 0;
    const rangeReps = Number(state.rangeRepeatCount) || 0;

    const drawerCards = [
      {
        modeId: 'sequence',
        isCurrent: state.playMode === 'sequence',
        name: seqMode.name,
        badge: seqMode.badge,
        desc: seqMode.desc,
        iconSvg: seqMode.iconSvg,
        pills: null
      },
      {
        modeId: 'item',
        isCurrent: state.playMode === 'item',
        name: itemMode.name,
        badge: itemMode.badge,
        desc: itemMode.desc,
        iconSvg: itemMode.iconSvg,
        pills: null
      },
      {
        modeId: 'section',
        isCurrent: state.playMode === 'section',
        name: '单段循环 / 多遍推进',
        badge: secReps >= 2 ? `${secReps}遍推进` : '∞ 无限循环',
        desc: '本篇内按板块背诵：选 2~10 遍逐段推进并在篇末从头续播，或选 ∞ 锁定单段无限循环',
        iconSvg: secMode.iconSvg,
        pills: [
          { val: 0, label: '∞ 无限', active: state.playMode === 'section' && secReps === 0 },
          ...REPEAT_COUNT_OPTIONS.map(n => ({ val: n, label: `${n}遍`, active: state.playMode === 'section' && secReps === n }))
        ],
        onPillClick: (val) => {
          state.sectionRepeatCount = val;
          localStorage.setItem('kaoyan_sec_repeat_count', String(val));
          setPlayMode('section', true);
          renderPlayModeList();
        },
        onCardClick: () => {
          setPlayMode('section', true);
          closePlayModeDrawer();
        }
      },
      {
        modeId: state.playMode === 'sentence' ? 'sentence' : 'loop3',
        isCurrent: state.playMode === 'loop3' || state.playMode === 'sentence',
        name: '单句循环 / 考点精听',
        badge: state.playMode === 'sentence' ? '∞ 无限单句' : `${sentReps}遍推进`,
        desc: '本篇内逐句精听：选 2~10 遍逐句推进并在篇末从头续播，或选 ∞ 无限单句循环',
        iconSvg: loop3Mode.iconSvg,
        pills: [
          ...REPEAT_COUNT_OPTIONS.map(n => ({ val: n, label: `${n}遍`, active: state.playMode === 'loop3' && sentReps === n })),
          { val: 0, label: '∞ 无限', active: state.playMode === 'sentence' }
        ],
        onPillClick: (val) => {
          if (val === 0) {
            setPlayMode('sentence', true);
          } else {
            state.sentenceRepeatCount = val;
            localStorage.setItem('kaoyan_sent_repeat_count', String(val));
            setPlayMode('loop3', true);
          }
          renderPlayModeList();
        },
        onCardClick: () => {
          setPlayMode(state.playMode === 'sentence' ? 'sentence' : 'loop3', true);
          closePlayModeDrawer();
        }
      },
      {
        modeId: 'range',
        isCurrent: state.playMode === 'range',
        name: '区间循环（框选连续分句）',
        badge: rangeReps >= 2 ? `${rangeReps}遍循环` : '∞ 无限循环',
        desc: '点击卡片进入选区：依次轻点起点句 A 与结束句 B，整句包络循环所选区间',
        iconSvg: rangeMode.iconSvg,
        pills: [
          { val: 0, label: '∞ 无限', active: rangeReps === 0 },
          ...REPEAT_COUNT_OPTIONS.map(n => ({ val: n, label: `${n}遍`, active: rangeReps === n }))
        ],
        onPillClick: (val) => {
          state.rangeRepeatCount = val;
          localStorage.setItem('kaoyan_range_repeat_count', String(val));
          if (hasValidRangeSelection()) {
            state.loopCount = 0;
            setPlayMode('range', true);
            renderRangeLoopUI();
          } else {
            showToast(`区间默认遍数已设为 ${val === 0 ? '∞ 无限' : `${val}遍`}，点击卡片开始框选分句`, 2200);
          }
          renderPlayModeList();
        },
        onCardClick: () => {
          closePlayModeDrawer();
          startRangePicking();
        }
      }
    ];

    drawerCards.forEach(cfg => {
      const card = document.createElement('div');
      card.className = `mode-option-card ${cfg.isCurrent ? 'active-mode-card' : ''} ${cfg.pills ? 'has-repeat-pills' : ''}`;
      card.dataset.modeScope = cfg.modeId;

      const pillsHtml = cfg.pills
        ? `<div class="mode-repeat-pills">
            <span class="mode-repeat-label">${cfg.modeId === 'section' ? '每段遍数:' : '每条遍数:'}</span>
            ${cfg.pills.map(p => `<button type="button" class="mode-repeat-pill ${p.active ? 'active' : ''}" data-rep-val="${p.val}">${p.label}</button>`).join('')}
          </div>`
        : '';

      card.innerHTML = `
        <div class="mode-option-icon">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            ${cfg.iconSvg}
          </svg>
        </div>
        <div class="mode-option-info">
          <div class="mode-option-title-row">
            <span class="mode-option-name">${cfg.name}</span>
            <span class="mode-option-badge">${cfg.badge}</span>
          </div>
          <div class="mode-option-desc">${cfg.desc}</div>
        </div>
        ${cfg.isCurrent ? `
          <div class="mode-option-check">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="20 6 9 17 4 12"></polyline>
            </svg>
          </div>
        ` : ''}
        ${pillsHtml}
      `;

      if (cfg.pills) {
        card.querySelectorAll('.mode-repeat-pill').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const val = parseInt(btn.dataset.repVal, 10);
            cfg.onPillClick(val);
          });
        });
      }

      card.addEventListener('click', () => {
        if (cfg.onCardClick) {
          cfg.onCardClick();
        } else {
          setPlayMode(cfg.modeId, true);
          closePlayModeDrawer();
        }
      });

      el.playModeList.appendChild(card);
    });

    const curGapMs = Number(state.loopGapMs) || 0;
    const gapCard = document.createElement('div');
    gapCard.className = 'mode-gap-card';
    gapCard.innerHTML = `
      <div class="mode-gap-header">
        <span class="mode-gap-title">遍间停顿气口</span>
        <span class="mode-gap-sub">每次重播与切换下一条前留出默念反应时间</span>
      </div>
      <div class="mode-gap-pills">
        ${LOOP_GAP_OPTIONS.map(opt => `<button type="button" class="mode-gap-pill ${curGapMs === opt.ms ? 'active' : ''}" data-gap-ms="${opt.ms}">${opt.label}</button>`).join('')}
      </div>
    `;
    gapCard.querySelectorAll('.mode-gap-pill').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const ms = parseInt(btn.dataset.gapMs, 10);
        state.loopGapMs = isNaN(ms) ? 0 : ms;
        localStorage.setItem('kaoyan_loop_gap_ms', String(state.loopGapMs));
        gapCard.querySelectorAll('.mode-gap-pill').forEach(b => b.classList.toggle('active', parseInt(b.dataset.gapMs, 10) === state.loopGapMs));
        updateHUDDisplay(audio.currentTime || 0);
        const opt = LOOP_GAP_OPTIONS.find(o => o.ms === state.loopGapMs);
        showToast(`遍间停顿已设为【${opt ? opt.label : (state.loopGapMs + 'ms')}】`, 1800);
      });
    });
    el.playModeList.appendChild(gapCard);

    // 睡前定时停播卡片 (iOS / iPadOS 磨耳朵刚需)
    const sleepCard = document.createElement('div');
    sleepCard.className = 'mode-gap-card';
    sleepCard.id = 'sleepTimerCard';
    const formatSleepRemain = () => {
      if (state.sleepTimerMode === 'end_of_item') return '本篇播完后自动暂停';
      if (state.sleepTimerMode !== 'off' && state.sleepTimerEndAt > Date.now()) {
        const remSec = Math.max(0, Math.ceil((state.sleepTimerEndAt - Date.now()) / 1000));
        const mm = String(Math.floor(remSec / 60)).padStart(2, '0');
        const ss = String(remSec % 60).padStart(2, '0');
        return `剩余 ${mm}:${ss} 后自动暂停`;
      }
      return '睡前磨耳朵定时自动暂停，省电不耗流';
    };
    sleepCard.innerHTML = `
      <div class="mode-gap-header">
        <span class="mode-gap-title">睡前定时停播</span>
        <span class="mode-gap-sub" id="sleepTimerSubText">${formatSleepRemain()}</span>
      </div>
      <div class="mode-gap-pills">
        ${SLEEP_TIMER_OPTIONS.map(opt => `<button type="button" class="mode-gap-pill sleep-timer-pill ${state.sleepTimerMode === opt.id ? 'active' : ''}" data-sleep-id="${opt.id}">${opt.label}</button>`).join('')}
      </div>
    `;
    sleepCard.querySelectorAll('.sleep-timer-pill').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const sid = btn.dataset.sleepId || 'off';
        setSleepTimer(sid);
        sleepCard.querySelectorAll('.sleep-timer-pill').forEach(b => b.classList.toggle('active', b.dataset.sleepId === state.sleepTimerMode));
        const subEl = sleepCard.querySelector('#sleepTimerSubText');
        if (subEl) subEl.textContent = formatSleepRemain();
      });
    });
    el.playModeList.appendChild(sleepCard);
  }

  function updateSleepTimerDrawerText() {
    const subEl = document.getElementById('sleepTimerSubText');
    if (!subEl) return;
    if (state.sleepTimerMode === 'end_of_item') {
      subEl.textContent = '本篇播完后自动暂停';
    } else if (state.sleepTimerMode !== 'off' && state.sleepTimerEndAt > Date.now()) {
      const remSec = Math.max(0, Math.ceil((state.sleepTimerEndAt - Date.now()) / 1000));
      const mm = String(Math.floor(remSec / 60)).padStart(2, '0');
      const ss = String(remSec % 60).padStart(2, '0');
      subEl.textContent = `剩余 ${mm}:${ss} 后自动暂停`;
    } else {
      subEl.textContent = '睡前磨耳朵定时自动暂停，省电不耗流';
    }
    document.querySelectorAll('.sleep-timer-pill').forEach(b => b.classList.toggle('active', b.dataset.sleepId === state.sleepTimerMode));
  }

  function triggerSleepTimerStop(msg = '定时停播已生效，祝好梦') {
    if (sleepTimerInterval) {
      clearInterval(sleepTimerInterval);
      sleepTimerInterval = null;
    }
    state.sleepTimerMode = 'off';
    state.sleepTimerEndAt = 0;
    userInitiatedPauseAt = Date.now();
    userPausedExplicitly = true;
    wasPlayingBeforeHidden = false;
    interruptedWhileHidden = false;
    if (isLoopGapWaiting) cancelLoopGapWait();
    if (!audio.paused) {
      try { audio.pause(); } catch (e) {}
    } else {
      state.isPlaying = false;
      updatePlayBtnUI();
      updateMediaSessionState(true);
    }
    updateSleepTimerDrawerText();
    showToast(msg, 3000);
  }

  function setSleepTimer(optId) {
    if (sleepTimerInterval) {
      clearInterval(sleepTimerInterval);
      sleepTimerInterval = null;
    }
    const opt = SLEEP_TIMER_OPTIONS.find(o => o.id === optId) || SLEEP_TIMER_OPTIONS[0];
    state.sleepTimerMode = opt.id;
    state.sleepTimerEndAt = 0;
    if (opt.id === 'off') {
      showToast('已关闭定时停播', 1500);
    } else if (opt.id === 'end_of_item') {
      showToast('定时停播：播完本篇后自动暂停', 2000);
    } else {
      state.sleepTimerEndAt = Date.now() + opt.mins * 60 * 1000;
      sleepTimerInterval = setInterval(() => {
        if (state.sleepTimerMode === 'off' || state.sleepTimerMode === 'end_of_item') {
          clearInterval(sleepTimerInterval);
          sleepTimerInterval = null;
          return;
        }
        if (Date.now() >= state.sleepTimerEndAt) {
          triggerSleepTimerStop('定时停播已生效，祝好梦');
          return;
        }
        updateSleepTimerDrawerText();
      }, 1000);
      showToast(`定时停播已开启：${opt.label}后自动暂停`, 2000);
    }
    updateSleepTimerDrawerText();
  }



  function initElements() {
    el.subject807Btn = document.getElementById('btn-subject-807');
    el.subject706Btn = document.getElementById('btn-subject-706');
    el.subjectEnBtn = document.getElementById('btn-subject-en');
    
    el.count807 = document.getElementById('count-807');
    el.count706 = document.getElementById('count-706');
    el.countEn = document.getElementById('count-en');
    el.countPol = document.getElementById('count-pol');
    
    el.headerVoiceBadge = document.getElementById('headerVoiceBadge');
    el.filterPillsWrap = document.getElementById('filter-pills-wrap');
    
    el.searchInput = document.getElementById('search-input');
    el.itemList = document.getElementById('item-list');
    
    el.questionTitle = document.getElementById('stage-title');
    el.stageSubject = document.getElementById('stage-subject');
    el.stageTopic = document.getElementById('stage-topic');
    el.stageScore = document.getElementById('stage-score');
    el.stageTier = document.getElementById('stage-tier');
    
    el.tabTrack1 = document.getElementById('tab-track-1');
    el.tabTrack2 = document.getElementById('tab-track-2');
    el.tab1TextFull = document.getElementById('tab1-text-full');
    el.tab1TextShort = document.getElementById('tab1-text-short');
    el.tab2TextFull = document.getElementById('tab2-text-full');
    el.tab2TextShort = document.getElementById('tab2-text-short');
    el.trackVoicePill = document.getElementById('trackVoicePill');
    el.trackTabs = document.querySelector('.track-switcher-wrap') || document.querySelector('.track-tabs');
    
    el.paperContent = document.getElementById('paper-content');
    
    el.playBtn = document.getElementById('dock-play-btn');
    el.prevBtn = document.getElementById('dock-prev-btn');
    el.nextBtn = document.getElementById('dock-next-btn');
    el.rewindBtn = document.getElementById('dock-rewind-btn');
    el.forwardBtn = document.getElementById('dock-forward-btn');
    
    el.timeCurrent = document.getElementById('time-current');
    el.timeTotal = document.getElementById('time-total');
    el.progressBar = document.getElementById('progress-bar');
    el.progressFill = document.getElementById('progress-fill');
    
    el.speedBtn = document.getElementById('btn-speed');
    el.loopModeBtn = document.getElementById('btn-loop-mode');
    el.dockTitle = document.getElementById('dock-title');
    el.dockTrackPill = document.getElementById('dock-track-pill');
    
    el.themeToggleBtn = document.getElementById('btn-theme-toggle');
    el.fontDecBtn = document.getElementById('btn-font-dec');
    el.fontIncBtn = document.getElementById('btn-font-inc');
    el.sidebar = document.getElementById('sidebar');
    el.mobileMenuBtn = document.getElementById('btn-mobile-menu');
    el.subjectPolBtn = document.getElementById('btn-subject-pol');
    el.polSubmodeBar = document.getElementById('pol-submode-bar');
    el.polCategoryPills = document.getElementById('pol-category-pills');
    el.stagePolNav = document.getElementById('stage-pol-nav');
    el.stagePolSubmodeBar = document.getElementById('stage-pol-submode-bar');
    el.stagePolCategoryPills = document.getElementById('stage-pol-category-pills');
    el.backdrop = document.getElementById('sidebar-backdrop');
    
    // 全息态感知条 (Now-Playing HUD)
    el.dockHudBar = document.getElementById('dockHudBar');
    el.hudTrackBadge = document.getElementById('hudTrackBadge');
    el.hudTrackText = document.getElementById('hudTrackText');
    el.hudTitleText = document.getElementById('hudTitleText');
    el.hudFrameworkTrigger = document.getElementById('hudFrameworkTrigger');
    el.hudFrameworkText = document.getElementById('hudFrameworkText');
    el.hudRepeatBadge = document.getElementById('hudRepeatBadge');
    el.btnOpenOutline = document.getElementById('btnOpenOutline');
    
    // 答题思维骨架抽屉 (Outline Drawer)
    el.outlineDrawerBackdrop = document.getElementById('outlineDrawerBackdrop');
    el.outlineDrawer = document.getElementById('outlineDrawer');
    el.outlineDrawerClose = document.getElementById('outlineDrawerClose');
    el.drawerTrackBadge = document.getElementById('drawerTrackBadge');
    el.drawerTopicSub = document.getElementById('drawerTopicSub');
    el.outlineDrawerBody = document.getElementById('outlineDrawerBody');
    el.playModeDrawer = document.getElementById('playModeDrawer');
    el.playModeBackdrop = document.getElementById('playModeBackdrop');
    el.playModeClose = document.getElementById('playModeClose');
    el.playModeList = document.getElementById('playModeList');
    el.clozeModeBtn = document.getElementById('btn-cloze-mode');
    el.clozeModeName = document.getElementById('cloze-mode-name');
    el.clozeFilterBar = document.getElementById('clozeFilterBar');

    // 掌握度与研学进度看板元素
    el.masteryPillsWrap = document.getElementById('mastery-pills-wrap');
    el.btnMasteryToggle = document.getElementById('btn-mastery-toggle');
    el.masteryBtnIcon = document.getElementById('masteryBtnIcon');
    el.masteryBtnText = document.getElementById('masteryBtnText');
    el.btnListenCountAdd = document.getElementById('btn-listen-count-add');
    el.paperListenText = document.getElementById('paperListenText');
    el.listenCoverageText = document.getElementById('listenCoverageText');
    el.listenPracticeText = document.getElementById('listenPracticeText');
    
    el.btnStudyDashboard = document.getElementById('btn-study-dashboard');
    el.studyDashboardBackdrop = document.getElementById('studyDashboardBackdrop');
    el.studyDashboardDrawer = document.getElementById('studyDashboardDrawer');
    el.studyDashboardClose = document.getElementById('studyDashboardClose');
    el.studyDashboardBody = document.getElementById('studyDashboardBody');
    
    el.dashStreakCount = document.getElementById('dashStreakCount');
    el.btnDashPunchToday = document.getElementById('btnDashPunchToday');
    el.dashPunchBtnText = document.getElementById('dashPunchBtnText');
    el.dashTotalScoreText = document.getElementById('dashTotalScoreText');
    el.dashTotalBarMastered = document.getElementById('dashTotalBarMastered');
    el.dashTotalBarFamiliar = document.getElementById('dashTotalBarFamiliar');
    el.dashTotalMasteredNum = document.getElementById('dashTotalMasteredNum');
    el.dashTotalFamiliarNum = document.getElementById('dashTotalFamiliarNum');
    el.dashTotalUnlearnedNum = document.getElementById('dashTotalUnlearnedNum');
    
    el.dashRatio807 = document.getElementById('dashRatio807');
    el.dashBar807Mastered = document.getElementById('dashBar807Mastered');
    el.dashBar807Familiar = document.getElementById('dashBar807Familiar');
    el.dashDetail807 = document.getElementById('dashDetail807');
    
    el.dashRatio706 = document.getElementById('dashRatio706');
    el.dashBar706Mastered = document.getElementById('dashBar706Mastered');
    el.dashBar706Familiar = document.getElementById('dashBar706Familiar');
    el.dashDetail706 = document.getElementById('dashDetail706');
    
    el.dashRatioPol = document.getElementById('dashRatioPol');
    el.dashBarPolMastered = document.getElementById('dashBarPolMastered');
    el.dashBarPolFamiliar = document.getElementById('dashBarPolFamiliar');
    el.dashDetailPol = document.getElementById('dashDetailPol');

    el.dashRatioEn = document.getElementById('dashRatioEn');
    el.dashBarEnMastered = document.getElementById('dashBarEnMastered');
    el.dashBarEnFamiliar = document.getElementById('dashBarEnFamiliar');
    el.dashDetailEn = document.getElementById('dashDetailEn');
    
    el.dashT0Percent = document.getElementById('dashT0Percent');
    el.dashBarT0Mastered = document.getElementById('dashBarT0Mastered');
    el.dashT0Ratio = document.getElementById('dashT0Ratio');
    
    el.dashT1Percent = document.getElementById('dashT1Percent');
    el.dashBarT1Mastered = document.getElementById('dashBarT1Mastered');
    el.dashT1Ratio = document.getElementById('dashT1Ratio');
    
    el.btnDashRandomPick = document.getElementById('btnDashRandomPick');
    el.dashTodayListenMin = document.getElementById('dashTodayListenMin');
    el.dashTotalListenMin = document.getElementById('dashTotalListenMin');
    el.dashTotalListenPasses = document.getElementById('dashTotalListenPasses');
    el.dashSealPassCount = document.getElementById('dashSealPassCount');
    el.dashZeroPassCount = document.getElementById('dashZeroPassCount');
    el.dashT1Passes = document.getElementById('dashT1Passes');
    el.dashT1SplitBar = document.getElementById('dashT1SplitBar');
    el.dashT1CoveredText = document.getElementById('dashT1CoveredText');
    el.dashT2Passes = document.getElementById('dashT2Passes');
    el.dashT2SplitBar = document.getElementById('dashT2SplitBar');
    el.dashT2CoveredText = document.getElementById('dashT2CoveredText');
    el.dashExtraPassesNote = document.getElementById('dashExtraPassesNote');
    el.dashTopListenedList = document.getElementById('dashTopListenedList');
    el.btnDashExportData = document.getElementById('btnDashExportData');
    el.btnDashImportData = document.getElementById('btnDashImportData');
    el.dashImportFileInput = document.getElementById('dashImportFileInput');
  }

  // 加载数据包 (优先调用已嵌入的 window.KAOYAN_MANIFEST，彻底免疫 file:/// 下的 CORS 阻断)
  async function loadManifestData() {
    loadMasteryData();

    // 1. 等待 window.KAOYAN_MANIFEST 就绪（防移动端大脚本异步解析微竞态）
    let waitLoops = 0;
    while (!window.KAOYAN_MANIFEST && waitLoops < 15) {
      await new Promise(r => setTimeout(r, 100));
      waitLoops++;
    }

    if (window.KAOYAN_MANIFEST) {
      state.allData = window.KAOYAN_MANIFEST;
    } else {
      try {
        const res = await fetch('data/kaoyan_all_manifest.json?t=' + Date.now());
        if (res.ok) {
          state.allData = await res.json();
        }
      } catch (err) {
        console.error('Failed to load data:', err);
      }
    }

    if (!state.allData) {
      if (el.questionTitle) el.questionTitle.textContent = '手卷装载提醒';
      if (el.itemList) {
        el.itemList.innerHTML = `<div style="padding:40px 16px;text-align:center;color:var(--accent-red);font-size:13px;">数据装载受阻，请点击主界面重试</div>`;
      }
      if (el.paperContent) {
        el.paperContent.innerHTML = `
          <div style="padding:40px 20px;text-align:center;max-width:440px;margin:32px auto;background:var(--bg-card);border-radius:18px;border:1px solid var(--border-soft);box-shadow:0 6px 24px rgba(0,0,0,0.06);">
            <div style="width:54px;height:54px;margin:0 auto 16px;border-radius:50%;background:rgba(184,51,42,0.1);display:inline-flex;align-items:center;justify-content:center;color:var(--accent-red);">
              <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="10"></circle>
                <line x1="12" y1="8" x2="12" y2="12"></line>
                <line x1="12" y1="16" x2="12.01" y2="16"></line>
              </svg>
            </div>
            <h3 style="font-size:17px;font-weight:600;margin-bottom:8px;color:var(--ink-dark);">离线题库数据装载未完成</h3>
            <p style="font-size:13px;line-height:1.6;color:var(--ink-muted);margin-bottom:24px;">网络波动可能中断了首屏离线数据包初始化。请点击下方按钮重新装载，或一键清除离线缓存。</p>
            <div style="display:flex;gap:12px;justify-content:center;flex-wrap:wrap;">
              <button type="button" onclick="window.location.reload()" style="display:inline-flex;align-items:center;gap:6px;padding:10px 20px;border-radius:99px;background:var(--accent-red);color:#fff;font-size:14px;font-weight:500;border:none;cursor:pointer;">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
                <span>立即刷新重试</span>
              </button>
              <button type="button" onclick="if('caches' in window){caches.keys().then(k=>Promise.all(k.map(c=>caches.delete(c)))).then(()=>window.location.reload());}else{window.location.reload();}" style="display:inline-flex;align-items:center;gap:6px;padding:10px 18px;border-radius:99px;background:transparent;color:var(--ink-muted);font-size:13px;border:1px solid var(--border-soft);cursor:pointer;">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
                <span>重置离线缓存</span>
              </button>
            </div>
          </div>
        `;
      }
      return;
    }

    // 恢复上次背诵的音轨
    const savedTrack = localStorage.getItem('kaoyan_last_track');
    if (savedTrack && (savedTrack === '1' || savedTrack === '2')) {
      state.currentTrack = parseInt(savedTrack, 10);
      if (el.tabTrack1) el.tabTrack1.classList.toggle('active', state.currentTrack === 1);
      if (el.tabTrack2) el.tabTrack2.classList.toggle('active', state.currentTrack === 2);
    }

    // 基础初始化必须完整执行（包含全科打卡徽标计算等）
    updateBadgeCounts();

    // 恢复上次背诵的科目
    const savedSubject = localStorage.getItem('kaoyan_last_subject');
    if (savedSubject === 'pol') {
      switchSubject('pol', { restoreTime: true });
    } else {
      if (savedSubject && ['807', '706', 'en'].includes(savedSubject)) {
        state.currentSubject = savedSubject;
        if (el.subject807Btn) el.subject807Btn.classList.toggle('active', savedSubject === '807');
        if (el.subject706Btn) el.subject706Btn.classList.toggle('active', savedSubject === '706');
        if (el.subjectPolBtn) el.subjectPolBtn.classList.toggle('active', savedSubject === 'pol');
        if (el.subjectEnBtn) el.subjectEnBtn.classList.toggle('active', savedSubject === 'en');
        updateSubjectUI(savedSubject);
      }
      renderFilterPills();
      renderSidebarList();
      
      // 恢复上次听到的知识点，不再每次进入都回到最开始的第一题
      const defaultList = getCurrentItemsList();
      const savedItemId = localStorage.getItem(`kaoyan_last_item_${state.currentSubject}`) || localStorage.getItem('kaoyan_last_item_id');
      const targetItem = (savedItemId && defaultList.find(x => x.id === savedItemId)) || defaultList[0];
      if (targetItem) {
        selectItem(targetItem.id, false, true);
        requestAnimationFrame(() => scrollActiveSidebarItemIntoView('auto'));
      }
      // 空闲静默预加载政治数据包，确保看板统计、全科抽查与底栏数量即时完整
      setTimeout(() => {
        if (!window.KAOYAN_POL_DATA && !isPolDataLoading) {
          ensurePolDataLoaded({ silent: true }).catch(() => {});
        }
      }, 900);
    }
  }

  function getCurrentItemsList() {
    if (!state.allData) return [];
    let rawList;
    if (state.currentSubject === 'pol') {
      return getPolItemList();
    }
    if (state.currentSubject === '807') {
      rawList = state.allData.items_807;
    } else if (state.currentSubject === '706') {
      rawList = state.allData.items_706;
    } else {
      rawList = state.allData.items_en;
    }
    if (!rawList) return [];

    return rawList.filter(item => {
      if (state.tierFilter !== 'all') {
        if (state.currentSubject === 'en') {
          if (item.category_id !== state.tierFilter) return false;
        } else {
          if (item.level !== state.tierFilter) return false;
        }
      }
      if (state.masteryFilter !== 'all') {
        const mStatus = getMasteryStatus(item.id);
        if (state.masteryFilter !== mStatus) return false;
      }
      if (state.scoreFilter !== 'all') {
        if (state.scoreFilter === '30' && !item.score.includes('30')) return false;
        if (state.scoreFilter === '20' && !item.score.includes('20')) return false;
      }
      if (state.searchQuery) {
        const q = state.searchQuery.toLowerCase();
        const inTitle = (item.title || '').toLowerCase().includes(q);
        const inTopic = (item.topic || '').toLowerCase().includes(q);
        const inAuthor = (item.author || '').toLowerCase().includes(q);
        const inStem = (item.stem || '').toLowerCase().includes(q);
        if (!inTitle && !inTopic && !inAuthor && !inStem) return false;
      }
      return true;
    });
  }

  function updateBadgeCounts() {
    if (!state.allData) return;
    const i807 = state.allData.items_807 || [];
    const i706 = state.allData.items_706 || [];
    const iEn = state.allData.items_en || [];

    const m807 = i807.filter(x => getMasteryStatus(x.id) === 'mastered').length;
    const m706 = i706.filter(x => getMasteryStatus(x.id) === 'mastered').length;
    const mEn = iEn.filter(x => getMasteryStatus(x.id) === 'mastered').length;

    const checkIconSvg = '<svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.5" style="display:inline-block;vertical-align:-1px;margin-right:2px;"><polyline points="20 6 9 17 4 12"></polyline></svg>';
    if (el.count807) {
      el.count807.innerHTML = `${i807.length}题${m807 > 0 ? ` · <span style="color:var(--vermilion);font-weight:700;">${checkIconSvg}${m807}</span>` : ''}`;
    }
    if (el.count706) {
      el.count706.innerHTML = `${i706.length}题${m706 > 0 ? ` · <span style="color:var(--vermilion);font-weight:700;">${checkIconSvg}${m706}</span>` : ''}`;
    }
    if (el.countEn) {
      el.countEn.innerHTML = `${iEn.length}篇${mEn > 0 ? ` · <span style="color:var(--vermilion);font-weight:700;">${checkIconSvg}${mEn}</span>` : ''}`;
    }

    let polItems = [];
    if (window.KAOYAN_POL_DATA) {
      polItems = [
        ...(window.KAOYAN_POL_DATA.chapters47 || []),
        ...(window.KAOYAN_POL_DATA.xutao16 || []),
        ...(window.KAOYAN_POL_DATA.tuijie11 || []),
        ...(window.KAOYAN_POL_DATA.sprint5pages || [])
      ];
    }
    const polTotal = polItems.length || 89;
    const mPol = polItems.length
      ? polItems.filter(x => getMasteryStatus(x.id) === 'mastered').length
      : Object.keys(state.masteryState).filter(k => (k.startsWith('ch_') || k.startsWith('pol_')) && state.masteryState[k] === 'mastered').length;

    if (el.countPol) {
      el.countPol.innerHTML = `${polTotal}讲${mPol > 0 ? ` · <span style="color:var(--vermilion);font-weight:700;">${checkIconSvg}${mPol}</span>` : ''}`;
    }
  }

  function renderFilterPills() {
    if (!el.filterPillsWrap) return;
    el.filterPillsWrap.innerHTML = '';
    
    if (state.currentSubject === 'en') {
      const enList = state.allData?.items_en || [];
      const countByCat = (cid) => enList.filter(x => x && x.category_id === cid).length;
      const pills = [
        { id: 'all', label: `全部 (${enList.length})` },
        { id: 'essay_pocket', label: `口袋精华 (${countByCat('essay_pocket')})` },
        { id: 'essay_letter', label: `高分书信 (${countByCat('essay_letter')})` },
        { id: 'essay_notice', label: `告示通知 (${countByCat('essay_notice')})` },
        { id: 'essay_picture', label: `真题图画 (${countByCat('essay_picture')})` },
        { id: 'essay_chart', label: `混合与表格 (${countByCat('essay_chart')})` }
      ];
      pills.forEach(p => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `filter-pill ${state.tierFilter === p.id ? 'active' : ''}`;
        btn.dataset.filter = p.id;
        btn.dataset.tier = p.id;
        btn.textContent = p.label;
        btn.addEventListener('click', () => {
          state.tierFilter = p.id;
          el.filterPillsWrap.querySelectorAll('.filter-pill').forEach(b => b.classList.remove('active'));
          btn.classList.add('active');
          renderSidebarList();

          const matchingList = getCurrentItemsList();
          if (matchingList.length > 0) {
            const currentStillMatches = matchingList.some(it => it.id === state.activeItemId);
            if (!currentStillMatches) {
              selectItem(matchingList[0].id, false);
            }
          }
        });
        el.filterPillsWrap.appendChild(btn);
      });
    } else {
      const subjList = state.currentSubject === '807'
        ? (state.allData?.items_807 || [])
        : (state.allData?.items_706 || []);
      const countByTier = (lvl) => subjList.filter(x => x && x.level === lvl).length;
      const pills = [
        { id: 'all', label: `全部考点 (${subjList.length})` },
        { id: 'T0', label: `T0 极高频必背 (${countByTier('T0')})` },
        { id: 'T1', label: `T1 核心考点 (${countByTier('T1')})` },
        { id: 'T2', label: `T2 重点拓展 (${countByTier('T2')})` },
        { id: 'T3', label: `T3 压轴补强 (${countByTier('T3')})` }
      ];
      pills.forEach(p => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `filter-pill ${state.tierFilter === p.id ? 'active' : ''}`;
        btn.dataset.filter = p.id;
        btn.dataset.tier = p.id;
        btn.textContent = p.label;
        btn.addEventListener('click', () => {
          state.tierFilter = p.id;
          el.filterPillsWrap.querySelectorAll('.filter-pill').forEach(b => b.classList.remove('active'));
          btn.classList.add('active');
          renderSidebarList();

          const matchingList = getCurrentItemsList();
          if (matchingList.length > 0) {
            const currentStillMatches = matchingList.some(it => it.id === state.activeItemId);
            if (!currentStillMatches) {
              selectItem(matchingList[0].id, false);
            }
          }
        });
        el.filterPillsWrap.appendChild(btn);
      });
    }
  }

  function syncVoiceBadges() {
    const sub = state.currentSubject;
    const isT1 = state.currentTrack === 1;
    let headerText = '龙安朗 · 清爽利落全段通读';
    let pillText = '龙安朗 · 通读';

    if (sub === 'en') {
      headerText = isT1
        ? 'Emily（纯正美音）· 考场高分范文领读'
        : 'Emily（纯正美音）+ 龙安立（中文导引）';
      pillText = isT1 ? 'Emily · 纯正美音' : 'Emily + 龙安立';
    } else if (sub === 'pol') {
      const mode = state.polSubMode || 'recite47';
      if (mode === 'xutao16') {
        const isVoice = state.polXtVoice === 'voice';
        headerText = isVoice ? '徐涛 · 原声带背精讲' : '龙安朗 · AI 干货速听版';
        pillText = isVoice ? '徐涛 · 原声' : '龙安朗 · AI';
      } else if (mode === 'tuijie11') {
        headerText = '腿姐 · 11天冲刺带背原声';
        pillText = '腿姐 · 冲刺';
      } else if (mode === 'sprint5') {
        headerText = '龙安朗 · 冲刺大题轨 · 苏一肖四速背';
        pillText = '龙安朗 · 肖四速背';
      } else {
        headerText = isT1 ? '龙安朗 · 整章原书清爽通读' : '龙安朗 · 名师微考点精析';
        pillText = isT1 ? '整章背诵' : '微考点精析';
      }
    } else {
      const hasRelay = Boolean(state.activeItem && state.activeItem.relay_micro);
      const hasDedicatedVoice = Boolean(state.activeItem && state.activeItem.track2 && state.activeItem.track2.dedicated_voice);
      if (isT1) {
        headerText = '龙安朗 · 清爽利落全段通读';
        pillText = '龙安朗 · 答题通读';
      } else if (hasRelay && !hasDedicatedVoice) {
        headerText = '龙安朗 · 考场原音伴读（接力对照点读）';
        pillText = '考场原音伴读';
      } else {
        headerText = '龙安朗 · 答题逻辑双轨精解';
        pillText = hasDedicatedVoice ? '逻辑微缩专配' : '龙安朗 · 精解';
      }
    }

    if (el.headerVoiceBadge && el.headerVoiceBadge.textContent !== headerText) {
      el.headerVoiceBadge.textContent = headerText;
    }
    if (el.trackVoicePill && el.trackVoicePill.textContent !== pillText) {
      el.trackVoicePill.textContent = pillText;
    }
  }

  function updateSubjectUI(sub) {
    document.body.setAttribute('data-subject', sub);
    if (sub === 'en') {
      if (el.tab1TextFull) el.tab1TextFull.textContent = '【轨道一】考场高分纯英文范文';
      if (el.tab1TextShort) el.tab1TextShort.textContent = '轨道一 · 考场纯享';
      if (el.tab2TextFull) el.tab2TextFull.textContent = '【轨道二】答题骨架与变体精解';
      if (el.tab2TextShort) el.tab2TextShort.textContent = '轨道二 · 双轨精解';
    } else {
      if (el.tab1TextFull) el.tab1TextFull.textContent = '【轨道一】考场直接答题完整版';
      if (el.tab1TextShort) el.tab1TextShort.textContent = '轨道一 · 考场答题版';
      if (el.tab2TextFull) el.tab2TextFull.textContent = '【轨道二】答题版内部逻辑精解版';
      if (el.tab2TextShort) el.tab2TextShort.textContent = '轨道二 · 逻辑精解版';
    }
    syncVoiceBadges();
  }

  function switchSubject(sub, options = {}) {
    if (state.currentSubject === sub) return;
    accumulateListeningTime(true);
    const { restoreTime = false } = options;
    state.currentSubject = sub;
    cancelLoopGapWait();
    clearPendingSeek(true);
    if (state.rangeSelection && state.rangeSelection.step !== 'idle') {
      clearRangeLoop(state.playMode === 'range');
    }
    
    // 跨科切换状态隔离：立即暂停原音频并注销帧循环与残余焦点，杜绝幽灵音频与回调穿透
    if (audio && !audio.paused) {
      audio.pause();
    }
    state.isPlaying = false;
    updatePlayBtnUI();
    if (syncRafId) {
      cancelAnimationFrame(syncRafId);
      syncRafId = null;
    }
    lastSpotlightEls.forEach(n => {
      if (n && n.classList) {
        n.classList.remove('active-spotlight', 'loop-sent-active');
      }
    });
    lastSpotlightEls = [];
    lastSpotlightEl = null;
    lastLinkedClickInfo = null;
    lastAudioErrorRecoverSrc = '';
    
    if (el.subject807Btn) el.subject807Btn.classList.toggle('active', sub === '807');
    if (el.subject706Btn) el.subject706Btn.classList.toggle('active', sub === '706');
    if (el.subjectPolBtn) el.subjectPolBtn.classList.toggle('active', sub === 'pol');
    if (el.subjectEnBtn) el.subjectEnBtn.classList.toggle('active', sub === 'en');
    
    updateSubjectUI(sub);

    // a) 跨科目切换时，必须完全重置过滤状态
    state.tierFilter = 'all';
    state.masteryFilter = 'all';
    state.scoreFilter = 'all';
    state.searchQuery = '';
    if (el.searchInput) el.searchInput.value = '';
    const clearBtnOnSwitch = document.getElementById('btn-clear-search');
    if (clearBtnOnSwitch) clearBtnOnSwitch.style.display = 'none';
    resetAudioProgressUI();

    // 同步重置 DOM 中所有 filter pills 的 active 状态
    document.querySelectorAll('#mastery-pills-wrap .filter-pill').forEach(b => {
      b.classList.toggle('active', b.dataset.mastery === 'all');
    });
    document.querySelectorAll('[data-pol-cat]').forEach(b => {
      b.classList.toggle('active', b.dataset.polCat === 'all');
    });

    localStorage.setItem('kaoyan_last_subject', sub);

    if (sub === 'pol') {
      if (el.polSubmodeBar) el.polSubmodeBar.style.display = 'flex';
      if (el.polCategoryPills) el.polCategoryPills.style.display = state.polSubMode === 'recite47' ? 'flex' : 'none';
      if (el.stagePolNav) el.stagePolNav.style.display = 'block';
      if (el.stagePolCategoryPills) el.stagePolCategoryPills.style.display = state.polSubMode === 'recite47' ? 'flex' : 'none';
      if (el.filterPillsWrap) el.filterPillsWrap.style.display = 'none';

      // 恢复激活状态高亮
      document.querySelectorAll('.pol-submode-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.polSubmode === state.polSubMode);
      });
      document.querySelectorAll('[data-pol-cat]').forEach(b => {
        b.classList.toggle('active', b.dataset.polCat === state.polCategory);
      });

      return ensurePolDataLoaded().then(() => {
        if (state.currentSubject !== 'pol') return; // 用户已切走，终止过期的异步回调
        renderSidebarList();
        let list = getCurrentItemsList();
        if (!list || list.length === 0) {
          list = getPolItemList() || [];
        }
        const savedForSub = localStorage.getItem(`kaoyan_last_item_${sub}`);
        let targetItem = (savedForSub && list.find(x => x.id === savedForSub)) || list[0];
        if (targetItem) {
          selectItem(targetItem.id, false, restoreTime);
        }
      });
    } else {
      // e) 检查从 pol 切到专业课时：必须清理 paperContent 上的任何政治类名与残留 HTML，强制让专业课的 renderPaperContent 完整接管！
      if (el.polSubmodeBar) el.polSubmodeBar.style.display = 'none';
      if (el.polCategoryPills) el.polCategoryPills.style.display = 'none';
      if (el.stagePolNav) el.stagePolNav.style.display = 'none';
      if (el.stagePolCategoryPills) el.stagePolCategoryPills.style.display = 'none';
      if (el.filterPillsWrap) el.filterPillsWrap.style.display = 'flex';
      if (el.trackTabs) el.trackTabs.style.display = '';
      if (el.paperContent) {
        el.paperContent.classList.remove('pol-scope');
        el.paperContent.innerHTML = '';
      }
    }

    renderFilterPills();
    renderSidebarList();

    // b) 计算 list = getCurrentItemsList()。若 list 为空（做防御性容错），则强制重置后重新取 rawList
    let list = getCurrentItemsList();
    if (!list || list.length === 0) {
      state.tierFilter = 'all';
      state.masteryFilter = 'all';
      state.scoreFilter = 'all';
      state.searchQuery = '';
      if (sub === '807') list = state.allData?.items_807 || [];
      else if (sub === '706') list = state.allData?.items_706 || [];
      else if (sub === 'en') list = state.allData?.items_en || [];
      else list = [];
    }

    // c) 寻找 targetItem：如果用户之前在政治（或其他科目），savedForSub 在当前科目的列表中不存在，必须坚决 fallback 到当前科目的第一项 list[0]！
    const savedForSub = localStorage.getItem(`kaoyan_last_item_${sub}`);
    let targetItem = null;
    if (savedForSub && list.length > 0) {
      targetItem = list.find(x => x.id === savedForSub);
    }
    if (!targetItem && list.length > 0) {
      targetItem = list[0];
    }

    // d) 强制调用 selectItem(targetItem.id, false)
    if (targetItem) {
      selectItem(targetItem.id, false);
    }
  }

  function renderSidebarList() {
    if (!el.itemList) return;
    const items = getCurrentItemsList();
    el.itemList.innerHTML = '';

    if (items.length === 0) {
      el.itemList.innerHTML = `
        <div style="padding: 40px 16px; text-align: center; color: var(--ink-muted); font-size: 13px;">
          <div style="margin-bottom:12px;">未检索到符合条件的考点题目</div>
          <button type="button" class="btn-reset-filters" id="btnResetFilters" style="padding:5px 14px;font-size:12px;font-weight:600;border:1px solid var(--line-strong);border-radius:14px;background:var(--bg-card);color:var(--vermilion);cursor:pointer;transition:all 0.2s;">
            重置筛选条件
          </button>
        </div>`;
      const btnReset = el.itemList.querySelector('#btnResetFilters');
      if (btnReset) {
        btnReset.addEventListener('click', () => {
          state.masteryFilter = 'all';
          state.searchQuery = '';
          state.polCategory = 'all';
          state.tierFilter = 'all';
          state.scoreFilter = 'all';
          if (el.searchInput) el.searchInput.value = '';
          const clearBtn = document.getElementById('btn-clear-search');
          if (clearBtn) clearBtn.style.display = 'none';
          document.querySelectorAll('#mastery-pills-wrap .filter-pill').forEach(b => b.classList.toggle('active', b.dataset.mastery === 'all'));
          document.querySelectorAll('#filter-pills-wrap .filter-pill').forEach(b => b.classList.toggle('active', b.dataset.tier === 'all'));
          document.querySelectorAll('[data-pol-cat]').forEach(b => b.classList.toggle('active', b.dataset.polCat === 'all'));
          localStorage.setItem('kaoyan_pol_cat', 'all');
          renderSidebarList();
          const list = getCurrentItemsList();
          if (list.length > 0) selectItem(list[0].id, false);
        });
      }
      return;
    }

    if (state.activeItem && state.activeItemId && !items.some(x => x && x.id === state.activeItemId)) {
      const locateBar = document.createElement('div');
      locateBar.className = 'sidebar-active-locate-bar';
      locateBar.innerHTML = `
        <span class="sidebar-locate-label" title="${escapeHtml(state.activeItem.title || '')}">当前在看「${escapeHtml(state.activeItem.title || '')}」未在筛选内</span>
        <button type="button" class="sidebar-locate-btn">定位此篇</button>`;
      const locateBtn = locateBar.querySelector('.sidebar-locate-btn');
      if (locateBtn) {
        locateBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          resetAllSidebarFiltersUI();
          if (state.currentSubject === 'pol') {
            state.polCategory = 'all';
            try { localStorage.setItem('kaoyan_pol_cat', 'all'); } catch (err) {}
            document.querySelectorAll('[data-pol-cat]').forEach(b => b.classList.toggle('active', b.dataset.polCat === 'all'));
          } else {
            renderFilterPills();
          }
          renderSidebarList();
          requestAnimationFrame(() => scrollActiveSidebarItemIntoView('auto'));
        });
      }
      el.itemList.appendChild(locateBar);
    }

    items.forEach((item, idx) => {
      const card = document.createElement('div');
      card.className = `question-card-item ${item.id === state.activeItemId ? 'active' : ''}`;
      card.dataset.id = item.id;

      const mStatus = getMasteryStatus(item.id);
      let masteryBadgeHtml = '';
      if (mStatus === 'mastered') {
        masteryBadgeHtml = `<span class="card-mastery-badge seal-mastered" title="已背熟掌握（朱砂印）"><svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg>已掌握</span>`;
      } else if (mStatus === 'familiar') {
        masteryBadgeHtml = `<span class="card-mastery-badge badge-familiar" title="磨耳熟悉中"><svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle></svg>磨耳</span>`;
      } else {
        masteryBadgeHtml = `<span class="card-mastery-badge badge-unlearned" title="未背诵待攻克">待攻克</span>`;
      }
      const listenBadgeHtml = renderListenCountBadgeHtml(getItemListenBreakdown(item.id));

      if (state.currentSubject === 'pol') {
        const isRecite47 = state.polSubMode === 'recite47';
        const isXt = state.polSubMode === 'xutao16';
        const isSp5 = state.polSubMode === 'sprint5';
        const subCount = (item.track2 && item.track2.subCards) ? item.track2.subCards.length : 0;
        const tagText = isRecite47 ? (item.importance || '必背') : (isXt ? '26天带背' : (isSp5 ? '肖四速背' : '冲刺背诵'));
        const scoreText = isRecite47 ? (item.chapterNum || `第${idx+1}章`) : (isSp5 ? (item.module_id || `Sprint-Q${item.question_num}`) : `Day ${item.day}`);
        const descText = isRecite47
          ? `${item.categoryName || '考研政治'} · ${subCount}微考点`
          : (isXt
            ? `${item.points ? item.points.length : 0}个核心题眼`
            : (isSp5
              ? `${item.points ? item.points.length : 0}张微卡 · ${item.cadence || '考前轮刷'}`
              : '考前冲刺必背'));

        card.innerHTML = `
          <div class="card-top-meta">
            <div class="card-tag-group">
              <span class="tier-badge tier-T0">${tagText}</span>
              <span class="score-badge">${scoreText}</span>
              ${masteryBadgeHtml}
            </div>
            <span class="card-audio-status has-audio" title="伴读音频已就绪">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
                <path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path>
              </svg>
              音频
            </span>
          </div>
          <div class="card-title">${item.title}</div>
          <div class="card-desc-meta">
            <span class="card-desc-text">${descText}</span>
            ${listenBadgeHtml}
          </div>
        `;
      } else {
        const hasAudio = item.track1 && item.track1.has_audio;
        const audioStatusHtml = hasAudio 
          ? `<span class="card-audio-status has-audio" title="通读音频已就绪">
               <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                 <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
                 <path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path>
               </svg>
               ${state.currentSubject === 'en' ? '范文' : '通读'}
             </span>`
          : `<span class="card-audio-status" title="文本已就绪">
               <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                 <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                 <polyline points="14 2 14 8 20 8"></polyline>
               </svg>
               文本
             </span>`;

        card.innerHTML = `
          <div class="card-top-meta">
            <div class="card-tag-group">
              <span class="tier-badge tier-${item.level}">${item.level}</span>
              <span class="score-badge">${item.score}</span>
              ${masteryBadgeHtml}
            </div>
            ${audioStatusHtml}
          </div>
          <div class="card-title">${item.title}</div>
          <div class="card-desc-meta">
            <span class="card-desc-text">考点 #${idx + 1}${item.author ? ' · ' + item.author : ''}</span>
            ${listenBadgeHtml}
          </div>
        `;
      }

      card.addEventListener('click', () => {
        selectItem(item.id);
        if (isSidebarDrawerMode() && el.sidebar) {
          closeSidebar();
        }
      });

      el.itemList.appendChild(card);
    });
  }

  // ==========================================
  // 考题掌握状态与研学打卡系统 (Mastery & Study Dashboard)
  // ==========================================
  function loadMasteryData() {
    try {
      const savedMastery = localStorage.getItem('kaoyan_mastery_state');
      if (savedMastery) state.masteryState = JSON.parse(savedMastery);
      // 兼容迁移旧版政治打卡章节
      const oldPolStudied = localStorage.getItem('xt_v3_studied_chapters');
      if (oldPolStudied) {
        try {
          const arr = JSON.parse(oldPolStudied);
          if (Array.isArray(arr)) {
            arr.forEach(id => {
              if (!state.masteryState[id]) state.masteryState[id] = 'mastered';
            });
          }
        } catch(e) {}
      }
      state.masteryMap = state.masteryState;
    } catch (e) {
      console.warn('Failed to parse kaoyan_mastery_state:', e);
      state.masteryState = {};
      state.masteryMap = state.masteryState;
    }

    try {
      const savedLogs = localStorage.getItem('kaoyan_study_logs');
      if (savedLogs) {
        state.studyLogs = JSON.parse(savedLogs);
        if (!Array.isArray(state.studyLogs.dates)) state.studyLogs.dates = [];
      } else {
        state.studyLogs = { dates: [], totalCardsCompleted: 0, dailyListenSec: {}, totalListenSec: 0, itemListenCounts: {} };
      }
    } catch (e) {
      console.warn('Failed to parse kaoyan_study_logs:', e);
      state.studyLogs = { dates: [], totalCardsCompleted: 0, dailyListenSec: {}, totalListenSec: 0, itemListenCounts: {} };
    }
    if (!state.studyLogs.dailyListenSec || typeof state.studyLogs.dailyListenSec !== 'object') {
      state.studyLogs.dailyListenSec = {};
    }
    state.studyLogs.totalListenSec = Math.max(0, Number(state.studyLogs.totalListenSec) || 0);
    state.studyLogs.itemListenCounts = normalizeItemListenCounts(state.studyLogs.itemListenCounts);
    state.studyLogs.listenProgress = listenTracker.normalize(state.studyLogs.listenProgress);
    recomputeListenAggregates(state.studyLogs);
  }

  function getLocalDeviceId() {
    try {
      let id = localStorage.getItem('kaoyan_device_id');
      if (id && typeof id === 'string' && id.trim().length >= 6) {
        return id.trim();
      }
      id = 'dev_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
      localStorage.setItem('kaoyan_device_id', id);
      return id;
    } catch (e) {
      return 'dev_fallback';
    }
  }

  function normalizeListenBucket(raw) {
    const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    const daily = {};
    if (src.dailyListenSec && typeof src.dailyListenSec === 'object' && !Array.isArray(src.dailyListenSec)) {
      Object.entries(src.dailyListenSec).forEach(([d, sec]) => {
        const v = Number(sec);
        if (/^\d{4}-\d{2}-\d{2}$/.test(d) && v > 0) daily[d] = v;
      });
    }
    const counts = normalizeItemListenCounts(src.itemListenCounts);
    const dailySum = Object.values(daily).reduce((acc, v) => acc + v, 0);
    const total = Math.max(dailySum, Number(src.totalListenSec) || 0);
    return {
      dailyListenSec: daily,
      totalListenSec: total,
      itemListenCounts: counts,
      itemListenDecrements: normalizeItemListenCounts(src.itemListenDecrements),
      updatedAt: Math.max(0, Number(src.updatedAt) || 0)
    };
  }

  function normalizeDeviceBuckets(raw) {
    const clean = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      Object.entries(raw).forEach(([devId, bucket]) => {
        if (!devId || typeof bucket !== 'object' || Array.isArray(bucket)) return;
        const norm = normalizeListenBucket(bucket);
        if (
          Object.keys(norm.dailyListenSec).length > 0 ||
          norm.totalListenSec > 0 ||
          Object.keys(norm.itemListenCounts).length > 0 ||
          Object.keys(norm.itemListenDecrements).length > 0
        ) {
          clean[String(devId)] = norm;
        }
      });
    }
    return clean;
  }

  function ensureDeviceListenBuckets(logs) {
    if (!logs || typeof logs !== 'object') return;
    if (!logs.deviceBuckets || typeof logs.deviceBuckets !== 'object' || Array.isArray(logs.deviceBuckets)) {
      // 首次从旧版升级时，将已同步的历史总量封存到 legacyListen 基线，后续各端增量按 devId 独立累加
      logs.legacyListen = normalizeListenBucket({
        dailyListenSec: logs.dailyListenSec || {},
        totalListenSec: logs.totalListenSec || 0,
        itemListenCounts: logs.itemListenCounts || {}
      });
      logs.deviceBuckets = {};
    } else {
      logs.legacyListen = normalizeListenBucket(logs.legacyListen || {});
      logs.deviceBuckets = normalizeDeviceBuckets(logs.deviceBuckets);
    }
    if (logs.listenSchemaVersion !== 2) {
      // v3.4.10 may have saved flat compatibility floors outside the buckets.
      // Import only the deficit once; subsequent aggregates are derived from buckets.
      const base = logs.legacyListen;
      const buckets = [base, ...Object.values(logs.deviceBuckets)];
      const daily = {}, counts = {};
      let total = 0;
      buckets.forEach(b => {
        Object.entries(b.dailyListenSec).forEach(([d, v]) => { daily[d] = (daily[d] || 0) + v; });
        Object.entries(b.itemListenCounts).forEach(([id, v]) => { counts[id] = (counts[id] || 0) + v; });
        total += b.totalListenSec;
      });
      Object.entries(logs.dailyListenSec || {}).forEach(([d, v]) => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Number(v)) && Number(v) > (daily[d] || 0)) {
          base.dailyListenSec[d] = (base.dailyListenSec[d] || 0) + Number(v) - (daily[d] || 0);
        }
      });
      Object.entries(normalizeItemListenCounts(logs.itemListenCounts)).forEach(([id, v]) => {
        const deficit = Math.max(0, v - (counts[id] || 0));
        if (deficit) base.itemListenCounts[id] = (base.itemListenCounts[id] || 0) + deficit;
      });
      base.totalListenSec = Math.max(
        base.totalListenSec + Math.max(0, (Number(logs.totalListenSec) || 0) - total),
        Object.values(base.dailyListenSec).reduce((a, b) => a + b, 0)
      );
      logs.listenSchemaVersion = 2;
    }
  }

  function recomputeListenAggregates(logs) {
    if (!logs || typeof logs !== 'object') return;
    ensureDeviceListenBuckets(logs);
    const base = logs.legacyListen;
    const aggDaily = {};
    const aggCounts = {};
    const decrements = {};
    let aggTotal = Math.max(0, Number(base.totalListenSec) || 0);

    Object.entries(base.dailyListenSec || {}).forEach(([d, v]) => {
      if (v > 0) aggDaily[d] = (aggDaily[d] || 0) + v;
    });
    Object.entries(base.itemListenCounts || {}).forEach(([id, c]) => {
      if (c > 0) aggCounts[id] = (aggCounts[id] || 0) + c;
    });
    Object.entries(base.itemListenDecrements || {}).forEach(([id, c]) => {
      decrements[id] = (decrements[id] || 0) + c;
    });

    Object.values(logs.deviceBuckets || {}).forEach((b) => {
      Object.entries(b.dailyListenSec || {}).forEach(([d, v]) => {
        if (v > 0) aggDaily[d] = (aggDaily[d] || 0) + v;
      });
      Object.entries(b.itemListenCounts || {}).forEach(([id, c]) => {
        if (c > 0) aggCounts[id] = (aggCounts[id] || 0) + c;
      });
      Object.entries(b.itemListenDecrements || {}).forEach(([id, c]) => {
        decrements[id] = (decrements[id] || 0) + c;
      });
      aggTotal += Math.max(0, Number(b.totalListenSec) || 0);
    });

    Object.entries(listenTracker.totals(logs.listenProgress)).forEach(([id, count]) => {
      aggCounts[id] = (aggCounts[id] || 0) + count;
    });
    const dailySum = Object.values(aggDaily).reduce((a, b) => a + b, 0);
    Object.keys(aggCounts).forEach(id => {
      const net = aggCounts[id] - (decrements[id] || 0);
      if (net > 0) aggCounts[id] = net;
      else delete aggCounts[id];
    });
    logs.dailyListenSec = aggDaily;
    logs.itemListenCounts = aggCounts;
    logs.totalListenSec = Math.max(dailySum, aggTotal);
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, (ch) => (
      ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;'
    ));
  }

  function normalizeItemListenCounts(raw) {
    const clean = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      Object.entries(raw).forEach(([k, v]) => {
        const val = Math.floor(Number(v) || 0);
        if (k && val > 0) clean[String(k)] = val;
      });
    }
    return clean;
  }

  function getItemListenCount(itemId) {
    if (!itemId || !state.studyLogs || !state.studyLogs.itemListenCounts) return 0;
    return Math.max(0, Math.floor(Number(state.studyLogs.itemListenCounts[itemId]) || 0));
  }

  function getTrackListenBreakdownMap(logs = state.studyLogs) {
    const byItem = {};
    const lp = logs && logs.listenProgress;
    if (!lp || typeof lp !== 'object') return byItem;
    Object.entries(lp).forEach(([key, track]) => {
      if (!track || !track.itemId) return;
      const itemId = String(track.itemId);
      const completed = Math.max(0, Math.floor(Number(listenTracker.total(track)) || 0));
      if (completed <= 0) return;
      const parts = String(key).split('|');
      const trackNum = (parts.length >= 3 && (parts[2] === '1' || parts[2] === '2')) ? Number(parts[2]) : 0;
      if (!byItem[itemId]) byItem[itemId] = { t1: 0, t2: 0 };
      if (trackNum === 1) byItem[itemId].t1 += completed;
      else if (trackNum === 2) byItem[itemId].t2 += completed;
    });
    return byItem;
  }

  function getItemListenBreakdown(itemId, cachedMap = null) {
    const total = getItemListenCount(itemId);
    if (!itemId || total <= 0) return { total: 0, t1: 0, t2: 0, extra: 0 };
    const map = cachedMap || getTrackListenBreakdownMap();
    const entry = map[itemId] || { t1: 0, t2: 0 };
    let t1 = Math.max(0, Math.floor(entry.t1 || 0));
    let t2 = Math.max(0, Math.floor(entry.t2 || 0));
    if (t1 + t2 > total) {
      // 若曾手动撤销计数使净总数低于分轨原始累计，优先保持总量对齐
      if (t1 >= total) {
        t1 = total;
        t2 = 0;
      } else {
        t2 = Math.max(0, total - t1);
      }
    }
    const extra = Math.max(0, total - t1 - t2);
    return { total, t1, t2, extra };
  }

  function formatTrackSplitText(bd) {
    const parts = [];
    if (bd.t1 > 0) parts.push(`轨1×${bd.t1}`);
    if (bd.t2 > 0) parts.push(`轨2×${bd.t2}`);
    return parts.join('/');
  }

  function getListenTierInfo(count) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    if (n <= 0) return { tier: 'none', label: '', shortLabel: '' };
    if (n <= 2) return { tier: 'ink', label: `已听 ${n} 遍`, shortLabel: `${n}遍` };
    if (n <= 5) return { tier: 'pine', label: `已听 ${n} 遍`, shortLabel: `${n}遍` };
    if (n <= 9) return { tier: 'amber', label: `已听 ${n} 遍`, shortLabel: `${n}遍` };
    return { tier: 'seal', label: `已听 ${n} 遍`, shortLabel: `${n}遍` };
  }

  function renderListenCountBadgeHtml(countOrBreakdown) {
    const bd = (countOrBreakdown && typeof countOrBreakdown === 'object')
      ? countOrBreakdown
      : { total: Number(countOrBreakdown) || 0, t1: 0, t2: 0, extra: Number(countOrBreakdown) || 0 };
    const count = Math.max(0, Math.floor(Number(bd.total) || 0));
    const info = getListenTierInfo(count);
    if (info.tier === 'none') return '';
    const splitText = formatTrackSplitText(bd);
    const titleDetail = splitText
      ? `总听读 ${count} 遍（轨一×${bd.t1} · 轨二×${bd.t2}${bd.extra > 0 ? ` · 补记/历史×${bd.extra}` : ''}）`
      : `听读记录 ${count} 遍（含历史记录与手动补记）`;
    const splitHtml = splitText ? `<span class="clb-split">${splitText}</span>` : '';
    return `<span class="card-listen-badge tier-${info.tier}" title="${escapeHtml(titleDetail)}"><span>${info.shortLabel}</span>${splitHtml}</span>`;
  }

  function findStudyItemTitleById(itemId) {
    if (!itemId) return '';
    const collections = [
      ...(state.allData?.items_807 || []),
      ...(state.allData?.items_706 || []),
      ...(state.allData?.items_en || []),
      ...(window.KAOYAN_POL_DATA?.chapters47 || []),
      ...(window.KAOYAN_POL_DATA?.xutao16 || []),
      ...(window.KAOYAN_POL_DATA?.tuijie11 || []),
      ...(window.KAOYAN_POL_DATA?.sprint5pages || [])
    ];
    const hit = collections.find(it => it && it.id === itemId);
    return hit ? (hit.title || '') : '';
  }

  function refreshSidebarListenBadge(itemId) {
    if (!el.itemList || !itemId) return;
    const card = Array.from(el.itemList.querySelectorAll('.question-card-item')).find(c => c.dataset.id === itemId);
    if (!card) return;
    const meta = card.querySelector('.card-desc-meta');
    if (!meta) return;
    const existing = meta.querySelector('.card-listen-badge');
    if (existing) existing.remove();
    const html = renderListenCountBadgeHtml(getItemListenBreakdown(itemId));
    if (html) {
      meta.insertAdjacentHTML('beforeend', html);
    }
  }

  function setItemListenCount(itemId, nextCount) {
    if (!itemId || !state.studyLogs) return 0;
    ensureDeviceListenBuckets(state.studyLogs);
    const clean = Math.max(0, Math.floor(Number(nextCount) || 0));
    const current = getItemListenCount(itemId);
    const delta = clean - current;
    const devId = getLocalDeviceId();
    if (delta !== 0) {
      if (!state.studyLogs.deviceBuckets[devId]) {
        state.studyLogs.deviceBuckets[devId] = normalizeListenBucket({});
      }
      const bucket = state.studyLogs.deviceBuckets[devId];
      if (delta > 0) {
        bucket.itemListenCounts[itemId] = (Number(bucket.itemListenCounts[itemId]) || 0) + delta;
      } else {
        // Positive and negative counters both grow monotonically, so stale sync
        // snapshots cannot resurrect an undo (including counts earned elsewhere).
        bucket.itemListenDecrements[itemId] = (bucket.itemListenDecrements[itemId] || 0) - delta;
      }
      bucket.updatedAt = Date.now();
      recomputeListenAggregates(state.studyLogs);
    }
    saveStudyLogs();
    updateHeaderListenBadgeUI();
    refreshSidebarListenBadge(itemId);
    if (el.studyDashboardDrawer && el.studyDashboardDrawer.classList.contains('open')) {
      updateStudyDashboardUI();
    }
    return getItemListenCount(itemId);
  }

  function incrementItemListenCount(itemId, options = {}) {
    if (!itemId) return 0;
    const { source = 'auto', silentToast = false } = options;
    const prev = getItemListenCount(itemId);
    const next = setItemListenCount(itemId, prev + 1);
    if (!silentToast) {
      const rawTitle = findStudyItemTitleById(itemId) || '当前篇目';
      const shortTitle = rawTitle.length > 14 ? rawTitle.slice(0, 14) + '…' : rawTitle;
      if (source === 'manual') {
        showToast(`《${shortTitle}》已补记 1 遍（共 ${next} 遍）`, 4000, {
          label: '撤销',
          replaceKey: 'listen-undo',
          onClick: () => {
            setItemListenCount(itemId, Math.max(0, getItemListenCount(itemId) - 1));
            showToast(`已撤销《${shortTitle}》补记`, 1600);
          }
        });
      } else {
        showToast(`《${shortTitle}》听读记录已达 ${next} 遍`, 2200);
      }
    }
    return next;
  }

  function saveMasteryData() {
    try {
      localStorage.setItem('kaoyan_mastery_state', JSON.stringify(state.masteryState));
    } catch (e) {
      console.warn('Failed to save kaoyan_mastery_state:', e);
    }
  }

  function saveStudyLogs() {
    try {
      localStorage.setItem('kaoyan_study_logs', JSON.stringify(state.studyLogs));
      if (!suppressSyncHook && window.__kaoyanAiHooks && typeof window.__kaoyanAiHooks.onStudyLogsMutation === 'function') {
        window.__kaoyanAiHooks.onStudyLogsMutation(state.studyLogs);
      }
      return true;
    } catch (e) {
      console.warn('Failed to save kaoyan_study_logs:', e);
      return false;
    }
  }

  function getTodayDateStr() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function recordStudyPunch(itemId = null) {
    const today = getTodayDateStr();
    if (!state.studyLogs.dates.includes(today)) {
      state.studyLogs.dates.push(today);
    }
    state.studyLogs.dates.sort();
    if (itemId) {
      if (!Array.isArray(state.studyLogs.completedIds)) state.studyLogs.completedIds = [];
      if (!state.studyLogs.completedIds.includes(itemId)) {
        state.studyLogs.completedIds.push(itemId);
      }
      state.studyLogs.totalCardsCompleted = Math.max(
        state.studyLogs.completedIds.length,
        Object.values(state.masteryState || {}).filter(v => v === 'mastered').length
      );
    }
    saveStudyLogs();
    updateStudyDashboardUI();
  }

  function updateStudyDashboardListenUI() {
    const today = getTodayDateStr();
    const dailyMap = (state.studyLogs && state.studyLogs.dailyListenSec) || {};
    const todaySec = Math.max(0, Number(dailyMap[today]) || 0);
    const totalSec = Math.max(0, Number(state.studyLogs && state.studyLogs.totalListenSec) || 0);
    if (el.dashTodayListenMin) el.dashTodayListenMin.textContent = String(Math.floor(todaySec / 60));
    if (el.dashTotalListenMin) el.dashTotalListenMin.textContent = String(Math.floor(totalSec / 60));
  }

  function getListenContext() {
    const source = audio.getAttribute('src') || '';
    const duration = Number(audio.duration);
    if (!source || !state.activeItemId || !Number.isFinite(duration) || duration <= 0) return null;
    const t2Bounds = getTrack2BodyBounds();
    const countedSentences = (t2Bounds && t2Bounds.bodySentences && t2Bounds.bodySentences.length > 0)
      ? t2Bounds.bodySentences
      : (state.activeSentences || []);
    const identity = `${state.currentSubject}|${state.activeItemId}|${state.currentTrack}|${t2Bounds ? 'body|' : ''}${source}`;
    if (listenContext && listenContext.identity === identity && listenContext.duration === duration &&
        listenContext.sentences === state.activeSentences && listenContext.sections === currentFrameworkSections) return listenContext;
    const windows = listenTracker.union(countedSentences.map(s => [Number(s.start), Math.min(duration, Number(s.end))]));
    if (!windows.length) return null; // Do not credit an unknown or not-yet-loaded timeline.
    let hash = 2166136261;
    for (const char of JSON.stringify(windows)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
    const key = `${identity}|${hash.toString(36)}`;
    const targets = (currentFrameworkSections || []).map(sec => ({
      id: `section:${Number(sec.start).toFixed(3)}:${Number(sec.end).toFixed(3)}`,
      windows: listenTracker.intersect(listenTracker.union([[sec.start, sec.end]]), windows)
    })).filter(target => target.windows.length);
    listenContext = { identity, key, duration, windows, targets,
      itemId: state.activeItemId, sentences: state.activeSentences, sections: currentFrameworkSections };
    return listenContext;
  }

  function getListenTargets(context) {
    const targets = context.targets.slice();
    // Fixed sentences are the durable record underneath arbitrary A-B selections.
    if (['sentence', 'loop3', 'range'].includes(state.playMode)) {
      let indices = [state.currentSentIndex];
      if (state.playMode === 'range' && hasValidRangeSelection()) {
        indices = [];
        for (let i = state.rangeSelection.startIdx; i <= state.rangeSelection.endIdx; i++) indices.push(i);
      }
      indices.forEach(idx => {
        const s = context.sentences[idx];
        if (s) targets.push({ id: `sentence:${s.id}:${Number(s.start).toFixed(3)}:${Number(s.end).toFixed(3)}`, windows: [[s.start, s.end]] });
      });
    }
    return targets;
  }

  function getRangePractice(context) {
    if (state.playMode !== 'range' || !hasValidRangeSelection()) { rangePractice = null; return null; }
    const rs = state.rangeSelection, start = context.sentences[rs.startIdx], end = context.sentences[rs.endIdx];
    if (!start || !end) return null;
    const key = `${context.key}|${start.start}|${end.end}`;
    if (!rangePractice || rangePractice.key !== key) {
      rangePractice = { key, windows: listenTracker.intersect([[start.start, end.end]], context.windows), round: listenTracker.emptyRound() };
    }
    return rangePractice;
  }

  function makeListenAnchor() {
    const context = getListenContext();
    if (!context) return null;
    return { key: context.key, context, now: performance.now(), position: Number(audio.currentTime) || 0,
      rate: Number(audio.playbackRate) || 1,
      active: !audio.paused && state.isPlaying && !isLoopGapWaiting && !audio.seeking && audio.readyState >= 2,
      seeking: audio.seeking, targets: getListenTargets(context), range: getRangePractice(context) };
  }

  function accumulateListeningTime(forceFlush = false) {
    if (!state.studyLogs) return;
    const now = Date.now(), next = makeListenAnchor();
    const heard = next && listenTracker.sample(listenAnchor, next);
    let credited = false;
    if (heard) {
      const logs = state.studyLogs, context = listenAnchor.context;
      ensureDeviceListenBuckets(logs);
      const deviceId = getLocalDeviceId(), today = getTodayDateStr();
      const bucket = logs.deviceBuckets[deviceId] || (logs.deviceBuckets[deviceId] = normalizeListenBucket({}));
      bucket.dailyListenSec[today] = (bucket.dailyListenSec[today] || 0) + heard.seconds;
      bucket.totalListenSec += heard.seconds;
      bucket.updatedAt = now;
      if (!logs.listenProgress) logs.listenProgress = {};
      const track = listenTracker.ensure(logs.listenProgress, context.key, context.itemId, context.windows);
      credited = listenTracker.record(track, deviceId, heard.from, heard.to, listenAnchor.targets);
      if (listenAnchor.range) listenTracker.advance(listenAnchor.range.round, listenAnchor.range.windows, heard.from, heard.to, true);
      recomputeListenAggregates(logs);
      listenLogsDirty = true;
      if (credited) {
        updateHeaderListenBadgeUI();
        refreshSidebarListenBadge(context.itemId);
        const trName = state.currentTrack === 1 ? '轨一正文' : '轨二正文';
        showToast(`本轮${trName}覆盖已达 90%，${trName} +1`, 2200);
      }
    }
    listenAnchor = next;
    if ((forceFlush || credited || now - lastListenSaveTs >= 5000) && listenLogsDirty) {
      lastListenSaveTs = now;
      listenLogsDirty = !saveStudyLogs();
      if (el.studyDashboardDrawer && el.studyDashboardDrawer.classList.contains('open')) updateStudyDashboardUI();
    }
    updateListenProgressUI();
  }

  function setAudioPosition(time) {
    accumulateListeningTime(true);
    listenAnchor = null;
    audio.currentTime = time;
  }

  function updateListenProgressUI() {
    if (!el.listenCoverageText) return;
    const context = getListenContext();
    const track = context && state.studyLogs.listenProgress && state.studyLogs.listenProgress[context.key];
    const deviceId = getLocalDeviceId();
    const whole = track && track.wholeDevices[deviceId] ? track.wholeDevices[deviceId] : listenTracker.emptyRound();
    const hasBanked = Array.isArray(whole.bank) && whole.bank.length > 0;
    const equivVal = (track && typeof listenTracker.equivalent === 'function') ? listenTracker.equivalent(track) : 0;
    const bankSuffix = hasBanked ? ` · 精听等效 ${equivVal.toFixed(1)} 遍` : '';
    const coverageText = !context
      ? '本轮覆盖待加载'
      : `本轨听读 ${listenTracker.total(track)} 遍 · ` + (whole.sealedAt != null ? '本轮已达标' : `本轮覆盖 ${Math.floor(listenTracker.ratio(whole, context.windows) * 100 + 1e-6)}%`) + bankSuffix;
    if (el.listenCoverageText.textContent !== coverageText) el.listenCoverageText.textContent = coverageText;
    let practiceText = '';
    const range = context && getRangePractice(context);
    if (range) practiceText = `本次区间已完成 ${range.round.completed} 遍`;
    else if (context) {
      const sentence = context.sentences[state.currentSentIndex];
      if (['sentence', 'loop3'].includes(state.playMode) && sentence) {
        const id = `sentence:${sentence.id}:${Number(sentence.start).toFixed(3)}:${Number(sentence.end).toFixed(3)}`;
        practiceText = `此句已完成 ${listenTracker.practiceCount(track, id)} 遍`;
      } else {
        const sec = currentFrameworkSections[currentActiveSectionIndex];
        if (sec) practiceText = `此段已完成 ${listenTracker.practiceCount(track, `section:${Number(sec.start).toFixed(3)}:${Number(sec.end).toFixed(3)}`)} 遍`;
      }
    }
    if (el.listenPracticeText && el.listenPracticeText.textContent !== practiceText) el.listenPracticeText.textContent = practiceText;
  }

  function readJsonStorageSafe(key, fallbackVal) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallbackVal;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : fallbackVal;
    } catch (e) {
      return fallbackVal;
    }
  }

  function collectLastItemProgressMap() {
    const out = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && (k.startsWith('kaoyan_last_item_') || k === 'kaoyan_last_subject' || k === 'kaoyan_pol_submode' || k === 'kaoyan_pol_cat' || k === 'kaoyan_last_track' || k === 'kaoyan_pol_subcard_id' || k === 'kaoyan_last_time_key' || k === 'kaoyan_last_time')) {
          const v = localStorage.getItem(k);
          if (v !== null) out[k] = v;
        }
      }
    } catch (e) {}
    return out;
  }

  function buildStudyBackupPayload() {
    accumulateListeningTime(true);
    return {
      schema: 'kaoyan-recite-backup-v1',
      appVersion: APP_BUILD_ID,
      exportedAt: new Date().toISOString(),
      masteryState: state.masteryState || {},
      masteryUpdatedAt: readJsonStorageSafe('kaoyan_mastery_meta', {}),
      studyLogs: state.studyLogs || { dates: [], totalCardsCompleted: 0, dailyListenSec: {}, totalListenSec: 0, itemListenCounts: {} },
      studyLogsMeta: readJsonStorageSafe('kaoyan_study_logs_meta', { updatedAt: Date.now() }),
      aiMemories: readJsonStorageSafe('kaoyan_ai_memories', {}),
      reciteLogs: readJsonStorageSafe('kaoyan_recite_logs', []),
      learningProfile: readJsonStorageSafe('kaoyan_learning_profile', null),
      aiClozeCache: readJsonStorageSafe('kaoyan_ai_cloze_cache_v1', {}),
      aiChatThreads: readJsonStorageSafe('kaoyan_ai_chat_threads_v1', {}),
      lastProgress: collectLastItemProgressMap(),
      settings: {
        theme: localStorage.getItem('kaoyan_theme') || state.theme,
        fontSize: localStorage.getItem('kaoyan_font_size') || String(state.fontSize || 17),
        speed: localStorage.getItem('kaoyan_speed') || String(state.speed || 1),
        playMode: localStorage.getItem('kaoyan_play_mode') || state.playMode,
        sentenceRepeatCount: localStorage.getItem('kaoyan_sent_repeat_count') || String(state.sentenceRepeatCount || 3),
        sectionRepeatCount: localStorage.getItem('kaoyan_sec_repeat_count') || String(state.sectionRepeatCount || 0),
        rangeRepeatCount: localStorage.getItem('kaoyan_range_repeat_count') || String(state.rangeRepeatCount || 0),
        loopGapMs: localStorage.getItem('kaoyan_loop_gap_ms') || String(state.loopGapMs || 500),
        polXtVoice: localStorage.getItem('kaoyan_pol_xt_voice') || state.polXtVoice
      }
    };
  }

  function exportStudyBackup() {
    try {
      const payload = buildStudyBackupPayload();
      const jsonStr = JSON.stringify(payload, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `kaoyan-study-backup-${getTodayDateStr()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('学习进度、AI 记忆与对话备份已导出', 2200);
    } catch (err) {
      console.error('Export backup failed:', err);
      showToast('导出备份失败，请重试', 2400);
    }
  }

  async function importStudyBackup(file) {
    if (!file) return;
    try {
      const rawText = await file.text();
      const parsed = JSON.parse(rawText);
      const hasValidMastery = parsed && parsed.masteryState && typeof parsed.masteryState === 'object' && !Array.isArray(parsed.masteryState);
      const hasValidLogs = parsed && parsed.studyLogs && typeof parsed.studyLogs === 'object' && !Array.isArray(parsed.studyLogs);
      if (!parsed || typeof parsed !== 'object' || (!hasValidMastery && !hasValidLogs)) {
        showToast('备份文件结构无效，未改动当前数据', 2600);
        return;
      }

      // 第一阶段：全部预校验与清洗，确认完整合法后再原子化提交写入
      let nextMastery = null;
      if (hasValidMastery) {
        nextMastery = {};
        Object.entries(parsed.masteryState).forEach(([k, v]) => {
          if (k && (v === 'unlearned' || v === 'familiar' || v === 'mastered')) {
            nextMastery[String(k)] = v;
          }
        });
      }

      let nextLogs = null;
      if (hasValidLogs) {
        const rawLogs = parsed.studyLogs;
        const cleanDates = Array.isArray(rawLogs.dates)
          ? Array.from(new Set(rawLogs.dates.filter(d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)))).sort()
          : [];
        const cleanCompleted = Array.isArray(rawLogs.completedIds)
          ? Array.from(new Set(rawLogs.completedIds.filter(id => typeof id === 'string')))
          : [];
        const cleanDaily = {};
        if (rawLogs.dailyListenSec && typeof rawLogs.dailyListenSec === 'object') {
          Object.entries(rawLogs.dailyListenSec).forEach(([d, sec]) => {
            const val = Number(sec);
            if (/^\d{4}-\d{2}-\d{2}$/.test(d) && val >= 0) cleanDaily[d] = val;
          });
        }
        nextLogs = {
          dates: cleanDates,
          completedIds: cleanCompleted,
          totalCardsCompleted: Math.max(0, Number(rawLogs.totalCardsCompleted) || cleanCompleted.length),
          dailyListenSec: cleanDaily,
          totalListenSec: Math.max(0, Number(rawLogs.totalListenSec) || 0),
          itemListenCounts: normalizeItemListenCounts(rawLogs.itemListenCounts),
          listenProgress: listenTracker.normalize(rawLogs.listenProgress),
          listenSchemaVersion: rawLogs.listenSchemaVersion
        };
        if (rawLogs.deviceBuckets && typeof rawLogs.deviceBuckets === 'object' && !Array.isArray(rawLogs.deviceBuckets)) {
          nextLogs.legacyListen = normalizeListenBucket(rawLogs.legacyListen || {});
          nextLogs.deviceBuckets = normalizeDeviceBuckets(rawLogs.deviceBuckets);
          recomputeListenAggregates(nextLogs);
        } else {
          ensureDeviceListenBuckets(nextLogs);
        }
      }

      // 第二阶段：校验通过后写入内存状态与 localStorage
      if (nextMastery !== null) {
        state.masteryState = nextMastery;
        state.masteryMap = state.masteryState;
        saveMasteryData();
      }
      if (nextLogs !== null) {
        state.studyLogs = nextLogs;
        saveStudyLogs();
      }

      if (parsed.settings && typeof parsed.settings === 'object') {
        const s = parsed.settings;
        if (s.theme === 'dark' || s.theme === 'parchment') {
          applyThemeState(s.theme);
        }
        if (s.fontSize !== undefined) {
          applyFontSizeState(s.fontSize);
        }
        const importedSentReps = parseInt(s.sentenceRepeatCount, 10);
        if (REPEAT_COUNT_OPTIONS.includes(importedSentReps)) {
          state.sentenceRepeatCount = importedSentReps;
          localStorage.setItem('kaoyan_sent_repeat_count', String(importedSentReps));
        }
        const importedSecReps = parseInt(s.sectionRepeatCount, 10);
        if (importedSecReps === 0 || REPEAT_COUNT_OPTIONS.includes(importedSecReps)) {
          state.sectionRepeatCount = importedSecReps;
          localStorage.setItem('kaoyan_sec_repeat_count', String(importedSecReps));
        }
        const importedRangeReps = parseInt(s.rangeRepeatCount, 10);
        if (importedRangeReps === 0 || REPEAT_COUNT_OPTIONS.includes(importedRangeReps)) {
          state.rangeRepeatCount = importedRangeReps;
          localStorage.setItem('kaoyan_range_repeat_count', String(importedRangeReps));
        }
        const importedGapMs = parseInt(s.loopGapMs, 10);
        if (LOOP_GAP_OPTIONS.some(o => o.ms === importedGapMs)) {
          state.loopGapMs = importedGapMs;
          localStorage.setItem('kaoyan_loop_gap_ms', String(importedGapMs));
        }
        if (s.playMode && PLAY_MODES.some(m => m.id === s.playMode)) {
          setPlayMode(s.playMode, false);
        } else {
          updatePlayModeUI(false);
        }
        const importedSpeed = parseFloat(s.speed);
        if (!isNaN(importedSpeed) && SPEED_OPTIONS.includes(importedSpeed)) {
          state.speed = importedSpeed;
          localStorage.setItem('kaoyan_speed', String(state.speed));
          audio.playbackRate = state.speed;
          if (el.speedBtn && el.speedBtn.querySelector('span')) {
            el.speedBtn.querySelector('span').textContent = `${state.speed.toFixed(1)}x`;
          }
        }
        if (s.polXtVoice === 'anlang' || s.polXtVoice === 'voice') {
          state.polXtVoice = s.polXtVoice;
          localStorage.setItem('kaoyan_pol_xt_voice', s.polXtVoice);
          syncVoiceBadges();
        }
      }

      if (parsed.masteryUpdatedAt && typeof parsed.masteryUpdatedAt === 'object' && !Array.isArray(parsed.masteryUpdatedAt)) {
        localStorage.setItem('kaoyan_mastery_meta', JSON.stringify(parsed.masteryUpdatedAt));
      }
      if (parsed.studyLogsMeta && typeof parsed.studyLogsMeta === 'object' && !Array.isArray(parsed.studyLogsMeta)) {
        localStorage.setItem('kaoyan_study_logs_meta', JSON.stringify(parsed.studyLogsMeta));
      }
      if (parsed.aiMemories && typeof parsed.aiMemories === 'object' && !Array.isArray(parsed.aiMemories)) {
        localStorage.setItem('kaoyan_ai_memories', JSON.stringify(parsed.aiMemories));
      }
      if (Array.isArray(parsed.reciteLogs)) {
        localStorage.setItem('kaoyan_recite_logs', JSON.stringify(parsed.reciteLogs.slice(0, 500)));
      }
      if (parsed.learningProfile && typeof parsed.learningProfile === 'object' && !Array.isArray(parsed.learningProfile)) {
        localStorage.setItem('kaoyan_learning_profile', JSON.stringify(parsed.learningProfile));
      }
      if (parsed.aiClozeCache && typeof parsed.aiClozeCache === 'object' && !Array.isArray(parsed.aiClozeCache)) {
        localStorage.setItem('kaoyan_ai_cloze_cache_v1', JSON.stringify(parsed.aiClozeCache));
      }
      if (parsed.aiChatThreads && typeof parsed.aiChatThreads === 'object' && !Array.isArray(parsed.aiChatThreads)) {
        localStorage.setItem('kaoyan_ai_chat_threads_v1', JSON.stringify(parsed.aiChatThreads));
      }
      if (parsed.lastProgress && typeof parsed.lastProgress === 'object' && !Array.isArray(parsed.lastProgress)) {
        const ALLOWED_PROG_KEYS = new Set(['kaoyan_last_subject', 'kaoyan_pol_submode', 'kaoyan_pol_cat', 'kaoyan_last_track', 'kaoyan_pol_subcard_id', 'kaoyan_last_time_key', 'kaoyan_last_time']);
        Object.entries(parsed.lastProgress).forEach(([k, v]) => {
          if (typeof v === 'string' && (ALLOWED_PROG_KEYS.has(k) || k.startsWith('kaoyan_last_item_'))) {
            localStorage.setItem(k, v);
          }
        });
      }
      if (window.__kaoyanAiHooks && typeof window.__kaoyanAiHooks.onBackupImported === 'function') {
        window.__kaoyanAiHooks.onBackupImported();
      }

      updateHeaderMasteryUI();
      renderSidebarList();
      updateBadgeCounts();
      updateStudyDashboardUI();
      showToast('已成功恢复背诵进度与打卡记录！', 2500);
    } catch (err) {
      console.error('Import backup failed:', err);
      showToast('解析备份文件失败，请检查是否为有效 JSON 备份', 2600);
    }
  }

  function calcContinuousStreak() {
    const dates = state.studyLogs.dates || [];
    if (dates.length === 0) return 0;

    const todayStr = getTodayDateStr();
    const dateSet = new Set(dates);

    let checkDate = new Date();
    let curStr = getTodayDateStr();
    if (!dateSet.has(curStr)) {
      checkDate.setDate(checkDate.getDate() - 1);
      const y = checkDate.getFullYear();
      const m = String(checkDate.getMonth() + 1).padStart(2, '0');
      const d = String(checkDate.getDate()).padStart(2, '0');
      curStr = `${y}-${m}-${d}`;
      if (!dateSet.has(curStr)) {
        return 0;
      }
    }

    let streak = 0;
    while (true) {
      const y = checkDate.getFullYear();
      const m = String(checkDate.getMonth() + 1).padStart(2, '0');
      const d = String(checkDate.getDate()).padStart(2, '0');
      const ds = `${y}-${m}-${d}`;
      if (dateSet.has(ds)) {
        streak++;
        checkDate.setDate(checkDate.getDate() - 1);
      } else {
        break;
      }
    }
    return Math.max(1, streak);
  }

  function getMasteryStatus(itemId) {
    if (!itemId) return 'unlearned';
    return state.masteryState[itemId] || 'unlearned';
  }

  function setMasteryStatus(itemId, newStatus) {
    if (!itemId) return;
    state.masteryState[itemId] = newStatus;
    saveMasteryData();
    if (!suppressSyncHook && window.__kaoyanAiHooks && typeof window.__kaoyanAiHooks.onMasteryMutation === 'function') {
      window.__kaoyanAiHooks.onMasteryMutation(itemId, newStatus);
    }

    if (newStatus === 'mastered') {
      recordStudyPunch(itemId);
      showToast('恭贺功不唐捐！已盖印【已背熟掌握】朱砂印章，今日研学打卡成功！', 2500);
    } else if (newStatus === 'familiar') {
      showToast('已标记为【磨耳熟悉中】· 坚持晨昏听读，必定水到渠成', 2000);
    } else {
      showToast('已重置为【未背诵·待攻克】', 1800);
    }

    updateHeaderMasteryUI();
    renderSidebarList();
    updateBadgeCounts();
    if (el.studyDashboardDrawer && el.studyDashboardDrawer.classList.contains('open')) {
      updateStudyDashboardUI();
    }
  }

  function cycleCurrentItemMastery() {
    if (!state.activeItemId) return;
    const cur = getMasteryStatus(state.activeItemId);
    const next = cur === 'unlearned' ? 'familiar' : (cur === 'familiar' ? 'mastered' : 'unlearned');
    setMasteryStatus(state.activeItemId, next);
  }

  function updateHeaderListenBadgeUI() {
    if (!el.btnListenCountAdd) return;
    const bd = getItemListenBreakdown(state.activeItemId);
    const count = bd.total;
    const info = getListenTierInfo(count);
    el.btnListenCountAdd.className = `paper-listen-badge tier-${info.tier}`;
    const splitText = formatTrackSplitText(bd);
    if (el.paperListenText) {
      if (count <= 0) {
        el.paperListenText.textContent = '补记 +1';
      } else if (splitText) {
        el.paperListenText.textContent = `总 ${count} 遍 · ${splitText} · +1`;
      } else {
        el.paperListenText.textContent = `听读 ${count} 遍 · +1`;
      }
    }
    el.btnListenCountAdd.title = count > 0
      ? `总听读 ${count} 遍（轨一×${bd.t1} · 轨二×${bd.t2}${bd.extra > 0 ? ` · 手动/历史×${bd.extra}` : ''}）；按单轨正文覆盖 ≥90% 自动 +1，点击补记 +1`
      : '按单轨正文去重覆盖 ≥90% 自动 +1；单段练习另行记录，点击可手动补记 +1';
    updateListenProgressUI();
  }

  function updateHeaderMasteryUI() {
    if (!el.btnMasteryToggle || !state.activeItemId) return;
    const status = getMasteryStatus(state.activeItemId);

    el.btnMasteryToggle.className = `mastery-toggle-btn status-${status}`;
    if (status === 'mastered') {
      if (el.masteryBtnIcon) {
        el.masteryBtnIcon.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
      }
      if (el.masteryBtnText) el.masteryBtnText.textContent = '已背熟掌握';
      el.btnMasteryToggle.title = '当前考题：已背熟掌握（朱砂印章）· 点击可切换状态';
    } else if (status === 'familiar') {
      if (el.masteryBtnIcon) {
        el.masteryBtnIcon.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>`;
      }
      if (el.masteryBtnText) el.masteryBtnText.textContent = '磨耳熟悉中';
      el.btnMasteryToggle.title = '当前考题：磨耳熟悉中 · 点击切换为已背熟掌握';
    } else {
      if (el.masteryBtnIcon) {
        el.masteryBtnIcon.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"></circle></svg>`;
      }
      if (el.masteryBtnText) el.masteryBtnText.textContent = '未背诵';
      el.btnMasteryToggle.title = '当前考题：未背诵 · 点击切换为磨耳熟悉中';
    }

    // 实时联动同步页面上所有 .seal-btn 研毕印章按钮状态
    if (el.paperContent) {
      const sealBtns = el.paperContent.querySelectorAll('.seal-btn, [id^="sealBtn_"]');
      sealBtns.forEach(b => {
        const isMastered = (status === 'mastered');
        b.classList.toggle('sealed', isMastered);
        const spans = b.querySelectorAll('span');
        if (spans.length >= 2) {
          spans[1].textContent = isMastered ? '已落印研毕' : '落印研毕';
        }
      });
    }
    updateHeaderListenBadgeUI();
  }

  let lastDashboardTrigger = null;
  function openStudyDashboard() {
    if (!el.studyDashboardDrawer) return;
    lastDashboardTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    accumulateListeningTime(true);
    updateStudyDashboardUI();
    el.studyDashboardDrawer.classList.add('open');
    el.studyDashboardDrawer.setAttribute('aria-hidden', 'false');
    setPlayerDockReceded(true);
    if (el.studyDashboardBackdrop) el.studyDashboardBackdrop.style.display = 'block';
    lockBodyScroll('studyDashboardDrawer');
    setBottomNavActiveTab('dashboard');
    if (!window.KAOYAN_POL_DATA) {
      ensurePolDataLoaded({ silent: true }).then(() => {
        if (el.studyDashboardDrawer && el.studyDashboardDrawer.classList.contains('open')) {
          updateStudyDashboardUI();
        }
      }).catch(() => {});
    }
  }

  function closeStudyDashboard() {
    if (!el.studyDashboardDrawer) return;
    el.studyDashboardDrawer.classList.remove('open');
    el.studyDashboardDrawer.setAttribute('aria-hidden', 'true');
    if (el.studyDashboardBackdrop) el.studyDashboardBackdrop.style.display = 'none';
    unlockBodyScroll('studyDashboardDrawer');
    setPlayerDockReceded(false);
    const navDash = document.getElementById('nav-tab-dashboard');
    if (navDash && navDash.classList.contains('active')) {
      setBottomNavActiveTab('');
    }
    if (lastDashboardTrigger && typeof lastDashboardTrigger.focus === 'function' && document.body.contains(lastDashboardTrigger)) {
      try { lastDashboardTrigger.focus({ preventScroll: true }); } catch (e) {}
    }
    lastDashboardTrigger = null;
  }

  function updateStudyDashboardUI() {
    // 1. 连续打卡、今日打卡状态与真实听读时长（不依赖题库清单加载）
    const streak = calcContinuousStreak();
    if (el.dashStreakCount) el.dashStreakCount.textContent = streak;

    const todayStr = getTodayDateStr();
    const hasPunchedToday = (state.studyLogs.dates || []).includes(todayStr);
    if (el.btnDashPunchToday) {
      el.btnDashPunchToday.classList.toggle('punched', hasPunchedToday);
      if (el.dashPunchBtnText) {
        el.dashPunchBtnText.textContent = hasPunchedToday ? '今日已打卡' : '完成今日打卡';
      }
    }
    updateStudyDashboardListenUI();

    if (!state.allData) return;

    // 2. 统计各科目与全科题数
    const items807 = state.allData.items_807 || [];
    const items706 = state.allData.items_706 || [];
    const itemsEn = state.allData.items_en || [];
    let polItems = [];
    if (window.KAOYAN_POL_DATA) {
      polItems = [
        ...(window.KAOYAN_POL_DATA.chapters47 || []),
        ...(window.KAOYAN_POL_DATA.xutao16 || []),
        ...(window.KAOYAN_POL_DATA.tuijie11 || []),
        ...(window.KAOYAN_POL_DATA.sprint5pages || [])
      ];
    }
    const allItems = [...items807, ...items706, ...itemsEn, ...polItems];

    function calcStats(list) {
      let m = 0, f = 0, u = 0;
      list.forEach(item => {
        const s = getMasteryStatus(item.id);
        if (s === 'mastered') m++;
        else if (s === 'familiar') f++;
        else u++;
      });
      return { total: list.length, m, f, u, percent: list.length ? Math.round((m / list.length) * 100) : 0 };
    }

    const totalStats = calcStats(allItems);
    const s807 = calcStats(items807);
    const s706 = calcStats(items706);
    const sEn = calcStats(itemsEn);

    // 全科总攻克进度
    if (el.dashTotalScoreText) {
      el.dashTotalScoreText.textContent = `已攻克 ${totalStats.m} / ${totalStats.total} 题 (${totalStats.percent}%)`;
    }
    if (el.dashTotalBarMastered) {
      el.dashTotalBarMastered.style.width = `${totalStats.percent}%`;
    }
    if (el.dashTotalBarFamiliar) {
      const famPercent = totalStats.total ? (totalStats.f / totalStats.total) * 100 : 0;
      el.dashTotalBarFamiliar.style.width = `${famPercent}%`;
    }
    if (el.dashTotalMasteredNum) el.dashTotalMasteredNum.textContent = totalStats.m;
    if (el.dashTotalFamiliarNum) el.dashTotalFamiliarNum.textContent = totalStats.f;
    if (el.dashTotalUnlearnedNum) el.dashTotalUnlearnedNum.textContent = totalStats.u;

    // 807
    if (el.dashRatio807) el.dashRatio807.textContent = `${s807.m} / ${s807.total} 题 · ${s807.percent}%`;
    if (el.dashBar807Mastered) el.dashBar807Mastered.style.width = `${s807.percent}%`;
    if (el.dashBar807Familiar) el.dashBar807Familiar.style.width = `${s807.total ? (s807.f / s807.total) * 100 : 0}%`;
    if (el.dashDetail807) el.dashDetail807.textContent = `已掌握 ${s807.m} · 磨耳 ${s807.f} · 待背 ${s807.u}`;

    // 706
    if (el.dashRatio706) el.dashRatio706.textContent = `${s706.m} / ${s706.total} 题 · ${s706.percent}%`;
    if (el.dashBar706Mastered) el.dashBar706Mastered.style.width = `${s706.percent}%`;
    if (el.dashBar706Familiar) el.dashBar706Familiar.style.width = `${s706.total ? (s706.f / s706.total) * 100 : 0}%`;
    if (el.dashDetail706) el.dashDetail706.textContent = `已掌握 ${s706.m} · 磨耳 ${s706.f} · 待背 ${s706.u}`;

    // 政治
    const sPol = calcStats(polItems);
    if (el.dashRatioPol) el.dashRatioPol.textContent = `${sPol.m} / ${sPol.total} 节 · ${sPol.percent}%`;
    if (el.dashBarPolMastered) el.dashBarPolMastered.style.width = `${sPol.percent}%`;
    if (el.dashBarPolFamiliar) el.dashBarPolFamiliar.style.width = `${sPol.total ? (sPol.f / sPol.total) * 100 : 0}%`;
    if (el.dashDetailPol) el.dashDetailPol.textContent = `已掌握 ${sPol.m} · 磨耳 ${sPol.f} · 待背 ${sPol.u}`;

    // 英语
    if (el.dashRatioEn) el.dashRatioEn.textContent = `${sEn.m} / ${sEn.total} 篇 · ${sEn.percent}%`;
    if (el.dashBarEnMastered) el.dashBarEnMastered.style.width = `${sEn.percent}%`;
    if (el.dashBarEnFamiliar) el.dashBarEnFamiliar.style.width = `${sEn.total ? (sEn.f / sEn.total) * 100 : 0}%`;
    if (el.dashDetailEn) el.dashDetailEn.textContent = `已掌握 ${sEn.m} · 磨耳 ${sEn.f} · 待背 ${sEn.u}`;

    // 3. T0 & T1 核心攻克率（覆盖 807 / 706 / 英语写作 / 考研政治全科）
    const t0Items = [];
    const t1Items = [];
    items807.concat(items706).forEach(x => {
      if (x.level === 'T0') t0Items.push(x);
      else if (x.level === 'T1') t1Items.push(x);
    });
    itemsEn.forEach(x => {
      if (x.category_id === 'essay_pocket' || x.category_id === 'essay_letter' || x.category_id === 'essay_picture') t0Items.push(x);
      else t1Items.push(x);
    });
    if (window.KAOYAN_POL_DATA) {
      (window.KAOYAN_POL_DATA.chapters47 || []).forEach(x => {
        if (x.category === 'my' || x.category === 'xsx') t0Items.push(x);
        else t1Items.push(x);
      });
      (window.KAOYAN_POL_DATA.xutao16 || []).forEach(x => t0Items.push(x));
      (window.KAOYAN_POL_DATA.tuijie11 || []).forEach(x => t0Items.push(x));
      (window.KAOYAN_POL_DATA.sprint5pages || []).forEach(x => t0Items.push(x));
    }

    const t0Mastered = t0Items.filter(x => getMasteryStatus(x.id) === 'mastered').length;
    const t0Pct = t0Items.length ? Math.round((t0Mastered / t0Items.length) * 100) : 0;
    if (el.dashT0Percent) el.dashT0Percent.textContent = `${t0Pct}%`;
    if (el.dashBarT0Mastered) el.dashBarT0Mastered.style.width = `${t0Pct}%`;
    if (el.dashT0Ratio) el.dashT0Ratio.textContent = `已背熟 ${t0Mastered} / ${t0Items.length} 题`;

    const t1Mastered = t1Items.filter(x => getMasteryStatus(x.id) === 'mastered').length;
    const t1Pct = t1Items.length ? Math.round((t1Mastered / t1Items.length) * 100) : 0;
    if (el.dashT1Percent) el.dashT1Percent.textContent = `${t1Pct}%`;
    if (el.dashBarT1Mastered) el.dashBarT1Mastered.style.width = `${t1Pct}%`;
    if (el.dashT1Ratio) el.dashT1Ratio.textContent = `已背熟 ${t1Mastered} / ${t1Items.length} 题`;

    // 4. 精听遍数与火候成就统计
    const taggedAllItems = [
      ...items807.map(it => ({ ...it, subj: '807', subjLabel: '807' })),
      ...items706.map(it => ({ ...it, subj: '706', subjLabel: '706' })),
      ...itemsEn.map(it => ({ ...it, subj: 'en', subjLabel: '英语' })),
      ...(window.KAOYAN_POL_DATA ? [
        ...(window.KAOYAN_POL_DATA.chapters47 || []).map(it => ({ ...it, subj: 'pol', polMode: 'recite47', subjLabel: '政治' })),
        ...(window.KAOYAN_POL_DATA.xutao16 || []).map(it => ({ ...it, subj: 'pol', polMode: 'xutao16', subjLabel: '政治' })),
        ...(window.KAOYAN_POL_DATA.tuijie11 || []).map(it => ({ ...it, subj: 'pol', polMode: 'tuijie11', subjLabel: '政治' })),
        ...(window.KAOYAN_POL_DATA.sprint5pages || []).map(it => ({ ...it, subj: 'pol', polMode: 'sprint5', subjLabel: '政治' }))
      ] : [])
    ];
    let totalListenPasses = 0;
    let totalT1Passes = 0;
    let totalT2Passes = 0;
    let totalExtraPasses = 0;
    let itemsWithT1 = 0;
    let itemsWithT2 = 0;
    let sealPassCount = 0;
    let zeroPassCount = 0;
    const listenedItems = [];
    const trackBreakdownMap = getTrackListenBreakdownMap(state.studyLogs);
    taggedAllItems.forEach((it) => {
      const bd = getItemListenBreakdown(it.id, trackBreakdownMap);
      const c = bd.total;
      totalListenPasses += c;
      totalT1Passes += bd.t1;
      totalT2Passes += bd.t2;
      totalExtraPasses += bd.extra;
      if (bd.t1 > 0) itemsWithT1++;
      if (bd.t2 > 0) itemsWithT2++;
      if (c >= 10) sealPassCount++;
      if (c === 0) zeroPassCount++;
      if (c > 0) listenedItems.push({ item: it, count: c, breakdown: bd });
    });
    if (el.dashTotalListenPasses) el.dashTotalListenPasses.textContent = String(totalListenPasses);
    if (el.dashSealPassCount) el.dashSealPassCount.textContent = String(sealPassCount);
    if (el.dashZeroPassCount) el.dashZeroPassCount.textContent = String(zeroPassCount);
    const totalAllItemsCount = Math.max(1, taggedAllItems.length);
    if (el.dashT1Passes) el.dashT1Passes.textContent = String(totalT1Passes);
    if (el.dashT1CoveredText) el.dashT1CoveredText.textContent = `已达标 ${itemsWithT1} / ${taggedAllItems.length} 篇`;
    if (el.dashT1SplitBar) el.dashT1SplitBar.style.width = `${Math.round((itemsWithT1 / totalAllItemsCount) * 100)}%`;
    if (el.dashT2Passes) el.dashT2Passes.textContent = String(totalT2Passes);
    if (el.dashT2CoveredText) el.dashT2CoveredText.textContent = `已达标 ${itemsWithT2} / ${taggedAllItems.length} 篇`;
    if (el.dashT2SplitBar) el.dashT2SplitBar.style.width = `${Math.round((itemsWithT2 / totalAllItemsCount) * 100)}%`;
    if (el.dashExtraPassesNote) {
      if (totalExtraPasses > 0) {
        el.dashExtraPassesNote.textContent = `含历史基线与手动补记 ${totalExtraPasses} 遍`;
        el.dashExtraPassesNote.style.display = 'block';
      } else {
        el.dashExtraPassesNote.style.display = 'none';
      }
    }
    if (el.dashTopListenedList) {
      listenedItems.sort((a, b) => b.count - a.count);
      const top5 = listenedItems.slice(0, 5);
      if (top5.length === 0) {
        el.dashTopListenedList.innerHTML = '<div class="dash-top-empty">暂无精听遍数记录 · 完整听读 ≥90% 或点击题头「补记 +1」即可点亮金石印记</div>';
      } else {
        el.dashTopListenedList.innerHTML = `<div class="dash-top-subhead">精听熟读 Top ${top5.length}</div>` + top5.map((entry, i) => {
          return `
            <button type="button" class="dash-top-item-btn" data-jump-id="${escapeHtml(entry.item.id)}" data-jump-subj="${escapeHtml(entry.item.subj)}" data-jump-polmode="${escapeHtml(entry.item.polMode || '')}">
              <span class="dash-top-rank">${i + 1}</span>
              <span class="dash-top-subj sub-${escapeHtml(entry.item.subj)}">${escapeHtml(entry.item.subjLabel)}</span>
              <span class="dash-top-title">${escapeHtml(entry.item.title || '')}</span>
              ${renderListenCountBadgeHtml(entry.breakdown)}
            </button>`;
        }).join('');
        el.dashTopListenedList.querySelectorAll('.dash-top-item-btn').forEach(btn => {
          btn.addEventListener('click', async () => {
            const targetId = btn.dataset.jumpId;
            const targetSubj = btn.dataset.jumpSubj;
            const targetPolMode = btn.dataset.jumpPolmode;
            closeStudyDashboard();
            if (targetSubj === 'pol') {
              state.polCategory = 'all';
              localStorage.setItem('kaoyan_pol_cat', 'all');
              if (targetPolMode) {
                state.polSubMode = targetPolMode;
                localStorage.setItem('kaoyan_pol_submode', targetPolMode);
              }
              if (state.currentSubject !== 'pol') await switchSubject('pol');
              document.querySelectorAll('.pol-submode-btn').forEach(b => b.classList.toggle('active', b.dataset.polSubmode === state.polSubMode));
              document.querySelectorAll('[data-pol-cat]').forEach(b => b.classList.toggle('active', b.dataset.polCat === 'all'));
              const showCats = state.polSubMode === 'recite47' ? 'flex' : 'none';
              if (el.polCategoryPills) el.polCategoryPills.style.display = showCats;
              if (el.stagePolCategoryPills) el.stagePolCategoryPills.style.display = showCats;
              renderSidebarList();
            } else if (targetSubj && state.currentSubject !== targetSubj) {
              await switchSubject(targetSubj);
            }
            if (targetId) selectItem(targetId, false);
          });
        });
      }
    }
  }

  async function randomPickUnmasteredT0T1() {
    if (!state.allData) return;
    if (!window.KAOYAN_POL_DATA) {
      try {
        await ensurePolDataLoaded({ silent: true });
      } catch (e) {}
    }
    const items807 = state.allData.items_807 || [];
    const items706 = state.allData.items_706 || [];
    const itemsEn = state.allData.items_en || [];
    let polItems = [];
    if (window.KAOYAN_POL_DATA) {
      polItems = [
        ...(window.KAOYAN_POL_DATA.chapters47 || []).map(it => ({ ...it, subj: 'pol', polMode: 'recite47' })),
        ...(window.KAOYAN_POL_DATA.xutao16 || []).map(it => ({ ...it, subj: 'pol', polMode: 'xutao16' })),
        ...(window.KAOYAN_POL_DATA.tuijie11 || []).map(it => ({ ...it, subj: 'pol', polMode: 'tuijie11' })),
        ...(window.KAOYAN_POL_DATA.sprint5pages || []).map(it => ({ ...it, subj: 'pol', polMode: 'sprint5' }))
      ];
    }
    const allItems = [
      ...items807.map(it => ({ ...it, subj: '807' })),
      ...items706.map(it => ({ ...it, subj: '706' })),
      ...itemsEn.map(it => ({ ...it, subj: 'en' })),
      ...polItems
    ];
    if (allItems.length === 0) return;

    let candidates = allItems.filter(x => {
      const isHighPriority = x.level === 'T0' || x.level === 'T1' || !!x.category_id || x.subj === 'pol';
      const isNotMastered = getMasteryStatus(x.id) !== 'mastered';
      return isHighPriority && isNotMastered;
    });

    if (candidates.length === 0) {
      candidates = allItems.filter(x => getMasteryStatus(x.id) !== 'mastered');
    }

    if (candidates.length === 0) {
      showToast(`大圆满！全科 ${allItems.length} 节考点已全部背熟掌握！正在随机抽查一节进行复习...`, 2500);
      candidates = allItems;
    }

    const picked = candidates[Math.floor(Math.random() * candidates.length)];
    if (!picked) return;
    closeStudyDashboard();

    if (picked.subj === 'pol') {
      state.polCategory = 'all';
      localStorage.setItem('kaoyan_pol_cat', 'all');
      if (picked.polMode) {
        state.polSubMode = picked.polMode;
        localStorage.setItem('kaoyan_pol_submode', picked.polMode);
      }
      if (state.currentSubject !== 'pol') {
        await switchSubject('pol');
      }
      document.querySelectorAll('.pol-submode-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.polSubmode === state.polSubMode);
      });
      document.querySelectorAll('[data-pol-cat]').forEach(b => {
        b.classList.toggle('active', b.dataset.polCat === 'all');
      });
      const showCats = state.polSubMode === 'recite47' ? 'flex' : 'none';
      if (el.polCategoryPills) el.polCategoryPills.style.display = showCats;
      if (el.stagePolCategoryPills) el.stagePolCategoryPills.style.display = showCats;
      renderSidebarList();
      selectItem(picked.id, true);
    } else {
      if (state.currentSubject !== picked.subj) {
        await switchSubject(picked.subj);
      }
      selectItem(picked.id, true);
    }
    showToast(`已为你抽查【${picked.level || picked.importance || (picked.polMode === 'xutao16' ? '徐涛26天' : (picked.polMode === 'sprint5' ? '肖四速背' : '腿姐11天')) || '必背'}】${picked.title}，立即开始磨耳背诵！`, 3000);
  }

  // 权威时间戳净化引擎：严格确保递增、数值合法、0-based连续idx，且每句 end 决不越过下句 start
  function sanitizeSentences(sentences) {
    if (!sentences || !Array.isArray(sentences) || sentences.length === 0) return [];
    const list = sentences.map((s, idx) => {
      const rawStart = typeof s.start === 'number' ? s.start : parseFloat(s.start || 0);
      const safeStart = isNaN(rawStart) ? 0 : rawStart;
      const rawEnd = typeof s.end === 'number' ? s.end : parseFloat(s.end || 0);
      return {
        ...s,
        id: (s.id !== undefined && s.id !== null) ? s.id : (s.idx !== undefined ? s.idx : idx),
        start: safeStart,
        end: isNaN(rawEnd) ? (safeStart + 1.0) : Math.max(safeStart + 0.05, rawEnd),
        text: s.text || '',
        domId: s.domId || (s.id !== undefined ? String(s.id) : undefined)
      };
    });
    list.sort((a, b) => a.start - b.start);
    for (let i = 0; i < list.length - 1; i++) {
      if (list[i].end > list[i + 1].start) {
        list[i].end = list[i + 1].start;
      }
    }
    // 标准化严格 0-based 连续整数索引 0, 1, ..., len - 1，彻底消解 1-based 与 0-based 错位
    list.forEach((item, index) => {
      item.idx = index;
    });
    return list;
  }

  // DOM 兜底解析机制：离线或 file:/// 协议无 JSON 缓存时，从当前 DOM 提取
  function extractSentencesFromDOM() {
    if (!el.paperContent) return [];
    const nodes = el.paperContent.querySelectorAll('.recite-sent:not(.t1-linked-sent):not([data-linked-sent-idx]), .recite-sent-item, .recite-sentence, .tj-sent-span, [data-sent-id]:not(.t1-linked-sent):not([data-linked-sent-idx]), [data-sent-idx]');
    const list = [];
    nodes.forEach((node, idx) => {
      if (node.classList.contains('t1-linked-sent') || node.dataset.linkedSentIdx !== undefined) return;
      const start = parseFloat(node.dataset.start);
      const end = parseFloat(node.dataset.end);
      if (!isNaN(start)) {
        const id = node.dataset.sentId || node.dataset.sentIdx || node.dataset.id || node.id || `sent_${idx}`;
        const text = (node.innerText || node.textContent || '').trim();
        list.push({
          id,
          start,
          end: (!isNaN(end) && end > start) ? end : (start + 1.5),
          text,
          domId: node.id
        });
      }
    });
    const sanitized = sanitizeSentences(list);
    return sanitized;
  }

  // 政治 47 章 DOM-文本顺序对齐净化器：剥离源 HTML 嵌套/错配句标，按真实阅读顺序逐句一对一贴标并无损拆分同段多句
  function normalizePoliticsSentenceDom() {
    if (!el.paperContent || !el.paperContent.classList.contains('pol-scope') || !state.activeSentences || state.activeSentences.length === 0) return;
    const root = el.paperContent;
    const sents = state.activeSentences;
    const cleanCharRe = /[^\s\u3000，。；：、！？“”‘’（）()《》【】\[\]—…·.,!?;:'"\-]/;
    const cleanStr = (str) => (str || '').replace(/[\s\u3000，。；：、！？“”‘’（）()《》【】\[\]—…·.,!?;:'"\-]+/g, '');

    // 1. 彻底清除源 HTML 中错位/嵌套的旧句标属性，避免内层或错号元素劫持点击
    root.querySelectorAll('.recite-sent-item, .recite-sent, .recite-sentence, [data-sent-idx], [id^="sent_"]').forEach(n => {
      n.classList.remove('recite-sent-item', 'recite-sent', 'recite-sentence', 'active-spotlight');
      delete n.dataset.sentIdx;
      delete n.dataset.sentId;
      delete n.dataset.start;
      delete n.dataset.end;
      if (n.id && /^sent_/.test(n.id)) n.removeAttribute('id');
      if (n.getAttribute('title') === '点击从该句播放') n.removeAttribute('title');
    });

    // 2. 收集正文区域按阅读顺序排列的字符流与归属原子块
    const skipSelector = '.paper-header, button, svg, .seal-btn, .xt-card-actions, .recite-bar-actions, .pol-sub-controls, script, style';
    const doc = root.ownerDocument;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_SKIP;
        if (node.parentElement && node.parentElement.closest(skipSelector)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    const entries = [];
    const cleanChars = [];
    const getBlock = (nodeEl) => {
      if (!nodeEl) return root;
      return nodeEl.closest('.xt-part-badge-row')
        || nodeEl.closest('.recite-bar-title')
        || nodeEl.closest('.recite-bar-badge')
        || nodeEl.closest('.xt-subline')
        || nodeEl.closest('.xt-item-content')
        || nodeEl.closest('td, th')
        || nodeEl.closest('p.xt-text-para, h4.xt-sec-title, h3, li')
        || nodeEl;
    };

    let tn;
    while ((tn = walker.nextNode())) {
      const val = tn.nodeValue;
      const block = getBlock(tn.parentElement);
      for (let i = 0; i < val.length; i++) {
        if (cleanCharRe.test(val[i])) {
          entries.push({ node: tn, rawOff: i, block });
          cleanChars.push(val[i]);
        }
      }
    }
    const stream = cleanChars.join('');
    if (!stream) return;

    const applySentAttrs = (target, sent, arrayIdx) => {
      target.classList.add('recite-sent-item');
      target.dataset.sentIdx = String(arrayIdx);
      target.dataset.sentId = String(sent.id !== undefined ? sent.id : '');
      target.dataset.start = String(sent.start);
      target.dataset.end = String(sent.end);
      if (sent.domId && !root.querySelector('#' + (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(sent.domId) : sent.domId))) {
        target.id = sent.domId;
      }
      target.title = '点击从该句播放';
    };

    // 3. 按时间轴顺序将每句话精准对齐到 DOM 文本偏移（支持多块跨节点联合高光，不再局限于单一 startBlock）
    let cursor = 0;
    const alignedSpans = [];

    for (let i = 0; i < sents.length; i++) {
      const sent = sents[i];
      const sc = cleanStr(sent.text);
      if (!sc) continue;

      const findAnchor = (minPos, maxPos) => {
        const slice = stream.slice(minPos, maxPos);
        if (sc.length <= 16) {
          const p = slice.indexOf(sc);
          if (p !== -1) return { pos: minPos + p, off: 0, len: sc.length };
        }
        // 外层按锚点长度降序尝试，防止短前缀抢跑命中下游无关片段
        for (const anchorLen of [16, 12, 9, 6, 4]) {
          if (anchorLen > sc.length && sc.length >= 4) continue;
          const effLen = Math.min(anchorLen, sc.length);
          const maxOff = anchorLen <= 5 ? Math.min(8, Math.max(0, sc.length - effLen)) : Math.min(20, Math.max(0, sc.length - effLen));
          for (let off = 0; off <= maxOff; off++) {
            const anchor = sc.slice(off, off + effLen);
            const p = slice.indexOf(anchor);
            if (p !== -1) return { pos: minPos + p, off, len: effLen };
          }
        }
        if (sc.length >= 8) {
          const tailLen = Math.min(10, sc.length);
          const tail = sc.slice(sc.length - tailLen);
          const p = slice.indexOf(tail);
          if (p !== -1) {
            return { pos: Math.max(minPos, minPos + p - (sc.length - tailLen)), off: 0, len: tailLen };
          }
        }
        return null;
      };

      let found = findAnchor(cursor, Math.min(stream.length, cursor + Math.max(300, sc.length * 4)));
      if (!found) found = findAnchor(cursor, stream.length);
      if (!found && cursor > 0) found = findAnchor(Math.max(0, cursor - 250), stream.length);

      if (!found) {
        const stampHeaderFallback = (sel) => {
          const hdr = root.querySelector(sel);
          if (!hdr || hdr.dataset.sentIdx !== undefined || hdr.querySelector('[data-sent-idx]')) return false;
          applySentAttrs(hdr, sent, i);
          return true;
        };
        if (i <= 3 && /原书/.test(sc) && stampHeaderFallback('.recite-bar-badge')) continue;
        if (i <= 3 && /背诵(部分|内容)/.test(sc) && stampHeaderFallback('.xt-part-badge-row')) continue;
        continue;
      }

      let startIdx = found.pos;
      if (found.off > 0) {
        const anchorBlock = entries[found.pos].block;
        let back = 0;
        while (back < found.off && startIdx - 1 >= cursor && entries[startIdx - 1].block === anchorBlock) {
          startIdx--;
          back++;
        }
      }

      // 若仅蹭到上一段纯尾注尾巴（如“其他内容见附录2)”且非当前标题/题号），顺延至正文主体起点
      let startBlock = entries[startIdx].block;
      let remainInBlock = 1;
      while (startIdx + remainInBlock < entries.length && entries[startIdx + remainInBlock].block === startBlock && remainInBlock <= 14) {
        remainInBlock++;
      }
      const isOwnHeadingOrNum = Boolean(startBlock.classList && (startBlock.classList.contains('xt-num-badge') || startBlock.classList.contains('xt-sec-title')));
      if (!isOwnHeadingOrNum && remainInBlock < 12 && sc.length - found.off >= 12) {
        const nextIdx = startIdx + remainInBlock;
        if (nextIdx < entries.length && entries[nextIdx].block !== startBlock) {
          const probeSlice = stream.slice(nextIdx, nextIdx + 16);
          if (probeSlice.length >= 4 && sc.includes(probeSlice.slice(0, Math.min(7, probeSlice.length)))) {
            startIdx = nextIdx;
          }
        }
      }

      let endIdx = Math.min(entries.length - 1, startIdx + Math.max(1, sc.length - found.off) - 1);
      if (sc.length >= 8) {
        const tailLen = Math.min(8, sc.length);
        const tail = sc.slice(sc.length - tailLen);
        const searchFrom = Math.max(startIdx, endIdx - 28);
        const searchTo = Math.min(stream.length, endIdx + 36);
        const tailPos = stream.slice(searchFrom, searchTo).indexOf(tail);
        if (tailPos !== -1) {
          endIdx = Math.min(entries.length - 1, searchFrom + tailPos + tailLen - 1);
        }
      }
      if (endIdx < startIdx) endIdx = startIdx;

      alignedSpans.push({ sent, arrayIdx: i, startIdx, endIdx });
      cursor = Math.max(cursor, startIdx + Math.min(found.len, 6));
    }

    // 截断前后句尾部边界重叠，并将每句跨越的所有有效块登记入 spansByBlock
    const spansByBlock = new Map();
    const blockLengths = new Map();
    for (let k = 0; k < entries.length; k++) {
      const b = entries[k].block;
      blockLengths.set(b, (blockLengths.get(b) || 0) + 1);
    }

    for (let a = 0; a < alignedSpans.length; a++) {
      const sp = alignedSpans[a];
      if (a + 1 < alignedSpans.length && sp.endIdx >= alignedSpans[a + 1].startIdx) {
        sp.endIdx = Math.max(sp.startIdx, alignedSpans[a + 1].startIdx - 1);
      }

      let p = sp.startIdx;
      while (p <= sp.endIdx) {
        const b = entries[p].block;
        const segStart = p;
        while (p + 1 <= sp.endIdx && entries[p + 1].block === b) {
          p++;
        }
        const segEnd = p;
        const segLen = segEnd - segStart + 1;
        const totalBlockLen = blockLengths.get(b) || segLen;
        const isNumBadge = Boolean(b.classList && b.classList.contains('xt-num-badge'));
        const isValidCoverage = isNumBadge || totalBlockLen <= 2 || segLen >= 2;
        const isTinyStrayTail = !isNumBadge && segLen === 1 && totalBlockLen >= 5;
        if (isValidCoverage && !isTinyStrayTail) {
          if (!spansByBlock.has(b)) spansByBlock.set(b, []);
          spansByBlock.get(b).push({ sent: sp.sent, arrayIdx: sp.arrayIdx, startIdx: segStart, endIdx: segEnd });
        }
        p++;
      }
    }

    // 4. 按块落实唯一 DOM 句标或 DOM Range 无损拆分子句
    for (const [block, list] of spansByBlock.entries()) {
      list.sort((a, b) => a.startIdx - b.startIdx);
      let blockEnd = list[list.length - 1].endIdx;
      while (blockEnd + 1 < entries.length && entries[blockEnd + 1].block === block) blockEnd++;
      let blockStart = list[0].startIdx;
      while (blockStart - 1 >= 0 && entries[blockStart - 1].block === block) blockStart--;

      if (list.length === 1) {
        let target = block;
        if (block.classList && block.classList.contains('xt-item-content')) {
          const row = block.closest('.xt-item-row');
          if (row && row.querySelectorAll('.xt-item-content').length === 1 && !row.querySelector('.xt-subline')) {
            const otherIdxEl = row.querySelector(`[data-sent-idx]:not([data-sent-idx="${list[0].arrayIdx}"])`);
            if (!otherIdxEl) target = row;
          }
        }
        applySentAttrs(target, list[0].sent, list[0].arrayIdx);
        continue;
      }

      const boundaries = list.map((item, k) => ({
        sent: item.sent,
        arrayIdx: item.arrayIdx,
        start: (k === 0 && item.startIdx - blockStart <= 6) ? blockStart : item.startIdx
      }));
      for (let k = 1; k < boundaries.length; k++) {
        if (boundaries[k].start <= boundaries[k - 1].start) {
          boundaries[k].start = Math.min(blockEnd, boundaries[k - 1].start + 1);
        }
      }

      const frags = [];
      for (let k = 0; k < boundaries.length; k++) {
        const bStart = boundaries[k].start;
        const eStart = (k + 1 < boundaries.length) ? boundaries[k + 1].start : blockEnd + 1;
        const startEnt = entries[bStart];
        if (!startEnt) continue;
        const range = doc.createRange();
        if (k === 0 && block.firstChild) {
          range.setStart(block, 0);
        } else {
          range.setStart(startEnt.node, startEnt.rawOff);
        }
        if (k + 1 < boundaries.length && entries[eStart]) {
          range.setEnd(entries[eStart].node, entries[eStart].rawOff);
        } else {
          range.setEnd(block, block.childNodes.length);
        }
        const span = doc.createElement('span');
        applySentAttrs(span, boundaries[k].sent, boundaries[k].arrayIdx);
        span.appendChild(range.cloneContents());
        frags.push(span);
      }
      if (frags.length === boundaries.length) {
        block.innerHTML = '';
        frags.forEach(f => block.appendChild(f));
      }
    }
  }
  // 权威句标与 DOM 1:1 双向映射校准器：严格确保 DOM 节点上的 data-sent-idx 与 state.activeSentences[idx] 绝对一致
  function stampSentenceIndices() {
    if (!el.paperContent || !state.activeSentences || state.activeSentences.length === 0) return;
    const sents = state.activeSentences;

    sents.forEach((s, idx) => {
      let node = null;
      if (s.id !== undefined && s.id !== null) {
        const escSentId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(String(s.id)) : String(s.id).replace(/"/g, '\\"');
        node = el.paperContent.querySelector(`[data-sent-id="${escSentId}"]:not(.t1-linked-sent):not([data-linked-sent-idx]), [data-point-id="${escSentId}"]:not(.t1-linked-sent):not([data-linked-sent-idx])`);
      }
      if (!node && s.domId) {
        try {
          const escId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(String(s.domId)) : String(s.domId).replace(/([ #;?%&,.+*~\':"!^$[\]()=>|\/@])/g, '\\$1');
          node = el.paperContent.querySelector(`#${escId}:not(.t1-linked-sent):not([data-linked-sent-idx]), [data-sent-id="${s.domId}"]:not(.t1-linked-sent):not([data-linked-sent-idx])`);
        } catch (e) {}
      }
      if (!node && typeof s.start === 'number' && !isNaN(s.start)) {
        const timeCandidates = el.paperContent.querySelectorAll('.recite-sent:not(.t1-linked-sent):not([data-linked-sent-idx]), .recite-sent-item, .recite-sentence, .tj-sent-span');
        for (let j = 0; j < timeCandidates.length; j++) {
          const tNode = timeCandidates[j];
          const tStart = parseFloat(tNode.dataset.start);
          if (!isNaN(tStart) && Math.abs(tStart - s.start) < 0.04) {
            node = tNode;
            break;
          }
        }
      }
      if (node) {
        node.dataset.sentIdx = String(idx);
      }
    });

    el.paperContent.querySelectorAll('.xt-day-point-card').forEach((card, cIdx) => {
      card.dataset.sentIdx = String(cIdx);
    });

    const unstamped = el.paperContent.querySelectorAll('.recite-sent:not(.t1-linked-sent):not([data-linked-sent-idx]):not([data-sent-idx]), .recite-sent-item:not([data-sent-idx]), .recite-sentence:not([data-sent-idx])');
    if (unstamped.length > 0) {
      const allEls = el.paperContent.querySelectorAll('.recite-sent:not(.t1-linked-sent):not([data-linked-sent-idx]), .recite-sent-item, .recite-sentence, .tj-sent-span');
      if (allEls.length === sents.length) {
        allEls.forEach((elNode, eIdx) => {
          elNode.dataset.sentIdx = String(eIdx);
        });
      }
    }

    // Track 2 联动锚点句（.t1-linked-sent）补全 data-linked-sent-idx，确保点读可用且不抢占主句聚光灯
    const linkedEls = el.paperContent.querySelectorAll('.t1-linked-sent:not([data-sent-idx])');
    if (linkedEls.length > 0) {
      const normText = (str) => (str || '')
        .replace(/【[^】]*】/g, '')
        .replace(/[\s，。！？、；：“”‘’（）《》【】·—…,.!?;:"'()\-]/g, '');
      const sNorms = sents.map((s) => normText(s.text));
      linkedEls.forEach((lNode) => {
        if (lNode.dataset.linkedSentIdx !== undefined) return;
        if (lNode.dataset.sentId !== undefined && lNode.dataset.sentId !== '') {
          const byIdIdx = sents.findIndex((s) => String(s.id) === String(lNode.dataset.sentId));
          if (byIdIdx !== -1) {
            lNode.dataset.linkedSentIdx = String(byIdIdx);
            return;
          }
        }
        const lNorm = normText(lNode.textContent);
        if (!lNorm || lNorm.length < 2) return;
        let matchIdx = sNorms.findIndex((sn) => sn && sn === lNorm);
        if (matchIdx === -1) {
          matchIdx = sNorms.findIndex((sn) => sn && sn.length >= 2 && lNorm.startsWith(sn));
        }
        if (matchIdx === -1) {
          matchIdx = sNorms.findIndex((sn) => sn && lNorm.length >= 4 && sn.startsWith(lNorm));
        }
        if (matchIdx === -1) {
          matchIdx = sNorms.findIndex((sn) => sn && sn.length >= 6 && (lNorm.includes(sn) || sn.includes(lNorm)));
        }
        if (matchIdx !== -1) {
          lNode.dataset.linkedSentIdx = String(matchIdx);
        }
      });
    }
    applyRangeHighlightToDOM();
  }

  // 板块/卡片级点读交互引擎：点击任意板块头部或卡片背景，自动定位并起音朗读该板块的第一句话（杜绝落空或归零）
  function bindCardSectionClickHandlers(container) {
    if (!container) return;

    const cardOrHeaderSelectors = [
      '.exam-section-card',
      '.section-card-header',
      '.sec-badge',
      '.sec-desc',
      '.logic-block-card',
      '.logic-block-title',
      '.xt-day-point-card',
      '.xt-day-point-header',
      '.en-essay-para',
      '.sub-card',
      '.stream-card',
      '.xt-part-box',
      '.xt-part-badge-row',
      '.tj-handbook-card',
      '.tj-card-header',
      '.sp-micro-card',
      '.sp-micro-card-header'
    ].join(', ');

    const targets = container.querySelectorAll(cardOrHeaderSelectors);
    targets.forEach(targetEl => {
      if (targetEl.dataset.cardClickBound === '1') return;
      targetEl.dataset.cardClickBound = '1';

      targetEl.addEventListener('click', (e) => {
        if (hasActiveTextSelection()) return;
        if (state.rangeSelection && (state.rangeSelection.step === 'pick-start' || state.rangeSelection.step === 'pick-end')) {
          return;
        }
        // 若点击的是交互控件（按钮、链接、专属跳转胶囊、AI 伴学按钮、接力微缩句或挖空测验模式的填空词），由其自身专属事件接管
        if (e.target.closest('button, a, input, .seal-btn, .en-audio-jump-pill, .card-ai-btn, .card-relay-btn, .relay-sent, .relay-toolbar, .relay-chain-bar, .relay-glue-row, .relay-inter-glue, .relay-t1-drawer, .relay-t1-chain-bar, .relay-origin-drawer, .relay-origin-tip')) {
          return;
        }
        if (state.clozeMode === 'keyword' && (e.target.closest('.cloze') || e.target.closest('.kw-red') || e.target.closest('.stream-kw'))) {
          return;
        }
        if (state.clozeMode === 'off' && e.target.closest('.sp-mm-ans-body .xt-keyword.cloze, .sp-d-sent-drawer .xt-keyword.cloze, #paper-content:not(.pol-scope) .kw-red, #paper-content:not(.pol-scope) .cloze, #paper-content:not(.pol-scope) .stream-kw')) {
          return;
        }
        const clickedTimedSent = e.target.closest('[data-sent-idx], [data-sent-id], [data-linked-sent-idx], .t1-linked-sent, .recite-sent[data-start], .recite-sent-item[data-start], .recite-sentence[data-start], .tj-sent-span[data-start]');
        if (clickedTimedSent) {
          return;
        }

        // 向上锁定所属板块卡片
        const card = targetEl.closest('.exam-section-card, .logic-block-card, .xt-part-box, .stream-card, .xt-day-point-card, .tj-handbook-card, .sp-micro-card, .en-essay-para, .sub-card') || targetEl;

        // 获取该卡片内的第一句带时间戳的句子（跳过无时间戳的副标题或关联句）
        const timedSents = getCardTimedSentences(card);
        const firstSent = timedSents.length > 0 ? timedSents[0] : null;

        if (firstSent) {
          e.stopPropagation();
          const rawIdx = firstSent.dataset.sentIdx !== undefined ? parseInt(firstSent.dataset.sentIdx, 10) : NaN;
          const rawStart = parseFloat(firstSent.dataset.start);
          const rawId = firstSent.dataset.sentId || firstSent.id;

          let targetIdx = -1;
          let targetStart = isNaN(rawStart) ? 0 : rawStart;

          if (!isNaN(rawIdx) && state.activeSentences && rawIdx >= 0 && rawIdx < state.activeSentences.length) {
            targetIdx = rawIdx;
            if (typeof state.activeSentences[rawIdx].start === 'number') {
              targetStart = state.activeSentences[rawIdx].start;
            }
          } else if (state.activeSentences && state.activeSentences.length > 0) {
            const foundIdx = state.activeSentences.findIndex(s =>
              (rawId && (String(s.id) === String(rawId) || String(s.domId) === String(rawId))) ||
              (typeof s.start === 'number' && !isNaN(rawStart) && Math.abs(s.start - rawStart) < 0.05)
            );
            if (foundIdx !== -1) {
              targetIdx = foundIdx;
              targetStart = state.activeSentences[foundIdx].start;
            }
          }

          if (targetIdx !== -1) {
            seekToSentence(targetIdx, targetStart);
          } else if (!isNaN(targetStart)) {
            seekToSentence(rawId || (!isNaN(rawIdx) ? rawIdx : 0), targetStart);
          }
        } else if (currentFrameworkSections && currentFrameworkSections.length > 0) {
          const matchedSec = currentFrameworkSections.find(s => s.cardEl === card);
          if (matchedSec && typeof matchedSec.start === 'number' && !isNaN(matchedSec.start)) {
            e.stopPropagation();
            seekToSentence(matchedSec.sentId, matchedSec.start);
          }
        }
      });
    });
  }

  function selectItem(itemId, autoPlay = false, restoreTime = false) {
    const prevActiveId = state.activeItemId;
    let list = getCurrentItemsList();
    let item = list.find(x => x.id === itemId);
    if (!item) {
      let rawList;
      if (state.currentSubject === 'pol') rawList = getPolItemList();
      else if (state.currentSubject === '807') rawList = state.allData?.items_807;
      else if (state.currentSubject === '706') rawList = state.allData?.items_706;
      else rawList = state.allData?.items_en;
      item = (rawList && rawList.find(x => x.id === itemId)) || (rawList && rawList[0]) || (list && list[0]);
    }
    if (!item) return;

    const resolvedId = item.id;
    const isSwitchingToAnotherItem = Boolean(prevActiveId && prevActiveId !== resolvedId);
    accumulateListeningTime(true);
    listenAnchor = null;
    lastSpotlightEls = [];
    lastSpotlightEl = null; // 切换考题清除旧聚光引用，消除跨题内存残留与同名 sentId 穿透
    lastLinkedClickInfo = null;
    cancelLoopGapWait();
    state.activeItemId = resolvedId;
    state.activeItem = item;
    state.currentSentIndex = -1;
    state.loopCount = 0;
    if (state.rangeSelection && state.rangeSelection.step !== 'idle' && state.rangeSelection.itemKey !== getCurrentRangeItemKey()) {
      clearRangeLoop(state.playMode === 'range');
    }

    localStorage.setItem(`kaoyan_last_item_${state.currentSubject}`, resolvedId);
    localStorage.setItem('kaoyan_last_item_id', resolvedId);
    localStorage.setItem('kaoyan_last_subject', state.currentSubject);
    localStorage.setItem('kaoyan_last_track', String(state.currentTrack));

    document.querySelectorAll('.question-card-item').forEach(card => {
      card.classList.toggle('active', card.dataset.id === resolvedId);
    });
    if (el.itemList && getActiveSidebarCard()) {
      const staleLocateBar = el.itemList.querySelector('.sidebar-active-locate-bar');
      if (staleLocateBar) staleLocateBar.remove();
    }
    if (isSwitchingToAnotherItem) {
      scrollActiveSidebarItemIntoView('smooth', { onlyIfNeeded: true });
      scrollMainStageToTop('auto');
    }

    el.questionTitle.textContent = item.title;
    if (state.currentSubject === 'pol') {
      selectPolItem(item, autoPlay, restoreTime);
      return;
    }
    if (el.paperContent) {
      el.paperContent.classList.remove('pol-scope');
    }
    if (state.currentSubject === '807') {
      el.stageSubject.textContent = '807 现当代文学';
    } else if (state.currentSubject === '706') {
      el.stageSubject.textContent = '706 古代文学';
    } else {
      el.stageSubject.textContent = '考研英语写作';
    }
    let breadcrumbTopic = item.topic || (item.author ? `${item.author} 专章` : '核心考点');
    if (breadcrumbTopic.length > 12 && item.author) {
      breadcrumbTopic = `${item.author} 专章`;
    } else if (breadcrumbTopic.length > 15) {
      breadcrumbTopic = breadcrumbTopic.slice(0, 14) + '...';
    }
    el.stageTopic.textContent = breadcrumbTopic;
    el.stageScore.textContent = item.score;
    el.stageTier.textContent = item.level;
    el.stageTier.className = `tier-badge tier-${item.level}`;
    
    if (el.hudTitleText) {
      const subjPrefix = state.currentSubject === 'pol' ? '考研政治' : (state.currentSubject === '807' ? '807' : (state.currentSubject === '706' ? '706' : '英语'));
      el.hudTitleText.textContent = `${subjPrefix} · ${item.title}${item.score ? ' (' + item.score + ')' : ''}`;
    }

    if (el.dockTitle) el.dockTitle.textContent = item.title;
    if (el.dockTrackPill) {
      if (state.currentSubject === 'en') {
        el.dockTrackPill.textContent = state.currentTrack === 1 ? '中英听读磨耳版' : '替换变体与仿写拓展';
      } else {
        el.dockTrackPill.textContent = state.currentTrack === 1 ? '考场直接答题完整版' : '答题版内部逻辑精解版';
      }
    }

    updateHeaderMasteryUI();
    loadTrackData(state.currentTrack, autoPlay, restoreTime);
  }

  function loadTrackData(trackNum, autoPlay = false, restoreTime = false) {
    const prevItemId = state.activeItemId;
    const prevTrack = state.currentTrack;
    const prevSubject = state.currentSubject;
    const prevTime = (hasAudioSource() && !isNaN(audio.currentTime)) ? (audio.currentTime || 0) : 0;
    const prevSentIdx = state.currentSentIndex;
    const isSameItemTrackSwitch = Boolean(
      !restoreTime &&
      prevItemId &&
      state.activeItem &&
      prevItemId === state.activeItem.id &&
      prevTrack !== trackNum &&
      prevSubject !== 'pol'
    );
    const prevReadSectionIdx = isSameItemTrackSwitch ? captureCurrentReadingSectionIndex() : -1;
    const prevAudioSectionIdx = (isSameItemTrackSwitch && autoPlay)
      ? (currentActiveSectionIndex > 0 ? currentActiveSectionIndex : prevReadSectionIdx)
      : -1;
    if (!restoreTime && prevTime > 1 && state.activeItemId) {
      flushPlaybackPosition(prevTime);
    }
    accumulateListeningTime(true);
    listenAnchor = null;
    if (state.currentSubject === 'pol') {
      loadPolTrackData(trackNum, autoPlay, restoreTime);
      return;
    }
    state.currentTrack = trackNum;
    state.currentSentIndex = -1;
    state.loopCount = 0;
    if (state.rangeSelection && state.rangeSelection.step !== 'idle' && state.rangeSelection.itemKey !== getCurrentRangeItemKey()) {
      clearRangeLoop(state.playMode === 'range');
    }
    localStorage.setItem('kaoyan_last_track', String(trackNum));

    if (el.trackTabs) {
      const tabBtnsRow = el.trackTabs.querySelector('.track-tabs');
      if (tabBtnsRow) tabBtnsRow.style.display = '';
    }
    if (el.tabTrack1) el.tabTrack1.classList.toggle('active', trackNum === 1);
    if (el.tabTrack2) el.tabTrack2.classList.toggle('active', trackNum === 2);
    if (el.dockTrackPill) {
      if (state.currentSubject === 'en') {
        el.dockTrackPill.textContent = trackNum === 1 ? '中英听读磨耳版' : '替换变体与仿写拓展';
      } else {
        const hasRelay = Boolean(state.activeItem && state.activeItem.relay_micro);
        el.dockTrackPill.textContent = trackNum === 1 ? '考场直接答题完整版' : (hasRelay ? '接力微缩逻辑版' : '答题版内部逻辑精解版');
      }
    }
    syncTrackTabLabels(state.activeItem);
    syncVoiceBadges();

    const item = state.activeItem;
    if (!item) return;

    const trackObj = trackNum === 1 ? item.track1 : item.track2;
    const canCarrySameTimeline = (
      !restoreTime &&
      (prevSubject === '706' || prevSubject === '807') &&
      prevItemId === item.id &&
      prevTrack !== trackNum &&
      prevTime > 0.5 &&
      !(item.track2 && item.track2.dedicated_voice)
    );
    resetAudioTrackPlayback(autoPlay);
    resetAudioProgressUI();

    // 1. 同步第一时间挂载音频并处理自动播放（保护 iOS Safari WebKit 用户手势与后台连播上下文）
    if (trackObj && trackObj.audio) {
      assignAudioSource(trackObj.audio, autoPlay);

      if (canCarrySameTimeline) {
        const carryEpoch = manualSeekEpoch;
        const carryGen = audioTrackGen;
        const applyCarry = () => {
          if (carryGen !== audioTrackGen || carryEpoch !== manualSeekEpoch) return;
          const dur = audio.duration || 0;
          const safeTime = dur > 0 ? Math.min(prevTime, Math.max(0, dur - 0.3)) : prevTime;
          try { setAudioPosition(safeTime); } catch (err) {}
          if (el.timeCurrent) el.timeCurrent.textContent = formatTime(safeTime);
          if (dur > 0 && el.progressFill) el.progressFill.style.width = Math.min(100, (safeTime / dur) * 100) + '%';
          if (state.activeSentences && state.activeSentences.length > 0) {
            const matchedIdx = (prevSentIdx >= 0 && prevSentIdx < state.activeSentences.length) ? prevSentIdx : findActiveSentenceIndex(safeTime);
            if (matchedIdx !== -1) {
              state.currentSentIndex = matchedIdx;
              highlightSentence(matchedIdx);
            }
          }
          updateHUDDisplay(safeTime);
        };
        if (audio.readyState >= 1) applyCarry();
        else audio.addEventListener('loadedmetadata', applyCarry, { once: true });
      } else if (prevAudioSectionIdx < 0) {
        tryRestoreAudioTime(restoreTime, getPlaybackTimeKey(trackNum));
      }

      if (autoPlay) {
        playAudioWithStateSync('Track load autoplay', true);
      }
    } else {
      clearAudioSource();
    }
    updatePlayBtnUI();

    // 2. 同步渲染正文 HTML（使得 DOM 节点到位）
    renderPaperContent(trackObj, []);
    enhanceClozeKeywords();

    // 3. 异步并行加载/DOM兜底解析打点数据并绑定
    const sFile = trackObj ? (trackObj.sentences_file || '').replace(/\\/g, '/') : '';
    
    // 优先同步读取内嵌全量打点包
    let sentences = [];
    if (window.KAOYAN_SENTENCES && window.KAOYAN_SENTENCES[sFile]) {
      sentences = window.KAOYAN_SENTENCES[sFile];
    }

    // 若未命中，优先通过 DOM 兜底解析（确保在离线、file:/// 协议或未缓存 json 时即刻可用）
    if (!sentences || sentences.length === 0) {
      sentences = extractSentencesFromDOM();
    }

    state.activeSentences = sanitizeSentences(sentences);
    stampSentenceIndices();
    buildFrameworkIndex();
    renderRangeLoopUI();
    notifyPaperRendered();

    if (prevReadSectionIdx >= 0) {
      restoreReadingSectionIndex(prevReadSectionIdx);
    }

    // 切换轨道时若正在播放且有对应分段起点，平滑跟进到对应分段起始句
    let carriedSectionAudio = false;
    if (trackObj && trackObj.audio && !canCarrySameTimeline && prevAudioSectionIdx >= 0 && currentFrameworkSections.length > 0) {
      const targetSec = currentFrameworkSections[Math.min(prevAudioSectionIdx, currentFrameworkSections.length - 1)];
      if (targetSec && typeof targetSec.start === 'number' && !isNaN(targetSec.start) && targetSec.start > 0.15) {
        carriedSectionAudio = true;
        const secGen = audioTrackGen;
        const secEpoch = manualSeekEpoch;
        const applySectionCarry = () => {
          if (secGen !== audioTrackGen || secEpoch !== manualSeekEpoch) return;
          const dur = audio.duration || 0;
          const safeTime = dur > 0 ? Math.min(targetSec.start, Math.max(0, dur - 0.3)) : targetSec.start;
          try { setAudioPosition(safeTime); } catch (err) {}
          if (el.timeCurrent) el.timeCurrent.textContent = formatTime(safeTime);
          if (dur > 0 && el.progressFill) el.progressFill.style.width = Math.min(100, (safeTime / dur) * 100) + '%';
          const matchedIdx = findActiveSentenceIndex(safeTime);
          if (matchedIdx !== -1) {
            state.currentSentIndex = matchedIdx;
            highlightSentence(matchedIdx);
          }
          updateHUDDisplay(safeTime);
        };
        if (audio.readyState >= 1) applySectionCarry();
        else audio.addEventListener('loadedmetadata', applySectionCarry, { once: true });
      }
    }

    // 轨道二逻辑微缩默认从正文（“引”或第 1 题）起播，跳过开篇标题与“如何记忆/记忆串讲”
    if (trackObj && trackObj.audio && !canCarrySameTimeline && !carriedSectionAudio) {
      const cueGen = audioTrackGen;
      const cueEpoch = manualSeekEpoch;
      const applyTrack2BodyEntryCue = () => {
        if (cueGen !== audioTrackGen || cueEpoch !== manualSeekEpoch) return;
        if (track2ManualExtraSpan) return;
        const t2Bounds = getTrack2BodyBounds();
        if (!t2Bounds || t2Bounds.startTime <= 0.15) return;
        const curPos = audio.currentTime || 0;
        if (curPos < t2Bounds.startTime - 0.12 || curPos > t2Bounds.endTime + 0.12) {
          track2PrefixSkipped = true;
          try { setAudioPosition(t2Bounds.startTime); } catch (e) {}
          const dur = audio.duration || 0;
          if (el.timeCurrent) el.timeCurrent.textContent = formatTime(t2Bounds.startTime);
          if (dur > 0 && el.progressFill) el.progressFill.style.width = Math.min(100, (t2Bounds.startTime / dur) * 100) + '%';
          if (!audio.paused || state.isPlaying) {
            state.currentSentIndex = t2Bounds.startIdx;
            highlightSentence(t2Bounds.startIdx);
          }
          updateHUDDisplay(t2Bounds.startTime);
        }
      };
      if (audio.readyState >= 1) {
        // 若 tryRestoreAudioTime 在本帧内已落位到正文中部，applyTrack2BodyEntryCue 仅在外溢或未跳过前置区时介入
        applyTrack2BodyEntryCue();
      } else {
        audio.addEventListener('loadedmetadata', applyTrack2BodyEntryCue, { once: true });
      }
    }

    // 若未命中内置包且有 sFile，发起异步非阻塞 fetch 进行补充校准
    if (sFile && (!window.KAOYAN_SENTENCES || !window.KAOYAN_SENTENCES[sFile])) {
      fetch(sFile + '?t=' + Date.now())
        .then(res => res.ok ? res.json() : null)
        .then(fetchedSents => {
          if (fetchedSents && fetchedSents.length > 0 && state.currentTrack === trackNum && state.activeItemId === item.id) {
            state.activeSentences = sanitizeSentences(fetchedSents);
            stampSentenceIndices();
            bindSentenceClickHandlers(el.paperContent);
            bindCardSectionClickHandlers(el.paperContent);
            buildFrameworkIndex();
            notifyPaperRendered();
          }
        })
        .catch(e => {
          console.warn('Sentence timestamps fallback failed:', e);
          if (!state.activeSentences || state.activeSentences.length === 0) {
            state.activeSentences = extractSentencesFromDOM();
            stampSentenceIndices();
            bindSentenceClickHandlers(el.paperContent);
            bindCardSectionClickHandlers(el.paperContent);
            buildFrameworkIndex();
            notifyPaperRendered();
          }
        });
    }
  }

  // 权威句子点击事件代理绑定器 (优先从 state.activeSentences 读取权威起止时间戳，彻底纠正点击前一句/串音)
  function bindSentenceClickHandlers(container) {
    if (!container) return;
    const sentEls = container.querySelectorAll('.recite-sent, .recite-sent-item, .recite-sentence, .tj-sent-span, [data-sent-id], [data-sent-idx], [data-linked-sent-idx], .t1-linked-sent, [id^="recite_bar_"], [id^="recite_blk_"]');
    sentEls.forEach(elItem => {
      if (elItem.dataset.clickBound === '1') return;
      elItem.dataset.clickBound = '1';
      elItem.addEventListener('click', (e) => {
        if (elItem.classList.contains('sp-d-row') && e.target.closest('.sp-d-skel-line')) return;
        if (hasActiveTextSelection()) return;
        if (e.target.closest('.card-ai-btn, .card-relay-btn, .relay-toolbar, .relay-t1-drawer, .relay-t1-chain-bar, .relay-origin-drawer')) return;
        if (e.target.closest('.relay-sent.masked')) return;
        if (e.target.closest('.relay-chain-bar') && !e.target.closest('.relay-narrative-hook .recite-sent')) return;
        const isRangePicking = Boolean(
          state.rangeSelection &&
          (state.rangeSelection.step === 'pick-start' || state.rangeSelection.step === 'pick-end') &&
          state.rangeSelection.itemKey === getCurrentRangeItemKey()
        );
        if (!isRangePicking) {
          if (state.clozeMode === 'keyword' && (e.target.closest('.cloze') || e.target.closest('.kw-red') || e.target.closest('.stream-kw'))) return;
          if (state.clozeMode === 'off' && e.target.closest('.sp-mm-ans-body .xt-keyword.cloze, .sp-d-sent-drawer .xt-keyword.cloze, #paper-content:not(.pol-scope) .kw-red, #paper-content:not(.pol-scope) .cloze, #paper-content:not(.pol-scope) .stream-kw')) return;
          if (state.clozeMode === 'body') {
            const isAlreadyVisible = elItem.classList.contains('cloze-revealed') || elItem.classList.contains('active-spotlight');
            if (!isAlreadyVisible) {
              elItem.classList.add('cloze-revealed');
              e.stopPropagation();
              return;
            }
          }
        }

        // 1. 优先从 state.activeSentences 根据 sentIdx / sentId 权威索引匹配
        const rawIdx = elItem.dataset.sentIdx !== undefined ? parseInt(elItem.dataset.sentIdx, 10) : NaN;
        const rawLinkedIdx = elItem.dataset.linkedSentIdx !== undefined ? parseInt(elItem.dataset.linkedSentIdx, 10) : NaN;
        const rawId = elItem.dataset.sentId || elItem.id || elItem.dataset.pointId;
        let matched = null;
        let targetIdx = -1;

        if (state.activeSentences && state.activeSentences.length > 0) {
          // 优先级 1: 0-based sentIdx 连续下标直接访问（100% 精准无歧义，消除 1-based 与 0-based 错位碰撞）
          if (!isNaN(rawIdx) && rawIdx >= 0 && rawIdx < state.activeSentences.length) {
            targetIdx = rawIdx;
            matched = state.activeSentences[rawIdx];
          }
          // 优先级 1b: Track 2 .t1-linked-sent 联动索引
          if (!matched && !isNaN(rawLinkedIdx) && rawLinkedIdx >= 0 && rawLinkedIdx < state.activeSentences.length) {
            targetIdx = rawLinkedIdx;
            matched = state.activeSentences[rawLinkedIdx];
          }
          // 优先级 2: 匹配唯一 sentence id
          if (!matched && rawId) {
            const foundIdx = state.activeSentences.findIndex(s => String(s.id) === String(rawId));
            if (foundIdx !== -1) {
              targetIdx = foundIdx;
              matched = state.activeSentences[foundIdx];
            }
          }
          // 优先级 3: 匹配 domId
          if (!matched && rawId) {
            const foundIdx = state.activeSentences.findIndex(s => String(s.domId) === String(rawId));
            if (foundIdx !== -1) {
              targetIdx = foundIdx;
              matched = state.activeSentences[foundIdx];
            }
          }
          // 优先级 4: 按 dataset.start 时间戳近似匹配
          if (!matched) {
            const dsStart = parseFloat(elItem.dataset.start);
            if (!isNaN(dsStart)) {
              const foundIdx = state.activeSentences.findIndex(s => Math.abs(s.start - dsStart) < 0.1);
              if (foundIdx !== -1) {
                targetIdx = foundIdx;
                matched = state.activeSentences[foundIdx];
              }
            }
          }
        }

        if (targetIdx !== -1 && matched && typeof matched.start === 'number' && !isNaN(matched.start)) {
          e.stopPropagation();
          if (state.rangeSelection && (state.rangeSelection.step === 'pick-start' || state.rangeSelection.step === 'pick-end')) {
            handleRangeSentencePick(targetIdx);
            return;
          }
          if (elItem.classList.contains('t1-linked-sent') || elItem.dataset.linkedSentIdx !== undefined) {
            lastLinkedClickInfo = {
              el: elItem,
              box: elItem.closest('.gold-quote-box'),
              idx: targetIdx,
              ts: Date.now()
            };
          } else {
            lastLinkedClickInfo = null;
          }
          seekToSentence(targetIdx, matched.start);
        } else {
          const fallbackStart = parseFloat(elItem.dataset.start);
          const fallbackId = (!isNaN(rawIdx) ? rawIdx : rawId);
          if (!isNaN(fallbackStart) && fallbackId !== null && fallbackId !== undefined) {
            e.stopPropagation();
            lastLinkedClickInfo = null;
            seekToSentence(fallbackId, fallbackStart);
          } else if (state.clozeMode === 'body') {
            elItem.classList.toggle('cloze-revealed');
          }
          // 无有效时间戳的修饰性元素（如 .sec-desc）不阻止冒泡，交由卡片级点读兜底
        }
      });
    });
  }

  function renderPaperContent(trackObj, sentences) {
    if (!el.paperContent) return;
    lastSpotlightEls = [];
    lastSpotlightEl = null;
    lastLinkedClickInfo = null;
    el.paperContent.classList.remove('pol-scope');
    el.paperContent.innerHTML = '';
    applyClozeClassToPaper();

    if (!trackObj) {
      el.paperContent.innerHTML = `<p class="paper-paragraph" style="color: var(--ink-muted);">暂无内容</p>`;
      return;
    }

    if (trackObj.html) {
      if (state.currentTrack === 2 && state.activeItem && state.activeItem.relay_micro && state.currentSubject !== 'en' && state.currentSubject !== 'pol') {
        renderRelayTrack2(trackObj, state.activeItem);
        bindSentenceClickHandlers(el.paperContent);
        bindCardSectionClickHandlers(el.paperContent);
        return;
      }

      el.paperContent.innerHTML = trackObj.html;

      if (state.currentTrack === 1 && state.activeItem && (state.currentSubject === '706' || state.currentSubject === '807')) {
        if (state.activeItem.relay_micro) {
          enhanceTrack1WithRelayHelpers(state.activeItem);
        }
        setupTrack1OutlineAndSoloCloze();
      } else {
        el.paperContent.classList.remove('t1-outline-only');
      }

      // 绑定权威高光追踪与点击点读事件
      bindSentenceClickHandlers(el.paperContent);

      // 绑定板块与卡片级别点读事件
      bindCardSectionClickHandlers(el.paperContent);

      // 英语写作专属：审题任务导引交互与一键直达开读对应段落高分范文
      const seekToFirstSentenceInCard = (targetCard) => {
        const firstSentEl = targetCard ? targetCard.querySelector('.recite-sent, .recite-sent-item, [data-sent-idx]') : null;
        if (!firstSentEl) return false;
        const rawIdx = firstSentEl.dataset.sentIdx !== undefined ? parseInt(firstSentEl.dataset.sentIdx, 10) : NaN;
        const sStart = parseFloat(firstSentEl.dataset.start);
        if (!isNaN(rawIdx) && state.activeSentences && rawIdx >= 0 && rawIdx < state.activeSentences.length) {
          seekToSentence(rawIdx, state.activeSentences[rawIdx].start);
        } else {
          seekToSentence(firstSentEl.dataset.sentId || rawIdx, sStart);
        }
        return true;
      };

      const enJumpPills = el.paperContent.querySelectorAll('.en-audio-jump-pill');
      enJumpPills.forEach(pill => {
        pill.addEventListener('click', (e) => {
          e.stopPropagation();
          const targetCard = pill.closest('.en-essay-para') || pill.closest('.exam-section-card') || el.paperContent.querySelector('.en-full-essay-box') || el.paperContent;
          if (seekToFirstSentenceInCard(targetCard)) {
            showToast('已为您开读本段高分范文', 1800);
          }
        });
      });

      if (state.currentSubject === 'en') {
        const enPromptBoxes = el.paperContent.querySelectorAll('.en-task-prompt-box, .en-task-prompt-text, .section-thesis-box');
        enPromptBoxes.forEach(pBox => {
          pBox.addEventListener('click', (e) => {
            if (hasActiveTextSelection()) return;
            if (e.target.closest('.en-audio-jump-pill, .card-ai-btn')) return;
            e.stopPropagation();
            const targetCard = pBox.closest('.en-essay-para') || pBox.closest('.exam-section-card') || pBox.nextElementSibling || el.paperContent.querySelector('.en-full-essay-box');
            if (seekToFirstSentenceInCard(targetCard)) {
              showToast('此部分为审题任务导引（静读），已定位开读对应段落范文', 2200);
            } else {
              showToast('此部分为审题任务导引，点击下方正文即可点词朗读', 2200);
            }
          });
        });

        const enIntroBadges = el.paperContent.querySelectorAll('.en-intro-badge, .card-intro .section-card-header');
        enIntroBadges.forEach(ib => {
          ib.addEventListener('click', (e) => {
            if (hasActiveTextSelection()) return;
            if (e.target.closest('.card-ai-btn, .card-relay-btn, .relay-toolbar, .relay-t1-drawer, .relay-t1-chain-bar, .relay-origin-drawer')) return;
        if (e.target.closest('.relay-sent.masked')) return;
        if (e.target.closest('.relay-chain-bar') && !e.target.closest('.relay-narrative-hook .recite-sent')) return;
            e.stopPropagation();
            const targetCard = ib.closest('.en-essay-para') || ib.closest('.exam-section-card') || el.paperContent.querySelector('.en-full-essay-box');
            if (seekToFirstSentenceInCard(targetCard)) {
              showToast('审题导引供静读构思，已为您起音开读对应段落范文', 2000);
            }
          });
        });
      }

      return;
    }

    // Fallback if html not present
    if (trackObj.text) {
      el.paperContent.innerHTML = `<div class="exam-section-card"><div class="section-card-content"><p>${trackObj.text.replace(/\n/g, '<br>')}</p></div></div>`;
    }
  }

  function syncTrackTabLabels(item) {
    if (state.currentSubject === 'en' || state.currentSubject === 'pol') return;
    const hasRelay = Boolean(item && item.relay_micro);
    if (el.tab2TextFull) {
      el.tab2TextFull.textContent = hasRelay ? '【轨道二】接力微缩逻辑版' : '【轨道二】答题版内部逻辑精解版';
    }
    if (el.tab2TextShort) {
      el.tab2TextShort.textContent = hasRelay ? '轨道二 · 接力微缩' : '轨道二 · 逻辑精解版';
    }
  }

  function highlightRelayQuotes(htmlStr) {
    if (!htmlStr || htmlStr.indexOf('“') === -1) return htmlStr || '';
    return String(htmlStr).replace(/“([^”]+)”/g, (full, inner) => {
      const plain = inner.replace(/<[^>]+>/g, '');
      if (plain.length >= 5) {
        return `“<span class="quote-cite">${inner}</span>”`;
      }
      return full;
    });
  }

  function renderRelaySlotHtml(slotMap, slotKey, fallbackHtml) {
    if (slotMap && slotMap.has(slotKey)) {
      const sl = slotMap.get(slotKey);
      if (sl && Array.isArray(sl.clauses) && sl.clauses.length > 0) {
        return sl.clauses
          .map(c => `<span class="recite-sent" data-sent-id="${c.sent_id}">${highlightRelayQuotes(c.html)}</span>`)
          .join('');
      }
    }
    return highlightRelayQuotes(fallbackHtml || '');
  }

  function buildRelaySpineHtml(sec, showRoles = true, roles = null, slotMap = null, secIdx = -1, isNounCollection = false) {
    const r = (label) => (showRoles && label) ? `<span class="relay-role">${label}</span>` : '';
    const cueHtml = sec.cue ? `<div class="relay-cue-line"><span class="relay-cue-tag">自检</span><span>${sec.cue}</span></div>` : '';
    if (isNounCollection && sec.s1 && sec.s2 && sec.s3) {
      const h1 = secIdx >= 0 ? renderRelaySlotHtml(slotMap, `sec${secIdx}_s1`, sec.s1) : highlightRelayQuotes(sec.s1);
      const h2 = secIdx >= 0 ? renderRelaySlotHtml(slotMap, `sec${secIdx}_s2`, sec.s2) : highlightRelayQuotes(sec.s2);
      const h3 = secIdx >= 0 ? renderRelaySlotHtml(slotMap, `sec${secIdx}_s3`, sec.s3) : highlightRelayQuotes(sec.s3);
      return `${cueHtml}
        <div class="relay-mj-grid">
          <div class="relay-mj-cell">
            <span class="relay-role relay-role-tag">时空</span>
            <div class="relay-sent" data-relay-step="s1">${h1}</div>
          </div>
          <div class="relay-mj-cell">
            <span class="relay-role relay-role-tag">特质</span>
            <div class="relay-sent" data-relay-step="s2">${h2}</div>
          </div>
          <div class="relay-mj-cell">
            <span class="relay-role relay-role-tag">定位</span>
            <div class="relay-sent" data-relay-step="s3">${h3}</div>
          </div>
        </div>`;
    }
    if (Array.isArray(sec.steps) && sec.steps.length >= 2) {
      const steps = sec.steps;
      let inner = '';
      steps.forEach(([lbl, txt], i) => {
        const isFirst = i === 0;
        const isLast = i === steps.length - 1;
        const stepAttr = isFirst ? 's1' : (isLast && steps.length >= 3 ? 's3' : 's2');
        const stepHtml = secIdx >= 0 ? renderRelaySlotHtml(slotMap, `sec${secIdx}_step${i}`, txt || '') : highlightRelayQuotes(txt || '');
        const hasLbl = showRoles && Boolean(lbl && String(lbl).trim());
        inner += `
        <div class="relay-step${hasLbl ? ' has-role-col' : ''}">
          <span class="relay-dot"></span>
          <div class="relay-step-row">
            ${hasLbl ? `<span class="relay-role relay-m-tag">${lbl}</span>` : ''}
            <div class="relay-sent" data-relay-step="${stepAttr}">${stepHtml}</div>
          </div>
        </div>`;
        if (isFirst && sec.q1) {
          inner += `<div class="relay-glue-row">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          <span>${sec.q1}</span>
        </div>`;
        } else if (i === steps.length - 2 && steps.length >= 3 && sec.q2) {
          inner += `<div class="relay-glue-row">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
          <span>${sec.q2}</span>
        </div>`;
        }
      });
      return `${cueHtml}<div class="relay-spine">${inner}</div>`;
    }
    const labels = (Array.isArray(roles) && roles.length >= 3)
      ? roles
      : ['① 定局立桩', '② 落锚举例', '③ 收果拔高'];
    const s1Html = secIdx >= 0 ? renderRelaySlotHtml(slotMap, `sec${secIdx}_s1`, sec.s1 || '') : highlightRelayQuotes(sec.s1 || '');
    const s2Html = secIdx >= 0 ? renderRelaySlotHtml(slotMap, `sec${secIdx}_s2`, sec.s2 || '') : highlightRelayQuotes(sec.s2 || '');
    const s3Html = secIdx >= 0 ? renderRelaySlotHtml(slotMap, `sec${secIdx}_s3`, sec.s3 || '') : highlightRelayQuotes(sec.s3 || '');
    return `${cueHtml}
      <div class="relay-spine">
        <div class="relay-step has-role-col">
          <span class="relay-dot"></span>
          <div class="relay-step-row">
            ${r(labels[0])}
            <div class="relay-sent" data-relay-step="s1">${s1Html}</div>
          </div>
        </div>
        ${sec.q1 ? `<div class="relay-glue-row">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          <span>${sec.q1}</span>
        </div>` : ''}
        <div class="relay-step has-role-col">
          <span class="relay-dot"></span>
          <div class="relay-step-row">
            ${r(labels[1])}
            <div class="relay-sent" data-relay-step="s2">${s2Html}</div>
          </div>
        </div>
        ${sec.q2 ? `<div class="relay-glue-row">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
          <span>${sec.q2}</span>
        </div>` : ''}
        <div class="relay-step has-role-col">
          <span class="relay-dot"></span>
          <div class="relay-step-row">
            ${r(labels[2])}
            <div class="relay-sent" data-relay-step="s3">${s3Html}</div>
          </div>
        </div>
      </div>`;
  }

  function applyRelayModeClasses(wrap) {
    if (!wrap) return;
    wrap.classList.toggle('relay-hide-glue', !state.relayShowGlue);
    wrap.classList.toggle('relay-kw-only', state.relayMode === 'kw');
    wrap.querySelectorAll('.relay-seg-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.relayMode === state.relayMode);
    });
    const mmHead = wrap.querySelector('.relay-mm-toggle-head');
    if (mmHead) {
      mmHead.addEventListener('click', (e) => {
        e.stopPropagation();
        const card = mmHead.closest('.relay-mindmap-card');
        if (!card) return;
        const collapsed = card.classList.toggle('is-collapsed');
        mmHead.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      });
    }

    wrap.querySelectorAll('.kw-red, .cloze, .stream-kw').forEach(kw => {
      kw.addEventListener('click', (e) => {
        if (state.clozeMode !== 'off') return;
        e.stopPropagation();
        e.preventDefault();
        kw.classList.toggle('solo-masked');
      });
    });

    const glueBtn = wrap.querySelector('.relay-glue-toggle');
    if (glueBtn) glueBtn.classList.toggle('active', state.relayShowGlue);

    wrap.querySelectorAll('.relay-sent[data-relay-step]').forEach(sEl => {
      const step = sEl.dataset.relayStep;
      const shouldMask =
        (step === 's1' && state.relayMode === 'reverse') ||
        (step === 's2' && state.relayMode === 'pile') ||
        (step === 's3' && (state.relayMode === 'pile' || state.relayMode === 'reverse'));
      sEl.classList.toggle('masked', shouldMask);
    });
  }

  function getPlainZhLen(rawStr) {
    return String(rawStr || '').replace(/<[^>]+>/g, '').replace(/\s+/g, '').length;
  }

  function buildRelayToolDiagramHtml(itemId) {
    if (String(itemId || '').startsWith('706_05_急救工具卡')) {
      return `
        <div class="relay-tool-diagram" aria-label="706 跨代纵向母题链速览图">
          <div class="rtd-pill rtd-accent">① 诗骚传统 → 李杜 → 韩白 → 苏辛</div>
          <div class="rtd-pill">② 先秦史传 → 唐宋古文 → 明清</div>
          <div class="rtd-pill">③ 志怪传奇 → 话本 → 章回四大</div>
          <div class="rtd-pill rtd-solid">比较四维：时代 / 主题 / 技法 / 史位</div>
        </div>`;
    }
    if (String(itemId || '').startsWith('807_33_急救工具卡')) {
      return `
        <div class="relay-tool-diagram rtd-3col" aria-label="807 现当代纵向母题链速览图">
          <div class="rtd-pill rtd-solid">乡土农民：鲁 → 沈 → 赵 → 汪 → 寻根</div>
          <div class="rtd-pill rtd-accent">都市知青：郁 → 曹茅 → 钱张 → 朦/写实</div>
          <div class="rtd-pill">横切四维：语境 / 姿态 / 修辞 / 史脉</div>
        </div>`;
    }
    return '';
  }

  function renderRelayTrack2(trackObj, item) {
    const rm = item.relay_micro;
    const slotMap = new Map();
    if (Array.isArray(trackObj && trackObj.micro_slots)) {
      trackObj.micro_slots.forEach(sl => {
        if (sl && sl.slot_key) slotMap.set(sl.slot_key, sl);
      });
    }
    const isDedicatedMicro = Boolean(trackObj && trackObj.dedicated_voice && slotMap.size > 0);
    const origWrap = document.createElement('div');
    origWrap.innerHTML = trackObj.html || '';
    const origBlocks = Array.from(origWrap.querySelectorAll('.logic-block-card'));

    const extractOriginBody = (blockIdx) => {
      const blk = origBlocks[blockIdx];
      if (!blk) return null;
      const body = blk.querySelector('.gold-quote-body') || blk.querySelector('.logic-block-body');
      if (body && isDedicatedMicro) {
        body.querySelectorAll('.recite-sent, .t1-linked-sent, [data-sent-id], [data-sent-idx]').forEach(node => {
          node.classList.remove('recite-sent', 't1-linked-sent', 'gold-sent-active');
          delete node.dataset.sentId;
          delete node.dataset.sentIdx;
          delete node.dataset.linkedSentIdx;
          delete node.dataset.start;
          delete node.dataset.end;
        });
      }
      return body;
    };

    const originTipText = isDedicatedMicro
      ? '考场原段对照（本轨已配微缩专配朗读；如需逐句听原段录音请切回轨道一）：'
      : '考场原段（点击任意句跳播原录音）：';

    const t1PlainLen = Math.max(getPlainZhLen(item.track1 && item.track1.text), item.track1 && item.track1.char_count ? Number(item.track1.char_count) : 0, 1);
    const microChars = rm.is_noun_collection
      ? (rm.sections || []).reduce((acc, s) => acc + getPlainZhLen(s.s1) + getPlainZhLen(s.s2) + getPlainZhLen(s.s3), 0)
      : getPlainZhLen(rm.intro) + getPlainZhLen(rm.conclusion) + (rm.sections || []).reduce((acc, s) => acc + (s.steps || []).reduce((a2, st) => a2 + getPlainZhLen(st[1]), 0), 0);
    const compPct = Math.round((microChars * 100) / t1PlainLen);
    const ratioDesc = rm.is_noun_collection
      ? `共 ${(rm.sections || []).length} 题 · ①时空界定 → ②核心特质 → ③文学史定位`
      : `原文 ${t1PlainLen} 字 → 逻辑微缩 ${microChars} 字（微缩率 ${compPct}%）`;

    const wrap = document.createElement('div');
    wrap.className = 'paper-track2-wrap relay-track2-wrap';

    const chainHtml = (Array.isArray(rm.chain_nodes) && rm.chain_nodes.length > 0)
      ? rm.chain_nodes.map((node, idx, arr) => {
          const numBadge = String(idx + 1).padStart(2, '0');
          const chip = `<button type="button" class="relay-chain-node relay-chain-node-v4" data-jump-sec="${idx}">
            <span class="rcn-head"><span class="rcn-num">${numBadge}</span><span class="rcn-role">${node.role || ''}</span></span>
            <span class="rcn-core">${node.core || ''}</span>
          </button>`;
          const trans = (idx < arr.length - 1)
            ? `<div class="relay-mm-edge" aria-hidden="true">
                ${node.trans ? `<span class="relay-mm-why">${node.trans}</span>` : ''}
                <svg class="relay-mm-arrow-h" viewBox="0 0 24 12" width="22" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="6" x2="20" y2="6"/><polyline points="15 2 20 6 15 10"/></svg>
                <svg class="relay-mm-arrow-v" viewBox="0 0 12 20" width="11" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="2" x2="6" y2="17"/><polyline points="2 13 6 17 10 13"/></svg>
              </div>`
            : '';
          return chip + trans;
        }).join('')
      : (rm.logic_chain || []).map((label, idx, arr) =>
          `<button type="button" class="relay-chain-node" data-jump-sec="${idx}"><span class="rcn-num">${String(idx + 1).padStart(2, '0')}</span> ${label}</button>${idx < arr.length - 1 ? '<span class="relay-chain-arrow">→</span>' : ''}`
        ).join('');

    const hookHtml = rm.narrative_hook ? renderRelaySlotHtml(slotMap, 'hook', rm.narrative_hook) : '';
    const guardHtmlRaw = rm.guard ? renderRelaySlotHtml(slotMap, 'guard', rm.guard) : '';
    const guardHtml = guardHtmlRaw.replace(/(^|<span[^>]*>)防混[：:]\s*/, '$1');
    const toolDiagramHtml = buildRelayToolDiagramHtml(item.id);
    const hookLabelText = rm.is_noun_collection ? '记忆串线' : '记忆串讲';

    wrap.innerHTML = `
      <div class="exam-spec-banner relay-spec-banner">
        <div class="spec-chip relay-chip-primary">
          <svg fill="none" height="14" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" width="14"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
          <span>逻辑微缩导图版</span>
        </div>
        <div class="spec-chip chip-type"><span>${rm.is_noun_collection ? '三栏名解速记' : '结构接力微缩'}</span></div>
        <div class="spec-chip chip-score"><span>${isDedicatedMicro ? '龙安朗96k逐句点读' : '原段点读对照'}</span></div>
      </div>
      <div class="exam-title-box relay-title-box">
        <div class="relay-title-top">
          <span class="title-seal relay-title-seal">${item.level || 'T0'} · 逻辑微缩</span>
          <span class="relay-ratio-pill">${ratioDesc}</span>
        </div>
        <h2 class="exam-title-h2">${slotMap.has('title') ? renderRelaySlotHtml(slotMap, 'title', item.title || '') : (item.title || '')}</h2>
      </div>
      <div class="relay-chain-bar relay-mindmap-card is-collapsed">
        <div class="relay-chain-head relay-mm-toggle-head" role="button" tabindex="0" aria-expanded="false">
          <span class="relay-mm-head-title">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.5 11.2 15.6 6.8M8.5 12.8l7.1 4.4"/></svg>
            <span>因果逻辑导图</span>
          </span>
          <span class="relay-mm-head-right">
            <span class="relay-chain-count">共 ${(rm.sections || []).length} ${rm.is_noun_collection ? '题' : '脉接力'}</span>
            <svg class="relay-mm-chev" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
          </span>
        </div>
        <div class="relay-mm-collapsible">
          <div class="relay-mm-root-row">
            <span class="relay-mm-root-pill">${item.author ? `${item.author} · ` : ''}${item.topic || item.title || ''}</span>
          </div>
          <div class="relay-chain-nodes relay-mm-flow">${chainHtml}</div>
          ${toolDiagramHtml}
          ${rm.narrative_hook ? `<div class="relay-narrative-hook"><span class="rnh-tag">${hookLabelText}</span><span>${hookHtml}</span></div>` : ''}
          ${rm.guard ? `<div class="relay-guard-strip">
            <span class="relay-guard-tag">防混</span>
            <span>${guardHtml}</span>
          </div>` : ''}
        </div>
      </div>
      <div class="relay-toolbar" role="toolbar" aria-label="接力微缩背诵模式">
        <div class="relay-seg-group">
          <button type="button" class="relay-seg-btn" data-relay-mode="full">全显顺读</button>
          <button type="button" class="relay-seg-btn" data-relay-mode="pile">看桩背例</button>
          <button type="button" class="relay-seg-btn" data-relay-mode="reverse">看例反推</button>
          <button type="button" class="relay-seg-btn" data-relay-mode="kw">只看红词</button>
        </div>
        <button type="button" class="relay-glue-toggle">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
          <span>追问胶水</span>
        </button>
      </div>
    `;

    const usedBlocks = new Set();

    // 引论卡片（PDF 左页“引”标 + 对照原段）
    if (rm.intro) {
      usedBlocks.add(0);
      const introCard = document.createElement('article');
      introCard.className = 'logic-block-card relay-bookend-card';
      const introHtml = renderRelaySlotHtml(slotMap, 'intro', rm.intro);
      introCard.innerHTML = `
        <div class="logic-block-title" style="display:none;"><h3>【引论 · 总起微缩】</h3></div>
        <div class="relay-bookend-head">
          <span class="relay-bookend-label">
            <span class="relay-bookend-gutter">引</span>
            <span>总起微缩（破题立意）</span>
          </span>
          <button type="button" class="relay-mini-btn relay-origin-toggle">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>
            <span>对照原段</span>
          </button>
        </div>
        <div class="relay-sent relay-bookend-sent">${introHtml}</div>
        <div class="relay-origin-drawer">
          <div class="relay-origin-body">
            <div class="relay-origin-tip">${originTipText}</div>
          </div>
        </div>
      `;
      const ob0 = extractOriginBody(0);
      if (ob0) introCard.querySelector('.relay-origin-body').appendChild(ob0);
      wrap.appendChild(introCard);
    }

    // 主体各分论点接力卡
    (rm.sections || []).forEach((sec, idx) => {
      const bIdx = sec.block_idx !== undefined ? sec.block_idx : (idx + 1);
      usedBlocks.add(bIdx);
      const card = document.createElement('article');
      card.className = 'logic-block-card relay-flow-card';
      card.id = `relay-sec-${idx}`;
      const numStr = String(idx + 1).padStart(2, '0');
      const secTitleHtmlRaw = renderRelaySlotHtml(slotMap, `sec${idx}_title`, sec.title || '');
      const secTitleHtml = secTitleHtmlRaw.replace(/(^|<span[^>]*>)\d{1,2}\s*[·.]\s*/, '$1');
      card.innerHTML = `
        <div class="logic-block-title">
          <div class="relay-flow-head-left">
            <span class="relay-sec-num">${numStr}</span>
            <h3>${secTitleHtml}</h3>
            ${sec.count_hook ? `<span class="relay-count-pill">[${sec.count_hook}]</span>` : ''}
          </div>
          <div class="relay-card-actions">
            <button type="button" class="relay-mini-btn relay-origin-toggle">
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>
              <span>对照原段</span>
            </button>
            <button type="button" class="relay-mini-btn relay-card-audio-btn">
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
              <span>听本段</span>
            </button>
          </div>
        </div>
        ${buildRelaySpineHtml(sec, true, rm.roles, slotMap, idx, Boolean(rm.is_noun_collection))}
        <div class="relay-origin-drawer">
          <div class="relay-origin-body">
            <div class="relay-origin-tip">${originTipText}</div>
          </div>
        </div>
      `;
      const ob = extractOriginBody(bIdx);
      if (ob) card.querySelector('.relay-origin-body').appendChild(ob);
      wrap.appendChild(card);

      if (sec.next_q) {
        const inter = document.createElement('div');
        inter.className = 'relay-inter-glue';
        inter.innerHTML = `
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>
          <span>${sec.next_q}</span>
        `;
        wrap.appendChild(inter);
      }
    });

    // 结语卡片（PDF 左页“结”标）
    if (rm.conclusion) {
      const conclIdx = origBlocks.length - 1;
      const conclCard = document.createElement('article');
      conclCard.className = 'logic-block-card relay-bookend-card';
      const conclHtml = renderRelaySlotHtml(slotMap, 'concl', rm.conclusion);
      conclCard.innerHTML = `
        <div class="logic-block-title" style="display:none;"><h3>【结语 · 总结升华】</h3></div>
        <div class="relay-bookend-head">
          <span class="relay-bookend-label">
            <span class="relay-bookend-gutter">结</span>
            <span>结语微缩（史位升华）</span>
          </span>
          <button type="button" class="relay-mini-btn relay-origin-toggle">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>
            <span>对照原段</span>
          </button>
        </div>
        <div class="relay-sent relay-bookend-sent">${conclHtml}</div>
        <div class="relay-origin-drawer">
          <div class="relay-origin-body">
            <div class="relay-origin-tip">${originTipText}</div>
          </div>
        </div>
      `;
      if (conclIdx >= 0 && !usedBlocks.has(conclIdx)) {
        const obLast = extractOriginBody(conclIdx);
        if (obLast) conclCard.querySelector('.relay-origin-body').appendChild(obLast);
      }
      wrap.appendChild(conclCard);
    }

    if ((Array.isArray(rm.drills) && rm.drills.length) || (rm.exam_variants && Array.isArray(rm.exam_variants.cases))) {
      const hasBoth = Boolean(Array.isArray(rm.drills) && rm.drills.length && rm.exam_variants && Array.isArray(rm.exam_variants.cases) && rm.exam_variants.cases.length);
      const footerBox = document.createElement('div');
      footerBox.className = `relay-v4-footer${hasBoth ? ' has-two-cols' : ''}`;
      let fHtml = '';
      if (Array.isArray(rm.drills) && rm.drills.length) {
        fHtml += `<section class="relay-drills-card">
          <div class="relay-footer-head"><span>合书闭眼抽查（${rm.drills.length} 问自检）</span></div>
          <div class="relay-footer-list">${rm.drills.map((d, di) => `<div class="relay-footer-item">${renderRelaySlotHtml(slotMap, `drill${di}`, d)}</div>`).join('')}</div>
        </section>`;
      }
      if (rm.exam_variants && Array.isArray(rm.exam_variants.cases) && rm.exam_variants.cases.length) {
        fHtml += `<section class="relay-variants-card">
          <div class="relay-footer-head"><span>西华师大真题考法变式与衍生拆解</span>${rm.exam_variants.freq ? `<span class="relay-freq-badge">${rm.exam_variants.freq}</span>` : ''}</div>
          <div class="relay-footer-list">${rm.exam_variants.cases.map(c => `<div class="relay-footer-item">${highlightRelayQuotes(c)}</div>`).join('')}</div>
        </section>`;
      }
      footerBox.innerHTML = fHtml;
      wrap.appendChild(footerBox);
    }

    el.paperContent.appendChild(wrap);
    applyRelayModeClasses(wrap);

    // 交互事件绑定（阻止冒泡避免触发整卡点读）
    wrap.querySelectorAll('.relay-chain-node').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const jumpIdx = btn.dataset.jumpSec;
        const target = document.getElementById(`relay-sec-${jumpIdx}`);
        wrap.querySelectorAll('.relay-chain-node').forEach(n => n.classList.toggle('mm-node-active', n === btn));
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    wrap.querySelectorAll('.relay-seg-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.relayMode = btn.dataset.relayMode || 'full';
        try { localStorage.setItem('kaoyan_relay_mode', state.relayMode); } catch (err) {}
        applyRelayModeClasses(wrap);
      });
    });

    const mmHead = wrap.querySelector('.relay-mm-toggle-head');
    if (mmHead) {
      mmHead.addEventListener('click', (e) => {
        e.stopPropagation();
        const card = mmHead.closest('.relay-mindmap-card');
        if (!card) return;
        const collapsed = card.classList.toggle('is-collapsed');
        mmHead.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      });
    }

    wrap.querySelectorAll('.kw-red, .cloze, .stream-kw').forEach(kw => {
      kw.addEventListener('click', (e) => {
        if (state.clozeMode !== 'off') return;
        e.stopPropagation();
        e.preventDefault();
        kw.classList.toggle('solo-masked');
      });
    });

    const glueBtn = wrap.querySelector('.relay-glue-toggle');
    if (glueBtn) {
      glueBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.relayShowGlue = !state.relayShowGlue;
        try { localStorage.setItem('kaoyan_relay_glue', state.relayShowGlue ? '1' : '0'); } catch (err) {}
        applyRelayModeClasses(wrap);
      });
    }

    wrap.querySelectorAll('.relay-sent[data-relay-step]').forEach(sEl => {
      sEl.addEventListener('click', (e) => {
        if (sEl.classList.contains('masked')) {
          e.stopPropagation();
          sEl.classList.remove('masked');
        }
      });
    });

    wrap.querySelectorAll('.relay-origin-toggle').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const card = btn.closest('.logic-block-card');
        const body = card ? card.querySelector('.relay-origin-body') : null;
        if (body) {
          const isOpen = body.classList.toggle('open');
          btn.classList.toggle('active', isOpen);
        }
      });
    });

    wrap.querySelectorAll('.relay-card-audio-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const card = btn.closest('.logic-block-card');
        const sents = card ? getCardTimedSentences(card) : [];
        if (sents.length > 0) {
          const first = sents[0];
          const lidx = first.dataset.linkedSentIdx !== undefined ? parseInt(first.dataset.linkedSentIdx, 10) : NaN;
          const idx = first.dataset.sentIdx !== undefined ? parseInt(first.dataset.sentIdx, 10) : lidx;
          if (!isNaN(idx) && state.activeSentences && state.activeSentences[idx]) {
            seekToSentence(idx, state.activeSentences[idx].start);
            return;
          }
          const st = parseFloat(first.dataset.start);
          if (!isNaN(st)) {
            seekToSentence(first.dataset.sentId || 0, st);
          }
        }
      });
    });
  }

  function setupTrack1OutlineAndSoloCloze() {
    if (!el.paperContent) return;
    const cards = Array.from(el.paperContent.querySelectorAll('.exam-section-card'));
    if (cards.length > 0) {
      let outlineOn = false;
      try { outlineOn = localStorage.getItem('t1_outline_only_mode') === '1'; } catch (_) {}
      el.paperContent.classList.toggle('t1-outline-only', outlineOn);

      const bar = document.createElement('div');
      bar.className = 't1-outline-bar';
      bar.innerHTML = `
        <span class="t1-outline-hint">共 ${cards.length} 个核心板块 · 点击红字可单点遮盖自测</span>
        <button type="button" class="t1-outline-toggle-btn ${outlineOn ? 'is-active' : ''}" id="btnT1OutlineOnly">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>
          <span>${outlineOn ? '展开全文' : '仅看论点'}</span>
        </button>
      `;
      const insertAfter = el.paperContent.querySelector('.relay-t1-chain-bar') || el.paperContent.querySelector('.exam-title-box');
      if (insertAfter) {
        insertAfter.insertAdjacentElement('afterend', bar);
      } else {
        el.paperContent.prepend(bar);
      }

      const toggleBtn = bar.querySelector('#btnT1OutlineOnly');
      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const isNowOutline = el.paperContent.classList.toggle('t1-outline-only');
        toggleBtn.classList.toggle('is-active', isNowOutline);
        const lbl = toggleBtn.querySelector('span');
        if (lbl) lbl.textContent = isNowOutline ? '展开全文' : '仅看论点';
        if (!isNowOutline) {
          cards.forEach(c => c.classList.remove('t1-card-open', 't1-tts-open'));
        }
        try { localStorage.setItem('t1_outline_only_mode', isNowOutline ? '1' : '0'); } catch (_) {}
      });

      cards.forEach(card => {
        const hdr = card.querySelector('.section-card-header');
        if (!hdr) return;
        hdr.addEventListener('click', (e) => {
          if (!el.paperContent.classList.contains('t1-outline-only')) return;
          if (e.target.closest('.card-relay-btn, .card-ai-btn, button')) return;
          e.stopPropagation();
          card.classList.toggle('t1-card-open');
        });
      });
    }

    el.paperContent.querySelectorAll('.kw-red, .cloze, .stream-kw').forEach(kw => {
      kw.addEventListener('click', (e) => {
        if (state.clozeMode !== 'off') return;
        e.stopPropagation();
        e.preventDefault();
        kw.classList.toggle('solo-masked');
      });
    });
  }

  function enhanceTrack1WithRelayHelpers(item) {
    const rm = item && item.relay_micro;
    if (!rm || !el.paperContent) return;

    // 1. 顶部默认折叠的轻量逻辑链速览条（绝不剧透正文）
    const anchor = el.paperContent.querySelector('.exam-title-box') || el.paperContent.querySelector('.exam-spec-banner');
    if (anchor && (rm.logic_chain || []).length > 0) {
      const chainBar = document.createElement('div');
      chainBar.className = 'relay-t1-chain-bar';
      const secList = rm.sections || [];
      const nodesHtml = rm.logic_chain.map((n, i, arr) => {
        const jumpIdx = (secList[i] && secList[i].block_idx !== undefined) ? secList[i].block_idx : (rm.intro ? i + 1 : i);
        return `<span class="relay-chain-node" data-t1-jump="${jumpIdx}">${i + 1}. ${n}</span>${i < arr.length - 1 ? '<span class="relay-chain-arrow">→</span>' : ''}`;
      }).join('');
      chainBar.innerHTML = `
        <button type="button" class="relay-t1-chain-toggle">
          <span style="display:inline-flex;align-items:center;gap:6px;">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
            <span>逻辑链速览（卡壳时点击展开 · 共 ${rm.logic_chain.length} 步）</span>
          </span>
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
        <div class="relay-t1-chain-body">
          <div class="relay-chain-nodes">${nodesHtml}</div>
          ${rm.guard ? `<div class="relay-guard-strip" style="margin-top:8px;"><span>${rm.guard}</span></div>` : ''}
        </div>
      `;
      anchor.insertAdjacentElement('afterend', chainBar);
      chainBar.querySelector('.relay-t1-chain-toggle').addEventListener('click', (e) => {
        e.stopPropagation();
        chainBar.classList.toggle('open');
      });
      const t1CardsAll = el.paperContent.querySelectorAll('.exam-section-card');
      chainBar.querySelectorAll('[data-t1-jump]').forEach(chip => {
        chip.addEventListener('click', (e) => {
          e.stopPropagation();
          const idx = parseInt(chip.dataset.t1Jump, 10);
          if (t1CardsAll[idx]) t1CardsAll[idx].scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      });
    }

    // 2. 各分论点卡片右上角注入“接力3句”就地提示按钮（仅展当前段 3 句，不剧透他段）
    const t1Cards = el.paperContent.querySelectorAll('.exam-section-card');
    (rm.sections || []).forEach((sec, idx) => {
      const cardIdx = sec.block_idx !== undefined ? sec.block_idx : (idx + 1);
      const card = t1Cards[cardIdx];
      if (!card) return;
      const header = card.querySelector('.section-card-header');
      if (!header) return;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'card-relay-btn';
      btn.title = '查看本段“三句接力”速记骨架';
      btn.innerHTML = `
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
        <span>接力3句</span>
      `;
      header.appendChild(btn);

      const drawer = document.createElement('div');
      drawer.className = 'relay-t1-drawer';
      drawer.innerHTML = `
        <div class="relay-t1-drawer-head">
          <span>本段三句接力提示</span>
          <span>可切至轨道二完整练习</span>
        </div>
        ${buildRelaySpineHtml(sec, false, rm.roles)}
      `;
      header.insertAdjacentElement('afterend', drawer);

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = drawer.classList.toggle('open');
        btn.classList.toggle('active', isOpen);
      });
    });
  }

  function formatSentenceHtml(text) {
    return text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  }

  function seekToSentence(sentIdxOrId, startTime, options = {}) {
    cancelLoopGapWait();
    const forceScroll = Boolean(options && options.forceScroll);
    if ((!state.activeSentences || state.activeSentences.length === 0) && el.paperContent) {
      try {
        const extracted = extractSentencesFromDOM();
        if (extracted && extracted.length > 0) {
          state.activeSentences = sanitizeSentences(extracted);
          stampSentenceIndices();
        }
      } catch (e) {}
    }

    let exactTime = typeof startTime === 'number' && !isNaN(startTime) ? startTime : 0;
    let targetSent = null;
    let targetIdx = -1;

    if (state.activeSentences && state.activeSentences.length > 0) {
      const len = state.activeSentences.length;

      // 1. 若传入严格 0-based 整数索引，直接按下标精准读取 state.activeSentences[idx]
      // 彻底消除 1-based id 与 0-based idx 在 findIndex 中的碰撞错位！
      if (typeof sentIdxOrId === 'number' && Number.isInteger(sentIdxOrId) && sentIdxOrId >= 0 && sentIdxOrId < len) {
        targetIdx = sentIdxOrId;
        targetSent = state.activeSentences[sentIdxOrId];
      } else if ((sentIdxOrId === null || sentIdxOrId === undefined || sentIdxOrId === '' || sentIdxOrId === -1) && typeof startTime === 'number' && !isNaN(startTime)) {
        const byTimeIdx = findActiveSentenceIndex(Math.max(0, startTime + 0.01));
        if (byTimeIdx >= 0 && byTimeIdx < len) {
          targetIdx = byTimeIdx;
          targetSent = state.activeSentences[byTimeIdx];
        }
      } else {
        const rawStr = String(sentIdxOrId).trim();
        const isPureDigits = /^\d+$/.test(rawStr);
        const parsed = isPureDigits ? parseInt(rawStr, 10) : NaN;
        const matchIdx = state.activeSentences.findIndex(s =>
          String(s.id) === String(sentIdxOrId) ||
          (s.domId && String(s.domId) === String(sentIdxOrId))
        );
        if (isPureDigits && typeof startTime === 'number' && !isNaN(startTime) && !isNaN(parsed) && parsed >= 0 && parsed < len) {
          const parsedSent = state.activeSentences[parsed];
          const matchedSent = matchIdx !== -1 ? state.activeSentences[matchIdx] : null;
          if (Math.abs((parsedSent.start || 0) - startTime) <= 0.15 && (!matchedSent || Math.abs((matchedSent.start || 0) - startTime) > 0.15)) {
            targetIdx = parsed;
            targetSent = parsedSent;
          }
        }
        if (!targetSent && matchIdx !== -1) {
          targetIdx = matchIdx;
          targetSent = state.activeSentences[matchIdx];
        } else if (!targetSent) {
          const fallbackParsed = parseInt(sentIdxOrId, 10);
          if (!isNaN(fallbackParsed) && fallbackParsed >= 0 && fallbackParsed < len) {
            targetIdx = fallbackParsed;
            targetSent = state.activeSentences[fallbackParsed];
          }
        }
      }

      if (targetSent) {
        const partMap = getTrack2SlotPartMap();
        if (partMap.size > 0) {
          const clickedPart = partMap.get(String(targetSent.id)) || '';
          if (clickedPart && !TRACK2_BODY_PARTS.has(clickedPart)) {
            track2ManualExtraSpan = {
              partGroup: (clickedPart === 'title' || clickedPart === 'hook') ? 'prefix' : 'suffix'
            };
          } else {
            track2ManualExtraSpan = null;
            track2PrefixSkipped = true;
          }
        } else {
          track2ManualExtraSpan = null;
        }
        if (state.playMode === 'range' && hasValidRangeSelection() && targetIdx !== -1) {
          const rs = state.rangeSelection;
          if (targetIdx < rs.startIdx || targetIdx > rs.endIdx) {
            clearRangeLoop(true);
            showToast('已点击区间外分句，恢复顺序播放', 1800);
          }
        }
        state.currentSentIndex = targetIdx;
        state.loopCount = 0;
        if (typeof targetSent.start === 'number' && !isNaN(targetSent.start)) {
          exactTime = targetSent.start;
        }
      }
    }

    // 精准定位目标时刻：以权威起始时间为基准，绝不随意提前减去负偏移导致播放到前一句
    const targetTime = Math.max(0, exactTime);
    if (currentFrameworkSections.length > 0) {
      const matchedSecIdx = findSectionIndexAtTime(targetTime);
      if (matchedSecIdx !== -1) {
        currentActiveSectionIndex = matchedSecIdx;
      }
    }

    if (!hasAudioSource()) {
      isLoopSeeking = false;
      if (loopSeekTimer) { clearTimeout(loopSeekTimer); loopSeekTimer = null; }
      if (forceScroll && (targetIdx !== -1 || targetSent || (sentIdxOrId !== null && sentIdxOrId !== undefined && sentIdxOrId !== ''))) {
        highlightSentence(targetIdx !== -1 ? targetIdx : (targetSent ? targetSent.idx : sentIdxOrId), { forceScroll: true });
      }
      showToast('当前内容为纯文本导学，无伴读音频', 2000);
      return;
    }

    highlightSentence(targetIdx !== -1 ? targetIdx : (targetSent ? targetSent.idx : sentIdxOrId), { forceScroll });
    updateHUDDisplay(targetTime);

    manualSeekEpoch++;
    clearPendingSeek(true);

    if (targetIdx !== -1) {
      lastClickedSentGuard = { idx: targetIdx, time: targetTime, until: Date.now() + 900 };
    } else {
      lastClickedSentGuard = null;
    }

    // 严密防重入与防漂移寻音锁：在寻音真实落地前锁定当前句指针，杜绝慢网/Safari 重置至 0 秒覆盖高亮
    isLoopSeeking = true;
    lastSeekTs = Date.now();
    if (loopSeekTimer) clearTimeout(loopSeekTimer);
    loopSeekTimer = setTimeout(() => {
      isLoopSeeking = false;
    }, 4000);

    const applySeek = () => {
      try {
        setAudioPosition(targetTime);
      } catch (err) {
        console.warn('Seek error:', err);
      }
    };

    if (!hasAudioSource()) {
      isLoopSeeking = false;
      if (loopSeekTimer) { clearTimeout(loopSeekTimer); loopSeekTimer = null; }
      showToast('当前内容为纯文本导学，无伴读音频', 2000);
      return;
    }

    const myToken = ++seekToken;
    const myGen = audioTrackGen;
    const mySrc = audio.getAttribute('src') || audio.src || '';
    if (state.rangeSelection) state.rangeSelection.completed = false;
    const isCurrentSeekValid = () => (
      myGen === audioTrackGen &&
      myToken === seekToken &&
      (!mySrc || (audio.getAttribute('src') || audio.src || '') === mySrc)
    );
    const seekIdx = targetIdx !== -1 ? targetIdx : (targetSent ? targetSent.idx : -1);
    pendingSeekTarget = {
      token: myToken,
      time: targetTime,
      idx: seekIdx,
      startedAt: Date.now(),
      mutedForSeek: false
    };
    pendingSeekTimer = setTimeout(() => {
      if (pendingSeekTarget && pendingSeekTarget.token === myToken) {
        clearPendingSeek(true);
        isLoopSeeking = false;
      }
    }, 4200);

    const settlePendingIfLanded = () => {
      if (!pendingSeekTarget || pendingSeekTarget.token !== myToken) return false;
      if (Math.abs(audio.currentTime - targetTime) <= 0.45 && audio.readyState >= 2 && !audio.seeking) {
        clearPendingSeek(true);
        isLoopSeeking = false;
        if (loopSeekTimer) { clearTimeout(loopSeekTimer); loopSeekTimer = null; }
        return true;
      }
      return false;
    };

    const playAndEnforceTarget = () => {
      if (!isCurrentSeekValid()) return;
      ensureAudioContextWarmed();
      userPausedExplicitly = false;
      if (audio.paused) {
        // 慢网或大跨度跳转时暂静音并在同步手势内起音，到位即恢复有声，杜绝首音重复/口吃；iOS/锁屏或后台严禁静音以保 OS 音频会话
        if (!document.hidden && !isIOSLikeEnv() && (audio.readyState < 2 || (audio.seeking && Math.abs((audio.currentTime || 0) - targetTime) > 0.08)) && targetTime >= 0 && pendingSeekTarget && pendingSeekTarget.token === myToken) {
          pendingSeekTarget.mutedForSeek = true;
          setInternalMuteLock('pendingSeek', 3800);
        }
        markResumingPlayback(1000);
        const playPromise = audio.play();
        if (playPromise !== undefined) {
          playPromise.then(() => {
            if (!isCurrentSeekValid()) return;
            if (audio.readyState >= 1 && !audio.seeking && (Date.now() - (pendingSeekTarget ? pendingSeekTarget.startedAt : 0) > 120) && Math.abs(audio.currentTime - targetTime) > 0.25) {
              applySeek();
            }
            settlePendingIfLanded();
          }).catch(e => {
            if (pendingSeekTarget && pendingSeekTarget.token === myToken && pendingSeekTarget.mutedForSeek) {
              releaseInternalMuteLock('pendingSeek');
              pendingSeekTarget.mutedForSeek = false;
            }
            if (e && e.name === 'AbortError' && isCurrentSeekValid() && !audio.error) {
              const onRetryReady = () => {
                audio.removeEventListener('canplay', onRetryReady);
                audio.removeEventListener('loadeddata', onRetryReady);
                if (!isCurrentSeekValid() || !audio.paused || audio.error) return;
                if (audio.readyState >= 1 && Math.abs((audio.currentTime || 0) - targetTime) > 0.25) {
                  applySeek();
                }
                audio.play().catch(() => { clearResumingPlayback(); });
              };
              if (audio.readyState >= 2) {
                onRetryReady();
              } else {
                audio.addEventListener('canplay', onRetryReady, { once: true });
                audio.addEventListener('loadeddata', onRetryReady, { once: true });
              }
              return;
            }
            clearResumingPlayback();
            console.log('Audio play failed:', e);
          });
        }
      } else {
        settlePendingIfLanded();
      }
    };

    if (audio.error) {
      const curSrc = audio.getAttribute('src') || audio.src;
      if (curSrc) {
        try {
          audio.src = curSrc;
          audio.load();
        } catch (e) {}
      }
    }

    if (audio.readyState >= 1) {
      applySeek();
      playAndEnforceTarget();
    } else {
      const cleanupReadyListeners = () => {
        audio.removeEventListener('loadedmetadata', onReadySeekAndPlay);
        audio.removeEventListener('canplay', onReadySeekAndPlay);
        if (activeSeekListeners === onReadySeekAndPlay) {
          activeSeekListeners = null;
        }
      };
      const onReadySeekAndPlay = () => {
        if (!isCurrentSeekValid()) {
          cleanupReadyListeners();
          return;
        }
        if (audio.readyState >= 1) {
          applySeek();
        }
        playAndEnforceTarget();
        if (audio.readyState >= 2) {
          cleanupReadyListeners();
        }
      };
      detachActiveSeekListeners();
      activeSeekListeners = onReadySeekAndPlay;
      audio.addEventListener('loadedmetadata', onReadySeekAndPlay);
      audio.addEventListener('canplay', onReadySeekAndPlay);
      if (audio.paused && audio.networkState === 0) {
        audio.load();
      }
      // iOS WebKit PWA 必须在用户点击手势同一调用栈内触发 play() 才能激活音频权限
      playAndEnforceTarget();
    }
  }

  let lastScrollTs = 0;

  // 工业级严格区间对齐引擎 (结合 syncOffset 前瞻补偿与句末物理边界收敛，杜绝句间静音/倍速抢跳)
  function findActiveSentenceIndex(currentTime) {
    const sents = state.activeSentences;
    if (!sents || sents.length === 0) return -1;
    const len = sents.length;
    const rawOffset = (typeof state.syncOffset === 'number' && !isNaN(state.syncOffset)) ? state.syncOffset : 0.15;
    const rate = Math.max(0.8, Math.min(2.5, Number((typeof audio !== 'undefined' && audio && audio.playbackRate) || (state && state.speed) || 1)));
    const effectiveOffset = Math.min(rawOffset, 0.08 * Math.min(rate, 1.5));
    const t = Math.max(0, currentTime + effectiveOffset);

    const firstStart = typeof sents[0].start === 'number' ? sents[0].start : parseFloat(sents[0].start || 0);
    const isXutaoBounded = state.currentSubject === 'pol' && (state.polSubMode === 'xutao16' || state.polSubMode === 'sprint5');
    if (t < firstStart) {
      if (isXutaoBounded && firstStart > 1.5 && t < firstStart - 0.1) return -1;
      return 0;
    }

    // 二分查找满足 sents[i].start <= t 的最大索引 i
    let low = 0;
    let high = len - 1;
    let ans = 0;

    while (low <= high) {
      const mid = (low + high) >> 1;
      const mStart = typeof sents[mid].start === 'number' ? sents[mid].start : parseFloat(sents[mid].start || 0);
      if (mStart <= t) {
        ans = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    // 若物理播放头仍在上一句发音区间内，或距下一句真实起音尚有较长句间静音，绝不提前抢跳
    while (ans > 0) {
      const prevSent = sents[ans - 1];
      const curSent = sents[ans];
      const prevEnd = typeof prevSent.end === 'number' ? prevSent.end : parseFloat(prevSent.end || 0);
      const curStart = typeof curSent.start === 'number' ? curSent.start : parseFloat(curSent.start || 0);
      const stillInPrev = isFinite(prevEnd) && prevEnd > 0 && currentTime < prevEnd - 0.02;
      const farBeforeNext = isFinite(curStart) && currentTime < curStart - 0.06;
      if (stillInPrev || farBeforeNext) {
        ans--;
      } else {
        break;
      }
    }

    if (isXutaoBounded) {
      const last = sents[len - 1];
      const lastEnd = typeof last.end === 'number' ? last.end : parseFloat(last.end || 0);
      if (lastEnd > 0 && currentTime > lastEnd + 0.35) {
        return -1;
      }
    }

    return ans;
  }

  function highlightSentence(target, options = {}) {
    const forceScroll = Boolean(options && options.forceScroll);
    if (target === null || target === undefined || target === '') {
      lastSpotlightEls.forEach(node => {
        if (node && node.classList) {
          node.classList.remove('active-spotlight');
          node.classList.remove('loop-sent-active');
        }
      });
      lastSpotlightEls = [];
      lastSpotlightEl = null;
      return;
    }

    let targetIdx = -1;
    let sentObj = null;

    if (state.activeSentences && state.activeSentences.length > 0) {
      const len = state.activeSentences.length;
      if (typeof target === 'number' && Number.isInteger(target) && target >= 0 && target < len) {
        targetIdx = target;
        sentObj = state.activeSentences[target];
      } else {
        const found = state.activeSentences.findIndex(s =>
          String(s.id) === String(target) ||
          (s.domId && String(s.domId) === String(target)) ||
          (s.idx !== undefined && String(s.idx) === String(target))
        );
        if (found !== -1) {
          targetIdx = found;
          sentObj = state.activeSentences[found];
        }
      }
    }

    let targetEl = null;
    const targetEls = [];
    const linkedEls = [];
    if (el.paperContent) {
      // 1. 绝对第一优先级：严格以 [data-sent-idx="${targetIdx}"] 查询（兼容政治跨块同句多节点联合高光）
      if (targetIdx !== -1) {
        el.paperContent.querySelectorAll(`[data-sent-idx="${targetIdx}"]`).forEach(n => {
          if (n && !targetEls.includes(n)) targetEls.push(n);
        });
        if (targetEls.length > 0) targetEl = targetEls[0];
      }
      // 2. 备用：按 sentObj.id 或 sentObj.domId 查询（排除 .t1-linked-sent 避免抢占主句锚点）
      if (!targetEl && sentObj) {
        if (sentObj.id !== undefined && sentObj.id !== null) {
          targetEl = el.paperContent.querySelector(`[data-sent-id="${sentObj.id}"]:not(.t1-linked-sent):not([data-linked-sent-idx]), [data-point-id="${sentObj.id}"]`);
        }
        if (!targetEl && sentObj.domId) {
          try {
            const escId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(String(sentObj.domId)) : String(sentObj.domId).replace(/([ #;?%&,.+*~\':"!^$[\]()=>|\/@])/g, '\\$1');
            targetEl = el.paperContent.querySelector(`#${escId}, [data-sent-id="${sentObj.domId}"]:not(.t1-linked-sent):not([data-linked-sent-idx])`);
          } catch (e) {}
        }
      }
      // 3. 备用：全局 getElementById 兜底
      if (!targetEl) {
        targetEl = el.paperContent.querySelector(`[data-sent-id="${target}"]:not(.t1-linked-sent):not([data-linked-sent-idx]), [data-point-id="${target}"]`);
      }
      if (!targetEl) {
        try {
          targetEl = document.getElementById(String(target));
        } catch (e) {}
      }

      // 4. 同步联动 Track 2 .gold-quote-box 考场原句区（[data-linked-sent-idx]）
      if (targetIdx !== -1) {
        el.paperContent.querySelectorAll(`[data-linked-sent-idx="${targetIdx}"]`).forEach(ln => {
          if (ln && ln !== targetEl && !targetEls.includes(ln) && !linkedEls.includes(ln)) {
            linkedEls.push(ln);
          }
        });
      }
    }

    const newSpotlightEls = [];
    if (targetEls.length > 0) {
      targetEls.forEach(n => newSpotlightEls.push(n));
    } else if (targetEl) {
      newSpotlightEls.push(targetEl);
    }
    linkedEls.forEach(ln => newSpotlightEls.push(ln));

    const isSameSet = newSpotlightEls.length > 0 &&
      newSpotlightEls.length === lastSpotlightEls.length &&
      newSpotlightEls.every((node, i) => node === lastSpotlightEls[i]);

    if (isSameSet) {
      const isLoopMode = state.playMode === 'sentence';
      newSpotlightEls.forEach(node => {
        if (isLoopMode) {
          node.classList.add('loop-sent-active');
        } else {
          node.classList.remove('loop-sent-active');
        }
      });
      if (!forceScroll) return;
    } else {
      lastSpotlightEls.forEach(node => {
        if (node && node.classList) {
          node.classList.remove('active-spotlight');
          node.classList.remove('loop-sent-active');
        }
      });
    }

    if (newSpotlightEls.length > 0) {
      if (!isSameSet) {
        const isLoopMode = state.playMode === 'sentence';
        if (state.polSubMode === 'sprint5' && el.paperContent) {
          el.paperContent.querySelectorAll('.sp-d-card.tts-card-active').forEach(c => c.classList.remove('tts-card-active'));
        }
        if (el.paperContent && el.paperContent.classList.contains('t1-outline-only')) {
          el.paperContent.querySelectorAll('.exam-section-card.t1-tts-open').forEach(c => c.classList.remove('t1-tts-open'));
        }
        newSpotlightEls.forEach(node => {
          if (state.polSubMode === 'sprint5') {
            const spCard = node.closest('.sp-d-card');
            if (spCard) spCard.classList.add('tts-card-active');
          }
          if (el.paperContent && el.paperContent.classList.contains('t1-outline-only')) {
            const secCard = node.closest('.exam-section-card');
            if (secCard) secCard.classList.add('t1-tts-open');
          }
          node.classList.add('active-spotlight');
          if (isLoopMode) {
            node.classList.add('loop-sent-active');
          }
        });
        lastSpotlightEls = newSpotlightEls;
        lastSpotlightEl = targetEl || newSpotlightEls[0];
      }

      // 视口舒适视线中心滑动追踪：保持高光处于屏幕黄金阅读线（vh * 0.40）；用户手动滑动后静默 7 秒并显示「回到当前句」胶囊
      const now = Date.now();
      const rate = (audio && audio.playbackRate > 0) ? audio.playbackRate : (state.speed || 1.0);
      const throttleInterval = Math.max(300, Math.round(700 / rate));
      if (forceScroll || (!isBodyScrollLocked() && now - state.lastUserScrollTime > 7000 && now - lastScrollTs > throttleInterval)) {
        const vh = window.innerHeight || 800;
        let scrollAnchorEl = targetEl || newSpotlightEls[0];
        let skipScroll = false;

        const isRecentLinkedClick = !forceScroll && lastLinkedClickInfo &&
          (now - lastLinkedClickInfo.ts < 1200) &&
          lastLinkedClickInfo.idx === targetIdx &&
          lastLinkedClickInfo.el &&
          lastLinkedClickInfo.el.isConnected;

        const isSameLinkedBoxContinuation = !forceScroll && !isRecentLinkedClick &&
          lastLinkedClickInfo &&
          (now - lastLinkedClickInfo.ts < 30000) &&
          lastLinkedClickInfo.box &&
          linkedEls.some(ln => ln.closest('.gold-quote-box') === lastLinkedClickInfo.box);

        if (isRecentLinkedClick) {
          scrollAnchorEl = lastLinkedClickInfo.el;
          const lRect = scrollAnchorEl.getBoundingClientRect();
          if (lRect.top >= 72 && lRect.bottom <= vh - 110) {
            skipScroll = true;
          }
        } else if (isSameLinkedBoxContinuation) {
          const boxLinkedEl = linkedEls.find(ln => ln.closest('.gold-quote-box') === lastLinkedClickInfo.box);
          if (boxLinkedEl) {
            scrollAnchorEl = boxLinkedEl;
            const lRect = scrollAnchorEl.getBoundingClientRect();
            if (lRect.top >= 72 && lRect.bottom <= vh - 110) {
              skipScroll = true;
            }
          }
        } else if (lastLinkedClickInfo && (now - lastLinkedClickInfo.ts >= 1200)) {
          lastLinkedClickInfo = null;
        }

        if (!skipScroll && scrollAnchorEl) {
          const rect = scrollAnchorEl.getBoundingClientRect();
          const idealTop = vh * 0.32;
          const delta = rect.top - idealTop;
          if (forceScroll || Math.abs(delta) > 50) {
            lastScrollTs = now;
            isProgrammaticScrolling = true;
            if (programmaticScrollTimer) clearTimeout(programmaticScrollTimer);
            programmaticScrollTimer = setTimeout(() => { isProgrammaticScrolling = false; }, 380);
            try {
              const mainStage = document.querySelector('.main-stage');
              const isStageScrollable = mainStage && mainStage.scrollHeight > mainStage.clientHeight;
              if (isStageScrollable) {
                mainStage.scrollBy({ top: delta, behavior: 'smooth' });
              } else {
                window.scrollBy({ top: delta, behavior: 'smooth' });
              }
            } catch (e) {
              try {
                scrollAnchorEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
              } catch (e2) {}
            }
          }
        }
      }
    } else {
      lastSpotlightEls = [];
      lastSpotlightEl = null;
    }

    if (currentFrameworkSections.length > 0 && currentActiveSectionIndex >= 0) {
      currentFrameworkSections.forEach((s, idx) => {
        if (s.cardEl) {
          s.cardEl.classList.toggle('loop-sec-active', idx === currentActiveSectionIndex && state.playMode === 'section');
        }
      });
    }
    if (typeof updateReturnActivePill === 'function') {
      updateReturnActivePill();
    }
  }

  function updateReturnActivePill() {
    const pill = document.getElementById('btnReturnActiveSent');
    if (!pill) return;
    if (isBodyScrollLocked() || !lastSpotlightEl || !lastSpotlightEl.isConnected || (!state.isPlaying && (!audio || (audio.currentTime || 0) < 0.2))) {
      pill.style.display = 'none';
      return;
    }
    const vh = window.innerHeight || 800;
    const rect = lastSpotlightEl.getBoundingClientRect();
    const isOutOfView = rect.bottom < 72 || rect.top > (vh - 108);
    pill.style.display = isOutOfView ? 'inline-flex' : 'none';
  }

  function switchTrackOrVoice(targetTrack = null) {
    if (state.currentSubject === 'pol') {
      if (state.polSubMode === 'xutao16') {
        const nextVoice = targetTrack === 1 ? 'anlang' : (targetTrack === 2 ? 'voice' : (state.polXtVoice === 'anlang' ? 'voice' : 'anlang'));
        if (nextVoice !== state.polXtVoice) {
          switchXutaoVoice(nextVoice, state.activeItem);
        }
        return;
      } else if (state.polSubMode === 'tuijie11') {
        showToast('当前为腿姐冲刺讲义伴读模式', 2000);
        return;
      } else if (state.polSubMode === 'sprint5') {
        showToast('当前为冲刺大题轨 · 苏一肖四速背听背模式', 2000);
        return;
      }
    }
    const nextTrack = (targetTrack === 1 || targetTrack === 2)
      ? targetTrack
      : (state.currentTrack === 1 ? 2 : 1);
    if (nextTrack !== state.currentTrack) {
      loadTrackData(nextTrack, state.isPlaying);
    }
  }

  function updateFloatingQuickStack() {
    const bar = document.getElementById('floatingTrackBar');
    if (!bar) return;
    if (isBodyScrollLocked() || !state.activeItem) {
      bar.hidden = true;
      return;
    }
    const trackWrap = el.trackTabs || document.querySelector('.track-switcher-wrap');
    const headerEl = document.querySelector('.app-header');
    const headerBottom = headerEl ? headerEl.getBoundingClientRect().bottom : 60;
    let headerScrolledOut = false;
    if (trackWrap) {
      const rect = trackWrap.getBoundingClientRect();
      headerScrolledOut = rect.height > 0 ? (rect.bottom < headerBottom + 4) : (getMainStageScrollTop() > 180);
    } else {
      headerScrolledOut = getMainStageScrollTop() > 180;
    }
    bar.hidden = !headerScrolledOut;

    const seg = document.getElementById('floatingTrackSeg');
    const b1 = document.getElementById('btnFloatTrack1');
    const b2 = document.getElementById('btnFloatTrack2');
    if (!seg || !b1 || !b2) return;

    if (state.currentSubject === 'pol' && (state.polSubMode === 'tuijie11' || state.polSubMode === 'sprint5')) {
      seg.style.display = 'none';
      return;
    }
    seg.style.display = 'inline-flex';
    if (state.currentSubject === 'pol' && state.polSubMode === 'xutao16') {
      b1.textContent = '龙安朗';
      b2.textContent = '徐涛';
      b1.classList.toggle('active', state.polXtVoice === 'anlang');
      b2.classList.toggle('active', state.polXtVoice !== 'anlang');
    } else if (state.currentSubject === 'en') {
      b1.textContent = '轨一 · 磨耳';
      b2.textContent = '轨二 · 拓展';
      b1.classList.toggle('active', state.currentTrack === 1);
      b2.classList.toggle('active', state.currentTrack === 2);
    } else {
      b1.textContent = '轨一';
      b2.textContent = '轨二';
      b1.classList.toggle('active', state.currentTrack === 1);
      b2.classList.toggle('active', state.currentTrack === 2);
    }
  }

  function updatePaperBottomPager() {
    const pager = document.getElementById('paperBottomPager');
    const prevBtn = document.getElementById('btnPaperPrev');
    const nextBtn = document.getElementById('btnPaperNext');
    const prevTitleEl = document.getElementById('paperPrevTitle');
    const nextTitleEl = document.getElementById('paperNextTitle');
    const indexEl = document.getElementById('paperPagerIndex');
    if (!pager || !prevBtn || !nextBtn || !prevTitleEl || !nextTitleEl || !indexEl) return;

    const list = getCurrentItemsList() || [];
    if (!state.activeItem || list.length === 0) {
      pager.hidden = true;
      return;
    }

    if (state.currentSubject === 'pol' && state.polSubMode === 'recite47' && state.currentTrack === 2 &&
        state.activeItem.track2 && Array.isArray(state.activeItem.track2.subCards) && state.activeItem.track2.subCards.length > 1) {
      const subCards = state.activeItem.track2.subCards;
      const curSubIdx = subCards.findIndex(c => c.cardId === state.polSubCardId);
      const itemIdx = list.findIndex(x => x && x.id === state.activeItemId);
      const hasPrevSub = curSubIdx > 0;
      const hasNextSub = curSubIdx >= 0 && curSubIdx < subCards.length - 1;
      const prevChapter = itemIdx > 0 ? list[itemIdx - 1] : null;
      const nextChapter = (itemIdx !== -1 && itemIdx < list.length - 1) ? list[itemIdx + 1] : null;
      pager.hidden = false;
      indexEl.textContent = `${curSubIdx >= 0 ? curSubIdx + 1 : 1} / ${subCards.length} 讲`;
      prevBtn.disabled = !hasPrevSub && !prevChapter;
      nextBtn.disabled = !hasNextSub && !nextChapter;
      prevTitleEl.textContent = hasPrevSub ? (subCards[curSubIdx - 1].title || '上一微考点') : (prevChapter ? prevChapter.title : '已是首篇');
      nextTitleEl.textContent = hasNextSub ? (subCards[curSubIdx + 1].title || '下一微考点') : (nextChapter ? nextChapter.title : '已是末篇');
      return;
    }

    const currIdx = list.findIndex(x => x && x.id === state.activeItemId);
    if (currIdx === -1) {
      pager.hidden = true;
      return;
    }
    pager.hidden = false;
    indexEl.textContent = `${currIdx + 1} / ${list.length}`;
    const prevItem = currIdx > 0 ? list[currIdx - 1] : null;
    const nextItem = currIdx < list.length - 1 ? list[currIdx + 1] : null;
    prevBtn.disabled = !prevItem;
    nextBtn.disabled = !nextItem;
    prevTitleEl.textContent = prevItem ? (prevItem.title || '上一篇') : '已是第一篇';
    nextTitleEl.textContent = nextItem ? (nextItem.title || '下一篇') : '已是最后一篇';
  }

  // ==========================================
  // 全息感知 (Now-Playing HUD)) 与骨架大纲核心引擎
  // ==========================================
  let currentFrameworkSections = [];
  let currentActiveSectionIndex = -1;

  function buildFrameworkIndex() {
    currentFrameworkSections = [];
    currentActiveSectionIndex = -1;

    if (!el.paperContent) return;

    // 政治 47 章背诵模式优先索引 .xt-part-box 与 .stream-card；英语大/小作文优先索引各自然段 .en-essay-para
    let cards = [];
    if (el.paperContent.querySelector('.xt-part-box')) {
      cards = Array.from(el.paperContent.querySelectorAll('.xt-part-box, .stream-card, .xt-day-point-card, .tj-handbook-card, .exam-section-card, .logic-block-card')).filter(c => c.classList.contains('xt-part-box') || !c.closest('.xt-part-box'));
    } else if (state.currentSubject === 'en' && el.paperContent.querySelector('.en-essay-para')) {
      cards = Array.from(el.paperContent.querySelectorAll('.en-essay-para'));
    } else {
      cards = Array.from(el.paperContent.querySelectorAll('.exam-section-card, .logic-block-card, section.exam-section-card, .xt-section, .xt-day-point-card, .stream-card, .tj-handbook-card, .sp-micro-card'));
    }
    
    cards.forEach((card, idx) => {
      const isPointCard = card.classList.contains('xt-day-point-card') && !!card.dataset.pointId;
      const cardSents = getCardTimedSentences(card);
      if (!isPointCard && cardSents.length === 0) {
        return;
      }
      const firstSent = cardSents.length > 0 ? cardSents[0] : null;
      const lastSent = cardSents.length > 0 ? cardSents[cardSents.length - 1] : null;
      let start = firstSent ? parseFloat(firstSent.dataset.start || 0) : 0;
      let end = lastSent ? parseFloat(lastSent.dataset.end || 0) : 0;
      let sentId = firstSent ? (firstSent.dataset.sentId ?? firstSent.dataset.sentIdx ?? firstSent.id) : null;

      const resolveActiveSentMatch = (node) => {
        if (!node || !state.activeSentences || state.activeSentences.length === 0) return null;
        const rawIdx = node.dataset.sentIdx !== undefined ? parseInt(node.dataset.sentIdx, 10) : NaN;
        const rawId = node.dataset.sentId || node.id;
        if (!isNaN(rawIdx)) {
          const byIdx = state.activeSentences.find(s => s.idx === rawIdx);
          if (byIdx) return byIdx;
        }
        if (rawId) {
          const byId = state.activeSentences.find(s => String(s.domId || '') === String(rawId) || String(s.id || '') === String(rawId));
          if (byId) return byId;
        }
        if (!isNaN(rawIdx)) {
          return state.activeSentences.find(s => s.id === rawIdx) || null;
        }
        return null;
      };

      // 权威时间戳映射：优先从 state.activeSentences 按 0-based idx 匹配，避免 807/706 的 1-based id 碰撞偏移
      const matchedFirst = resolveActiveSentMatch(firstSent);
      if (matchedFirst && typeof matchedFirst.start === 'number' && !isNaN(matchedFirst.start)) {
        start = matchedFirst.start;
        sentId = matchedFirst.idx !== undefined ? matchedFirst.idx : (matchedFirst.id || sentId);
      }
      const matchedLast = resolveActiveSentMatch(lastSent);
      if (matchedLast && typeof matchedLast.end === 'number' && !isNaN(matchedLast.end)) {
        end = matchedLast.end;
      }

      // 英语写作书信类：若首段前有称呼(salutation)，尾段后有落款(signoff)，自动吸纳进对应段落范围
      if (state.currentSubject === 'en' && card.classList.contains('en-essay-para')) {
        if (idx === 0) {
          const salutation = el.paperContent.querySelector('.en-letter-salutation-wrap .recite-sent');
          if (salutation && state.activeSentences) {
            const mSal = state.activeSentences.find(s => String(s.id) === String(salutation.dataset.sentId));
            if (mSal) {
              start = Math.min(start, mSal.start);
              sentId = mSal.id || sentId;
            }
          }
        }
        if (idx === cards.length - 1) {
          const signoff = el.paperContent.querySelector('.en-letter-signoff-wrap .recite-sent');
          if (signoff && state.activeSentences) {
            const mSign = state.activeSentences.find(s => String(s.id) === String(signoff.dataset.sentId));
            if (mSign) {
              end = Math.max(end, mSign.end);
            }
          }
        }
      }

      if (card.classList.contains('xt-day-point-card')) {
        const pId = card.dataset.pointId;
        const matchedPt = state.activeSentences ? state.activeSentences.find(s => String(s.id) === String(pId)) : null;
        if (matchedPt) {
          start = matchedPt.start;
          end = matchedPt.end;
          sentId = pId;
        }
      }

      let badge = '';
      let desc = '';
      
      const secBadgeEl = card.querySelector('.sec-badge');
      const secDescEl = card.querySelector('.sec-desc');
      const logicTitleEl = card.querySelector('.logic-block-title h3, h3');
      const qaBadgeEl = card.querySelector('.qa-badge');

      if (state.currentSubject === 'en' && card.classList.contains('en-essay-para')) {
        badge = `第 ${idx + 1} 自然段 · ${idx === 0 ? '首段破题' : (idx === cards.length - 1 ? '尾段升华' : '正文主体')}`;
        desc = '高分范文论述段落';
      } else if (card.classList.contains('xt-part-box')) {
        const isRecitePart = card.classList.contains('xt-part-recite');
        const badgeEl = card.querySelector('.xt-part-badge');
        badge = badgeEl ? badgeEl.textContent.trim() : (isRecitePart ? '一、背诵部分' : '二、深度理解');
        const hintEl = card.querySelector('.xt-part-hint');
        desc = hintEl ? hintEl.textContent.trim() : (isRecitePart ? '分析大题采分骨架' : '真题考点因果深解');
      } else if (card.classList.contains('stream-card')) {
        const labelEl = card.querySelector('.stream-card-label span, .stream-card-label');
        const tipBadge = card.querySelector('.stream-tip-badge, .stream-takeaway-tag, .pitfall-title');
        if (labelEl) {
          badge = labelEl.textContent.trim().replace(/^[^一-龥A-Za-z0-9]+/, '');
        } else if (tipBadge) {
          badge = tipBadge.textContent.trim().replace(/^[^一-龥A-Za-z0-9]+|[^一-龥A-Za-z0-9]+$/g, '');
        } else {
          badge = `微考点论述 ${idx + 1}`;
        }
        const titleEl = card.querySelector('.stream-card-title, h4, h3');
        desc = titleEl ? titleEl.textContent.trim() : '';
      } else if (card.classList.contains('sp-micro-card')) {
        const tagEl = card.querySelector('.sp-code-tag, .q-id-pill');
        const spTitleEl = card.querySelector('.sp-card-title');
        badge = tagEl ? tagEl.textContent.trim() : `卡 ${idx + 1}`;
        desc = spTitleEl ? spTitleEl.textContent.trim() : '苏一肖四速背核心题卡';
      } else if (card.classList.contains('xt-day-point-card')) {
        const tagEl = card.querySelector('.xt-point-num-tag');
        const spTitleEl = card.querySelector('.sp-card-title');
        badge = tagEl ? tagEl.textContent.trim() : `考点 ${idx + 1}`;
        desc = spTitleEl ? spTitleEl.textContent.trim() : '选择题核心题眼';
      } else if (card.classList.contains('xt-section') || card.classList.contains('tj-handbook-card')) {
        const titleEl = card.querySelector('.tj-card-title, h3');
        const tagEl = card.querySelector('.tj-card-tag');
        badge = tagEl ? tagEl.textContent.trim() : (titleEl ? titleEl.textContent.trim() : `讲义 ${idx + 1}`);
        desc = titleEl ? titleEl.textContent.trim() : '';
      } else if (secBadgeEl) {
        badge = secBadgeEl.textContent.trim().replace(/^【|】$/g, '');
        desc = secDescEl ? secDescEl.textContent.trim() : '';
      } else if (logicTitleEl) {
        badge = logicTitleEl.textContent.trim();
        desc = qaBadgeEl ? qaBadgeEl.textContent.trim() : '';
      } else {
        badge = `第 ${idx + 1} 论述板块`;
      }

      // 识别节点类型，全面支持审题定标规程、立论破题、论述分论点与结语升华
      let secType = 'point';
      if (/审题|规程/.test(badge)) {
        secType = 'spec';
      } else if (/引论|立论|首段/.test(badge)) {
        secType = 'intro';
      } else if (/结语|总结|尾段/.test(badge)) {
        secType = 'conclusion';
      }

      const thesisSentEl = card.querySelector('.thesis-sent, .teacher-explain-row .recite-sent, .sp-d-row, .sp-sent-span, .recite-sent[data-sent-id], .recite-sent[data-sent-idx], .recite-sent');
      const thesisText = thesisSentEl ? thesisSentEl.textContent.replace(/【[^】]+】/g, '').trim() : '';

      currentFrameworkSections.push({
        index: currentFrameworkSections.length,
        type: secType,
        badge: badge,
        desc: desc,
        start: start,
        end: end,
        sentId: sentId,
        cardEl: card,
        thesisSnippet: thesisText.slice(0, 65) + (thesisText.length > 65 ? '...' : '')
      });
    });

    if (currentFrameworkSections.length === 0 && state.activeSentences && state.activeSentences.length > 0) {
      const lastGlobal = state.activeSentences[state.activeSentences.length - 1];
      currentFrameworkSections.push({
        index: 0,
        badge: '全文答题展开',
        desc: '核心论述',
        start: 0,
        end: lastGlobal ? parseFloat(lastGlobal.end || 0) : 0,
        sentId: state.activeSentences[0].id,
        cardEl: null,
        thesisSnippet: state.activeSentences[0].text
      });
    }

    const lastGlobalSent = (state.activeSentences && state.activeSentences.length > 0)
      ? state.activeSentences[state.activeSentences.length - 1]
      : null;
    const fallbackTotalEnd = (lastGlobalSent && lastGlobalSent.end) ? parseFloat(lastGlobalSent.end) : (audio.duration || 9999);
    for (let i = 0; i < currentFrameworkSections.length; i++) {
      const sec = currentFrameworkSections[i];
      const nextSec = (i < currentFrameworkSections.length - 1) ? currentFrameworkSections[i + 1] : null;
      if (!sec.end || isNaN(sec.end) || sec.end <= sec.start) {
        sec.end = (nextSec && nextSec.start > sec.start)
          ? nextSec.start
          : fallbackTotalEnd;
      }
      if (nextSec && typeof nextSec.start === 'number' && sec.end > nextSec.start) {
        sec.end = nextSec.start;
      }
    }

    updateHUDDisplay(audio.currentTime || 0);
    renderOutlineDrawer();
    renderProgressTicks();
  }

  function updateRepeatIndicatorUI(activeSecIdx = -1) {
    const targetReps = getActiveRepeatTarget();
    const showFinite = isFinite(targetReps) && targetReps >= 2 && state.activeSentences && state.activeSentences.length > 0;
    const curRep = showFinite ? Math.min(targetReps, (state.loopCount || 0) + 1) : 1;
    const labelText = showFinite ? `第 ${curRep}/${targetReps} 遍${isLoopGapWaiting ? ' · 停顿' : ''}` : '';

    if (el.hudRepeatBadge) {
      if (showFinite) {
        if (el.hudRepeatBadge.textContent !== labelText) {
          el.hudRepeatBadge.textContent = labelText;
        }
        el.hudRepeatBadge.style.display = 'inline-flex';
        el.hudRepeatBadge.classList.toggle('is-gap-waiting', isLoopGapWaiting);
      } else if (el.hudRepeatBadge.style.display !== 'none') {
        el.hudRepeatBadge.style.display = 'none';
      }
    }

    let hostEl = null;
    if (showFinite && el.paperContent) {
      if (state.playMode === 'loop3' && state.currentSubject === 'pol' && state.polSubMode === 'xutao16') {
        hostEl = el.paperContent.querySelector('.xt-day-point-card.active-spotlight .xt-day-point-header');
        if (!hostEl && state.currentSentIndex >= 0) {
          hostEl = el.paperContent.querySelector(`.xt-day-point-card[data-sent-idx="${state.currentSentIndex}"] .xt-day-point-header`);
        }
      } else if (state.playMode === 'section' && activeSecIdx >= 0 && currentFrameworkSections[activeSecIdx]?.cardEl) {
        const cardEl = currentFrameworkSections[activeSecIdx].cardEl;
        hostEl = cardEl.querySelector('.section-card-header, .logic-block-title, .xt-day-point-header, .tj-card-header, .sp-micro-card-header');
      }
    }

    if (!hostEl) {
      if (liveRepeatBadgeEl && liveRepeatBadgeEl.parentNode) {
        liveRepeatBadgeEl.remove();
      }
      lastLiveRepeatHost = null;
      lastLiveRepeatText = '';
      lastLiveRepeatWaiting = false;
      return;
    }

    if (!liveRepeatBadgeEl) {
      liveRepeatBadgeEl = document.createElement('span');
      liveRepeatBadgeEl.className = 'live-repeat-badge';
    }
    if (hostEl !== lastLiveRepeatHost || liveRepeatBadgeEl.parentNode !== hostEl) {
      const tagEl = hostEl.classList.contains('xt-day-point-header') ? hostEl.querySelector('.xt-point-num-tag') : null;
      if (tagEl && tagEl.parentNode === hostEl) {
        tagEl.after(liveRepeatBadgeEl);
      } else {
        hostEl.appendChild(liveRepeatBadgeEl);
      }
      lastLiveRepeatHost = hostEl;
      lastLiveRepeatText = '';
    }
    if (labelText !== lastLiveRepeatText) {
      liveRepeatBadgeEl.textContent = labelText;
      lastLiveRepeatText = labelText;
    }
    if (isLoopGapWaiting !== lastLiveRepeatWaiting) {
      liveRepeatBadgeEl.classList.toggle('is-gap-waiting', isLoopGapWaiting);
      lastLiveRepeatWaiting = isLoopGapWaiting;
    }
  }

  function updateHUDDisplay(curTime) {
    if (!state.activeItem) return;
    updateListenProgressUI();
    const item = state.activeItem;
    const isT1 = state.currentTrack === 1;

    // 1. 轨道徽章与可点击切换样式 (仅状态变化时写入 DOM)
    if (el.hudTrackBadge && el.hudTrackText) {
      const badgeClass = isT1 ? 'hud-track-badge track1-mode' : 'hud-track-badge track2-mode';
      let trackLabel = '';
      if (state.currentSubject === 'pol') {
        if (state.polSubMode === 'recite47') {
          trackLabel = isT1 ? '轨一 · 原书背诵版' : '轨二 · 微考点伴读';
        } else if (state.polSubMode === 'xutao16') {
          trackLabel = state.polXtVoice === 'anlang' ? '龙安朗 · AI干货' : '徐涛 · 原声带背';
        } else if (state.polSubMode === 'sprint5') {
          trackLabel = '龙安朗 · 肖四速背';
        } else {
          trackLabel = '腿姐 · 冲刺讲义';
        }
      } else if (state.currentSubject === 'en') {
        trackLabel = isT1 ? '轨一 · 中英磨耳版' : '轨二 · 仿写拓展版';
      } else {
        trackLabel = isT1 ? '轨一 · 考场答题版' : '轨二 · 逻辑精解版';
      }
      const trackKey = `${badgeClass}|${trackLabel}`;
      if (trackKey !== lastHudTrackKey) {
        lastHudTrackKey = trackKey;
        el.hudTrackBadge.className = badgeClass;
        el.hudTrackText.textContent = trackLabel;
      }
    }

    // 2. 考题标题与分值 (仅变化时写入 DOM)
    if (el.hudTitleText) {
      const subjPrefix = state.currentSubject === 'pol' ? '政治' : (state.currentSubject === '807' ? '807' : (state.currentSubject === '706' ? '706' : '英语'));
      const scoreBadge = item.score ? ` (${item.score})` : '';
      const nextTitle = `${subjPrefix} · ${item.title}${scoreBadge}`;
      if (nextTitle !== lastHudTitleText) {
        lastHudTitleText = nextTitle;
        el.hudTitleText.textContent = nextTitle;
      }
    }

    // 3. 动态框架层级与正文吸顶/高亮联动
    if (currentFrameworkSections.length > 0) {
      let activeSecIdx = 0;
      // 第一性原理：若处于单段循环模式，目标段落绝对锁定为 currentActiveSectionIndex，杜绝播放时间抖动篡改段落！
      if (state.playMode === 'section' && currentActiveSectionIndex >= 0 && currentActiveSectionIndex < currentFrameworkSections.length) {
        activeSecIdx = currentActiveSectionIndex;
      } else {
        for (let i = 0; i < currentFrameworkSections.length; i++) {
          if (curTime >= currentFrameworkSections[i].start - 0.1) {
            activeSecIdx = i;
          } else {
            break;
          }
        }
      }

      const sec = currentFrameworkSections[activeSecIdx];
      const total = currentFrameworkSections.length;
      const hudSecKey = `${item.id}_${state.currentTrack}_${state.playMode}_${activeSecIdx}`;

      if (state.playMode !== 'section') {
        if (activeSecIdx !== currentActiveSectionIndex || hudSecKey !== lastHudSectionKey) {
          currentActiveSectionIndex = activeSecIdx;
          lastHudSectionKey = hudSecKey;
          if (el.hudFrameworkText) {
            el.hudFrameworkText.textContent = `大纲 [${sec.index + 1}/${total}]`;
          }
          currentFrameworkSections.forEach((s, idx) => {
            if (s.cardEl) {
              s.cardEl.classList.toggle('active-section-card', idx === activeSecIdx);
              s.cardEl.classList.remove('loop-sec-active');
            }
          });
          if (el.paperContent) {
            const activeCardId = sec && sec.cardEl ? sec.cardEl.id : '';
            const mm = /^relay-sec-(\d+)$/.exec(activeCardId);
            const jumpTarget = mm ? mm[1] : null;
            el.paperContent.querySelectorAll('.relay-chain-node[data-jump-sec]').forEach(btn => {
              btn.classList.toggle('mm-node-active', jumpTarget !== null && btn.dataset.jumpSec === jumpTarget);
            });
          }
          updateOutlineDrawerActive(activeSecIdx);
          updateSystemMediaSession(sec, total);
        }
      } else if (hudSecKey !== lastHudSectionKey) {
        lastHudSectionKey = hudSecKey;
        if (el.hudFrameworkText) {
          el.hudFrameworkText.textContent = `大纲 [${sec.index + 1}/${total}]`;
        }
        // 单段循环下仅在状态变化时刷新 DOM 焦点与锁屏元数据，杜绝 60fps 重复分配
        currentFrameworkSections.forEach((s, idx) => {
          if (s.cardEl) {
            s.cardEl.classList.toggle('active-section-card', idx === currentActiveSectionIndex);
            s.cardEl.classList.toggle('loop-sec-active', idx === currentActiveSectionIndex);
          }
        });
        updateOutlineDrawerActive(currentActiveSectionIndex);
        updateSystemMediaSession(sec, total);
      }
      updateRepeatIndicatorUI(activeSecIdx);
    } else {
      const emptyKey = `${item.id}_${state.currentTrack}_empty`;
      if (lastHudSectionKey !== emptyKey) {
        lastHudSectionKey = emptyKey;
        if (el.hudFrameworkText) {
          el.hudFrameworkText.textContent = '大纲';
        }
        updateSystemMediaSession(null, 0);
      }
      updateRepeatIndicatorUI(-1);
    }
  }

  function updateMediaSessionState(forcePos = false) {
    if (!('mediaSession' in navigator)) return;
    try {
      const shouldReportPlaying = (state.isPlaying && (!audio.paused || isLoopGapWaiting || isSwitchingAudioSrc || isResumingPlayback));
      navigator.mediaSession.playbackState = shouldReportPlaying ? 'playing' : 'paused';
      const now = Date.now();
      if ((forcePos || now - lastMediaPosSyncTs >= 900) && typeof navigator.mediaSession.setPositionState === 'function') {
        const dur = audio.duration;
        if (dur && isFinite(dur) && dur > 0) {
          const rate = (audio.playbackRate && isFinite(audio.playbackRate) && audio.playbackRate > 0) ? audio.playbackRate : 1;
          const pos = Math.max(0, Math.min(dur, Number(audio.currentTime) || 0));
          navigator.mediaSession.setPositionState({
            duration: dur,
            playbackRate: rate,
            position: pos
          });
          lastMediaPosSyncTs = now;
        }
      }
    } catch (e) {}
  }

  function updateSystemMediaSession(currentSec, totalSec) {
    if (!('mediaSession' in navigator) || !state.activeItem) return;

    const item = state.activeItem;
    const isT1 = state.currentTrack === 1;
    let trackLabel = isT1 ? '轨一·考场答题' : '轨二·逻辑精解';
    if (state.currentSubject === 'pol') {
      if (state.polSubMode === 'recite47') trackLabel = isT1 ? '轨一·原书背诵' : '轨二·微考点伴读';
      else if (state.polSubMode === 'xutao16') trackLabel = state.polXtVoice === 'anlang' ? '龙安朗·AI干货' : '徐涛·原声带背';
      else if (state.polSubMode === 'sprint5') trackLabel = '龙安朗·肖四速背';
      else trackLabel = '腿姐·冲刺讲义';
    } else if (state.currentSubject === 'en') {
      trackLabel = isT1 ? '轨一·磨耳版' : '轨二·拓展版';
    }

    const secIndex = currentSec ? currentSec.index : -1;
    const metaKey = `${item.id}_${state.currentSubject}_${state.polSubMode}_${state.polXtVoice}_${state.polSubCardId || ''}_${state.currentTrack}_${secIndex}_${totalSec || 0}`;
    if (metaKey === lastMediaSessionKey && navigator.mediaSession.metadata) {
      updateMediaSessionState(false);
      return;
    }
    lastMediaSessionKey = metaKey;

    const secTitle = currentSec ? `[${currentSec.index + 1}/${totalSec} ${currentSec.badge}] ` : '';
    const subjName = state.currentSubject === 'pol' ? '考研政治' : (state.currentSubject === '807' ? '807 现代文学' : (state.currentSubject === '706' ? '706 古代文学' : '考研英语写作'));

    try {
      // Lock-screen artwork must fill the square; app icons have transparent rounded corners.
      // Separate filenames also avoid reusing the system's cached application icon.
      const artwork512Url = new URL('media-artwork-512.png', window.location.href).href;
      const artwork1024Url = new URL('media-artwork-1024.png', window.location.href).href;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: `[${trackLabel}] ${item.title}`,
        artist: `${secTitle}${subjName} · ${item.score || ''}`,
        album: '2027 考研全科双轨手卷 (706·807·政·英)',
        artwork: [
          { src: artwork512Url, sizes: '512x512', type: 'image/png' },
          { src: artwork1024Url, sizes: '1024x1024', type: 'image/png' }
        ]
      });
      updateMediaSessionState(false);
    } catch (e) {
      // Ignore mediaSession metadata errors in unsupported environments
    }
  }

  function ensureMediaMetadataPopulated() {
    if (!('mediaSession' in navigator) || !state.activeItem) return;
    const total = currentFrameworkSections ? currentFrameworkSections.length : 0;
    const sec = (total > 0 && currentActiveSectionIndex >= 0 && currentActiveSectionIndex < total)
      ? currentFrameworkSections[currentActiveSectionIndex]
      : (total > 0 ? currentFrameworkSections[0] : null);
    updateSystemMediaSession(sec, total);
  }

  function jumpToAdjacentSentence(delta) {
    if (!hasAudioSource() || audio.readyState < 1) return false;
    const sents = state.activeSentences;
    const cur = audio.currentTime || 0;
    if (sents && sents.length > 0) {
      let curIdx = (state.currentSentIndex >= 0 && state.currentSentIndex < sents.length)
        ? state.currentSentIndex
        : findActiveSentenceIndex(cur);
      if (curIdx < 0) curIdx = 0;
      let targetIdx = curIdx;
      if (delta < 0) {
        const curStart = Number(sents[curIdx]?.start) || 0;
        // 若已在当前句播过 1.8s 以上，则先重听本句句首；否则跳上一句
        if ((cur - curStart) > 1.8) {
          targetIdx = curIdx;
        } else {
          targetIdx = Math.max(0, curIdx - 1);
        }
      } else {
        targetIdx = Math.min(sents.length - 1, curIdx + 1);
      }
      const targetSent = sents[targetIdx];
      if (targetSent && typeof targetSent.start === 'number') {
        cancelLoopGapWait();
        seekToSentence(targetIdx, targetSent.start);
        updateMediaSessionState(true);
        return true;
      }
    }
    // 无分句时间轴时降级为 ±5s
    const dur = audio.duration;
    const offset = delta < 0 ? -5 : 5;
    const nextT = (dur && isFinite(dur)) ? Math.max(0, Math.min(dur, cur + offset)) : Math.max(0, cur + offset);
    cancelLoopGapWait();
    setAudioPosition(nextT);
    syncManualSeekPointers(nextT);
    updateMediaSessionState(true);
    return true;
  }

  function setupMediaSessionHandlers() {
    if (!('mediaSession' in navigator)) return;

    try {
      navigator.mediaSession.setActionHandler('play', () => {
        // 第一性原理：锁屏/AirPods 拉起继续播放时，必须在回调同步栈第一时间清除禁用态并直接触发 audio.play()，
        // 绝不在 audio.play() 之前刷 metadata/playbackState 把会话覆写回 paused！
        userInitiatedPauseAt = 0;
        userPausedExplicitly = false;
        wasPlayingBeforeHidden = false;
        interruptedWhileHidden = false;
        lockRecoveryAttempted = false;
        ensureAudioContextWarmed();
        if (isLoopGapWaiting) cancelLoopGapWait();
        if (hasAudioSource()) {
          releaseAllInternalMuteLocks();
          state.isPlaying = true;
          try { navigator.mediaSession.playbackState = 'playing'; } catch (e) {}
          const t2Bounds = getTrack2BodyBounds();
          if (t2Bounds && !track2ManualExtraSpan && audio.readyState >= 1) {
            const curPos = audio.currentTime || 0;
            if (curPos < t2Bounds.startTime - 0.12 || curPos > t2Bounds.endTime + 0.12) {
              track2PrefixSkipped = true;
              try { setAudioPosition(t2Bounds.startTime); } catch (e) {}
            }
          }
          playAudioWithStateSync('MediaSession remote play', true);
          ensureMediaMetadataPopulated();
          updateMediaSessionState(true);
          updatePlayBtnUI();
        } else {
          resumeAudioPlayback();
          ensureMediaMetadataPopulated();
        }
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        userInitiatedPauseAt = Date.now();
        userPausedExplicitly = true;
        wasPlayingBeforeHidden = false;
        interruptedWhileHidden = false;
        clearResumingPlayback();
        if (isLoopGapWaiting) {
          pauseDuringGapWait();
          return;
        }
        state.isPlaying = false;
        try { navigator.mediaSession.playbackState = 'paused'; } catch (e) {}
        audio.pause();
      });
      try {
        navigator.mediaSession.setActionHandler('stop', () => {
          userInitiatedPauseAt = Date.now();
          userPausedExplicitly = true;
          wasPlayingBeforeHidden = false;
          interruptedWhileHidden = false;
          clearResumingPlayback();
          if (isLoopGapWaiting) {
            pauseDuringGapWait();
            return;
          }
          state.isPlaying = false;
          try { navigator.mediaSession.playbackState = 'paused'; } catch (e) {}
          audio.pause();
        });
      } catch (e) {}
      navigator.mediaSession.setActionHandler('previoustrack', () => {
        if (state.mediaTrackMode === 'sentence') {
          jumpToAdjacentSentence(-1);
        } else {
          playPrevItem();
        }
      });
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        if (state.mediaTrackMode === 'sentence') {
          jumpToAdjacentSentence(1);
        } else {
          playNextItem();
        }
      });
      navigator.mediaSession.setActionHandler('seekbackward', () => {
        try {
          jumpToAdjacentSentence(-1);
        } catch (e) {}
      });
      navigator.mediaSession.setActionHandler('seekforward', () => {
        try {
          jumpToAdjacentSentence(1);
        } catch (e) {}
      });
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (!hasAudioSource() || audio.readyState < 1) return;
        if (details.seekTime !== null && details.seekTime !== undefined && isFinite(details.seekTime)) {
          try {
            cancelLoopGapWait();
            setAudioPosition(details.seekTime);
            syncManualSeekPointers(details.seekTime);
            updateMediaSessionState(true);
          } catch (e) {}
        }
      });
    } catch (e) {
      console.warn('MediaSession handler error:', e);
    }
  }

  function renderOutlineDrawer() {
    if (!el.outlineDrawerBody) return;
    el.outlineDrawerBody.innerHTML = '';

    if (el.drawerTrackBadge) {
      const isT1 = state.currentTrack === 1;
      el.drawerTrackBadge.className = isT1 ? 'outline-drawer-track-badge track1-mode' : 'outline-drawer-track-badge track2-mode';
      if (state.currentSubject === 'pol') {
        if (state.polSubMode === 'recite47') {
          el.drawerTrackBadge.textContent = isT1 ? '47章 · 原书背诵版' : '47章 · 微考点伴读';
        } else if (state.polSubMode === 'xutao16') {
          el.drawerTrackBadge.textContent = state.polXtVoice === 'anlang' ? '徐涛26天 · AI干货' : '徐涛26天 · 原声带背';
        } else if (state.polSubMode === 'sprint5') {
          el.drawerTrackBadge.textContent = '冲刺大题轨 · 肖四速背';
        } else {
          el.drawerTrackBadge.textContent = '腿姐11天 · 冲刺讲义';
        }
      } else if (state.currentSubject === 'en') {
        el.drawerTrackBadge.textContent = isT1 ? '轨道一 · 中英磨耳版' : '轨道二 · 仿写拓展版';
      } else {
        el.drawerTrackBadge.textContent = isT1 ? '轨道一 · 考场答题版' : '轨道二 · 逻辑精解版';
      }
    }

    if (el.drawerTopicSub && state.activeItem) {
      const item = state.activeItem;
      const subj = state.currentSubject === 'pol' ? '考研政治' : (state.currentSubject === '807' ? '807 综合' : (state.currentSubject === '706' ? '706 综合' : '考研英语'));
      el.drawerTopicSub.textContent = `${subj} · ${item.title}${item.score ? ` (${item.score})` : ''}`;
    }

    if (!currentFrameworkSections || currentFrameworkSections.length === 0) {
      el.outlineDrawerBody.innerHTML = '<div style="padding:24px;text-align:center;color:var(--ink-muted);font-size:13px;">暂无大纲节点</div>';
      return;
    }

    const total = currentFrameworkSections.length;
    currentFrameworkSections.forEach((sec, idx) => {
      const itemEl = document.createElement('div');
      itemEl.className = 'outline-node-item' + (idx === currentActiveSectionIndex ? ' active-node' : '');
      itemEl.dataset.idx = idx;

      itemEl.innerHTML = `
        <div class="outline-node-num">[${idx + 1}/${total}]</div>
        <div class="outline-node-info">
          <div class="outline-node-header">
            <span class="outline-node-badge badge-type-${sec.type || 'point'}">${sec.badge}</span>
            ${sec.desc ? `<span class="outline-node-desc">${sec.desc}</span>` : ''}
          </div>
          ${sec.thesisSnippet ? `<div class="outline-node-snippet">${sec.thesisSnippet}</div>` : ''}
        </div>
        <div class="outline-node-action">
          <span class="outline-node-time">${formatTime(sec.start)}</span>
          <svg class="outline-jump-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
        </div>
      `;

      itemEl.addEventListener('click', () => {
        if (sec.sentId !== null && !isNaN(sec.start)) {
          seekToSentence(sec.sentId, sec.start);
          if (sec.cardEl) {
            sec.cardEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        }
        closeOutlineDrawer();
      });

      el.outlineDrawerBody.appendChild(itemEl);
    });
  }

  function updateOutlineDrawerActive(activeIdx) {
    if (!el.outlineDrawerBody) return;
    const nodes = el.outlineDrawerBody.querySelectorAll('.outline-node-item');
    nodes.forEach(n => {
      n.classList.toggle('active-node', parseInt(n.dataset.idx, 10) === activeIdx);
    });
  }

  let lastOutlineTrigger = null;
  function openOutlineDrawer() {
    lastOutlineTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    renderOutlineDrawer();
    if (el.outlineDrawer) {
      el.outlineDrawer.classList.add('open');
      setPlayerDockReceded(true);
      el.outlineDrawer.setAttribute('aria-hidden', 'false');
    }
    if (el.outlineDrawerBackdrop) {
      el.outlineDrawerBackdrop.style.display = 'block';
    }
    lockBodyScroll('outlineDrawer');
  }

  function closeOutlineDrawer() {
    if (el.outlineDrawer) {
      el.outlineDrawer.classList.remove('open');
      setPlayerDockReceded(false);
      el.outlineDrawer.setAttribute('aria-hidden', 'true');
    }
    if (el.outlineDrawerBackdrop) {
      el.outlineDrawerBackdrop.style.display = 'none';
    }
    unlockBodyScroll('outlineDrawer');
    if (lastOutlineTrigger && typeof lastOutlineTrigger.focus === 'function' && document.body.contains(lastOutlineTrigger)) {
      try { lastOutlineTrigger.focus({ preventScroll: true }); } catch (e) {}
    }
    lastOutlineTrigger = null;
  }

  function renderProgressTicks() {
    if (!el.progressBar) return;
    const barBg = el.progressBar.querySelector('.progress-bar-bg');
    if (!barBg) return;

    barBg.querySelectorAll('.progress-sec-tick').forEach(t => t.remove());

    const dur = audio.duration || 0;
    if (dur > 0 && currentFrameworkSections.length > 1) {
      currentFrameworkSections.forEach((sec, idx) => {
        if (idx > 0 && sec.start > 0 && sec.start < dur) {
          const tick = document.createElement('span');
          tick.className = 'progress-sec-tick';
          tick.style.left = `${(sec.start / dur) * 100}%`;
          tick.title = sec.badge;
          barBg.appendChild(tick);
        }
      });
    }
  }

  let lastTimeSaveTs = 0;

  function syncManualSeekPointers(targetTime) {
    const wasGapWaiting = isLoopGapWaiting;
    const shouldResumeGapPlayback = Boolean(wasGapWaiting && state.isPlaying);
    manualSeekEpoch++;
    seekToken++;
    clearPendingSeek(true);
    isLoopSeeking = false;
    if (loopSeekTimer) {
      clearTimeout(loopSeekTimer);
      loopSeekTimer = null;
    }
    if (state.rangeSelection) {
      state.rangeSelection.completed = false;
      if (state.playMode === 'range' && hasValidRangeSelection() && state.activeSentences && state.activeSentences.length > 0) {
        const rs = state.rangeSelection;
        const startSent = state.activeSentences[rs.startIdx];
        const endSent = state.activeSentences[rs.endIdx];
        const afterSent = (rs.endIdx + 1 < state.activeSentences.length) ? state.activeSentences[rs.endIdx + 1] : null;
        const rStart = typeof startSent.start === 'number' ? startSent.start : parseFloat(startSent.start || 0);
        const rEnd = typeof endSent.end === 'number' ? endSent.end : parseFloat(endSent.end || (afterSent ? afterSent.start : Infinity));
        const afterStart = afterSent ? (typeof afterSent.start === 'number' ? afterSent.start : parseFloat(afterSent.start)) : Infinity;
        const rangeCutoff = getLoopCutoff(rStart, rEnd, afterStart);
        if (targetTime < rStart - 0.35 || targetTime > Math.min(rangeCutoff, rEnd) + 0.25) {
          clearRangeLoop(true);
          showToast('已跳离当前 A–B 区间，切换为顺序播放', 1800);
        }
      }
    }
    cancelLoopGapWait();
    xtIntroAutoSkipped = true;
    state.loopCount = 0;
    if (state.activeSentences && state.activeSentences.length > 0) {
      const idx = findActiveSentenceIndex(targetTime);
      state.currentSentIndex = idx;
      highlightSentence(idx !== -1 ? idx : null);
    }
    if (currentFrameworkSections.length > 0) {
      const secIdx = findSectionIndexAtTime(targetTime);
      if (secIdx !== -1) currentActiveSectionIndex = secIdx;
    }
    if (shouldResumeGapPlayback && hasAudioSource() && audio.paused) {
      state.isPlaying = true;
      updatePlayBtnUI();
      playAudioWithStateSync('Manual seek gap resume', true);
    }
    updateHUDDisplay(targetTime);
  }

  function toggleAudioPlayback() {
    ensureAudioContextWarmed();
    if (isLoopGapWaiting) {
      userInitiatedPauseAt = Date.now();
      userPausedExplicitly = true;
      pauseDuringGapWait();
      return;
    }
    if (audio.paused) resumeAudioPlayback();
    else {
      userInitiatedPauseAt = Date.now();
      userPausedExplicitly = true;
      wasPlayingBeforeHidden = false;
      interruptedWhileHidden = false;
      clearResumingPlayback();
      audio.pause();
    }
  }

  function resumeAudioPlayback() {
    userInitiatedPauseAt = 0;
    userPausedExplicitly = false;
    wasPlayingBeforeHidden = false;
    interruptedWhileHidden = false;
    lockRecoveryAttempted = false;
    ensureAudioContextWarmed();
    if (isLoopGapWaiting) cancelLoopGapWait();
    const hasSrc = hasAudioSource();
    if (audio.paused) {
      if (!hasSrc) {
        if (hasSrc) expandPlayerDock();
        if (state.currentSubject === 'pol' && state.polSubMode === 'recite47' && state.currentTrack === 2) {
          showToast('当前为纯图表速览卡片，无伴读音频，可点击后续考点卡片播放', 2200);
        } else {
          loadTrackData(state.currentTrack, true);
        }
      } else {
        if (state.playMode === 'range' && hasValidRangeSelection() && state.rangeSelection.completed) {
          state.rangeSelection.completed = false;
          state.loopCount = 0;
          const startSent = state.activeSentences[state.rangeSelection.startIdx];
          if (startSent) {
            seekToSentence(state.rangeSelection.startIdx, startSent.start);
            return;
          }
        }
        if (!track2ManualExtraSpan && (state.playMode === 'item' || state.playMode === 'sequence')) {
          const t2Bounds = getTrack2BodyBounds();
          if (t2Bounds && audio.readyState >= 1) {
            const curPos = audio.currentTime || 0;
            if (curPos < t2Bounds.startTime - 0.12 || curPos > t2Bounds.endTime + 0.12) {
              track2PrefixSkipped = true;
              try { setAudioPosition(t2Bounds.startTime); } catch (e) {}
            }
          }
        }
        if (audio.error) {
          const resumeIdx = (state.currentSentIndex >= 0 && state.activeSentences?.[state.currentSentIndex]) ? state.currentSentIndex : 0;
          if (!document.hidden && state.activeSentences && state.activeSentences[resumeIdx]) {
            seekToSentence(resumeIdx, state.activeSentences[resumeIdx].start);
            return;
          }
          const curSrc = audio.getAttribute('src') || audio.src;
          if (curSrc) {
            audio.src = curSrc;
            audio.load();
          }
        }
        state.isPlaying = true;
        playAudioWithStateSync('Resume play', true);
        if (!document.hidden && isDesktopDockPermanent()) expandPlayerDock();
        ensureMediaMetadataPopulated();
        updateMediaSessionState(true);
        updatePlayBtnUI();
      }
    } else if (hasSrc && !document.hidden) {
      expandPlayerDock();
    }
  }
  const togglePlay = toggleAudioPlayback;

  function setupAudioEngine() {
    syncRafId = null;

    function getActiveLoopCutoffSec() {
      if (!state.activeSentences || state.activeSentences.length === 0) return Infinity;
      if (state.playMode === 'range' && hasValidRangeSelection()) {
        const rs = state.rangeSelection;
        const startSent = state.activeSentences[rs.startIdx];
        const endSent = state.activeSentences[rs.endIdx];
        const afterSent = (rs.endIdx + 1 < state.activeSentences.length) ? state.activeSentences[rs.endIdx + 1] : null;
        if (startSent && endSent) {
          const rStart = typeof startSent.start === 'number' ? startSent.start : parseFloat(startSent.start || 0);
          const rEnd = typeof endSent.end === 'number' ? endSent.end : parseFloat(endSent.end || (afterSent ? afterSent.start : Infinity));
          const afterStart = afterSent ? (typeof afterSent.start === 'number' ? afterSent.start : parseFloat(afterSent.start)) : Infinity;
          return getLoopCutoff(rStart, rEnd, afterStart);
        }
      }
      if ((state.playMode === 'sentence' || state.playMode === 'loop3') && state.currentSentIndex >= 0 && state.currentSentIndex < state.activeSentences.length) {
        const sent = state.activeSentences[state.currentSentIndex];
        const nextSent = (state.currentSentIndex + 1 < state.activeSentences.length) ? state.activeSentences[state.currentSentIndex + 1] : null;
        const sStart = typeof sent.start === 'number' ? sent.start : parseFloat(sent.start || 0);
        const sEnd = typeof sent.end === 'number' ? sent.end : parseFloat(sent.end || (nextSent ? nextSent.start : Infinity));
        const nextStart = nextSent ? (typeof nextSent.start === 'number' ? nextSent.start : parseFloat(nextSent.start)) : Infinity;
        return getLoopCutoff(sStart, sEnd, nextStart);
      }
      if (state.playMode === 'section' && currentFrameworkSections.length > 0 && currentActiveSectionIndex >= 0 && currentActiveSectionIndex < currentFrameworkSections.length) {
        const curSec = currentFrameworkSections[currentActiveSectionIndex];
        const nextSec = (currentActiveSectionIndex + 1 < currentFrameworkSections.length) ? currentFrameworkSections[currentActiveSectionIndex + 1] : null;
        const nextSecStart = nextSec && typeof nextSec.start === 'number' ? nextSec.start : Infinity;
        return getLoopCutoff(curSec.start, curSec.end, nextSecStart);
      }
      if (!track2ManualExtraSpan && (state.playMode === 'item' || state.playMode === 'sequence')) {
        const t2Bounds = getTrack2BodyBounds();
        if (t2Bounds) return t2Bounds.cutoff;
      }
      return Infinity;
    }

    function scheduleBgBoundaryCheck(expectedCurTime = null) {
      clearBgBoundaryTimer();
      if (!document.hidden || !state.isPlaying || audio.paused || isLoopGapWaiting) return;
      const cutoff = getActiveLoopCutoffSec();
      if (!isFinite(cutoff)) {
        const dur = audio.duration;
        if (state.playMode === 'item' && dur && isFinite(dur) && dur > 1.2) {
          const cur = (typeof expectedCurTime === 'number' && isFinite(expectedCurTime))
            ? expectedCurTime
            : (audio.currentTime || 0);
          const rate = (audio.playbackRate && isFinite(audio.playbackRate) && audio.playbackRate > 0) ? audio.playbackRate : 1;
          const wrapAt = Math.max(0.5, dur - 0.25);
          const waitMs = Math.max(80, Math.min(2000, Math.round(((wrapAt - cur) / rate) * 1000)));
          bgBoundaryTimer = setTimeout(() => {
            bgBoundaryTimer = null;
            if (!document.hidden || !state.isPlaying || audio.paused || state.playMode !== 'item') return;
            const nowT = audio.currentTime || 0;
            const nowDur = audio.duration || 0;
            if (nowDur > 1.2 && nowT >= nowDur - 0.3 && !isLoopSeeking) {
              const t2B = !track2ManualExtraSpan ? getTrack2BodyBounds() : null;
              performLoopTransition(t2B ? t2B.startTime : 0, { targetSentIdx: t2B ? t2B.startIdx : (state.activeSentences?.length ? 0 : null), shouldResume: true, useGap: false });
            } else {
              scheduleBgBoundaryCheck();
            }
          }, waitMs);
        }
        return;
      }
      const cur = (typeof expectedCurTime === 'number' && isFinite(expectedCurTime))
        ? expectedCurTime
        : (audio.currentTime || 0);
      const rate = (audio.playbackRate && isFinite(audio.playbackRate) && audio.playbackRate > 0) ? audio.playbackRate : 1;
      const waitMs = Math.max(60, Math.min(1800, Math.round(((cutoff - cur) / rate) * 1000 + 20)));
      bgBoundaryTimer = setTimeout(() => {
        bgBoundaryTimer = null;
        if (!document.hidden || !state.isPlaying || audio.paused) return;
        const prevSeekTs = lastSeekTs;
        const res = handleLoopBoundary(audio.currentTime || 0, false);
        const didSeek = lastSeekTs !== prevSeekTs || isLoopSeeking;
        if (document.hidden && state.isPlaying && !audio.paused && !didSeek && res !== 'finished') {
          scheduleBgBoundaryCheck();
        }
      }, waitMs);
    }

    function startBgWatchdog() {
      clearBgWatchdogTimer();
      if (!document.hidden || !state.isPlaying) return;
      bgWatchdogTimer = setInterval(() => {
        if (!document.hidden || !state.isPlaying) {
          clearBgWatchdogTimer();
          return;
        }
        reconcileStaleMuteLocks();
        if (audio.paused || isLoopGapWaiting || isSwitchingAudioSrc) return;
        const cur = audio.currentTime || 0;
        const dur = audio.duration || 0;
        if (state.playMode === 'item' && dur > 1.2 && cur >= dur - 0.25 && !isLoopSeeking) {
          const t2B = !track2ManualExtraSpan ? getTrack2BodyBounds() : null;
          performLoopTransition(t2B ? t2B.startTime : 0, { targetSentIdx: t2B ? t2B.startIdx : (state.activeSentences?.length ? 0 : null), shouldResume: true, useGap: false });
          return;
        }
        if (state.activeSentences && state.activeSentences.length > 0) {
          handleLoopBoundary(cur, false);
        }
      }, 400);
    }

    // 60fps 高频毫秒级聚光同步引擎 (彻底消除 timeupdate 的 300ms 滞后与 1s 句子迟滞)
    function getFirstSentIndexInSection(sec, nextSecStart) {
      const secUpper = isFinite(nextSecStart) ? (nextSecStart - 0.02) : (sec.end + 0.05);
      const firstSentIdx = state.activeSentences.findIndex(s => s.start >= sec.start - 0.02 && s.start < secUpper);
      const fallbackIdx = findActiveSentenceIndex(sec.start);
      return firstSentIdx !== -1 ? firstSentIdx : (fallbackIdx !== -1 ? fallbackIdx : null);
    }

    /**
     * 统一单句 / 考点 / 单段多遍推进与无限循环边界引擎
     * @returns {'handled'|'waiting'|'finished'|null}
     */
    function handleLoopBoundary(cur, isEnded = false) {
      if (isLoopGapWaiting) {
        updateHUDDisplay(cur);
        return 'waiting';
      }
      if (!isEnded && ((pendingSeekTarget && pendingSeekTarget.token === seekToken) || audio.seeking)) {
        updateHUDDisplay(cur);
        return 'handled';
      }
      const shouldResume = !audio.paused || isEnded;

      if (state.playMode === 'range' && hasValidRangeSelection()) {
        const rs = state.rangeSelection;
        const startIdx = rs.startIdx;
        const endIdx = rs.endIdx;
        const startSent = state.activeSentences[startIdx];
        const endSent = state.activeSentences[endIdx];
        const afterSent = (endIdx + 1 < state.activeSentences.length) ? state.activeSentences[endIdx + 1] : null;
        const rStart = typeof startSent.start === 'number' ? startSent.start : parseFloat(startSent.start || 0);
        const rEnd = typeof endSent.end === 'number' ? endSent.end : parseFloat(endSent.end || (afterSent ? afterSent.start : Infinity));
        const afterStart = afterSent ? (typeof afterSent.start === 'number' ? afterSent.start : parseFloat(afterSent.start)) : Infinity;
        const rangeCutoff = getLoopCutoff(rStart, rEnd, afterStart);
        const rReps = Number(state.rangeRepeatCount) || 0;
        const targetRangeReps = rReps >= 2 ? rReps : Infinity;

        if (!isEnded && isLoopSeekInFlight(cur)) {
          updateHUDDisplay(cur);
          return 'handled';
        }

        if (isEnded || cur >= rangeCutoff || cur > rEnd) {
          if (state.loopCount + 1 < targetRangeReps) {
            state.loopCount++;
            performLoopTransition(rStart, {
              targetSentIdx: startIdx,
              shouldResume,
              useGap: true
            });
            return 'handled';
          } else {
            state.loopCount = 0;
            rs.completed = true;
            cancelLoopGapWait();
            state.isPlaying = false;
            try { audio.pause(); } catch (e) {}
            updatePlayBtnUI();
            updateHUDDisplay(cur);
            showToast(`已完成 ${targetRangeReps} 遍区间循环，已停留在当前区间`, 2400);
            return 'handled';
          }
        } else {
          if (cur < rStart - 0.15 && !isLoopSeekInFlight(cur) && shouldResume) {
            performLoopTransition(rStart, { targetSentIdx: startIdx, shouldResume: true, useGap: false });
            return 'handled';
          }
          const rawActive = findActiveSentenceIndex(cur);
          const clampedIdx = (rawActive !== -1) ? Math.max(startIdx, Math.min(endIdx, rawActive)) : startIdx;
          if (clampedIdx !== state.currentSentIndex || !lastSpotlightEl) {
            state.currentSentIndex = clampedIdx;
            highlightSentence(clampedIdx);
          }
          updateHUDDisplay(cur);
          return 'handled';
        }
      }

      if ((state.playMode === 'sentence' || state.playMode === 'loop3') && state.activeSentences && state.activeSentences.length > 0) {
        if (state.currentSentIndex < 0 || state.currentSentIndex >= state.activeSentences.length) {
          const initialIdx = findActiveSentenceIndex(cur);
          state.currentSentIndex = initialIdx !== -1 ? initialIdx : 0;
          state.loopCount = 0;
        }
        if (!isEnded && isLoopSeekInFlight(cur)) {
          updateHUDDisplay(cur);
          return 'handled';
        }

        const t2BoundsSent = !track2ManualExtraSpan ? getTrack2BodyBounds() : null;
        const sent = state.activeSentences[state.currentSentIndex];
        const canAdvanceNextSent = (state.currentSentIndex + 1 < state.activeSentences.length) &&
          (!t2BoundsSent || state.currentSentIndex < t2BoundsSent.endIdx);
        const nextSent = canAdvanceNextSent ? state.activeSentences[state.currentSentIndex + 1] : null;
        const sStart = typeof sent.start === 'number' ? sent.start : parseFloat(sent.start || 0);
        const rawNextSent = (state.currentSentIndex + 1 < state.activeSentences.length) ? state.activeSentences[state.currentSentIndex + 1] : null;
        const sEnd = typeof sent.end === 'number' ? sent.end : parseFloat(sent.end || (rawNextSent ? rawNextSent.start : Infinity));
        const nextStart = nextSent
          ? (typeof nextSent.start === 'number' ? nextSent.start : parseFloat(nextSent.start))
          : (rawNextSent ? (typeof rawNextSent.start === 'number' ? rawNextSent.start : parseFloat(rawNextSent.start)) : Infinity);
        const loopCutoff = getLoopCutoff(sStart, sEnd, nextStart);
        const targetReps = state.playMode === 'sentence' ? Infinity : Math.max(2, Number(state.sentenceRepeatCount) || 3);

        if (isEnded || cur >= loopCutoff || cur > sEnd) {
          if (state.loopCount + 1 < targetReps) {
            state.loopCount++;
            performLoopTransition(sStart, {
              targetSentIdx: state.currentSentIndex,
              shouldResume,
              useGap: true
            });
            return 'handled';
          } else {
            state.loopCount = 0;
            if (nextSent) {
              const nextIdx = state.currentSentIndex + 1;
              performLoopTransition(nextStart, {
                targetSentIdx: nextIdx,
                shouldResume,
                useGap: true
              });
              return 'handled';
            } else {
              accumulateListeningTime(true);
              const wrapIdx = t2BoundsSent ? t2BoundsSent.startIdx : 0;
              const wrapSent = state.activeSentences[wrapIdx];
              const wrapTime = wrapSent
                ? (typeof wrapSent.start === 'number' ? wrapSent.start : parseFloat(wrapSent.start || 0))
                : 0;
              performLoopTransition(wrapTime, {
                targetSentIdx: wrapIdx,
                shouldResume,
                useGap: true
              });
              return 'handled';
            }
          }
        } else {
          const curHighlightedIdx = lastSpotlightEl && lastSpotlightEl.dataset.sentIdx !== undefined ? parseInt(lastSpotlightEl.dataset.sentIdx, 10) : -1;
          const needLoopClass = state.playMode === 'sentence';
          if (!lastSpotlightEl || curHighlightedIdx !== state.currentSentIndex || lastSpotlightEl.classList.contains('loop-sent-active') !== needLoopClass) {
            highlightSentence(state.currentSentIndex);
          }
          updateHUDDisplay(cur);
          return 'handled';
        }
      }

      if (state.playMode === 'item' || state.playMode === 'sequence') {
        const rawT2Bounds = getTrack2BodyBounds();
        if (rawT2Bounds && track2ManualExtraSpan && track2ManualExtraSpan.partGroup === 'prefix' &&
            cur >= rawT2Bounds.startTime + 0.12 && cur <= rawT2Bounds.cutoff) {
          track2ManualExtraSpan = null;
          track2PrefixSkipped = true;
        }
        const t2Bounds = !track2ManualExtraSpan ? rawT2Bounds : null;
        if (t2Bounds) {
          if (!isEnded && isLoopSeekInFlight(cur)) {
            return null;
          }
          if (isEnded || cur >= t2Bounds.cutoff || cur > t2Bounds.endTime) {
            if (state.playMode === 'item') {
              performLoopTransition(t2Bounds.startTime, {
                targetSentIdx: t2Bounds.startIdx,
                shouldResume,
                useGap: false
              });
              return 'handled';
            }
            accumulateListeningTime(true);
            cancelLoopGapWait();
            playNextItem();
            return 'finished';
          }
        }
      }

      if (state.playMode === 'section' && currentFrameworkSections.length > 0) {
        if (currentActiveSectionIndex < 0 || currentActiveSectionIndex >= currentFrameworkSections.length) {
          const matchedSecIdx = findSectionIndexAtTime(cur);
          currentActiveSectionIndex = matchedSecIdx !== -1 ? matchedSecIdx : 0;
        }
        const curSec = currentFrameworkSections[currentActiveSectionIndex];
        const nextSec = (currentActiveSectionIndex + 1 < currentFrameworkSections.length) ? currentFrameworkSections[currentActiveSectionIndex + 1] : null;
        if (curSec && typeof curSec.start === 'number' && typeof curSec.end === 'number' && curSec.end > curSec.start) {
          if (!isEnded && isLoopSeekInFlight(cur)) {
            updateHUDDisplay(cur);
            return 'handled';
          }
          const nextSecStart = nextSec && typeof nextSec.start === 'number' ? nextSec.start : Infinity;
          const secCutoff = getLoopCutoff(curSec.start, curSec.end, nextSecStart);
          const secReps = Number(state.sectionRepeatCount) || 0;
          const targetSecReps = secReps >= 2 ? secReps : Infinity;

          if (isEnded || cur >= secCutoff || cur > curSec.end) {
            if (state.loopCount + 1 < targetSecReps) {
              state.loopCount++;
              const targetIdx = getFirstSentIndexInSection(curSec, nextSecStart);
              performLoopTransition(curSec.start, {
                targetSentIdx: targetIdx,
                targetSecIdx: currentActiveSectionIndex,
                shouldResume,
                useGap: true
              });
              return 'handled';
            } else {
              state.loopCount = 0;
              if (nextSec) {
                const nextSecIdx = currentActiveSectionIndex + 1;
                const nextNextSec = (nextSecIdx + 1 < currentFrameworkSections.length) ? currentFrameworkSections[nextSecIdx + 1] : null;
                const nextNextStart = nextNextSec && typeof nextNextSec.start === 'number' ? nextNextSec.start : Infinity;
                performLoopTransition(nextSec.start, {
                  targetSentIdx: getFirstSentIndexInSection(nextSec, nextNextStart),
                  targetSecIdx: nextSecIdx,
                  shouldResume,
                  useGap: true
                });
                return 'handled';
              } else {
                accumulateListeningTime(true);
                const firstSec = currentFrameworkSections[0];
                const afterFirstSec = currentFrameworkSections.length > 1 ? currentFrameworkSections[1] : null;
                const afterFirstStart = afterFirstSec && typeof afterFirstSec.start === 'number' ? afterFirstSec.start : Infinity;
                performLoopTransition(firstSec.start, {
                  targetSentIdx: getFirstSentIndexInSection(firstSec, afterFirstStart),
                  targetSecIdx: 0,
                  shouldResume,
                  useGap: true
                });
                return 'handled';
              }
            }
          } else {
            updateHUDDisplay(cur);
            const activeIdx = findActiveSentenceIndex(cur);
            if (activeIdx !== -1 && activeIdx !== state.currentSentIndex) {
              const s = state.activeSentences[activeIdx];
              const secUpper = isFinite(nextSecStart) ? (nextSecStart - 0.02) : (curSec.end + 0.05);
              if (s && s.start >= curSec.start - 0.05 && s.start < secUpper) {
                state.currentSentIndex = activeIdx;
                highlightSentence(activeIdx);
              }
            }
            return 'handled';
          }
        }
      }

      return null;
    }

    function runSyncLoop() {
      if (state.isPlaying && !audio.paused && state.activeSentences && state.activeSentences.length > 0) {
        lastRafRunTs = Date.now();
        const cur = audio.currentTime;

        // 寻音着陆守卫：音频未实际跳转到位前锁定目标句高亮与时间戳，必要时二次补跳，彻底杜绝跳回第 0 句
        if (pendingSeekTarget && pendingSeekTarget.token === seekToken) {
          const drift = Math.abs(cur - pendingSeekTarget.time);
          if (drift <= 0.45 && audio.readyState >= 2 && !audio.seeking) {
            clearPendingSeek(true);
            isLoopSeeking = false;
            if (loopSeekTimer) { clearTimeout(loopSeekTimer); loopSeekTimer = null; }
          } else if (Date.now() - pendingSeekTarget.startedAt < 3800) {
            if (audio.readyState >= 1 && !audio.seeking && (Date.now() - pendingSeekTarget.startedAt > 150) && drift > 0.5) {
              try { setAudioPosition(pendingSeekTarget.time); } catch (e) {}
            }
            if (pendingSeekTarget.idx !== -1) {
              state.currentSentIndex = pendingSeekTarget.idx;
              highlightSentence(pendingSeekTarget.idx);
            }
            updateHUDDisplay(pendingSeekTarget.time);
            syncRafId = requestAnimationFrame(runSyncLoop);
            return;
          } else {
            clearPendingSeek(true);
            isLoopSeeking = false;
          }
        }

        // 政治徐涛16天带背原声前奏导言区自动跳过 (每轨仅触发一次，不抢夺手动拖条)
        if (maybeSkipXutaoIntro(cur) || maybeSkipTrack2Prefix(cur)) {
          syncRafId = requestAnimationFrame(runSyncLoop);
          return;
        }

        const loopState = handleLoopBoundary(cur, false);
        if (loopState === 'finished') {
          return;
        }
        if (loopState === 'handled' || loopState === 'waiting') {
          if (state.isPlaying && !isLoopGapWaiting) {
            syncRafId = requestAnimationFrame(runSyncLoop);
          }
          return;
        }

        // 4. 常规高光追踪 (寻音跳转锁保护：寻音期间绝不回退至第0句)
        if (!isLoopSeeking) {
          let activeIdx = findActiveSentenceIndex(cur);
          if (state.playMode === 'range' && hasValidRangeSelection() && activeIdx !== -1) {
            activeIdx = Math.max(state.rangeSelection.startIdx, Math.min(state.rangeSelection.endIdx, activeIdx));
          }
          if (activeIdx === -1) {
            if (state.currentSentIndex !== -1) {
              state.currentSentIndex = -1;
              state.loopCount = 0;
              highlightSentence(null);
              updateHUDDisplay(cur);
            }
          } else if (activeIdx !== state.currentSentIndex) {
            if (lastClickedSentGuard && Date.now() < lastClickedSentGuard.until && cur < lastClickedSentGuard.time + 0.12 && activeIdx !== lastClickedSentGuard.idx) {
              syncRafId = requestAnimationFrame(runSyncLoop);
              return;
            }
            state.currentSentIndex = activeIdx;
            state.loopCount = 0;
            highlightSentence(activeIdx);
            updateHUDDisplay(cur);
          }
        }
      }
      if (state.isPlaying) {
        syncRafId = requestAnimationFrame(runSyncLoop);
      }
    }

    audio.addEventListener('play', () => {
      clearSwitchingAudioSrc();
      clearResumingPlayback();
      userPausedExplicitly = false;
      lockRecoveryAttempted = false;
      state.isPlaying = true;
      if (audio.preload !== 'auto') audio.preload = 'auto';
      if (document.hidden || isIOSLikeEnv()) releaseAllInternalMuteLocks();
      audio.playbackRate = state.speed;
      listenAnchor = makeListenAnchor();

      // 政治徐涛16天带背原声前奏导言区与轨道二“记忆串讲”前置区自动跳过（若用户刚主动点选过句子，不覆盖）
      maybeSkipXutaoIntro(audio.currentTime || 0);
      maybeSkipTrack2Prefix(audio.currentTime || 0);
      if (pendingSeekTarget && pendingSeekTarget.token === seekToken && audio.readyState >= 1 && !audio.seeking && (Date.now() - pendingSeekTarget.startedAt > 120) && Math.abs(audio.currentTime - pendingSeekTarget.time) > 0.35) {
        try { setAudioPosition(pendingSeekTarget.time); } catch (e) {}
      }

      updatePlayBtnUI();
      if (!document.hidden && isDesktopDockPermanent()) expandPlayerDock();
      ensureMediaMetadataPopulated();
      updateMediaSessionState(true);
      scheduleNextTrackPrefetch();
      if (document.hidden) {
        scheduleBgBoundaryCheck();
        startBgWatchdog();
      }
      lastRafRunTs = Date.now();
      if (syncRafId) cancelAnimationFrame(syncRafId);
      syncRafId = requestAnimationFrame(runSyncLoop);
    });

    audio.addEventListener('pause', () => {
      if (isSwitchingAudioSrc && state.isPlaying) {
        updateMediaSessionState(true);
        return;
      }
      if (isLoopGapWaiting) {
        if (syncRafId) {
          cancelAnimationFrame(syncRafId);
          syncRafId = null;
        }
        updateMediaSessionState(true);
        return;
      }
      const pauseNow = Date.now();
      const isExplicitRecentUserPause = userPausedExplicitly || (pauseNow - userInitiatedPauseAt <= 1000);
      const isLockMomentGlitch = Boolean(
        document.hidden &&
        !isExplicitRecentUserPause &&
        wasPlayingBeforeHidden &&
        !lockRecoveryAttempted &&
        hiddenAtTs > 0 &&
        (pauseNow - hiddenAtTs <= 1200) &&
        hasAudioSource() &&
        !audio.error
      );
      if (isLockMomentGlitch) {
        // 刚锁屏瞬间因 iOS WebKit 切换音频会话偶发 pause，立即尝试一次后台无感续播，防止锁屏立刻停音
        lockRecoveryAttempted = true;
        releaseAllInternalMuteLocks();
        playAudioWithStateSync('Lock transition immediate recover', true);
        updateMediaSessionState(true);
        return;
      }
      clearResumingPlayback();
      clearBgBoundaryTimer();
      clearBgWatchdogTimer();
      accumulateListeningTime(true);
      clearPendingSeek(true);
      releaseAllInternalMuteLocks();
      if (document.hidden && !isExplicitRecentUserPause) {
        // 锁屏后（>1.2s）AirPods/锁屏原生控制或 OS 直接暂停：记录为隐式后台停播并清理自动续播标记，严禁解锁屏幕后擅自起播
        if (hiddenAtTs > 0 && (pauseNow - hiddenAtTs > 1200)) {
          wasPlayingBeforeHidden = false;
          interruptedWhileHidden = false;
        } else {
          interruptedWhileHidden = true;
        }
      } else if (isExplicitRecentUserPause) {
        wasPlayingBeforeHidden = false;
        interruptedWhileHidden = false;
      }
      state.isPlaying = false;
      flushPlaybackPosition();
      if (syncRafId) {
        cancelAnimationFrame(syncRafId);
        syncRafId = null;
      }
      updatePlayBtnUI();
      updateMediaSessionState(true);
    });

    audio.addEventListener('seeked', () => {
      listenAnchor = makeListenAnchor();
      if (!isLoopGapWaiting) {
        releaseLoopMuteGuard();
      }
      updateMediaSessionState(true);
      if (pendingSeekTarget && pendingSeekTarget.token === seekToken) {
        if (Math.abs(audio.currentTime - pendingSeekTarget.time) <= 0.45 && audio.readyState >= 2 && !audio.seeking) {
          clearPendingSeek(true);
          isLoopSeeking = false;
          if (loopSeekTimer) { clearTimeout(loopSeekTimer); loopSeekTimer = null; }
        } else if (audio.readyState >= 1 && Date.now() - pendingSeekTarget.startedAt < 3500) {
          try { setAudioPosition(pendingSeekTarget.time); } catch (e) {}
        }
        return;
      }
      if (isLoopSeeking && !audio.seeking && (loopSeekTargetTime === null || Math.abs((audio.currentTime || 0) - loopSeekTargetTime) <= 0.45)) {
        clearLoopSeekLock();
      }
    });

    audio.addEventListener('canplay', () => {
      if (pendingSeekTarget && pendingSeekTarget.token === seekToken) {
        if (Math.abs(audio.currentTime - pendingSeekTarget.time) > 0.35 && !audio.seeking && (Date.now() - pendingSeekTarget.startedAt > 120) && Date.now() - pendingSeekTarget.startedAt < 3500) {
          try { setAudioPosition(pendingSeekTarget.time); } catch (e) {}
        } else if (Math.abs(audio.currentTime - pendingSeekTarget.time) <= 0.45 && audio.readyState >= 2) {
          clearPendingSeek(true);
          clearLoopSeekLock();
        }
      }
    });

    audio.addEventListener('timeupdate', () => {
      const cur = audio.currentTime;
      const dur = audio.duration || 0;

      if (!audio.paused && state.isPlaying && !isLoopGapWaiting) {
        accumulateListeningTime(false);
        updateMediaSessionState(false);
      }

      if (cur > 1 && Date.now() - lastTimeSaveTs > 2000) {
        lastTimeSaveTs = Date.now();
        flushPlaybackPosition(cur);
      }

      if (dur > 0 && el.progressFill) {
        const pct = Math.min(100, (cur / dur) * 100);
        el.progressFill.style.width = pct + '%';
      }
      if (el.timeCurrent) el.timeCurrent.textContent = formatTime(cur);
      if (el.timeTotal && dur > 0) el.timeTotal.textContent = formatTime(dur);

      updateHUDDisplay(cur);

      // 仅当前台 60fps RAF 引擎真实活跃（120ms 内有帧回调且页面可见）时才跳过，切入后台或息屏立即由 timeupdate 接管循环推进
      const rafActive = Boolean(syncRafId) && !document.hidden && (Date.now() - lastRafRunTs <= 120);
      if (!isLoopGapWaiting && !isLoopSeeking && (Date.now() - lastSeekTs > 500)) {
        reconcileStaleMuteLocks();
      }
      if (state.isPlaying && !audio.paused && rafActive) {
        return;
      }

      if (isLoopSeeking) {
        isLoopSeekInFlight(cur);
      }

      if (state.activeSentences && state.activeSentences.length > 0) {
        // 徐涛26天带背原声前奏导言区与轨道二“记忆串讲”自动跳至正文第一考点
        if (!audio.paused && state.isPlaying && (maybeSkipXutaoIntro(cur) || maybeSkipTrack2Prefix(cur))) {
          return;
        }

        if (!audio.paused && state.isPlaying) {
          const loopState = handleLoopBoundary(cur, false);
          if (document.hidden) scheduleBgBoundaryCheck();
          if (loopState) {
            return;
          }
        }

        if (!isLoopSeeking) {
          let activeIdx = findActiveSentenceIndex(cur);
          if (state.playMode === 'range' && hasValidRangeSelection() && activeIdx !== -1) {
            activeIdx = Math.max(state.rangeSelection.startIdx, Math.min(state.rangeSelection.endIdx, activeIdx));
          }
          if (activeIdx === -1) {
            if (state.currentSentIndex !== -1) {
              state.currentSentIndex = -1;
              state.loopCount = 0;
              highlightSentence(null);
            }
          } else if (activeIdx !== state.currentSentIndex) {
            state.currentSentIndex = activeIdx;
            state.loopCount = 0;
            highlightSentence(activeIdx);
          }
        }
      }
    });

    audio.addEventListener('ended', () => {
      clearBgBoundaryTimer();
      clearResumingPlayback();
      accumulateListeningTime(true);
      if (state.sleepTimerMode === 'end_of_item') {
        triggerSleepTimerStop('本篇已播完，定时停播已生效');
        return;
      }
      if (state.playMode === 'item') {
        const t2B = !track2ManualExtraSpan ? getTrack2BodyBounds() : null;
        performLoopTransition(t2B ? t2B.startTime : 0, { targetSentIdx: t2B ? t2B.startIdx : (state.activeSentences?.length ? 0 : null), shouldResume: true, useGap: false });
        return;
      }
      const loopRes = handleLoopBoundary(audio.duration || audio.currentTime || 0, true);
      if (loopRes === 'handled' || loopRes === 'waiting' || loopRes === 'finished') {
        return;
      }
      cancelLoopGapWait();
      if (state.playMode !== 'sequence') {
        // 非顺序播放模式（单句/单段/整题等）播至文末时留在当前篇目从头续播，绝不擅自跳下一篇
        const t2B = !track2ManualExtraSpan ? getTrack2BodyBounds() : null;
        performLoopTransition(t2B ? t2B.startTime : 0, { targetSentIdx: t2B ? t2B.startIdx : (state.activeSentences?.length ? 0 : null), shouldResume: true, useGap: false });
        return;
      }
      // 保持 state.isPlaying 以支持后台自动连播下一篇，若已是最后一篇由 playNextItem 负责收尾停播
      playNextItem();
    });

    audio.addEventListener('loadedmetadata', () => {
      audio.playbackRate = state.speed;
      if (el.timeTotal) el.timeTotal.textContent = formatTime(audio.duration || 0);
      renderProgressTicks();
      ensureMediaMetadataPopulated();
      updateMediaSessionState(true);
      if (state.isPlaying) {
        scheduleNextTrackPrefetch();
        if (document.hidden) scheduleBgBoundaryCheck();
      }
    });

    audio.addEventListener('ratechange', () => {
      accumulateListeningTime(true);
      updateMediaSessionState(true);
      if (document.hidden) scheduleBgBoundaryCheck();
    });

    audio.addEventListener('seeking', () => { listenAnchor = null; });
    audio.addEventListener('playing', () => {
      clearSwitchingAudioSrc();
      listenAnchor = makeListenAnchor();
      if (document.hidden) {
        releaseAllInternalMuteLocks();
      } else {
        if (!pendingSeekTarget || pendingSeekTarget.token !== seekToken || (!audio.seeking && Math.abs((audio.currentTime || 0) - pendingSeekTarget.time) <= 0.45)) {
          releaseInternalMuteLock('pendingSeek');
        }
        if (!isLoopGapWaiting && !isLoopSeeking) {
          releaseInternalMuteLock('loopGuard');
        }
      }
      if (document.hidden) {
        scheduleBgBoundaryCheck();
        startBgWatchdog();
      }
    });
    audio.addEventListener('waiting', () => { accumulateListeningTime(true); listenAnchor = null; });
    audio.addEventListener('emptied', () => {
      if (!state.isPlaying && !isSwitchingAudioSrc) {
        clearBgBoundaryTimer();
        clearBgWatchdogTimer();
      }
      listenAnchor = null;
      listenContext = null;
      updateListenProgressUI();
    });

    window.addEventListener('pagehide', () => {
      releaseAllInternalMuteLocks();
      flushPlaybackPosition();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        hiddenAtTs = Date.now();
        lockRecoveryAttempted = false;
        wasPlayingBeforeHidden = Boolean(state.isPlaying && (!audio.paused || isLoopGapWaiting || isSwitchingAudioSrc || isResumingPlayback));
        interruptedWhileHidden = false;
        flushPlaybackPosition();
        // 锁屏/切后台瞬间：立即清除所有内部静音锁，杜绝定时节流造成静音卡死或 OS 回收音频会话
        releaseAllInternalMuteLocks();
        // 若正处于停顿气口静音等待中，立刻解除等待并恢复真实音量，无需 pause->play
        if (isLoopGapWaiting && state.isPlaying && hasAudioSource()) {
          isLoopGapWaiting = false;
          loopGapEpoch++;
          if (loopGapTimer) {
            clearTimeout(loopGapTimer);
            loopGapTimer = null;
          }
          stopLoopGapKeepalive();
          updateHUDDisplay(audio.currentTime || 0);
          updatePlayBtnUI();
          if (audio.paused) {
            playAudioWithStateSync('Background gap flush', true);
          }
        }
        if (state.isPlaying && hasAudioSource()) {
          ensureMediaMetadataPopulated();
          updateMediaSessionState(true);
        }
        scheduleBgBoundaryCheck();
        startBgWatchdog();
        return;
      }
      if (document.visibilityState === 'visible') {
        hiddenAtTs = 0;
        lockRecoveryAttempted = false;
        clearBgBoundaryTimer();
        clearBgWatchdogTimer();
        reconcileStaleMuteLocks();
        lastRafRunTs = 0;
        if (isLoopSeeking && (Date.now() - lastSeekTs >= 350)) {
          isLoopSeeking = false;
        }
        if (!audio.paused && !state.isPlaying && hasAudioSource()) {
          state.isPlaying = true;
          userPausedExplicitly = false;
          updatePlayBtnUI();
          updateMediaSessionState(true);
        }
        if (state.isPlaying && audio.paused && !isLoopGapWaiting && !isSwitchingAudioSrc) {
          state.isPlaying = false;
          updatePlayBtnUI();
          updateMediaSessionState(true);
        }
        // 第一性原理：绝不在解锁亮屏回到前台时擅自自动恢复播放（彻底根治锁屏暂停/停播后解锁偷跑自动外放）；
        // 若确系后台非用户操作被打断，仅展示可点击“继续播放”胶囊由用户主动确认拉起。
        const shouldOfferResumeToast = Boolean(
          wasPlayingBeforeHidden &&
          interruptedWhileHidden &&
          !userPausedExplicitly &&
          audio.paused &&
          !isLoopGapWaiting &&
          hasAudioSource()
        );
        wasPlayingBeforeHidden = false;
        interruptedWhileHidden = false;
        if (shouldOfferResumeToast) {
          const sentNum = (state.currentSentIndex >= 0) ? `（第 ${state.currentSentIndex + 1} 句）` : '';
          showToast(`音频已暂停${sentNum}`, 4200, {
            label: '继续播放',
            replaceKey: 'ios-interrupt-resume',
            onClick: () => {
              ensureAudioContextWarmed();
              resumeAudioPlayback();
            }
          });
        }
        if (state.isPlaying && !audio.paused && state.activeSentences && state.activeSentences.length > 0) {
          const cur = audio.currentTime || 0;
          if (state.playMode === 'sequence' || state.playMode === 'item') {
            const activeIdx = findActiveSentenceIndex(cur);
            if (activeIdx === -1) {
              state.currentSentIndex = -1;
              highlightSentence(null);
            } else {
              state.currentSentIndex = activeIdx;
            }
          }
          if (state.currentSentIndex >= 0 && state.currentSentIndex < state.activeSentences.length) {
            highlightSentence(state.currentSentIndex, { forceScroll: true });
          }
          updateHUDDisplay(cur);
          updateMediaSessionState(true);
          if (syncRafId) cancelAnimationFrame(syncRafId);
          syncRafId = requestAnimationFrame(runSyncLoop);
        }
      }
    });

    audio.addEventListener('error', () => {
      if (!hasAudioSource() || !audio.error) return;
      const errCode = audio.error.code;
      const curSrc = audio.getAttribute('src') || audio.src || '';
      const wasPlaying = Boolean(state.isPlaying);
      const resumeTime = (pendingSeekTarget && pendingSeekTarget.token === seekToken)
        ? pendingSeekTarget.time
        : (audio.currentTime || 0);
      const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
      console.warn('Audio decode/pipeline error:', errCode, audio.error.message || '', curSrc);
      clearBgBoundaryTimer();
      clearBgWatchdogTimer();
      clearSwitchingAudioSrc();
      cancelLoopGapWait();
      clearPendingSeek(true);
      releaseAllInternalMuteLocks();
      isLoopSeeking = false;
      if (loopSeekTimer) {
        clearTimeout(loopSeekTimer);
        loopSeekTimer = null;
      }
      if (syncRafId) {
        cancelAnimationFrame(syncRafId);
        syncRafId = null;
      }
      state.isPlaying = false;
      updatePlayBtnUI();
      updateMediaSessionState(true);
      if (isOffline) {
        collapsePlayerDock();
        showToast('当前处于离线状态：正文与骨架可正常阅读，未缓存音频需联网后播放', 3000);
        return;
      }
      // 对同一音频源最多自动尝试一次无感重载恢复，防止死循环
      if (curSrc && lastAudioErrorRecoverSrc !== curSrc && (errCode === 2 || errCode === 3)) {
        lastAudioErrorRecoverSrc = curSrc;
        try {
          audio.load();
          const recoverEpoch = manualSeekEpoch;
          const recoverGen = audioTrackGen;
          audio.addEventListener('loadedmetadata', () => {
            if (recoverEpoch !== manualSeekEpoch || recoverGen !== audioTrackGen || audio.error) return;
            try {
              if (resumeTime > 0.2) {
                const dur = audio.duration || 0;
                setAudioPosition(dur > 0 ? Math.min(resumeTime, Math.max(0, dur - 0.1)) : resumeTime);
              }
              if (wasPlaying) {
                state.isPlaying = true;
                updatePlayBtnUI();
                playAudioWithStateSync('Error auto-recover', true);
              }
            } catch (e) {}
          }, { once: true });
          return;
        } catch (e) {}
      }
      collapsePlayerDock();
      showToast('音频加载或解码异常，点击句子或播放键可重试', 2600);
    });
  }

  function updatePlayBtnUI() {
    const centerPlaySvg = document.getElementById('centerIconPlay');
    const centerPauseSvg = document.getElementById('centerIconPause');
    const centerPlayLabel = document.getElementById('centerPlayLabel');
    if (state.isPlaying) {
      if (centerPlaySvg) centerPlaySvg.style.display = 'none';
      if (centerPauseSvg) centerPauseSvg.style.display = 'block';
      if (centerPlayLabel) centerPlayLabel.textContent = '暂停';
    } else {
      if (centerPlaySvg) centerPlaySvg.style.display = 'block';
      if (centerPauseSvg) centerPauseSvg.style.display = 'none';
      if (centerPlayLabel) centerPlayLabel.textContent = '播放';
    }

    if (el.paperContent) {
      el.paperContent.querySelectorAll('.recite-chapter-play-btn').forEach(btn => {
        btn.classList.toggle('playing', state.isPlaying);
        const textEl = btn.querySelector('.play-btn-text');
        if (textEl) {
          textEl.textContent = state.isPlaying ? '暂停背诵' : '整章背诵音频';
        }
      });
      el.paperContent.querySelectorAll('.card-audio-btn').forEach(btn => {
        btn.classList.toggle('playing', state.isPlaying);
        const textEl = btn.querySelector('.audio-btn-text');
        if (textEl) {
          textEl.textContent = state.isPlaying ? '暂停伴读' : '试听伴读';
        }
      });
    }

    if (!el.playBtn) return;
    if (state.isPlaying) {
      el.playBtn.innerHTML = `
        <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor">
          <rect x="6" y="4" width="4" height="16" rx="1"></rect>
          <rect x="14" y="4" width="4" height="16" rx="1"></rect>
        </svg>`;
      el.playBtn.title = "暂停播放";
    } else {
      el.playBtn.innerHTML = `
        <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor">
          <polygon points="6 4 20 12 6 20 6 4"></polygon>
        </svg>`;
      el.playBtn.title = "播放音频";
    }
  }

  function formatTime(sec) {
    if (isNaN(sec) || sec < 0) return '00:00';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }

  function switchPolSubCard(targetCard, autoPlay = true) {
    if (!targetCard) return;
    flushPlaybackPosition();
    state.polSubCardId = targetCard.cardId;
    state.currentSentIndex = -1;
    state.loopCount = 0;
    localStorage.setItem('kaoyan_pol_subcard_id', targetCard.cardId);
    document.querySelectorAll('#polSubcardPills .playlist-chip-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.cardId === targetCard.cardId);
    });
    const bodyEl = document.getElementById('polSubcardBody');
    if (bodyEl) {
      bodyEl.innerHTML = targetCard.lectureHtml || '';
      activateSubCardAudio(targetCard, autoPlay);
      enhanceClozeKeywords();
      buildFrameworkIndex();
      notifyPaperRendered();
    }
  }

  function playNextItem(autoPlay = true) {
    if (state.currentSubject === 'pol' && state.polSubMode === 'recite47' && state.currentTrack === 2 && state.activeItem?.track2?.subCards?.length > 1) {
      const subCards = state.activeItem.track2.subCards;
      const curIdx = subCards.findIndex(c => c.cardId === state.polSubCardId);
      if (curIdx >= 0 && curIdx < subCards.length - 1) {
        switchPolSubCard(subCards[curIdx + 1], autoPlay);
        return;
      }
    }
    const list = getCurrentItemsList();
    const currIdx = list.findIndex(x => x.id === state.activeItemId);
    if (currIdx !== -1 && currIdx < list.length - 1) {
      selectItem(list[currIdx + 1].id, autoPlay);
    } else {
      state.isPlaying = false;
      try { if (!audio.paused) audio.pause(); } catch (e) {}
      updatePlayBtnUI();
      updateMediaSessionState(true);
      showToast('已是当前筛选列表最后一篇考点', 1800);
    }
  }

  function playPrevItem(autoPlay = true) {
    if (state.currentSubject === 'pol' && state.polSubMode === 'recite47' && state.currentTrack === 2 && state.activeItem?.track2?.subCards?.length > 1) {
      const subCards = state.activeItem.track2.subCards;
      const curIdx = subCards.findIndex(c => c.cardId === state.polSubCardId);
      if (curIdx > 0) {
        switchPolSubCard(subCards[curIdx - 1], autoPlay);
        return;
      }
    }
    const list = getCurrentItemsList();
    const currIdx = list.findIndex(x => x.id === state.activeItemId);
    if (currIdx > 0) {
      selectItem(list[currIdx - 1].id, autoPlay);
    } else {
      showToast('已是当前筛选列表第一篇考点', 1800);
    }
  }

  function switchXutaoVoice(nextVoice, dayItem = state.activeItem) {
    if (!dayItem) return;
    flushPlaybackPosition();
    const shouldPlay = Boolean(state.isPlaying || isLoopGapWaiting || !audio.paused);
    const ptLen = Array.isArray(dayItem.points) ? dayItem.points.length : 0;
    const curPtIdx = (state.currentSentIndex >= 0 && state.currentSentIndex < ptLen) ? state.currentSentIndex : 0;
    state.polXtVoice = nextVoice;
    localStorage.setItem('kaoyan_pol_xt_voice', nextVoice);
    document.querySelectorAll('#xtVoiceSwitcher .xt-voice-btn, .xt-voice-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.voice === nextVoice);
    });
    setXutao16Audio(dayItem, nextVoice, shouldPlay, curPtIdx);
    if (typeof updateFloatingQuickStack === 'function') updateFloatingQuickStack();
    showToast(`已切换至【${nextVoice === 'anlang' ? '龙安朗 AI 干货版' : '徐涛原声带背版'}】`, 2000);
  }

  function setupEventListeners() {
    // HUD 轨道点击快速切换
    if (el.hudTrackBadge) {
      el.hudTrackBadge.addEventListener('click', (e) => {
        e.stopPropagation();
        switchTrackOrVoice();
      });
    }

    // HUD 答题骨架点击展开大纲抽屉
    if (el.hudFrameworkTrigger) {
      el.hudFrameworkTrigger.addEventListener('click', openOutlineDrawer);
    }
    if (el.btnOpenOutline) {
      el.btnOpenOutline.addEventListener('click', (e) => {
        e.stopPropagation();
        openOutlineDrawer();
      });
    }
    if (el.outlineDrawerClose) {
      el.outlineDrawerClose.addEventListener('click', closeOutlineDrawer);
    }
        if (el.playModeClose) {
      el.playModeClose.addEventListener('click', closePlayModeDrawer);
    }
    if (el.playModeBackdrop) {
      el.playModeBackdrop.addEventListener('click', closePlayModeDrawer);
    }
    if (el.outlineDrawerBackdrop) {
      el.outlineDrawerBackdrop.addEventListener('click', closeOutlineDrawer);
    }

    // 掌握度印章切换与研学看板
    if (el.btnMasteryToggle) {
      el.btnMasteryToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        cycleCurrentItemMastery();
      });
    }
    if (el.btnListenCountAdd) {
      el.btnListenCountAdd.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!state.activeItemId) return;
        incrementItemListenCount(state.activeItemId, { source: 'manual' });
      });
    }

    // 正文顶部 stage-tier (如 T0/T1/题眼 胶囊) 点击交互增强：聚焦分级筛选并联动弹出题库抽屉
    if (el.stageTier) {
      el.stageTier.setAttribute('role', 'button');
      el.stageTier.setAttribute('tabindex', '0');
      el.stageTier.setAttribute('title', '点击按此分级筛选题库 · 打开考点抽屉');

      const handleStageTierClick = (e) => {
        if (e) e.stopPropagation();
        
        const sub = state.currentSubject;
        if (sub === '807' || sub === '706') {
          const itemLevel = state.activeItem?.level || el.stageTier.textContent.trim() || 'T0';
          // 若当前未以此分级筛选，则聚焦该级别；若已在此级别，则轮换回全部考点 (all)
          if (state.tierFilter !== itemLevel) {
            state.tierFilter = itemLevel;
            showToast(`已聚焦【${itemLevel}】级别考点`, 1800);
          } else {
            state.tierFilter = 'all';
            showToast('已重置为【全部考点】', 1800);
          }

          // 同步更新题库顶部筛选 pills
          if (el.filterPillsWrap) {
            el.filterPillsWrap.querySelectorAll('.filter-pill').forEach(b => {
              const pId = b.dataset.tier || b.dataset.filter;
              b.classList.toggle('active', pId === state.tierFilter);
            });
          }
          renderSidebarList();
        } else if (sub === 'en') {
          const itemType = state.activeItem?.category_id || state.activeItem?.type || 'all';
          if (state.tierFilter !== itemType && itemType !== 'all') {
            state.tierFilter = itemType;
            showToast(`已聚焦【${state.activeItem?.level || itemType}】类范文`, 1800);
          } else {
            state.tierFilter = 'all';
            showToast('已重置为【全部范文】', 1800);
          }
          if (el.filterPillsWrap) {
            el.filterPillsWrap.querySelectorAll('.filter-pill').forEach(b => {
              const pId = b.dataset.tier || b.dataset.filter;
              b.classList.toggle('active', pId === state.tierFilter);
            });
          }
          renderSidebarList();
        } else if (sub === 'pol') {
          if (state.polSubMode === 'recite47' && state.activeItem?.category) {
            const itemCat = state.activeItem.category;
            if (state.polCategory !== itemCat) {
              state.polCategory = itemCat;
              localStorage.setItem('kaoyan_pol_cat', itemCat);
              document.querySelectorAll('[data-pol-cat]').forEach(b => {
                b.classList.toggle('active', b.dataset.polCat === itemCat);
              });
              renderSidebarList();
              showToast(`已聚焦【${state.activeItem.categoryName || itemCat}】模块`, 1800);
            }
          }
        }

        // 打开题库抽屉 (移动端弹出侧边抽屉，桌面端若折叠则展开)
        if (isSidebarDrawerMode()) {
          openSidebar();
        } else {
          const appBody = document.querySelector('.app-body');
          if (appBody && appBody.classList.contains('sidebar-collapsed')) {
            appBody.classList.remove('sidebar-collapsed');
            localStorage.setItem('kaoyan_sidebar_collapsed', '0');
          }
        }

        // 平滑滚入当前考点卡片
        setTimeout(() => {
          if (el.itemList) {
            const activeCard = el.itemList.querySelector('.question-card-item.active') || el.itemList.querySelector('.question-card-item');
            if (activeCard) {
              activeCard.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            }
          }
        }, 80);
      };

      el.stageTier.addEventListener('click', handleStageTierClick);
      el.stageTier.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleStageTierClick(e);
        }
      });
    }

    if (el.masteryPillsWrap) {
      const mPills = el.masteryPillsWrap.querySelectorAll('.filter-pill');
      mPills.forEach(pill => {
        pill.addEventListener('click', () => {
          state.masteryFilter = pill.dataset.mastery || 'all';
          mPills.forEach(p => p.classList.toggle('active', p === pill));
          renderSidebarList();

          const matchingList = getCurrentItemsList();
          if (matchingList.length > 0) {
            const currentStillMatches = matchingList.some(it => it.id === state.activeItemId);
            if (!currentStillMatches) {
              selectItem(matchingList[0].id, false);
            }
          }
        });
      });
    }

    if (el.btnStudyDashboard) {
      el.btnStudyDashboard.addEventListener('click', openStudyDashboard);
    }
    if (el.studyDashboardClose) {
      el.studyDashboardClose.addEventListener('click', closeStudyDashboard);
    }
    if (el.studyDashboardBackdrop) {
      el.studyDashboardBackdrop.addEventListener('click', closeStudyDashboard);
    }
    if (el.btnDashPunchToday) {
      el.btnDashPunchToday.addEventListener('click', () => {
        recordStudyPunch();
        showToast('今日研学打卡成功！日拱一卒，功不唐捐！', 2500);
      });
    }
    if (el.btnDashRandomPick) {
      el.btnDashRandomPick.addEventListener('click', () => {
        randomPickUnmasteredT0T1();
      });
    }
    if (el.btnDashExportData) {
      el.btnDashExportData.addEventListener('click', exportStudyBackup);
    }
    if (el.btnDashImportData && el.dashImportFileInput) {
      el.btnDashImportData.addEventListener('click', () => {
        el.dashImportFileInput.click();
      });
      el.dashImportFileInput.addEventListener('change', async (e) => {
        const file = e.target && e.target.files && e.target.files[0];
        if (file) {
          await importStudyBackup(file);
        }
        e.target.value = '';
      });
    }

    setupMediaSessionHandlers();

    if (el.subject807Btn) {
      el.subject807Btn.addEventListener('click', () => switchSubject('807'));
    }

    if (el.subject706Btn) {
      el.subject706Btn.addEventListener('click', () => switchSubject('706'));
    }

    if (el.subjectEnBtn) {
      el.subjectEnBtn.addEventListener('click', () => switchSubject('en'));
    }

    if (el.subjectPolBtn) {
      el.subjectPolBtn.addEventListener('click', () => switchSubject('pol'));
    }

    // 政治子模块切换事件（主舞台与侧边栏全域双向同步）
    document.querySelectorAll('.pol-submode-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.polSubmode;
        if (mode && mode !== state.polSubMode) {
          state.polSubMode = mode;
          localStorage.setItem('kaoyan_pol_submode', mode);
          document.querySelectorAll('.pol-submode-btn').forEach(b => {
            b.classList.toggle('active', b.dataset.polSubmode === mode);
          });
          const showCats = mode === 'recite47' ? 'flex' : 'none';
          if (el.polCategoryPills) el.polCategoryPills.style.display = showCats;
          if (el.stagePolCategoryPills) el.stagePolCategoryPills.style.display = showCats;
          renderSidebarList();
          const list = getCurrentItemsList();
          if (list.length > 0) selectItem(list[0].id, false);
        }
      });
    });

    // 政治五大分类胶囊事件（主舞台与侧边栏全域双向同步）
    document.querySelectorAll('[data-pol-cat]').forEach(btn => {
      btn.addEventListener('click', () => {
        const cat = btn.dataset.polCat;
        if (cat) {
          state.polCategory = cat;
          localStorage.setItem('kaoyan_pol_cat', cat);
          document.querySelectorAll('[data-pol-cat]').forEach(b => {
            b.classList.toggle('active', b.dataset.polCat === cat);
          });
          renderSidebarList();
          const list = getCurrentItemsList();
          if (list.length > 0) selectItem(list[0].id, false);
        }
      });
    });

    if (el.searchInput) {
      let searchDebounceTimer = null;
      const clearSearchBtn = document.getElementById('btn-clear-search');
      const applySearchFilter = (qVal) => {
        state.searchQuery = qVal;
        renderSidebarList();
      };
      el.searchInput.addEventListener('input', (e) => {
        const val = e.target.value;
        if (clearSearchBtn) clearSearchBtn.style.display = val.length > 0 ? 'inline-flex' : 'none';
        if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(() => applySearchFilter(val.trim()), 180);
      });
      el.searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
          applySearchFilter(el.searchInput.value.trim());
          const matchingList = getCurrentItemsList();
          if (matchingList.length > 0 && !matchingList.some(it => it.id === state.activeItemId)) {
            selectItem(matchingList[0].id, false);
          }
        }
      });
      if (clearSearchBtn) {
        clearSearchBtn.addEventListener('click', () => {
          if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
          el.searchInput.value = '';
          clearSearchBtn.style.display = 'none';
          applySearchFilter('');
          el.searchInput.focus();
        });
      }
    }

    if (el.tabTrack1) {
      el.tabTrack1.addEventListener('click', () => {
        if (state.currentTrack === 1) return;
        loadTrackData(1, state.isPlaying);
      });
    }

    if (el.tabTrack2) {
      el.tabTrack2.addEventListener('click', () => {
        if (state.currentTrack === 2) return;
        loadTrackData(2, state.isPlaying);
      });
    }

    if (el.playBtn) {
      el.playBtn.addEventListener('click', () => {
        toggleAudioPlayback();
      });
    }

    if (el.prevBtn) {
      el.prevBtn.addEventListener('click', () => playPrevItem());
    }

    if (el.nextBtn) {
      el.nextBtn.addEventListener('click', () => playNextItem());
    }

    if (el.rewindBtn) {
      el.rewindBtn.addEventListener('click', () => {
        if (!hasAudioSource()) {
          showToast('当前卡片暂无伴读音频', 1600);
          return;
        }
        const cur = audio.currentTime || 0;
        const nextT = Math.max(0, cur - 5);
        setAudioPosition(nextT);
        if (el.timeCurrent) el.timeCurrent.textContent = formatTime(nextT);
        if (audio.duration && isFinite(audio.duration) && el.progressFill) {
          el.progressFill.style.width = ((nextT / audio.duration) * 100) + '%';
        }
        syncManualSeekPointers(nextT);
        if (cur <= 0.15) {
          showToast('已回到音频开头', 1200);
        }
      });
    }

    if (el.forwardBtn) {
      el.forwardBtn.addEventListener('click', () => {
        if (!hasAudioSource()) {
          showToast('当前卡片暂无伴读音频', 1600);
          return;
        }
        const cur = audio.currentTime || 0;
        const dur = audio.duration;
        if (dur && isFinite(dur) && cur >= dur - 0.15) {
          showToast('已到达音频末尾', 1200);
          return;
        }
        const nextT = (dur && isFinite(dur)) ? Math.min(dur, cur + 5) : (cur + 5);
        setAudioPosition(nextT);
        if (el.timeCurrent) el.timeCurrent.textContent = formatTime(nextT);
        if (dur && isFinite(dur) && el.progressFill) {
          el.progressFill.style.width = ((nextT / dur) * 100) + '%';
        }
        syncManualSeekPointers(nextT);
      });
    }

    // 进度条拖拽与点击
    if (el.progressBar) {
      let isDragging = false;
      const handleSeek = (e) => {
        const rect = el.progressBar.getBoundingClientRect();
        if (!rect.width) return;
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const pos = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        if (audio.duration && isFinite(audio.duration)) {
          const nextT = pos * audio.duration;
          setAudioPosition(nextT);
          if (el.progressFill) {
            el.progressFill.style.width = (pos * 100) + '%';
          }
          if (el.timeCurrent) {
            el.timeCurrent.textContent = formatTime(nextT);
          }
          syncManualSeekPointers(nextT);
        }
      };

      el.progressBar.addEventListener('click', handleSeek);

      el.progressBar.addEventListener('mousedown', (e) => {
        isDragging = true;
        handleSeek(e);
      });
      window.addEventListener('mousemove', (e) => {
        if (isDragging) {
          e.preventDefault();
          handleSeek(e);
        }
      });
      window.addEventListener('mouseup', () => {
        if (isDragging) isDragging = false;
      });

      el.progressBar.addEventListener('touchstart', (e) => {
        isDragging = true;
        dockSwipeBlockedByProgress = true;
        e.stopPropagation();
        handleSeek(e);
      }, { passive: true });
      window.addEventListener('touchmove', (e) => {
        if (isDragging) {
          if (e.cancelable) e.preventDefault();
          handleSeek(e);
        }
      }, { passive: false });
      const endProgressTouch = () => {
        if (isDragging) isDragging = false;
        if (dockSwipeBlockedByProgress) {
          setTimeout(() => { dockSwipeBlockedByProgress = false; }, 80);
        }
      };
      window.addEventListener('touchend', endProgressTouch);
      window.addEventListener('touchcancel', endProgressTouch);
    }

    // 倍速选项复用顶部 IIFE 作用域 SPEED_OPTIONS

    function openSpeedModal() {
      const modal = document.getElementById('speedModal');
      const backdrop = document.getElementById('speedModalBackdrop');
      if (!modal || !backdrop) return;
      if (speedModalCloseTimer) {
        clearTimeout(speedModalCloseTimer);
        speedModalCloseTimer = null;
      }

      const grid = document.getElementById('speedModalGrid');
      if (grid) {
        grid.innerHTML = SPEED_OPTIONS.map(spd => {
          const isActive = Math.abs(state.speed - spd) < 0.01;
          const isNormal = Math.abs(spd - 1.0) < 0.01;
          return `<button type="button" class="speed-option-btn ${isActive ? 'active' : ''}" data-speed="${spd}">
            <span class="speed-opt-val">${spd.toFixed(1)}x</span>
            ${isNormal ? '<span class="speed-opt-tag">原速</span>' : ''}
          </button>`;
        }).join('');

        grid.querySelectorAll('.speed-option-btn').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const spd = parseFloat(btn.dataset.speed);
            if (!isNaN(spd)) {
              state.speed = spd;
              audio.playbackRate = state.speed;
              localStorage.setItem('kaoyan_speed', String(state.speed));
              if (el.speedBtn && el.speedBtn.querySelector('span')) {
                el.speedBtn.querySelector('span').textContent = `${state.speed.toFixed(1)}x`;
              }
              closeSpeedModal();
              showToast(`切换语速为 ${spd.toFixed(1)}x`, 1200);
            }
          });
        });
      }

      setPlayerDockReceded(true);
      lockBodyScroll('speedModal');
      backdrop.style.display = 'block';
      modal.style.display = 'block';
      requestAnimationFrame(() => {
        backdrop.classList.add('open');
        modal.classList.add('open');
        modal.setAttribute('aria-hidden', 'false');
      });
    }

    function closeSpeedModal() {
      const modal = document.getElementById('speedModal');
      const backdrop = document.getElementById('speedModalBackdrop');
      if (!modal || !backdrop) return;
      if (speedModalCloseTimer) clearTimeout(speedModalCloseTimer);

      backdrop.classList.remove('open');
      modal.classList.remove('open');
      modal.setAttribute('aria-hidden', 'true');
      unlockBodyScroll('speedModal');
      setPlayerDockReceded(false);
      speedModalCloseTimer = setTimeout(() => {
        if (!modal.classList.contains('open')) {
          backdrop.style.display = 'none';
          modal.style.display = 'none';
        }
        speedModalCloseTimer = null;
      }, 240);
    }
    window.__closeSpeedModal = closeSpeedModal;

    // 倍速按钮点击：唤起精美倍速直选弹窗
    if (el.speedBtn) {
      el.speedBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openSpeedModal();
      });
    }

    const speedCloseBtn = document.getElementById('speedModalClose');
    if (speedCloseBtn) {
      speedCloseBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeSpeedModal();
      });
    }
    const speedBackdropEl = document.getElementById('speedModalBackdrop');
    if (speedBackdropEl) {
      speedBackdropEl.addEventListener('click', (e) => {
        e.stopPropagation();
        closeSpeedModal();
      });
    }


    // 背诵遮罩自测模式 (正常研读 / 采分词挖空 / 看纲默背) 全端同步
    if (el.clozeModeBtn) {
      el.clozeModeBtn.addEventListener('click', () => {
        const nextMode = state.clozeMode === 'off' ? 'keyword' : (state.clozeMode === 'keyword' ? 'body' : 'off');
        applyClozeModeState(nextMode, true);
      });
    }

    // AI 采分眼分层挖空筛选条 (#clozeFilterBar)
    const clozeFilterBarEl = el.clozeFilterBar || document.getElementById('clozeFilterBar');
    if (clozeFilterBarEl) {
      el.clozeFilterBar = clozeFilterBarEl;
      clozeFilterBarEl.addEventListener('click', (e) => {
        const pill = e.target && e.target.closest ? e.target.closest('[data-cloze-filter]') : null;
        if (!pill) return;
        const mode = pill.dataset.clozeFilter || 'all';
        setClozeFilterMode(mode);
      });
    }
    syncClozeFilterBarUI();

    // 听读背诵循环模式选择抽屉
    if (el.loopModeBtn) {
      el.loopModeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPlayModeDrawer();
      });
    }

    // 主题切换（顶栏与设置抽屉双向同步）
    if (el.themeToggleBtn) {
      el.themeToggleBtn.addEventListener('click', () => {
        const nextTheme = state.theme === 'parchment' ? 'dark' : 'parchment';
        applyThemeState(nextTheme);
      });
    }

    // 字号调节（顶栏与设置抽屉共享基准状态）
    if (el.fontDecBtn) {
      el.fontDecBtn.addEventListener('click', () => {
        applyFontSizeState(state.fontSize - 1);
      });
    }

    if (el.fontIncBtn) {
      el.fontIncBtn.addEventListener('click', () => {
        applyFontSizeState(state.fontSize + 1);
      });
    }

    // 字体切换（使用全局统一的 fontFamilies，同步顶栏与设置抽屉）
    const fontSwitchBtn = document.getElementById('btn-font-switch');
    const savedFont = localStorage.getItem('kaoyan_font_family');
    const initialFont = fontFamilies.find(f => f.id === savedFont || (savedFont === 'hei' && f.id === 'sans')) || fontFamilies[0];
    applyFontGlobal(initialFont);

    if (fontSwitchBtn) {
      fontSwitchBtn.addEventListener('click', () => {
        const curId = document.documentElement.getAttribute('data-font') || 'song';
        const curIdx = fontFamilies.findIndex(f => f.id === curId);
        const nextFont = fontFamilies[(Math.max(0, curIdx) + 1) % fontFamilies.length];
        applyFontGlobal(nextFont);
        localStorage.setItem('kaoyan_font_family', nextFont.id);
        if (typeof window.__syncSettingsUI === 'function') window.__syncSettingsUI();
      });
    }

    // 侧边栏折叠 (iPad & 桌面) 与移动端抽屉
    const appBody = document.querySelector('.app-body');
    const sidebarCollapseBtn = document.getElementById('btn-sidebar-collapse');

    // 恢复本地存储的侧边栏折叠状态 (大屏/iPad)
    if (!isSidebarDrawerMode() && localStorage.getItem('kaoyan_sidebar_collapsed') === '1') {
      if (appBody) appBody.classList.add('sidebar-collapsed');
    }

    if (el.mobileMenuBtn && el.sidebar) {
      el.mobileMenuBtn.addEventListener('click', () => {
        if (isSidebarDrawerMode()) {
          toggleSidebar();
        } else {
          if (appBody) {
            const isCollapsed = appBody.classList.toggle('sidebar-collapsed');
            localStorage.setItem('kaoyan_sidebar_collapsed', isCollapsed ? '1' : '0');
            if (!isCollapsed) {
              requestAnimationFrame(() => scrollActiveSidebarItemIntoView('auto'));
            }
          }
        }
      });
    }

    if (sidebarCollapseBtn) {
      sidebarCollapseBtn.addEventListener('click', () => {
        if (isSidebarDrawerMode()) {
          closeSidebar();
        } else {
          if (appBody) {
            appBody.classList.add('sidebar-collapsed');
            localStorage.setItem('kaoyan_sidebar_collapsed', '1');
          }
        }
      });
    }

    if (el.backdrop && el.sidebar) {
      el.backdrop.addEventListener('click', () => {
        closeSidebar();
      });
    }

    // 监听正文区域及全局主舞台用户手动滚动/滑动/触控，防打架 (Bug Fix 4)
    isProgrammaticScrolling = false;
    let returnPillRafId = 0;
    const scheduleReturnPillUpdate = () => {
      if (returnPillRafId) return;
      returnPillRafId = requestAnimationFrame(() => {
        returnPillRafId = 0;
        updateReturnActivePill();
        updateFloatingQuickStack();
      });
    };
    const markUserScroll = (e) => {
      if (isBodyScrollLocked() || isProgrammaticScrolling) return;
      state.lastUserScrollTime = Date.now();
      scheduleReturnPillUpdate();
    };

    const mainStageEl = document.querySelector('.main-stage');
    // 仅用户真实触控或滚轮手势才抑制自动聚焦，程序化 smooth scroll 绝不自锁！
    if (mainStageEl) {
      mainStageEl.addEventListener('wheel', markUserScroll, { passive: true });
      mainStageEl.addEventListener('touchstart', markUserScroll, { passive: true });
      mainStageEl.addEventListener('touchmove', markUserScroll, { passive: true });
      mainStageEl.addEventListener('scroll', scheduleReturnPillUpdate, { passive: true });
    }
    window.addEventListener('wheel', markUserScroll, { passive: true });
    window.addEventListener('touchstart', markUserScroll, { passive: true });
    window.addEventListener('touchmove', markUserScroll, { passive: true });
    window.addEventListener('scroll', scheduleReturnPillUpdate, { passive: true });
    if (el.paperContent) {
      el.paperContent.addEventListener('wheel', markUserScroll, { passive: true });
      el.paperContent.addEventListener('touchstart', markUserScroll, { passive: true });
      el.paperContent.addEventListener('touchmove', markUserScroll, { passive: true });
    }

    const returnActiveBtn = document.getElementById('btnReturnActiveSent');
    if (returnActiveBtn) {
      returnActiveBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.lastUserScrollTime = 0;
        returnActiveBtn.style.display = 'none';
        if (state.currentSentIndex >= 0 && state.activeSentences && state.activeSentences[state.currentSentIndex]) {
          highlightSentence(state.currentSentIndex, true);
        } else if (lastSpotlightEl && lastSpotlightEl.isConnected) {
          try {
            lastSpotlightEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          } catch (err) {}
        }
      });
    }

    const floatTrack1Btn = document.getElementById('btnFloatTrack1');
    const floatTrack2Btn = document.getElementById('btnFloatTrack2');
    const floatScrollTopBtn = document.getElementById('btnFloatScrollTop');
    if (floatTrack1Btn) {
      floatTrack1Btn.addEventListener('click', (e) => {
        e.stopPropagation();
        switchTrackOrVoice(1);
      });
    }
    if (floatTrack2Btn) {
      floatTrack2Btn.addEventListener('click', (e) => {
        e.stopPropagation();
        switchTrackOrVoice(2);
      });
    }
    if (floatScrollTopBtn) {
      floatScrollTopBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        scrollMainStageToTop('smooth');
      });
    }

    const paperPrevBtn = document.getElementById('btnPaperPrev');
    const paperNextBtn = document.getElementById('btnPaperNext');
    if (paperPrevBtn) {
      paperPrevBtn.addEventListener('click', () => {
        playPrevItem(state.isPlaying);
      });
    }
    if (paperNextBtn) {
      paperNextBtn.addEventListener('click', () => {
        playNextItem(state.isPlaying);
      });
    }


    // 浮动圆形播放驻留键与收起按钮
    const fabPlayBtn = document.getElementById('dock-fab-play');
    if (fabPlayBtn) {
      fabPlayBtn.addEventListener('click', () => {
        toggleAudioPlayback();
      });
    }


    // 播放坞下滑手势与全宽收起控制 (随时轻松收起，严格隔离进度条拖拽)
    const playerDockEl = document.getElementById('playerDock') || document.querySelector('.player-dock');
    if (playerDockEl) {
      let touchStartY = 0;
      let touchStartX = 0;
      let dockSwipeStartedOnProgress = false;
      playerDockEl.addEventListener('touchstart', (e) => {
        dockSwipeStartedOnProgress = Boolean(
          dockSwipeBlockedByProgress ||
          (e.target && e.target.closest && e.target.closest('#progress-bar, .progress-track-wrapper, .dock-progress-row'))
        );
        if (!dockSwipeStartedOnProgress && e.touches && e.touches.length === 1) {
          touchStartY = e.touches[0].clientY;
          touchStartX = e.touches[0].clientX;
        }
      }, { passive: true });

      playerDockEl.addEventListener('touchend', (e) => {
        if (dockSwipeStartedOnProgress || dockSwipeBlockedByProgress) {
          dockSwipeStartedOnProgress = false;
          return;
        }
        if (e.changedTouches && e.changedTouches.length === 1) {
          const deltaY = e.changedTouches[0].clientY - touchStartY;
          const deltaX = Math.abs(e.changedTouches[0].clientX - touchStartX);
          if (deltaY > 32 && deltaY > deltaX) {
            collapsePlayerDock();
          }
        }
      }, { passive: true });
      playerDockEl.addEventListener('touchcancel', () => {
        dockSwipeStartedOnProgress = false;
      }, { passive: true });
    }

    const dragHandle = document.getElementById('dockDragHandle');
    if (dragHandle) {
      dragHandle.addEventListener('click', () => {
        collapsePlayerDock();
      });
    }

    const collapseDockBtn = document.getElementById('btnCollapseDock');
    if (collapseDockBtn) {
      collapseDockBtn.addEventListener('click', () => {
        collapsePlayerDock();
      });
    }

    // 默认未播放时收起播放坞，仅驻留精致圆形播放键
    collapsePlayerDock();

    // 恢复本地存储配置并全端同步 UI
    const savedTheme = localStorage.getItem('kaoyan_theme');
    applyThemeState(savedTheme === 'dark' ? 'dark' : 'parchment');

    const savedFontSize = parseInt(localStorage.getItem('kaoyan_font_size') || '', 10);
    if (!isNaN(savedFontSize)) {
      applyFontSizeState(savedFontSize);
    } else {
      applyFontSizeState(state.fontSize || 17);
    }

    const savedSentReps = parseInt(localStorage.getItem('kaoyan_sent_repeat_count'), 10);
    if (REPEAT_COUNT_OPTIONS.includes(savedSentReps)) {
      state.sentenceRepeatCount = savedSentReps;
    }
    const savedSecReps = parseInt(localStorage.getItem('kaoyan_sec_repeat_count'), 10);
    if (savedSecReps === 0 || REPEAT_COUNT_OPTIONS.includes(savedSecReps)) {
      state.sectionRepeatCount = savedSecReps;
    }
    const savedRangeReps = parseInt(localStorage.getItem('kaoyan_range_repeat_count'), 10);
    if (savedRangeReps === 0 || REPEAT_COUNT_OPTIONS.includes(savedRangeReps)) {
      state.rangeRepeatCount = savedRangeReps;
    }
    const savedGapMs = parseInt(localStorage.getItem('kaoyan_loop_gap_ms'), 10);
    if (LOOP_GAP_OPTIONS.some(o => o.ms === savedGapMs)) {
      state.loopGapMs = savedGapMs;
    }

    const savedPlayMode = localStorage.getItem('kaoyan_play_mode');
    if (savedPlayMode && savedPlayMode !== 'range' && PLAY_MODES.some(m => m.id === savedPlayMode)) {
      state.playMode = savedPlayMode;
    }
    updatePlayModeUI(false);

    const rangePickBtn = document.getElementById('btn-range-pick');
    if (rangePickBtn) {
      rangePickBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const rs = state.rangeSelection;
        if (rs && (rs.step === 'pick-start' || rs.step === 'pick-end')) {
          clearRangeLoop(true);
        } else {
          startRangePicking();
        }
      });
    }
    const rangeRepickBtn = document.getElementById('btn-range-repick');
    if (rangeRepickBtn) {
      rangeRepickBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        startRangePicking();
      });
    }
    const rangeExitBtn = document.getElementById('btn-range-exit');
    if (rangeExitBtn) {
      rangeExitBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        clearRangeLoop(true);
      });
    }

    const savedSpeed = parseFloat(localStorage.getItem('kaoyan_speed'));
    if (!isNaN(savedSpeed) && SPEED_OPTIONS.includes(savedSpeed)) {
      state.speed = savedSpeed;
      audio.playbackRate = state.speed;
      if (el.speedBtn && el.speedBtn.querySelector('span')) {
        el.speedBtn.querySelector('span').textContent = `${state.speed.toFixed(1)}x`;
      }
    }
  }



  // ==========================================
  // 方案 C：播放控制坞与底部 5-Tab 导航栏互斥吸附替换机制 (v1.9.6)
  // ==========================================
  state.dockExpanded = true;

  function isDesktopDockPermanent() {
    const nav = document.getElementById('app-bottom-nav');
    return !nav || window.getComputedStyle(nav).display === 'none';
  }

  function applyThemeState(themeName) {
    const safeTheme = themeName === 'dark' ? 'dark' : 'parchment';
    state.theme = safeTheme;
    document.documentElement.setAttribute('data-theme', safeTheme);
    localStorage.setItem('kaoyan_theme', safeTheme);
    if (el.themeToggleBtn) {
      const textEl = el.themeToggleBtn.querySelector('.theme-text');
      const svgEl = el.themeToggleBtn.querySelector('svg');
      if (textEl) textEl.textContent = safeTheme === 'dark' ? '夜读' : '纸境';
      if (svgEl) {
        svgEl.innerHTML = safeTheme === 'dark'
          ? '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>'
          : '<circle cx="12" cy="12" r="5"></circle><line x1="12" y1="1" x2="12" y2="3"></line><line x1="12" y1="21" x2="12" y2="23"></line><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line><line x1="1" y1="12" x2="3" y2="12"></line><line x1="21" y1="12" x2="23" y2="12"></line><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line>';
      }
    }
    if (typeof window.__syncSettingsUI === 'function') window.__syncSettingsUI();
  }

  function applyFontSizeState(nextSize) {
    const clamped = Math.max(14, Math.min(24, parseInt(nextSize, 10) || 17));
    state.fontSize = clamped;
    document.documentElement.style.setProperty('--font-base', `${clamped}px`);
    localStorage.setItem('kaoyan_font_size', String(clamped));
    if (typeof window.__syncSettingsUI === 'function') window.__syncSettingsUI();
  }

  function applyClozeModeState(mode, showToastNotice = false) {
    const prevMode = state.clozeMode;
    const safeMode = (mode === 'keyword' || mode === 'body') ? mode : 'off';
    state.clozeMode = safeMode;
    if (el.clozeModeBtn) el.clozeModeBtn.classList.toggle('active', safeMode !== 'off');
    if (el.clozeModeName) {
      el.clozeModeName.textContent = safeMode === 'off' ? '自测' : (safeMode === 'keyword' ? '挖空' : '默背');
    }
    const tabTest = document.getElementById('nav-tab-test');
    const tabTestLabel = document.getElementById('label-tab-test');
    if (tabTest) tabTest.classList.toggle('active', safeMode !== 'off');
    if (tabTestLabel) {
      tabTestLabel.textContent = safeMode === 'off' ? '自测' : (safeMode === 'keyword' ? '挖空' : '默背');
    }
    if (prevMode !== safeMode && el.paperContent) {
      el.paperContent.querySelectorAll('.revealed, .cloze-revealed').forEach(node => {
        if (node.dataset.clozeFilteredOut !== '1') {
          node.classList.remove('revealed', 'cloze-revealed');
        }
      });
    }
    applyClozeClassToPaper();
    syncClozeFilterBarUI();
    if (prevMode !== safeMode && (safeMode === 'keyword' || prevMode === 'keyword')) {
      enhanceClozeKeywords();
    }
    if (showToastNotice) {
      if (safeMode === 'keyword') {
        showToast('已开启【采分词挖空自测】· 核心术语已遮罩，播到或点击即显', 2500);
      } else if (safeMode === 'body') {
        showToast('已开启【看纲默背自测】· 仅留骨架，轻点先显文、再点即听读', 2500);
      } else {
        showToast('已切换为【正常研读模式】· 全文清晰呈现', 2000);
      }
    }
  }

  function expandPlayerDock() {
    state.dockExpanded = true;
    document.body.classList.add('dock-expanded');
    const dock = document.querySelector('.player-dock');
    if (dock) dock.classList.remove('dock-collapsed');
    setBottomNavActiveTab('');
  }

  function collapsePlayerDock() {
    if (isDesktopDockPermanent()) {
      state.dockExpanded = true;
      const dock = document.querySelector('.player-dock');
      if (dock) dock.classList.remove('dock-collapsed');
      return;
    }
    state.dockExpanded = false;
    document.body.classList.remove('dock-expanded');
    const dock = document.querySelector('.player-dock');
    if (dock) dock.classList.add('dock-collapsed');
  }

  // 抽屉展开时，播放坞与底栏全部自动平滑滑出退下
  function setPlayerDockReceded(receded) {
    const dock = document.querySelector('.player-dock');
    const nav = document.getElementById('app-bottom-nav');
    if (receded) {
      if (dock) dock.classList.add('dock-receded');
      if (nav) nav.classList.add('dock-receded');
    } else {
      const hasOpenDrawer = hasAnyOpenDrawer();
      if (!hasOpenDrawer) {
        if (dock) dock.classList.remove('dock-receded');
        if (nav) nav.classList.remove('dock-receded');
      }
    }
  }

  const fontFamilies = [
    { id: 'song', name: '雅宋', value: '"Songti SC", "STSongti-SC-Regular", "Noto Serif SC", "Source Han Serif SC", SimSun, serif' },
    { id: 'kai', name: '温楷', value: '"Kaiti SC", "STKaiti", "LXGW WenKai Screen", "LXGWWenKaiScreen", KaiTi, serif' },
    { id: 'sans', name: '精黑', value: '-apple-system, BlinkMacSystemFont, "PingFang SC", "SF Pro Text", "Hiragino Sans GB", "Microsoft YaHei", sans-serif' },
    { id: 'fangsong', name: '仿宋', value: '"STFangsong", "FangSong", "FangSong SC", "仿宋", "STSongti-SC-Regular", serif' }
  ];

  function applyFontGlobal(fontObj) {
    if (!fontObj) return;
    document.documentElement.setAttribute('data-font', fontObj.id);
    document.documentElement.style.setProperty('--font-current', fontObj.value);
    document.documentElement.style.setProperty('--font-content', fontObj.value);
    const fontNameLabel = document.getElementById('font-current-name');
    if (fontNameLabel) fontNameLabel.textContent = fontObj.name;
  }

  function setBottomNavActiveTab(activeName) {
    const tabs = {
      syllabus: document.getElementById('nav-tab-syllabus'),
      dashboard: document.getElementById('nav-tab-dashboard'),
      settings: document.getElementById('nav-tab-settings')
    };
    Object.keys(tabs).forEach(name => {
      const btn = tabs[name];
      if (btn) btn.classList.toggle('active', name === activeName);
    });
    const testTab = document.getElementById('nav-tab-test');
    if (testTab) {
      testTab.classList.toggle('active', state.clozeMode !== 'off');
    }
  }

  function setupKubaiNavigation() {
    // 设置中心抽屉元素
    const settingsDrawer = document.getElementById('settingsDrawer');
    const settingsBackdrop = document.getElementById('settingsModalBackdrop');
    const settingsClose = document.getElementById('settingsClose');

    let lastSettingsTrigger = null;
    function openSettings() {
      if (!settingsDrawer) return;
      lastSettingsTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      settingsDrawer.classList.add('open');
      settingsDrawer.setAttribute('aria-hidden', 'false');
      setPlayerDockReceded(true);
      if (settingsBackdrop) {
        settingsBackdrop.style.display = 'block';
        setTimeout(() => settingsBackdrop.classList.add('open'), 10);
      }
      updateSettingsSheetUI();
      setBottomNavActiveTab('settings');
      lockBodyScroll('settingsDrawer');
    }

    function closeSettings() {
      if (!settingsDrawer) return;
      settingsDrawer.classList.remove('open');
      settingsDrawer.setAttribute('aria-hidden', 'true');
      if (settingsBackdrop) {
        settingsBackdrop.classList.remove('open');
        setTimeout(() => {
          if (!settingsDrawer.classList.contains('open')) settingsBackdrop.style.display = 'none';
        }, 280);
      }
      setPlayerDockReceded(false);
      setBottomNavActiveTab('');
      unlockBodyScroll('settingsDrawer');
      if (lastSettingsTrigger && typeof lastSettingsTrigger.focus === 'function' && document.body.contains(lastSettingsTrigger)) {
        try { lastSettingsTrigger.focus({ preventScroll: true }); } catch (e) {}
      }
      lastSettingsTrigger = null;
    }

    function updateSettingsSheetUI() {
      const themeP = document.getElementById('sheetThemeParchment');
      const themeD = document.getElementById('sheetThemeDark');
      if (themeP && themeD) {
        themeP.classList.toggle('active', state.theme === 'parchment');
        themeD.classList.toggle('active', state.theme === 'dark');
      }
      const curFontId = document.documentElement.getAttribute('data-font') || 'song';
      document.querySelectorAll('.font-card-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.fontId === curFontId);
      });
      const sizeValLabel = document.getElementById('sheetFontSizeVal');
      if (sizeValLabel) {
        const percent = Math.round((state.fontSize / 17) * 100);
        sizeValLabel.textContent = `${percent}% (字号 ${state.fontSize}px)`;
      }
      const syncValLabel = document.getElementById('sheetSyncVal');
      if (syncValLabel) {
        const curOff = (typeof state.syncOffset === 'number') ? state.syncOffset : 0.15;
        if (Math.abs(curOff) < 0.01) {
          syncValLabel.textContent = '原速直读 (0.00s · 原生声学)';
        } else if (Math.abs(curOff - 0.15) < 0.02 || Math.abs(curOff - 0.18) < 0.02) {
          syncValLabel.textContent = `极速前瞻 (+${curOff.toFixed(2)}s · 灵敏跟随)`;
        } else if (curOff > 0) {
          syncValLabel.textContent = `灵敏前置 (+${curOff.toFixed(2)}s)`;
        } else {
          syncValLabel.textContent = `舒缓微调 (${curOff.toFixed(2)}s)`;
        }
      }
      document.querySelectorAll('.sync-card-btn').forEach(b => {
        if (b.classList.contains('media-track-btn')) return;
        const val = parseFloat(b.dataset.offset);
        const curOff = (typeof state.syncOffset === 'number') ? state.syncOffset : 0.15;
        b.classList.toggle('active', Math.abs(val - curOff) < 0.015);
      });
      const mediaTrackVal = document.getElementById('sheetMediaTrackVal');
      if (mediaTrackVal) {
        mediaTrackVal.textContent = state.mediaTrackMode === 'sentence' ? '切句（重听上句 / 跳下句）' : '切篇（默认）';
      }
      document.querySelectorAll('.media-track-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.mediaTrack === state.mediaTrackMode);
      });
    }
    window.__syncSettingsUI = updateSettingsSheetUI;
    updateSettingsSheetUI();

    if (settingsClose) settingsClose.addEventListener('click', closeSettings);
    if (settingsBackdrop) settingsBackdrop.addEventListener('click', closeSettings);

    // 主题切换卡片
    const themeP = document.getElementById('sheetThemeParchment');
    const themeD = document.getElementById('sheetThemeDark');
    if (themeP) {
      themeP.addEventListener('click', () => applyThemeState('parchment'));
    }
    if (themeD) {
      themeD.addEventListener('click', () => applyThemeState('dark'));
    }

    // 字体切换卡片
    document.querySelectorAll('.font-card-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const targetId = btn.dataset.fontId;
        const fontObj = fontFamilies.find(f => f.id === targetId);
        if (fontObj) {
          applyFontGlobal(fontObj);
          localStorage.setItem('kaoyan_font_family', fontObj.id);
          updateSettingsSheetUI();
        }
      });
    });

    // 跟读聚光同频校准调节
    document.querySelectorAll('.sync-card-btn').forEach(btn => {
      if (btn.classList.contains('media-track-btn')) return;
      btn.addEventListener('click', () => {
        const offset = parseFloat(btn.dataset.offset);
        if (!isNaN(offset)) {
          state.syncOffset = offset;
          localStorage.setItem('kaoyan_sync_offset', String(offset));
          updateSettingsSheetUI();
          showToast(`跟读聚光同频已校准为 ${offset > 0 ? '+' : ''}${offset.toFixed(2)}s`);
        }
      });
    });

    // 锁屏 / AirPods 切歌键偏好调节 (切篇 vs 切句)
    document.querySelectorAll('.media-track-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.mediaTrack === 'sentence' ? 'sentence' : 'item';
        state.mediaTrackMode = mode;
        localStorage.setItem('kaoyan_media_track_mode', mode);
        updateSettingsSheetUI();
        showToast(mode === 'sentence' ? '锁屏/耳机切歌键已设为【按句重听/跳转】' : '锁屏/耳机切歌键已设为【切换上下篇】', 2000);
      });
    });

    // 字号调节
    const decBtn = document.getElementById('sheetFontDec');
    const incBtn = document.getElementById('sheetFontInc');
    const resetBtn = document.getElementById('sheetFontReset');

    if (decBtn) decBtn.addEventListener('click', () => applyFontSizeState(state.fontSize - 1));
    if (incBtn) incBtn.addEventListener('click', () => applyFontSizeState(state.fontSize + 1));
    if (resetBtn) resetBtn.addEventListener('click', () => applyFontSizeState(17));

    // 1. 题库 Tab (考题目录抽屉)
    const tabSyllabus = document.getElementById('nav-tab-syllabus');
    if (tabSyllabus) {
      tabSyllabus.addEventListener('click', () => {
        if (settingsDrawer && settingsDrawer.classList.contains('open')) closeSettings();
        if (el.studyDashboardDrawer && el.studyDashboardDrawer.classList.contains('open')) closeStudyDashboard();

        if (isSidebarDrawerMode()) {
          toggleSidebar();
        } else {
          const appBody = document.querySelector('.app-body');
          if (appBody) {
            const isCollapsed = appBody.classList.toggle('sidebar-collapsed');
            localStorage.setItem('kaoyan_sidebar_collapsed', isCollapsed ? '1' : '0');
            setBottomNavActiveTab(isCollapsed ? '' : 'syllabus');
            if (!isCollapsed) {
              requestAnimationFrame(() => scrollActiveSidebarItemIntoView('auto'));
            }
          }
        }
      });
    }

    // 2. 自测 Tab (循环切换 正常 -> 挖空 -> 默背，与顶栏完全同频)
    const tabTest = document.getElementById('nav-tab-test');
    if (tabTest) {
      tabTest.addEventListener('click', () => {
        const nextMode = state.clozeMode === 'off' ? 'keyword' : (state.clozeMode === 'keyword' ? 'body' : 'off');
        applyClozeModeState(nextMode, true);
      });
    }

    // 桌面快捷键与全局 Esc 关闭弹窗
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const aiDrawer = document.getElementById('aiAssistantDrawer');
        if (aiDrawer && aiDrawer.classList.contains('open') && window.__kaoyanAiHooks && typeof window.__kaoyanAiHooks.closeDrawer === 'function') {
          window.__kaoyanAiHooks.closeDrawer();
          syncBodyScrollLock();
          return;
        }
        const speedModal = document.getElementById('speedModal');
        if (speedModal && speedModal.classList.contains('open') && typeof window.__closeSpeedModal === 'function') {
          window.__closeSpeedModal();
          syncBodyScrollLock();
          return;
        }
        if (el.playModeDrawer && el.playModeDrawer.classList.contains('open')) {
          closePlayModeDrawer();
          syncBodyScrollLock();
          return;
        }
        if (el.outlineDrawer && el.outlineDrawer.classList.contains('open')) {
          closeOutlineDrawer();
          syncBodyScrollLock();
          return;
        }
        if (settingsDrawer && settingsDrawer.classList.contains('open')) {
          closeSettings();
          syncBodyScrollLock();
          return;
        }
        if (el.studyDashboardDrawer && el.studyDashboardDrawer.classList.contains('open')) {
          closeStudyDashboard();
          syncBodyScrollLock();
          return;
        }
        if (el.sidebar && el.sidebar.classList.contains('open')) {
          closeSidebar();
          syncBodyScrollLock();
          return;
        }
        return;
      }
      const activeEl = document.activeElement;
      const activeTag = activeEl ? activeEl.tagName : '';
      const isTyping = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT' || (activeEl && activeEl.isContentEditable);
      if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.code === 'Space' || e.key === ' ') {
        const isInteractiveControl = Boolean(
          activeEl && (
            activeTag === 'BUTTON' ||
            activeTag === 'A' ||
            activeTag === 'SUMMARY' ||
            (typeof activeEl.getAttribute === 'function' && activeEl.getAttribute('role') === 'button')
          )
        );
        if (isInteractiveControl) return;
        e.preventDefault();
        toggleAudioPlayback();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const nextT = Math.max(0, (audio.currentTime || 0) - 5);
        setAudioPosition(nextT);
        syncManualSeekPointers(nextT);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        const dur = audio.duration;
        const nextT = (dur && isFinite(dur)) ? Math.min(dur, (audio.currentTime || 0) + 5) : ((audio.currentTime || 0) + 5);
        setAudioPosition(nextT);
        syncManualSeekPointers(nextT);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        playPrevItem();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        playNextItem();
      } else if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        switchTrackOrVoice();
      } else if (e.key === '[') {
        e.preventDefault();
        jumpToAdjacentSentence(-1);
      } else if (e.key === ']') {
        e.preventDefault();
        jumpToAdjacentSentence(1);
      }
    });

    // 3. 【方案 C 核心中枢】底栏正中播放主按键
    const centerPlayBtn = document.getElementById('nav-tab-center-play');
    if (centerPlayBtn) {
      centerPlayBtn.addEventListener('click', () => {
        toggleAudioPlayback();
      });
    }

    // 4. 播放坞收起键 (滑下播放坞，无缝恢复 5-Tab 底栏)

    // 5. 看板 Tab (研学进度看板)
    const tabDashboard = document.getElementById('nav-tab-dashboard');
    if (tabDashboard) {
      tabDashboard.addEventListener('click', () => {
        if (settingsDrawer && settingsDrawer.classList.contains('open')) closeSettings();
        if (el.sidebar && el.sidebar.classList.contains('open')) {
          closeSidebar();
        }
        if (el.studyDashboardDrawer) {
          if (el.studyDashboardDrawer.classList.contains('open')) {
            closeStudyDashboard();
            setBottomNavActiveTab('');
          } else {
            openStudyDashboard();
            setBottomNavActiveTab('dashboard');
          }
        }
      });
    }

    // 6. 设置 Tab (打开功能与设置中心)
    const tabSettings = document.getElementById('nav-tab-settings');
    if (tabSettings) {
      tabSettings.addEventListener('click', () => {
        if (el.sidebar && el.sidebar.classList.contains('open')) {
          closeSidebar();
        }
        if (el.studyDashboardDrawer && el.studyDashboardDrawer.classList.contains('open')) closeStudyDashboard();

        if (settingsDrawer && settingsDrawer.classList.contains('open')) {
          closeSettings();
        } else {
          openSettings();
        }
      });
    }

    // 默认收起播放坞，呈现 5-Tab 底栏
    collapsePlayerDock();
  }

  // ==========================================
  // PWA 自动热更新与版本检视服务
  // ==========================================
  const APP_BUILD_ID = '3.5.30';
  let latestUpdatePayload = null;

  function showToast(msg, duration = 2500, actionOpt = null) {
    let container = document.getElementById('toast-container');
    if (!container) {
      container = document.querySelector('.toast-container');
    }
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      container.className = 'toast-container';
      document.body.appendChild(container);
    }

    // 清理任何残留的历史游离 toastPrompt 节点；若指定 replaceKey 则先替换同类提示
    const oldPrompt = document.getElementById('toastPrompt');
    if (oldPrompt) oldPrompt.remove();
    if (actionOpt && actionOpt.replaceKey) {
      container.querySelectorAll(`.toast-msg[data-replace-key="${actionOpt.replaceKey}"]`).forEach(n => n.remove());
    }

    const toast = document.createElement('div');
    toast.className = 'toast-msg';
    if (actionOpt && actionOpt.replaceKey) {
      toast.dataset.replaceKey = String(actionOpt.replaceKey);
    }
    if (actionOpt && typeof actionOpt.onClick === 'function' && actionOpt.label) {
      const span = document.createElement('span');
      span.textContent = msg;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action-btn';
      btn.textContent = actionOpt.label;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        try {
          actionOpt.onClick();
        } finally {
          if (toast.parentNode) toast.remove();
        }
      });
      toast.appendChild(span);
      toast.appendChild(btn);
    } else {
      toast.textContent = msg;
    }
    const fadeOutDelay = Math.max(0.1, (duration - 300) / 1000);
    toast.style.animation = `toastFadeIn 0.25s ease, toastFadeOut 0.25s ease ${fadeOutDelay}s forwards`;

    container.appendChild(toast);

    setTimeout(() => {
      if (toast.parentNode) {
        toast.remove();
      }
    }, duration);
  }

  function compareVersions(v1, v2) {
    const p1 = (v1 || '').replace(/^v/, '').split('.').map(Number);
    const p2 = (v2 || '').replace(/^v/, '').split('.').map(Number);
    for (let i = 0; i < Math.max(p1.length, p2.length); i++) {
      const num1 = p1[i] || 0;
      const num2 = p2[i] || 0;
      if (num1 > num2) return 1;
      if (num1 < num2) return -1;
    }
    return 0;
  }

    // 全流程可视化更新引擎 (Visual Progress Flow)
  let isUpdatingApp = false;

  function triggerSilentSeamlessUpdate(targetVer) {
    window.__manualSwUpdateRequested = true;
    return performVisualUpdateFlow(targetVer);
  }

  async function performVisualUpdateFlow(targetVer) {
    if (isUpdatingApp) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      showToast('当前处于离线状态，已完整保留本地离线题库与音频缓存', 2800);
      return;
    }
    window.__manualSwUpdateRequested = true;
    isUpdatingApp = true;

    const banner = document.getElementById('updateBannerPill');
    if (banner) banner.style.display = 'none';

    const backdrop = document.getElementById('updateModalBackdrop');
    const modal = document.getElementById('updateModal');
    const oldVerEl = document.getElementById('updateModalOldVer');
    const newVerEl = document.getElementById('updateModalNewVer');
    const statusEl = document.getElementById('updateModalStatus');
    const fillEl = document.getElementById('updateProgressFill');
    const stepEl = document.getElementById('updateStepLabel');
    const pctEl = document.getElementById('updatePercentVal');

    if (oldVerEl) oldVerEl.textContent = `v${APP_BUILD_ID}`;
    if (newVerEl) newVerEl.textContent = `v${targetVer || '最新'}`;

    const setStep = (pct, stepText, statusText) => {
      if (fillEl) fillEl.style.width = pct + '%';
      if (pctEl) pctEl.textContent = pct + '%';
      if (stepEl) stepEl.textContent = stepText;
      if (statusEl) statusEl.textContent = statusText;
    };

    let openRafId = 0;
    if (backdrop && modal) {
      backdrop.style.display = 'block';
      modal.style.display = 'block';
      openRafId = requestAnimationFrame(() => {
        backdrop.classList.add('open');
        modal.classList.add('open');
        modal.setAttribute('aria-hidden', 'false');
      });
    }

    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    try {
      // 步骤 1: 先验联网可达性，绝不在离线状态下盲清缓存
      setStep(20, '步骤 1/4 · 节点握手', '正在校验云端节点可达性（离线时保留本地缓存）...');
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new Error('OFFLINE_ABORT');
      }
      const probeRes = await fetch(`version.json?_t=${Date.now()}`, { cache: 'no-store' });
      if (!probeRes.ok) throw new Error('PROBE_FAILED');
      await sleep(260);

      // 步骤 2: 预下载并校验核心资产完整性后再替换旧缓存 (50%)
      setStep(50, '步骤 2/4 · 载入新版', '正在预下载并校验新版全科题库与核心资源...');
      const tsNow = Date.now();
      const cacheVer = targetVer || 'latest';
      const criticalAssets = [
        { reqUrl: `./index.html`, fetchUrl: `index.html?_t=${tsNow}` },
        { reqUrl: `./version.json`, fetchUrl: `version.json?_t=${tsNow}` },
        { reqUrl: `./app.css?v=${cacheVer}`, fetchUrl: `app.css?v=${cacheVer}&_t=${tsNow}` },
        { reqUrl: `./app.js?v=${cacheVer}`, fetchUrl: `app.js?v=${cacheVer}&_t=${tsNow}` },
        { reqUrl: `./listen_tracking.js?v=${cacheVer}`, fetchUrl: `listen_tracking.js?v=${cacheVer}&_t=${tsNow}` },
        { reqUrl: `./ai_sync.js?v=${cacheVer}`, fetchUrl: `ai_sync.js?v=${cacheVer}&_t=${tsNow}` },
        { reqUrl: `./media-artwork-512.png`, fetchUrl: `media-artwork-512.png?_t=${tsNow}` },
        { reqUrl: `./media-artwork-1024.png`, fetchUrl: `media-artwork-1024.png?_t=${tsNow}` },
        { reqUrl: `./data/kaoyan_data.js?v=${cacheVer}`, fetchUrl: `data/kaoyan_data.js?v=${cacheVer}&_t=${tsNow}` },
        { reqUrl: `./data/kaoyan_data_pol.js?v=${cacheVer}`, fetchUrl: `data/kaoyan_data_pol.js?v=${cacheVer}&_t=${tsNow}` }
      ];
      const fetchedPairs = await Promise.all(
        criticalAssets.map(async (item) => {
          const res = await fetch(item.fetchUrl, { cache: 'no-store' });
          if (!res || !res.ok) {
            throw new Error(`ASSET_FETCH_FAILED:${item.reqUrl}`);
          }
          return { reqUrl: item.reqUrl, res };
        })
      );
      const nextCacheName = `kaoyan-all-in-one-v${cacheVer}`;
      if ('caches' in window) {
        const nextCache = await caches.open(nextCacheName);
        await Promise.all(fetchedPairs.map(pair => nextCache.put(pair.reqUrl, pair.res.clone())));
      }
      await sleep(300);

      // 步骤 3: 新版资产已安全落盘，安全净化旧版历史缓存并重建 Service Worker (85%)
      setStep(85, '步骤 3/4 · 净化旧版', '正在清理历史过期缓存并切换新版本入口...');
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.filter(k => k.startsWith('kaoyan-all-in-one-') && k !== nextCacheName).map(k => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(async (r) => {
          try {
            if (r.update) await r.update();
          } catch (e) {}
          const waitingWorker = r.waiting || r.installing;
          if (waitingWorker) {
            try { waitingWorker.postMessage({ type: 'SKIP_WAITING' }); } catch (e) {}
          }
        }));
      }
      sessionStorage.clear();
      await sleep(300);

      // 步骤 4: 完成并重载 (100%)
      setStep(100, '步骤 4/4 · 同步就绪', '同步完成！背诵手卷正在重新启封...');
      await sleep(380);

      if (targetVer) {
        try {
          sessionStorage.setItem('just_updated_v' + targetVer, '1');
        } catch (e) {}
      }

      const cleanUrl = window.location.origin + window.location.pathname + '?v=' + encodeURIComponent(targetVer) + '&t=' + Date.now();
      window.location.replace(cleanUrl);
    } catch (err) {
      console.warn('Update flow aborted safely:', err);
      if (openRafId) cancelAnimationFrame(openRafId);
      if (backdrop && modal) {
        backdrop.classList.remove('open');
        modal.classList.remove('open');
        modal.setAttribute('aria-hidden', 'true');
        backdrop.style.display = 'none';
        modal.style.display = 'none';
      }
      isUpdatingApp = false;
      window.__manualSwUpdateRequested = false;
      showToast('当前处于离线或节点不可达状态，已完整保留本地离线题库与音频缓存', 2800);
    }
  }

  async function checkAppUpdate(isManual = false) {
    const badge = document.getElementById('appVersionBadge');
    const versionText = document.getElementById('versionText');
    const banner = document.getElementById('updateBannerPill');
    const bannerText = document.getElementById('updateBannerText');

    if (isManual) {
      showToast('正在检查云端最新版本...', 1500);
      if (versionText) versionText.textContent = '检查中...';
    }

    try {
      const res = await fetch(`version.json?_t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error('fetch version.json failed');
      const payload = await res.json();
      latestUpdatePayload = payload;

      const remoteVer = String(payload.version || '');
      const isJustUpdated = sessionStorage.getItem('just_updated_v' + remoteVer) === '1';
      const isDismissed = sessionStorage.getItem('dismiss_update_v' + remoteVer) === '1';
      const isNewer = compareVersions(remoteVer, APP_BUILD_ID) > 0;

      // 如果已是最新版本，或刚完成更新(isJustUpdated 且 remoteVer == targetVer)，严格隐藏横幅并抑制更新提示
      if (remoteVer === APP_BUILD_ID || isJustUpdated || !isNewer) {
        // 当前已是最新版本，彻底消除横幅与红点
        if (banner) banner.style.display = 'none';
        if (badge) badge.classList.remove('has-update');
        if (versionText) {
          versionText.textContent = `已是最新版 v${APP_BUILD_ID} · 182讲全科考点`;
        }
        if (isManual) {
          showToast(`当前已是最新版本 v${APP_BUILD_ID}`, 2000);
        }
      } else {
        if (banner && !isDismissed) {
          if (bannerText) bannerText.textContent = `发现新版本 v${remoteVer} · 点击同步更新`;
          banner.style.display = 'flex';
        }
        if (versionText) {
          versionText.textContent = `有新版 v${remoteVer} · 点击同步`;
        }
        if (badge) {
          badge.classList.add('has-update');
        }
        if (isManual) {
          showToast(`发现新版本 v${remoteVer}，准备同步`, 2000);
          performVisualUpdateFlow(remoteVer);
        }
      }
    } catch (err) {
      console.warn('Update check failed:', err);
      if (versionText) versionText.textContent = `手卷版本 v${APP_BUILD_ID}`;
      if (isManual) showToast('网络连接超时，未发现云端新版', 2000);
    }
  }

  function setupVersionHandlers() {
    const badge = document.getElementById('appVersionBadge');
    const refreshBtn = document.getElementById('btn-force-refresh');
    const bannerBody = document.getElementById('updateBannerBody');
    const bannerClose = document.getElementById('updateBannerClose');
    const banner = document.getElementById('updateBannerPill');

    if (badge) {
      badge.addEventListener('click', () => {
        if (badge.classList.contains('has-update')) {
          performVisualUpdateFlow((latestUpdatePayload && latestUpdatePayload.version) || APP_BUILD_ID);
        } else {
          checkAppUpdate(true);
        }
      });
    }

    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        performVisualUpdateFlow((latestUpdatePayload && latestUpdatePayload.version) || APP_BUILD_ID);
      });
    }

    if (bannerBody) {
      bannerBody.addEventListener('click', () => {
        performVisualUpdateFlow((latestUpdatePayload && latestUpdatePayload.version) || APP_BUILD_ID);
      });
    }

    if (bannerClose && banner) {
      bannerClose.addEventListener('click', (e) => {
        e.stopPropagation();
        banner.style.display = 'none';
        if (latestUpdatePayload && latestUpdatePayload.version) {
          sessionStorage.setItem('dismiss_update_v' + latestUpdatePayload.version, '1');
        }
      });
    }

    setTimeout(() => {
      checkAppUpdate(false);
    }, 1500);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        checkAppUpdate(false);
      } else {
        accumulateListeningTime(true);
      }
    });
    window.addEventListener('pagehide', () => accumulateListeningTime(true));
    window.addEventListener('beforeunload', () => accumulateListeningTime(true));
  }

  // 初始化入口
  // PWA Service Worker 隔离注册与热重载
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' }).then((reg) => {
        setInterval(() => {
          reg.update().catch(() => {});
        }, 60 * 1000);

        reg.onupdatefound = () => {
          const installingWorker = reg.installing;
          if (installingWorker) {
            installingWorker.onstatechange = () => {
              if (installingWorker.state === 'installed' && navigator.serviceWorker.controller) {
                console.log('[PWA] 发现新版本 Service Worker，等待用户确认更新后激活');
                if (window.__manualSwUpdateRequested) {
                  try { installingWorker.postMessage({ type: 'SKIP_WAITING' }); } catch (e) {}
                }
              }
            };
          }
        };
      }).catch(err => {
        console.warn('SW registration warning:', err);
      });
    });

    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (window.__manualSwUpdateRequested && !refreshing) {
        refreshing = true;
        window.location.reload();
      }
    });
  }

  // ==========================================
  // 触摸手势隔离与遮罩层滚动锁初始化 (Touch Isolation Setup)
  // ==========================================
  function initTouchIsolation() {
    const backdropSelectors = [
      '#sidebar-backdrop',
      '.sidebar-backdrop',
      '#outlineDrawerBackdrop',
      '.outline-drawer-backdrop',
      '#playModeBackdrop',
      '.mode-drawer-backdrop',
      '#studyDashboardBackdrop',
      '.dashboard-drawer-backdrop',
      '#settingsModalBackdrop',
      '.settings-backdrop',
      '#speedModalBackdrop',
      '.speed-modal-backdrop',
      '#updateModalBackdrop',
      '.update-modal-backdrop',
      '#aiDrawerBackdrop',
      '.ai-drawer-backdrop',
      '.drawer-backdrop'
    ];

    const preventBackdropTouch = (e) => {
      e.preventDefault();
    };

    backdropSelectors.forEach(sel => {
      document.querySelectorAll(sel).forEach(backdrop => {
        backdrop.addEventListener('touchmove', preventBackdropTouch, { passive: false });
      });
    });

    // 移动端全局手势隔离：当任意抽屉开启且锁定滚动时，阻止背景层或非滚动容器的 touchmove 逃逸到根页面
    document.addEventListener('touchmove', (e) => {
      if (!isBodyScrollLocked()) return;

      // 1. 遮罩层直接阻止滚动
      if (e.target && (
        e.target.matches?.('.sidebar-backdrop, .outline-drawer-backdrop, .mode-drawer-backdrop, .dashboard-drawer-backdrop, .settings-backdrop, .speed-modal-backdrop, .update-modal-backdrop, .ai-drawer-backdrop, .drawer-backdrop') ||
        e.target.closest?.('.sidebar-backdrop, .outline-drawer-backdrop, .mode-drawer-backdrop, .dashboard-drawer-backdrop, .settings-backdrop, .speed-modal-backdrop, .update-modal-backdrop, .ai-drawer-backdrop, .drawer-backdrop')
      )) {
        e.preventDefault();
        return;
      }

      // 2. 底层主舞台与底栏直接阻止滚动
      if (e.target && e.target.closest?.('.main-stage, #mainStage, .player-dock, .app-bottom-nav')) {
        e.preventDefault();
        return;
      }

      // 3. 检查是否在允许滚动的抽屉容器内
      const scrollable = e.target.closest?.('.item-list-container, #item-list, .outline-drawer-body, .mode-drawer-body, #playModeList, .play-mode-list, .dashboard-drawer-body, #studyDashboardBody, .settings-body, .appearance-drawer, .filter-pills, .pol-submode-bar, .ai-drawer-body, .ai-chat-stream, .ai-recite-result, .ai-memory-body');
      if (!scrollable) {
        if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) {
          return;
        }
        e.preventDefault();
      }
    }, { passive: false });

    // 窗口尺寸自适应：若从移动端横屏/小屏放大到桌面大屏，自动解除移动抽屉并同步滚动穿透锁
    const handleViewportChange = () => {
      if (!isSidebarDrawerMode() && el.sidebar && el.sidebar.classList.contains('open')) {
        closeSidebar();
      }
      syncBodyScrollLock();
    };

    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('orientationchange', handleViewportChange);
  }

  // ==========================================
  // AI 伴学知识库检索、薄弱项排序、跨科直达与采分眼挖空缓存桥接 (v3.4.4)
  // ==========================================
  const AI_CLOZE_STORAGE_KEY = 'kaoyan_ai_cloze_cache_v1';
  const aiClozeCache = new Map();
  let aiClozeCacheLoaded = false;
  let kbSearchIndexCache = null;
  let kbSearchIndexSignature = '';

  function parseItemScore(rawScore) {
    if (typeof rawScore === 'number' && !isNaN(rawScore)) return rawScore;
    const m = String(rawScore || '').match(/(\d+(?:\.\d+)?)/);
    return m ? Number(m[1]) : 0;
  }

  function normalizeSubjectArg(subject) {
    const raw = String(subject || 'all').trim().toLowerCase();
    if (!raw || raw === 'all' || raw === '全部') return 'all';
    if (raw === 'politics' || raw === '政治') return 'pol';
    if (raw === 'english' || raw === '英语') return 'en';
    return raw;
  }

  function stripHtmlToPlainText(html) {
    if (!html) return '';
    return String(html)
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizeAiClozePhraseList(arr) {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of arr) {
      const phrase = String(raw || '').trim();
      if (phrase.length < 2 || /^[\s\p{P}\p{S}\d]+$/u.test(phrase)) continue;
      if (!seen.has(phrase)) {
        seen.add(phrase);
        out.push(phrase);
      }
    }
    return out;
  }

  function normalizeAiClozeEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const skeleton = normalizeAiClozePhraseList(raw.skeleton);
    const scoring = normalizeAiClozePhraseList(raw.scoring);
    return {
      skeleton,
      scoring,
      model: String(raw.model || ''),
      updated_at: String(raw.updated_at || raw.updatedAt || new Date().toISOString())
    };
  }

  function ensureAiClozeCacheLoaded() {
    if (aiClozeCacheLoaded) return;
    aiClozeCacheLoaded = true;
    try {
      const raw = localStorage.getItem(AI_CLOZE_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        Object.entries(parsed).forEach(([id, entry]) => {
          const norm = normalizeAiClozeEntry(entry);
          if (id && norm && (norm.skeleton.length > 0 || norm.scoring.length > 0)) {
            aiClozeCache.set(String(id), norm);
          }
        });
      }
    } catch (e) {
      console.warn('Failed to parse AI cloze cache:', e);
    }
  }

  function persistAiClozeCache() {
    try {
      const obj = {};
      aiClozeCache.forEach((val, key) => {
        obj[key] = val;
      });
      localStorage.setItem(AI_CLOZE_STORAGE_KEY, JSON.stringify(obj));
    } catch (e) {
      console.warn('Failed to persist AI cloze cache:', e);
    }
  }

  function getAiClozeData(itemId) {
    ensureAiClozeCacheLoaded();
    if (!itemId) return null;
    const key = String(itemId);
    const entry = aiClozeCache.get(key);
    if (entry) {
      return {
        skeleton: [...entry.skeleton],
        scoring: [...entry.scoring],
        model: entry.model,
        updated_at: entry.updated_at
      };
    }
    const builtinMap = (typeof window !== 'undefined' && window.KAOYAN_BUILTIN_CLOZE) ? window.KAOYAN_BUILTIN_CLOZE : null;
    const rawBuiltin = builtinMap ? builtinMap[key] : null;
    const normBuiltin = rawBuiltin ? normalizeAiClozeEntry(rawBuiltin) : null;
    if (normBuiltin && (normBuiltin.skeleton.length > 0 || normBuiltin.scoring.length > 0)) {
      return {
        skeleton: [...normBuiltin.skeleton],
        scoring: [...normBuiltin.scoring],
        model: normBuiltin.model || 'builtin-curated',
        updated_at: '',
        isBuiltin: true
      };
    }
    return null;
  }

  function setAiClozeData(itemId, clozeObj) {
    ensureAiClozeCacheLoaded();
    if (!itemId) return null;
    const key = String(itemId);
    if (clozeObj === null) {
      aiClozeCache.delete(key);
      persistAiClozeCache();
      return null;
    }
    const norm = normalizeAiClozeEntry(clozeObj);
    if (!norm) return null;
    aiClozeCache.set(key, norm);
    persistAiClozeCache();
    return getAiClozeData(key);
  }

  function setAiClozeDataBatch(entriesObj) {
    ensureAiClozeCacheLoaded();
    if (!entriesObj || typeof entriesObj !== 'object' || Array.isArray(entriesObj)) return 0;
    let count = 0;
    Object.entries(entriesObj).forEach(([itemId, clozeObj]) => {
      if (!itemId) return;
      const key = String(itemId);
      if (clozeObj === null) {
        aiClozeCache.delete(key);
        count++;
        return;
      }
      const norm = normalizeAiClozeEntry(clozeObj);
      if (norm) {
        aiClozeCache.set(key, norm);
        count++;
      }
    });
    if (count > 0) {
      persistAiClozeCache();
    }
    return count;
  }

  function syncClozeFilterBarUI() {
    const bar = el.clozeFilterBar || document.getElementById('clozeFilterBar');
    if (bar) {
      el.clozeFilterBar = bar;
      const show = state.clozeMode === 'keyword';
      bar.hidden = !show;
      bar.querySelectorAll('[data-cloze-filter]').forEach(btn => {
        const isActive = btn.dataset.clozeFilter === state.clozeFilterMode;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      });
    }
    if (el.paperContent) {
      el.paperContent.dataset.clozeFilter = state.clozeFilterMode;
    }
  }

  function setClozeFilterMode(mode) {
    const valid = (mode === 'skeleton' || mode === 'scoring' || mode === 'all') ? mode : 'all';
    state.clozeFilterMode = valid;
    try {
      localStorage.setItem('kaoyan_cloze_filter', valid);
    } catch (e) {}
    syncClozeFilterBarUI();
    enhanceClozeKeywords();
    return valid;
  }

  function refreshCloze() {
    applyClozeClassToPaper();
    syncClozeFilterBarUI();
    enhanceClozeKeywords();
  }

  function buildKnowledgeSearchIndex() {
    const i807 = state.allData?.items_807 || [];
    const i706 = state.allData?.items_706 || [];
    const iEn = state.allData?.items_en || [];
    const pol = state.polData || window.KAOYAN_POL_DATA;
    const ch47 = pol?.chapters47 || [];
    const xt16 = pol?.xutao16 || [];
    const tj11 = pol?.tuijie11 || [];
    const sp5 = pol?.sprint5pages || [];
    const sig = `${i807.length}:${i706.length}:${iEn.length}:${ch47.length}:${xt16.length}:${tj11.length}:${sp5.length}:${sp5.reduce((n, m) => n + (m.points?.length || 0), 0)}`;
    if (kbSearchIndexCache && kbSearchIndexSignature === sig) {
      return kbSearchIndexCache;
    }

    const index = [];
    const addStd = (arr, subject, defaultCat) => {
      arr.forEach(it => {
        if (!it || !it.id) return;
        const title = String(it.title || it.id);
        const category = String(it.category_name || it.topic || it.author || defaultCat || '');
        const metaText = [title, category, it.topic, it.author, it.stem, it.subject_name, it.level, it.score].filter(Boolean).join(' ');
        const t1 = (it.track1 && it.track1.text) ? String(it.track1.text) : stripHtmlToPlainText(it.track1?.html);
        const t2 = (it.track2 && it.track2.text) ? String(it.track2.text) : stripHtmlToPlainText(it.track2?.html);
        const bodyText = [it.stem, t1, t2].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
        index.push({
          id: String(it.id),
          title,
          subject,
          category,
          titleLower: title.toLowerCase(),
          metaLower: metaText.toLowerCase(),
          bodyText,
          bodyLower: bodyText.toLowerCase()
        });
      });
    };

    addStd(i807, '807', '807 现当代文学');
    addStd(i706, '706', '706 古代文学');
    addStd(iEn, 'en', '考研英语写作');

    ch47.forEach(ch => {
      if (!ch || !ch.id) return;
      const title = String(ch.title || ch.id);
      const category = String(ch.categoryName || '47题背诵');
      const subCards = (ch.track2 && Array.isArray(ch.track2.subCards)) ? ch.track2.subCards : [];
      const subMeta = subCards.map(sc => [sc.chipLabel, sc.title, Array.isArray(sc.tags) ? sc.tags.join(' ') : sc.tags].filter(Boolean).join(' ')).join(' ');
      const metaText = [title, category, ch.chapterNum, ch.importance, subMeta].filter(Boolean).join(' ');
      const bodyParts = [
        stripHtmlToPlainText(ch.track1?.reciteHtml),
        stripHtmlToPlainText(ch.track1?.understandHtml),
        ...subCards.map(sc => stripHtmlToPlainText(sc.lectureHtml))
      ];
      const bodyText = bodyParts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      index.push({
        id: String(ch.id),
        title,
        subject: 'pol',
        category,
        titleLower: title.toLowerCase(),
        metaLower: metaText.toLowerCase(),
        bodyText,
        bodyLower: bodyText.toLowerCase()
      });
    });

    xt16.forEach(xt => {
      if (!xt || !xt.id) return;
      const title = String(xt.title || xt.id);
      const category = '徐涛26天';
      const pts = Array.isArray(xt.points) ? xt.points : [];
      const metaText = [title, xt.subtitle, category, xt.day ? `Day ${xt.day}` : ''].filter(Boolean).join(' ');
      const bodyText = pts.map(p => `${p.tag || ''} ${stripHtmlToPlainText(p.html)}`).join(' ').replace(/\s+/g, ' ').trim();
      index.push({
        id: String(xt.id),
        title,
        subject: 'pol',
        category,
        titleLower: title.toLowerCase(),
        metaLower: metaText.toLowerCase(),
        bodyText,
        bodyLower: bodyText.toLowerCase()
      });
    });

    tj11.forEach(tj => {
      if (!tj || !tj.id) return;
      const title = String(tj.title || tj.id);
      const category = '腿姐11页';
      const secs = Array.isArray(tj.sections) ? tj.sections : [];
      const pts = Array.isArray(tj.points) ? tj.points : [];
      const metaText = [title, tj.subtitle, category, tj.day ? `Day ${tj.day}` : ''].filter(Boolean).join(' ');
      const bodyParts = [
        ...secs.map(sec => [sec.tag, sec.title, ...(Array.isArray(sec.resolved_sentences) ? sec.resolved_sentences.map(s => s.text) : [])].filter(Boolean).join(' ')),
        ...pts.map(p => `${p.label || ''} ${p.text || ''}`)
      ];
      const bodyText = bodyParts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      index.push({
        id: String(tj.id),
        title,
        subject: 'pol',
        category,
        titleLower: title.toLowerCase(),
        metaLower: metaText.toLowerCase(),
        bodyText,
        bodyLower: bodyText.toLowerCase()
      });
    });

    sp5.forEach(sp => {
      if (!sp || !sp.id) return;
      const title = String(sp.title || sp.id);
      const category = '冲刺大题轨 · 苏一肖四双层速背';
      const pts = Array.isArray(sp.points) ? sp.points : [];
      const notesText = (sp.module_notes || []).map(n => `${n.label || ''} ${n.text || ''}`).join(' ');
      const metaText = [title, sp.module_id, sp.subject, sp.cadence, category, sp.iron_rule, notesText].filter(Boolean).join(' ');
      const bodyText = pts.map(p => {
        const groupText = Array.isArray(p.groups)
          ? p.groups.map(g => `${g.title || ''} ${(g.items || []).map(it => `${it.tag || ''} ${it.sentence_plain || ''}`).join(' ')}`).join(' ')
          : '';
        return `${p.code || ''} ${p.title || ''} ${p.priority || ''} ${p.question || ''} ${p.approach || ''} ${groupText}`;
      }).join(' ').replace(/\s+/g, ' ').trim();
      index.push({
        id: String(sp.id),
        title,
        subject: 'pol',
        category,
        titleLower: title.toLowerCase(),
        metaLower: metaText.toLowerCase(),
        bodyText,
        bodyLower: bodyText.toLowerCase()
      });
    });

    kbSearchIndexCache = index;
    kbSearchIndexSignature = sig;
    return index;
  }

  function buildSnippetForQuery(entry, tokens, fullQuery) {
    const text = entry.bodyText || '';
    if (!text) return entry.category || entry.title;
    const lower = entry.bodyLower || '';
    let matchPos = lower.indexOf(fullQuery);
    if (matchPos === -1) {
      for (const tk of tokens) {
        const idx = lower.indexOf(tk);
        if (idx !== -1 && (matchPos === -1 || idx < matchPos)) {
          matchPos = idx;
        }
      }
    }
    if (matchPos === -1) {
      return text.length > 100 ? `${text.slice(0, 100)}…` : text;
    }
    const start = Math.max(0, matchPos - 28);
    const end = Math.min(text.length, matchPos + 82);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < text.length ? '…' : '';
    return `${prefix}${text.slice(start, end).trim()}${suffix}`;
  }

  function searchKnowledgeBase(query, subject = 'all', limit = 6) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const tokens = Array.from(new Set(q.split(/\s+/).filter(Boolean)));
    if (tokens.length === 0) return [];
    const normSubj = normalizeSubjectArg(subject);
    const maxLimit = Math.max(1, Math.min(50, Number(limit) || 6));
    const index = buildKnowledgeSearchIndex();
    const scored = [];

    for (const entry of index) {
      if (normSubj !== 'all' && entry.subject !== normSubj) continue;
      let matchedTokens = 0;
      let score = 0;
      for (const tk of tokens) {
        const inTitle = entry.titleLower.includes(tk);
        const inMeta = entry.metaLower.includes(tk);
        const inBody = entry.bodyLower.includes(tk);
        if (inTitle || inMeta || inBody) {
          matchedTokens++;
          if (inTitle) score += 80;
          if (inMeta) score += 35;
          if (inBody) score += 15;
        }
      }
      if (matchedTokens === 0) continue;
      if (matchedTokens === tokens.length) score += 1000;
      score += matchedTokens * 60;
      if (entry.titleLower.includes(q)) score += 200;
      else if (entry.metaLower.includes(q)) score += 90;
      else if (entry.bodyLower.includes(q)) score += 40;

      scored.push({ entry, score });
    }

    scored.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
    return scored.slice(0, maxLimit).map(({ entry }) => ({
      id: entry.id,
      title: entry.title,
      subject: entry.subject,
      category: entry.category,
      listenCount: getItemListenCount(entry.id),
      snippet: buildSnippetForQuery(entry, tokens, q)
    }));
  }

  function getUnifiedStudyItemsList() {
    const res = [];
    const pushList = (arr, subject, category = '') => {
      if (!Array.isArray(arr)) return;
      arr.forEach(it => {
        if (!it || !it.id) return;
        res.push({
          id: String(it.id),
          title: String(it.title || it.id),
          subject,
          category: String(category || it.category_name || it.category || it.topic || it.author || ''),
          level: String(it.level || ''),
          score: parseItemScore(it.score),
          status: getMasteryStatus(it.id),
          listenCount: getItemListenCount(it.id)
        });
      });
    };
    pushList(state.allData?.items_807, '807');
    pushList(state.allData?.items_706, '706');
    pushList(state.allData?.items_en, 'en');
    const pol = state.polData || window.KAOYAN_POL_DATA;
    pushList(pol?.chapters47, 'pol', '47题背诵');
    pushList(pol?.xutao16, 'pol', '徐涛26天');
    pushList(pol?.tuijie11, 'pol', '腿姐11页');
    pushList(pol?.sprint5pages, 'pol', '冲刺大题轨 · 苏一肖四速背');
    return res;
  }

  function getWeakItems(subject = 'all', limit = 8) {
    const normSubj = normalizeSubjectArg(subject);
    const maxLimit = Math.max(1, Math.min(50, Number(limit) || 8));
    const all = getUnifiedStudyItemsList();
    const candidates = all.filter(it => (normSubj === 'all' || it.subject === normSubj) && it.status !== 'mastered');
    const levelWeightMap = {
      'T0': 80,
      'T1': 55,
      'T2': 30,
      'T3': 15,
      '大作文·图画': 50,
      '大作文·图表': 50,
      '小作文·书信': 40,
      '小作文·告示': 40
    };
    const scored = candidates.map((it, idx) => {
      let priority = it.status === 'unlearned' ? 100 : 45;
      if (Object.prototype.hasOwnProperty.call(levelWeightMap, it.level)) {
        priority += levelWeightMap[it.level];
      } else if (it.subject === 'pol') {
        priority += (it.category === '47题背诵' ? 45 : (it.category === '腿姐11页' ? 42 : 38));
      } else {
        priority += 20;
      }
      priority += Math.min(40, Number(it.score) || 0);
      if (it.listenCount === 0) {
        priority += 25;
      } else if (it.status === 'familiar' && it.listenCount >= 2) {
        priority += Math.min(20, it.listenCount * 3);
      } else {
        priority -= Math.min(12, it.listenCount * 2);
      }
      return { it, priority, idx };
    });
    scored.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      if (a.it.status !== b.it.status) return a.it.status === 'unlearned' ? -1 : 1;
      if (a.it.listenCount !== b.it.listenCount) return a.it.listenCount - b.it.listenCount;
      return a.idx - b.idx;
    });
    return scored.slice(0, maxLimit).map(({ it }) => it);
  }

  function findItemTargetById(itemId) {
    const id = String(itemId || '').trim();
    if (!id) return null;
    const hit807 = (state.allData?.items_807 || []).find(x => x && String(x.id) === id);
    if (hit807) return { subject: '807', polSubMode: null, item: hit807 };
    const hit706 = (state.allData?.items_706 || []).find(x => x && String(x.id) === id);
    if (hit706) return { subject: '706', polSubMode: null, item: hit706 };
    const hitEn = (state.allData?.items_en || []).find(x => x && String(x.id) === id);
    if (hitEn) return { subject: 'en', polSubMode: null, item: hitEn };
    const pol = state.polData || window.KAOYAN_POL_DATA;
    if (pol) {
      const hit47 = (pol.chapters47 || []).find(x => x && String(x.id) === id);
      if (hit47) return { subject: 'pol', polSubMode: 'recite47', item: hit47 };
      const hitXt = (pol.xutao16 || []).find(x => x && String(x.id) === id);
      if (hitXt) return { subject: 'pol', polSubMode: 'xutao16', item: hitXt };
      const hitTj = (pol.tuijie11 || []).find(x => x && String(x.id) === id);
      if (hitTj) return { subject: 'pol', polSubMode: 'tuijie11', item: hitTj };
      const hitSp = (pol.sprint5pages || []).find(x => x && String(x.id) === id);
      if (hitSp) return { subject: 'pol', polSubMode: 'sprint5', item: hitSp };
    }
    return null;
  }

  function resetAllSidebarFiltersUI() {
    state.tierFilter = 'all';
    state.masteryFilter = 'all';
    state.scoreFilter = 'all';
    state.searchQuery = '';
    if (el.searchInput) el.searchInput.value = '';
    const clearBtn = document.getElementById('btn-clear-search');
    if (clearBtn) clearBtn.style.display = 'none';
    document.querySelectorAll('#mastery-pills-wrap .filter-pill').forEach(b => {
      b.classList.toggle('active', b.dataset.mastery === 'all');
    });
    document.querySelectorAll('#filter-pills-wrap .filter-pill').forEach(b => {
      b.classList.toggle('active', b.dataset.tier === 'all' || b.dataset.filter === 'all');
    });
  }

  function finishOpenStudyItem(targetId) {
    if (state.activeItemId !== targetId) {
      selectItem(targetId, false);
    }
    if (isSidebarDrawerMode() && el.sidebar && el.sidebar.classList.contains('open')) {
      closeSidebar();
    }
    try {
      const activeCard = el.itemList
        ? Array.from(el.itemList.querySelectorAll('.question-card-item')).find(c => c.dataset.id === targetId)
        : null;
      if (activeCard && typeof activeCard.scrollIntoView === 'function') {
        activeCard.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    } catch (e) {}
    try {
      const mainStage = document.querySelector('.main-stage');
      if (mainStage && mainStage.scrollHeight > mainStage.clientHeight) {
        mainStage.scrollTo({ top: 0, behavior: 'smooth' });
      } else {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } catch (e) {}
    return true;
  }

  function openStudyItem(itemId) {
    const id = String(itemId || '').trim();
    if (!id) return Promise.resolve(false);
    let target = findItemTargetById(id);

    const applyTarget = (resolved) => {
      if (!resolved) return false;
      if (resolved.subject === 'pol') {
        state.polCategory = 'all';
        try { localStorage.setItem('kaoyan_pol_cat', 'all'); } catch (e) {}
        if (resolved.polSubMode) {
          state.polSubMode = resolved.polSubMode;
          try { localStorage.setItem('kaoyan_pol_submode', resolved.polSubMode); } catch (e) {}
        }
        resetAllSidebarFiltersUI();
        if (state.currentSubject !== 'pol') {
          const p = switchSubject('pol');
          if (p && typeof p.then === 'function') {
            return p.then(() => {
              state.polCategory = 'all';
              if (resolved.polSubMode) state.polSubMode = resolved.polSubMode;
              document.querySelectorAll('.pol-submode-btn').forEach(b => b.classList.toggle('active', b.dataset.polSubmode === state.polSubMode));
              document.querySelectorAll('[data-pol-cat]').forEach(b => b.classList.toggle('active', b.dataset.polCat === 'all'));
              const showCats = state.polSubMode === 'recite47' ? 'flex' : 'none';
              if (el.polCategoryPills) el.polCategoryPills.style.display = showCats;
              if (el.stagePolCategoryPills) el.stagePolCategoryPills.style.display = showCats;
              renderSidebarList();
              return finishOpenStudyItem(resolved.item.id);
            });
          }
        }
        document.querySelectorAll('.pol-submode-btn').forEach(b => b.classList.toggle('active', b.dataset.polSubmode === state.polSubMode));
        document.querySelectorAll('[data-pol-cat]').forEach(b => b.classList.toggle('active', b.dataset.polCat === 'all'));
        const showCats = state.polSubMode === 'recite47' ? 'flex' : 'none';
        if (el.polCategoryPills) el.polCategoryPills.style.display = showCats;
        if (el.stagePolCategoryPills) el.stagePolCategoryPills.style.display = showCats;
        renderSidebarList();
        return finishOpenStudyItem(resolved.item.id);
      }

      if (state.currentSubject !== resolved.subject) {
        switchSubject(resolved.subject);
      } else {
        const curList = getCurrentItemsList();
        if (!curList.some(x => x && x.id === resolved.item.id)) {
          resetAllSidebarFiltersUI();
          renderFilterPills();
          renderSidebarList();
        }
      }
      return finishOpenStudyItem(resolved.item.id);
    };

    if (target) {
      return Promise.resolve(applyTarget(target));
    }
    if (!window.KAOYAN_POL_DATA) {
      return ensurePolDataLoaded({ silent: true })
        .then(() => applyTarget(findItemTargetById(id)))
        .catch(() => false);
    }
    return Promise.resolve(false);
  }

  function startApp() {
    ensureMainAudioMounted();
    window.switchSubject = switchSubject;
    window.selectItem = selectItem;
    window.seekToSentence = seekToSentence;
    window.getCurrentItemsList = getCurrentItemsList;
    window.__kaoyanBridge = {
      getState: () => ({
        currentSubject: state.currentSubject,
        polSubMode: state.polSubMode,
        polCategory: state.polCategory,
        polXtVoice: state.polXtVoice,
        polSubCardId: state.polSubCardId,
        currentTrack: state.currentTrack,
        activeItemId: state.activeItemId,
        activeItem: state.activeItem,
        activeSentences: state.activeSentences || [],
        currentSentIndex: state.currentSentIndex,
        isPlaying: state.isPlaying,
        clozeMode: state.clozeMode,
        clozeFilterMode: state.clozeFilterMode,
        theme: state.theme,
        fontSize: state.fontSize
      }),
      getActiveItem: () => state.activeItem,
      getActiveSentences: () => state.activeSentences || [],
      getAllStudyItems: () => getUnifiedStudyItemsList(),
      searchKnowledgeBase: (query, subject = 'all', limit = 6) => searchKnowledgeBase(query, subject, limit),
      getWeakItems: (subject = 'all', limit = 8) => getWeakItems(subject, limit),
      openStudyItem: (itemId) => openStudyItem(itemId),
      seekToSentence: (idxOrId, start, options) => seekToSentence(idxOrId, start, {
        forceScroll: true,
        ...(options && typeof options === 'object' ? options : {})
      }),
      getAiClozeData: (itemId) => getAiClozeData(itemId),
      setAiClozeData: (itemId, clozeObj) => setAiClozeData(itemId, clozeObj),
      setAiClozeDataBatch: (entriesObj) => setAiClozeDataBatch(entriesObj),
      refreshCloze: () => refreshCloze(),
      setClozeFilterMode: (mode) => setClozeFilterMode(mode),
      play: () => resumeAudioPlayback(),
      pause: () => {
        if (isLoopGapWaiting) {
          pauseDuringGapWait();
        } else if (!audio.paused) {
          audio.pause();
        }
      },
      getMasteryState: () => ({ ...(state.masteryState || {}) }),
      applyMergedMastery: (mergedMap) => {
        if (!mergedMap || typeof mergedMap !== 'object' || Array.isArray(mergedMap)) return;
        const sanitized = {};
        Object.entries(mergedMap).forEach(([k, v]) => {
          if (k && (v === 'unlearned' || v === 'familiar' || v === 'mastered')) {
            sanitized[String(k)] = v;
          }
        });
        suppressSyncHook = true;
        try {
          state.masteryState = sanitized;
          state.masteryMap = state.masteryState;
          saveMasteryData();
          updateHeaderMasteryUI();
          renderSidebarList();
          updateBadgeCounts();
          updateStudyDashboardUI();
          if (el.paperContent && state.activeItemId) {
            const isM = getMasteryStatus(state.activeItemId) === 'mastered';
            el.paperContent.querySelectorAll(`[id^="sealBtn_${state.activeItemId}"]`).forEach(btn => {
              btn.classList.toggle('sealed', isM);
              const spanList = btn.querySelectorAll('span');
              if (spanList.length > 1) {
                spanList[spanList.length - 1].textContent = isM
                  ? (state.polSubMode === 'recite47' ? '已落印研毕' : '已完成带背')
                  : (state.polSubMode === 'recite47' ? '落印研毕' : '打卡研毕');
              }
            });
          }
        } finally {
          suppressSyncHook = false;
        }
      },
      getStudyLogs: () => JSON.parse(JSON.stringify(state.studyLogs || { dates: [], completedIds: [], totalCardsCompleted: 0, dailyListenSec: {}, totalListenSec: 0, itemListenCounts: {} })),
      normalizeStudyLogsForSync: (logs) => {
        const normalized = { ...logs };
        recomputeListenAggregates(normalized);
        return normalized;
      },
      applyMergedStudyLogs: (mergedLogs) => {
        if (!mergedLogs || typeof mergedLogs !== 'object' || Array.isArray(mergedLogs)) return;
        const cleanDates = Array.isArray(mergedLogs.dates)
          ? Array.from(new Set(mergedLogs.dates.filter(d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)))).sort()
          : [];
        const cleanCompleted = Array.isArray(mergedLogs.completedIds)
          ? Array.from(new Set(mergedLogs.completedIds.filter(id => typeof id === 'string')))
          : [];
        const cleanDaily = {};
        if (mergedLogs.dailyListenSec && typeof mergedLogs.dailyListenSec === 'object') {
          Object.entries(mergedLogs.dailyListenSec).forEach(([d, sec]) => {
            const val = Number(sec);
            if (/^\d{4}-\d{2}-\d{2}$/.test(d) && val >= 0) cleanDaily[d] = val;
          });
        }
        const cleanCounts = normalizeItemListenCounts(mergedLogs.itemListenCounts);
        suppressSyncHook = true;
        try {
          state.studyLogs = {
            dates: cleanDates,
            completedIds: cleanCompleted,
            totalCardsCompleted: Math.max(0, Number(mergedLogs.totalCardsCompleted) || cleanCompleted.length),
            dailyListenSec: cleanDaily,
            totalListenSec: Math.max(0, Number(mergedLogs.totalListenSec) || 0),
            itemListenCounts: cleanCounts,
            listenProgress: listenTracker.normalize(mergedLogs.listenProgress),
            listenSchemaVersion: mergedLogs.listenSchemaVersion
          };
          if (mergedLogs.deviceBuckets && typeof mergedLogs.deviceBuckets === 'object' && !Array.isArray(mergedLogs.deviceBuckets)) {
            state.studyLogs.legacyListen = normalizeListenBucket(mergedLogs.legacyListen || {});
            state.studyLogs.deviceBuckets = normalizeDeviceBuckets(mergedLogs.deviceBuckets);
            recomputeListenAggregates(state.studyLogs);
          } else {
            ensureDeviceListenBuckets(state.studyLogs);
            recomputeListenAggregates(state.studyLogs);
          }
          saveStudyLogs();
          updateHeaderListenBadgeUI();
          renderSidebarList();
          updateStudyDashboardUI();
          updateStudyDashboardListenUI();
        } finally {
          suppressSyncHook = false;
        }
      },
      openSettings: () => {
        const navSettings = document.getElementById('nav-tab-settings');
        const settingsDrawer = document.getElementById('settingsDrawer');
        if (settingsDrawer && !settingsDrawer.classList.contains('open') && navSettings) {
          navSettings.click();
        }
      },
      showToast: (msg, duration) => showToast(msg, duration),
      lockBodyScroll: (name) => lockBodyScroll(name),
      unlockBodyScroll: (name) => unlockBodyScroll(name),
      syncBodyScrollLock: () => syncBodyScrollLock(),
      isBodyScrollLocked: () => isBodyScrollLocked()
    };
    initElements();
    setupAudioEngine();
    setupEventListeners();
    setupKubaiNavigation();
    loadManifestData();
    setupVersionHandlers();
    initTouchIsolation();
    syncBodyScrollLock();
  }


  // ==========================================
  // 考研政治模块扩展引擎 (PolEngine V3.0)
  // ==========================================


  function ensurePolDataLoaded(options = {}) {
    const silent = !!(options && options.silent);
    if (window.KAOYAN_POL_DATA) {
      state.polData = window.KAOYAN_POL_DATA;
      return Promise.resolve(window.KAOYAN_POL_DATA);
    }
    if (polDataLoadPromise) {
      return polDataLoadPromise;
    }

    isPolDataLoading = true;
    if (!silent) showToast('正在加载考研政治背诵手卷...', 2000);
    polDataLoadPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `data/kaoyan_data_pol.js?v=${APP_BUILD_ID}`;
      script.onload = () => {
        isPolDataLoading = false;
        state.polData = window.KAOYAN_POL_DATA;
        updateBadgeCounts();
        if (el.studyDashboardDrawer && el.studyDashboardDrawer.classList.contains('open')) {
          updateStudyDashboardUI();
        }
        resolve(window.KAOYAN_POL_DATA);
      };
      script.onerror = (err) => {
        isPolDataLoading = false;
        polDataLoadPromise = null;
        if (!silent) showToast('政治题库数据加载失败，请检查文件路径', 3000);
        reject(err);
      };
      document.head.appendChild(script);
    });
    return polDataLoadPromise;
  }

  function getPolItemList() {
    if (!state.polData && window.KAOYAN_POL_DATA) {
      state.polData = window.KAOYAN_POL_DATA;
    }
    if (!state.polData) return [];

    const mode = state.polSubMode || 'recite47';
    if (mode === 'recite47') {
      let list = state.polData.chapters47 || [];
      if (state.polCategory && state.polCategory !== 'all') {
        list = list.filter(ch => ch.category === state.polCategory);
      }
      if (state.masteryFilter !== 'all') {
        list = list.filter(ch => getMasteryStatus(ch.id) === state.masteryFilter);
      }
      if (state.searchQuery) {
        const q = state.searchQuery.toLowerCase();
        list = list.filter(ch => 
          (ch.title && ch.title.toLowerCase().includes(q)) ||
          (ch.chapterNum && ch.chapterNum.toLowerCase().includes(q)) ||
          (ch.categoryName && ch.categoryName.toLowerCase().includes(q)) ||
          (ch.track2 && ch.track2.subCards && ch.track2.subCards.some(sc => sc.chipLabel.toLowerCase().includes(q) || sc.title.toLowerCase().includes(q)))
        );
      }
      return list;
    } else if (mode === 'xutao16') {
      let list = state.polData.xutao16 || [];
      if (state.masteryFilter !== 'all') {
        list = list.filter(xt => getMasteryStatus(xt.id) === state.masteryFilter);
      }
      if (state.searchQuery) {
        const q = state.searchQuery.toLowerCase();
        list = list.filter(xt =>
          (xt.title && xt.title.toLowerCase().includes(q)) ||
          (xt.subtitle && xt.subtitle.toLowerCase().includes(q)) ||
          (xt.points && xt.points.some(p => p.html && p.html.toLowerCase().includes(q)))
        );
      }
      return list;
    } else if (mode === 'tuijie11') {
      let list = state.polData.tuijie11 || [];
      if (state.masteryFilter !== 'all') {
        list = list.filter(tj => getMasteryStatus(tj.id) === state.masteryFilter);
      }
      if (state.searchQuery) {
        const q = state.searchQuery.toLowerCase();
        list = list.filter(tj =>
          (tj.title && tj.title.toLowerCase().includes(q)) ||
          (tj.sections && tj.sections.some(sec => (sec.title && sec.title.toLowerCase().includes(q)) || (sec.points && sec.points.some(p => (p.title || p.text || '').toLowerCase().includes(q)))))
        );
      }
      return list;
    } else if (mode === 'sprint5') {
      let list = state.polData.sprint5pages || [];
      if (state.masteryFilter !== 'all') {
        list = list.filter(sp => getMasteryStatus(sp.id) === state.masteryFilter);
      }
      if (state.searchQuery) {
        const q = state.searchQuery.toLowerCase();
        list = list.filter(sp =>
          (sp.title && sp.title.toLowerCase().includes(q)) ||
          (sp.module_id && sp.module_id.toLowerCase().includes(q)) ||
          (sp.subject && sp.subject.toLowerCase().includes(q)) ||
          (sp.points && sp.points.some(p =>
            (p.code && p.code.toLowerCase().includes(q)) ||
            (p.title && p.title.toLowerCase().includes(q)) ||
            (p.triggers && p.triggers.toLowerCase().includes(q)) ||
            (p.segments && p.segments.some(seg => seg.html && seg.html.toLowerCase().includes(q)))
          ))
        );
      }
      return list;
    }
    return [];
  }

  function selectPolItem(item, autoPlay = false, restoreTime = false) {
    cancelLoopGapWait();
    state.activeItemId = item.id;
    state.activeItem = item;
    state.currentSentIndex = -1;
    state.loopCount = 0;

    localStorage.setItem(`kaoyan_last_item_${state.currentSubject}`, item.id);
    localStorage.setItem('kaoyan_last_item_id', item.id);
    localStorage.setItem('kaoyan_last_subject', 'pol');
    localStorage.setItem('kaoyan_last_track', String(state.currentTrack));

    document.querySelectorAll('.question-card-item').forEach(card => {
      card.classList.toggle('active', card.dataset.id === item.id);
    });

    el.questionTitle.textContent = item.title;
    el.stageSubject.textContent = '考研政治';
    if (state.polSubMode === 'recite47') {
      el.stageTopic.textContent = item.categoryName || '核心背诵笔记';
      el.stageScore.textContent = `${item.chapterNum || ''}`;
      el.stageTier.textContent = item.importance || '必背';
      el.stageTier.className = 'tier-badge tier-T0';
    } else if (state.polSubMode === 'xutao16') {
      el.stageTopic.textContent = '徐涛26天选择题带背';
      el.stageScore.textContent = `Day ${item.day}`;
      el.stageTier.textContent = '题眼';
      el.stageTier.className = 'tier-badge tier-T1';
    } else if (state.polSubMode === 'sprint5') {
      el.stageTopic.textContent = '冲刺大题轨 · 苏一肖四速背';
      el.stageScore.textContent = item.module_id || `Sprint-Q${item.question_num}`;
      el.stageTier.textContent = `${(item.points || []).length}卡`;
      el.stageTier.className = 'tier-badge tier-T0';
    } else {
      el.stageTopic.textContent = '腿姐11天冲刺带背';
      el.stageScore.textContent = `Day ${item.day}`;
      el.stageTier.textContent = '冲刺';
      el.stageTier.className = 'tier-badge tier-T0';
    }

    if (el.hudTitleText) {
      el.hudTitleText.textContent = `政治 · ${item.title}`;
    }
    if (el.dockTitle) el.dockTitle.textContent = item.title;

    updateHeaderMasteryUI();
    loadPolTrackData(state.currentTrack, autoPlay, restoreTime);
  }

  function loadPolTrackData(trackNum, autoPlay = false, restoreTime = false) {
    accumulateListeningTime(true);
    listenAnchor = null;
    state.currentTrack = trackNum;
    state.currentSentIndex = -1;
    state.loopCount = 0;
    if (state.rangeSelection && state.rangeSelection.step !== 'idle' && state.rangeSelection.itemKey !== getCurrentRangeItemKey()) {
      clearRangeLoop(state.playMode === 'range');
    }
    localStorage.setItem('kaoyan_last_track', String(trackNum));

    if (el.tabTrack1) el.tabTrack1.classList.toggle('active', trackNum === 1);
    if (el.tabTrack2) el.tabTrack2.classList.toggle('active', trackNum === 2);

    const mode = state.polSubMode || 'recite47';
    syncVoiceBadges();
    const tabBtnsRow = el.trackTabs ? el.trackTabs.querySelector('.track-tabs') : null;
    if (mode === 'recite47') {
      if (el.trackTabs) el.trackTabs.style.display = '';
      if (tabBtnsRow) tabBtnsRow.style.display = '';
      if (el.tab1TextFull) el.tab1TextFull.textContent = '【轨道一】原书背诵与理解';
      if (el.tab1TextShort) el.tab1TextShort.textContent = '轨道一 · 原书背诵';
      const subCardsCount = (state.activeItem.track2 && state.activeItem.track2.subCards) ? state.activeItem.track2.subCards.length : 0;
      if (el.tab2TextFull) el.tab2TextFull.textContent = `【轨道二】名师微考点伴读 (${subCardsCount}讲)`;
      if (el.tab2TextShort) el.tab2TextShort.textContent = `轨道二 · 微考点 (${subCardsCount}讲)`;

      if (trackNum === 1) {
        renderPolChapterTrack1(state.activeItem, autoPlay, restoreTime);
      } else {
        renderPolChapterTrack2(state.activeItem, autoPlay, restoreTime);
      }
    } else if (mode === 'xutao16') {
      if (el.trackTabs) el.trackTabs.style.display = '';
      if (tabBtnsRow) tabBtnsRow.style.display = 'none';
      renderPolXutao16(state.activeItem, autoPlay, restoreTime);
    } else if (mode === 'tuijie11') {
      if (el.trackTabs) el.trackTabs.style.display = '';
      if (tabBtnsRow) tabBtnsRow.style.display = 'none';
      renderPolTuijie11(state.activeItem, autoPlay, restoreTime);
    } else if (mode === 'sprint5') {
      if (el.trackTabs) el.trackTabs.style.display = '';
      if (tabBtnsRow) tabBtnsRow.style.display = 'none';
      renderPolSprint5Pages(state.activeItem, autoPlay, restoreTime);
    }
  }

  function renderPolChapterTrack1(chapter, autoPlay = false, restoreTime = false) {
    if (!el.paperContent) return;
    resetAudioTrackPlayback(autoPlay);
    resetAudioProgressUI();
    el.paperContent.classList.add('pol-scope');
    applyClozeClassToPaper();
    
    const isMastered = getMasteryStatus(chapter.id) === 'mastered';
    const sealHtml = `
      <div style="display:flex;justify-content:flex-end;margin-bottom:12px;">
        <button type="button" class="seal-btn ${isMastered ? 'sealed' : ''}" id="sealBtn_${chapter.id}" title="点击落印研毕 · 同步打卡掌握">
          <span class="seal-mark">研毕</span>
          <span>${isMastered ? '已落印研毕' : '落印研毕'}</span>
        </button>
      </div>`;

    el.paperContent.innerHTML = `
      ${sealHtml}
      ${chapter.track1 ? (chapter.track1.reciteHtml || '') : ''}
      ${chapter.track1 ? (chapter.track1.understandHtml || '') : ''}
      <div style="margin-top:24px;padding-top:16px;border-top:1px dashed var(--line-subtle, rgba(0,0,0,0.1));">
        ${sealHtml}
      </div>`;

    if (chapter.track1 && chapter.track1.audio) {
      assignAudioSource(chapter.track1.audio, autoPlay);
      tryRestoreAudioTime(restoreTime, getPlaybackTimeKey(1));
      if (autoPlay) {
        playAudioWithStateSync('Pol T1 autoplay', true);
      }
    } else {
      clearAudioSource();
    }
    updatePlayBtnUI();

    const sentences = (chapter.track1 && chapter.track1.sentences) || [];
    state.activeSentences = sanitizeSentences(sentences.map((s, idx) => ({
      id: s.idx !== undefined ? s.idx : (s.id || idx),
      start: typeof s.start === 'number' ? s.start : parseFloat(s.start || 0),
      end: typeof s.end === 'number' ? s.end : parseFloat(s.end || 0),
      text: s.text,
      domId: s.domId || s.id,
      idx: s.idx !== undefined ? s.idx : idx
    })));

    normalizePoliticsSentenceDom();
    stampSentenceIndices();
    renderRangeLoopUI();
    bindSentenceClickHandlers(el.paperContent);
    bindCardSectionClickHandlers(el.paperContent);
    el.paperContent.querySelectorAll('.recite-chapter-play-btn').forEach(btn => {
      if (btn.dataset.polPlayBound === '1') return;
      btn.dataset.polPlayBound = '1';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleAudioPlayback();
      });
    });

    attachSealButtonListeners(chapter.id);
    buildFrameworkIndex();
    enhanceClozeKeywords();
    notifyPaperRendered();
  }

  function renderPolChapterTrack2(chapter, autoPlay = false, restoreTime = false) {
    if (!el.paperContent) return;
    resetAudioTrackPlayback(autoPlay);
    resetAudioProgressUI();
    el.paperContent.classList.add('pol-scope');
    applyClozeClassToPaper();

    const subCards = (chapter.track2 && chapter.track2.subCards) || [];
    if (subCards.length === 0) {
      resetAudioTrackPlayback(false);
      clearAudioSource();
      updatePlayBtnUI();
      el.paperContent.innerHTML = `<div style="padding:40px;text-align:center;color:var(--ink-muted);">本章暂无微考点音频</div>`;
      return;
    }

    let activeCard = subCards.find(c => c.cardId === state.polSubCardId) || subCards[0];
    state.polSubCardId = activeCard.cardId;

    const pillsHtml = `
      <div class="pol-subcard-pills" id="polSubcardPills">
        ${subCards.map(sc => {
          const hasAudio = Boolean(sc.audio);
          const iconSvg = hasAudio
            ? `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>`
            : `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/></svg>`;
          const titleTip = hasAudio ? sc.chipLabel : `${sc.chipLabel}（纯图表速览无音频）`;
          return `
          <button type="button" class="playlist-chip-btn ${sc.cardId === activeCard.cardId ? 'active' : ''}${hasAudio ? '' : ' no-audio-chip'}" data-card-id="${sc.cardId}" title="${titleTip}">
            ${iconSvg}
            <span>${sc.chipLabel}${hasAudio ? '' : '（图表）'}</span>
          </button>`;
        }).join('')}
      </div>`;

    el.paperContent.innerHTML = `
      ${pillsHtml}
      <div id="polSubcardBody" class="pol-subcard-body">
        ${activeCard.lectureHtml || ''}
      </div>`;

    activateSubCardAudio(activeCard, autoPlay, restoreTime);

    const pillBtns = el.paperContent.querySelectorAll('#polSubcardPills .playlist-chip-btn');
    pillBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const cid = btn.dataset.cardId;
        const targetCard = subCards.find(c => c.cardId === cid);
        if (targetCard) {
          switchPolSubCard(targetCard, true);
        }
      });
    });

    enhanceClozeKeywords();
    notifyPaperRendered();
  }

  function activateSubCardAudio(card, autoPlay = false, restoreTime = false) {
    if (state.rangeSelection && state.rangeSelection.step !== 'idle' && state.rangeSelection.itemKey !== getCurrentRangeItemKey()) {
      clearRangeLoop(state.playMode === 'range');
    }
    resetAudioTrackPlayback(autoPlay);
    resetAudioProgressUI();
    if (card.audio) {
      assignAudioSource(card.audio, autoPlay);
      if (state.activeItem) {
        tryRestoreAudioTime(restoreTime, getPlaybackTimeKey(2));
      }
      if (autoPlay) {
        playAudioWithStateSync('Pol T1 autoplay', true);
      }
      if (el.dockTitle) el.dockTitle.textContent = `${state.activeItem.title} · ${card.chipLabel}`;
    } else {
      clearAudioSource();
      if (el.dockTitle) el.dockTitle.textContent = `${card.chipLabel} (纯图表速览无伴读)`;
      showToast('本导论考点为纯图表速览，无伴读音频', 2500);
    }
    updatePlayBtnUI();

    const sentences = card.sentences || [];
    state.activeSentences = sanitizeSentences(sentences.map((s, idx) => ({
      id: s.idx !== undefined ? s.idx : idx,
      start: typeof s.start === 'number' ? s.start : parseFloat(s.start || 0),
      end: typeof s.end === 'number' ? s.end : parseFloat(s.end || 0),
      text: s.text,
      idx: s.idx !== undefined ? s.idx : idx
    })));

    stampSentenceIndices();
    renderRangeLoopUI();

    const bodyEl = document.getElementById('polSubcardBody');
    if (bodyEl) {
      bodyEl.querySelectorAll('.card-audio-btn').forEach(btn => {
        if (!card.audio) {
          const txtEl = btn.querySelector('.audio-btn-text');
          if (txtEl) txtEl.textContent = '暂无伴读音频';
          btn.style.opacity = '0.55';
          btn.title = '本导论考点为纯图表速览，无伴读音频';
        }
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (!card.audio) {
            showToast('本导论考点为纯图表速览，无伴读音频', 2500);
            return;
          }
          const firstSent = (state.activeSentences && state.activeSentences.length > 0) ? state.activeSentences[0] : null;
          const firstSentEl = bodyEl.querySelector('.recite-sentence, .recite-sent, [data-sent-idx]');
          const targetIdx = firstSent ? firstSent.idx : 0;
          const targetStart = firstSent ? firstSent.start : (firstSentEl ? parseFloat(firstSentEl.dataset.start) : 0);

          if (state.isPlaying) {
            toggleAudioPlayback();
          } else {
            seekToSentence(targetIdx, targetStart);
            if (audio.paused) {
              audio.play().catch(err => console.log('Subcard audio play failed:', err));
            }
          }
        });
      });
      bindSentenceClickHandlers(bodyEl);
      bindCardSectionClickHandlers(bodyEl);
    }

    buildFrameworkIndex();
  }

  function renderPolXutao16(dayItem, autoPlay = false, restoreTime = false) {
    resetAudioProgressUI();
    if (!el.paperContent) return;
    el.paperContent.classList.add('pol-scope');
    applyClozeClassToPaper();

    state.polXtVoice = state.polXtVoice || 'anlang';

    const isMastered = getMasteryStatus(dayItem.id) === 'mastered';
    const topBarHtml = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid var(--line-subtle, rgba(0,0,0,0.08));">
        <div class="xt-voice-switcher" id="xtVoiceSwitcher">
          <button type="button" class="xt-voice-btn ${state.polXtVoice === 'anlang' ? 'active' : ''}" data-voice="anlang">
            <svg class="pol-btn-svg" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg> 龙安朗 AI 干货版
          </button>
          <button type="button" class="xt-voice-btn ${state.polXtVoice === 'voice' ? 'active' : ''}" data-voice="voice">
            <svg class="pol-btn-svg" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg> 徐涛原声带背版
          </button>
        </div>
        <button type="button" class="seal-btn ${isMastered ? 'sealed' : ''}" id="sealBtn_${dayItem.id}">
          <span class="seal-mark">研毕</span>
          <span>${isMastered ? '已完成带背' : '打卡研毕'}</span>
        </button>
      </div>`;

    const points = dayItem.points || [];
    const pointsHtml = `
      <div class="xt-day-points-grid" id="xtDayPointsGrid">
        ${points.map((p, idx) => `
          <div class="xt-day-point-card" data-point-id="${p.id}" data-point-idx="${idx}">
            <div class="xt-day-point-header">
              <span class="xt-point-num-tag">考点 ${p.num || (idx+1)} · ${p.tag || '核心题眼'}</span>
              <span class="xt-point-jump-hint">点击跳播</span>
            </div>
            <div class="xt-point-content">
              ${p.html}
            </div>
          </div>
        `).join('')}
      </div>`;

    el.paperContent.innerHTML = `${topBarHtml}${pointsHtml}`;

    setXutao16Audio(dayItem, state.polXtVoice, autoPlay, -1, restoreTime);

    const voiceBtns = el.paperContent.querySelectorAll('#xtVoiceSwitcher .xt-voice-btn');
    voiceBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const v = btn.dataset.voice;
        if (v !== state.polXtVoice) {
          switchXutaoVoice(v, dayItem);
        }
      });
    });

    el.paperContent.querySelectorAll('.xt-day-point-card').forEach(card => {
      card.addEventListener('click', (e) => {
        if (hasActiveTextSelection()) return;
        if (e.target.closest('.card-ai-btn, .card-relay-btn, .relay-toolbar, .relay-t1-drawer, .relay-t1-chain-bar, .relay-origin-drawer')) return;
        if (e.target.closest('.relay-sent.masked')) return;
        if (e.target.closest('.relay-chain-bar') && !e.target.closest('.relay-narrative-hook .recite-sent')) return;
        const pIdx = parseInt(card.dataset.pointIdx, 10);
        if (state.rangeSelection && (state.rangeSelection.step === 'pick-start' || state.rangeSelection.step === 'pick-end')) {
          if (!isNaN(pIdx)) handleRangeSentencePick(pIdx);
          return;
        }
        if (state.clozeMode === 'keyword' && (e.target.closest('.cloze') || e.target.closest('.kw-red') || e.target.closest('.stream-kw'))) return;
        if (state.clozeMode === 'body') {
          const isAlreadyVisible = card.classList.contains('cloze-revealed') || card.classList.contains('active-spotlight');
          if (!isAlreadyVisible) {
            card.classList.add('cloze-revealed');
            return;
          }
        }
        let matched = null;
        if (state.activeSentences && !isNaN(pIdx) && pIdx >= 0 && pIdx < state.activeSentences.length) {
          matched = state.activeSentences[pIdx];
        }
        if (matched && typeof matched.start === 'number' && !isNaN(matched.start)) {
          seekToSentence(matched.idx, matched.start);
        } else {
          const p = points[pIdx];
          if (p) {
            const startTime = state.polXtVoice === 'anlang' ? p.anlang_start : p.voice_start;
            seekToSentence(pIdx, startTime);
          }
        }
      });
    });

    stampSentenceIndices();
    renderRangeLoopUI();
    bindCardSectionClickHandlers(el.paperContent);
    attachSealButtonListeners(dayItem.id);
    buildFrameworkIndex();
    enhanceClozeKeywords();
    notifyPaperRendered();
  }

  function setXutao16Audio(dayItem, voiceType, autoPlay = false, startPointIdx = -1, restoreTime = false) {
    const audioSrc = voiceType === 'anlang' ? dayItem.anlang_audio : dayItem.voice_audio;
    resetAudioTrackPlayback(autoPlay && Boolean(audioSrc));
    if (audioSrc) {
      assignAudioSource(audioSrc, autoPlay);
    } else {
      clearAudioSource();
    }

    const points = dayItem.points || [];
    state.activeSentences = sanitizeSentences(points.map(p => ({
      id: p.id,
      start: voiceType === 'anlang' ? p.anlang_start : p.voice_start,
      end: voiceType === 'anlang' ? p.anlang_end : p.voice_end,
      text: p.tag
    })));
    stampSentenceIndices();
    renderRangeLoopUI();

    let playedViaSeek = false;
    if (startPointIdx >= 0 && startPointIdx < points.length) {
      xtIntroAutoSkipped = true;
      const p = points[startPointIdx];
      const t = Math.max(0, voiceType === 'anlang' ? p.anlang_start : p.voice_start);
      if (autoPlay) {
        seekToSentence(startPointIdx, t);
        playedViaSeek = true;
      } else {
        state.currentSentIndex = startPointIdx;
        const xtEpoch = ++manualSeekEpoch;
        const setTime = () => {
          if (xtEpoch !== manualSeekEpoch) return;
          setAudioPosition(t);
          const dur = audio.duration || 0;
          if (el.timeCurrent) el.timeCurrent.textContent = formatTime(t);
          if (dur > 0) {
            if (el.timeTotal) el.timeTotal.textContent = formatTime(dur);
            if (el.progressFill) el.progressFill.style.width = Math.min(100, (t / dur) * 100) + '%';
          }
          highlightSentence(startPointIdx);
          updateHUDDisplay(t);
          flushPlaybackPosition(t);
        };
        if (audio.readyState >= 1) {
          setTime();
        } else {
          if (el.timeCurrent) el.timeCurrent.textContent = formatTime(t);
          highlightSentence(startPointIdx);
          updateHUDDisplay(t);
          audio.addEventListener('loadedmetadata', setTime, { once: true });
        }
      }
    } else if (restoreTime) {
      tryRestoreAudioTime(true, getPlaybackTimeKey());
    } else if (points.length > 0) {
      // 若用户未指定特定考点且从开头播放，若首考点前有原声前奏导言区，自动就位至第一考点起始点
      const p0 = points[0];
      const t0 = voiceType === 'anlang' ? p0.anlang_start : p0.voice_start;
      if (t0 > 0.5) {
        if (autoPlay) {
          xtIntroAutoSkipped = true;
          seekToSentence(0, t0);
          playedViaSeek = true;
        } else {
          const xtEpoch = ++manualSeekEpoch;
          const setFirst = () => {
            if (xtEpoch !== manualSeekEpoch || (pendingSeekTarget && Date.now() - pendingSeekTarget.startedAt < 5000)) return;
            if (audio.currentTime < t0 - 0.3) {
              xtIntroAutoSkipped = true;
              setAudioPosition(t0);
              state.currentSentIndex = 0;
              const dur = audio.duration || 0;
              if (el.timeCurrent) el.timeCurrent.textContent = formatTime(t0);
              if (dur > 0 && el.progressFill) el.progressFill.style.width = Math.min(100, (t0 / dur) * 100) + '%';
              highlightSentence(0);
              updateHUDDisplay(t0);
            }
          };
          if (audio.readyState >= 1) {
            setFirst();
          } else {
            audio.addEventListener('loadedmetadata', setFirst, { once: true });
          }
        }
      }
    }

    if (autoPlay && !playedViaSeek) {
      playAudioWithStateSync('Xutao autoplay', true);
    }
    updatePlayBtnUI();
    syncVoiceBadges();
    buildFrameworkIndex();
  }

  function findTuijiePointTargetSection(sections, pt) {
    if (!Array.isArray(sections) || !pt) return null;
    const validSecs = sections.filter(sec => Array.isArray(sec.resolved_sentences) && sec.resolved_sentences.length > 0 && sec.title);
    if (validSecs.length === 0) return null;
    const cleanLabel = String(pt.label || '').replace(/<[^>]+>/g, '').trim();
    const cleanText = String(pt.text || '').replace(/<[^>]+>/g, '').trim();
    const norm = (str) => str.replace(/[：:、。；，！？（）()\s·【】“”""''《》—\-]/g, '');
    const normLabel = norm(cleanLabel);
    const normText = norm(cleanText);

    return (
      validSecs.find(sec => (cleanLabel && sec.title.includes(cleanLabel)) || (cleanText && sec.title.includes(cleanText))) ||
      validSecs.find(sec => sec.title.length >= 2 && cleanText.includes(sec.title)) ||
      validSecs.find(sec => {
        const nTitle = norm(sec.title);
        return nTitle.length >= 2 && ((normLabel && nTitle.includes(normLabel)) || (normText && nTitle.includes(normText)) || normText.includes(nTitle));
      }) ||
      null
    );
  }

  function renderPolTuijie11(dayItem, autoPlay = false, restoreTime = false) {
    resetAudioTrackPlayback(autoPlay);
    resetAudioProgressUI();
    if (!el.paperContent) return;
    el.paperContent.classList.add('pol-scope');
    applyClozeClassToPaper();

    const isMastered = getMasteryStatus(dayItem.id) === 'mastered';
    const topBarHtml = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid var(--line-subtle, rgba(0,0,0,0.08));">
        <div>
          <span style="font-weight:700;color:var(--vermilion, #b91c1c);font-size:16px;"><svg class="pol-btn-svg" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg> 腿姐带背 · Day ${dayItem.day} 冲刺讲义</span>
          ${dayItem.subtitle ? `<div style="font-size:12.5px;color:var(--ink-muted);margin-top:2px;">${dayItem.subtitle}</div>` : ''}
        </div>
        <button type="button" class="seal-btn ${isMastered ? 'sealed' : ''}" id="sealBtn_${dayItem.id}">
          <span class="seal-mark">研毕</span>
          <span>${isMastered ? '已完成带背' : '打卡研毕'}</span>
        </button>
      </div>`;

    const sections = dayItem.sections || [];
    let secHtml = '';
    const allSentences = [];
    const secFirstSentMap = new Map();

    sections.forEach((sec, sIdx) => {
      const isIntro = sec.type === 'intro';
      const isCallout = sec.type === 'callout';
      const badgeType = isIntro ? 'intro' : (isCallout ? 'callout' : 'point');

      const sents = sec.resolved_sentences || [];
      if (sents.length > 0) {
        secFirstSentMap.set(sec, sents[0]);
      }
      const sentsHtml = sents.map(s => {
        allSentences.push({ id: `tj_s_${s.idx}`, start: s.start, end: s.end, text: s.text, idx: s.idx });
        return `<span class="recite-sent tj-sent-span" data-sent-id="tj_s_${s.idx}" data-sent-idx="${s.idx}" data-start="${s.start}" data-end="${s.end}">${s.text}</span>`;
      }).join(' ');

      secHtml += `
        <article class="tj-handbook-card xt-section ${badgeType}" style="margin-bottom:20px;padding:16px;background:var(--bg-card);border-radius:12px;border:1px solid var(--line-main);">
          <div class="tj-card-header" style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
            <span class="tj-card-tag badge-type-${badgeType}" style="font-size:12px;font-weight:700;padding:2px 8px;border-radius:4px;background:var(--badge-bg, rgba(185,28,28,0.1));color:var(--vermilion, #b91c1c);">${sec.tag || `讲义 ${sIdx+1}`}</span>
            <span class="tj-card-status" style="font-size:11.5px;color:var(--ink-muted);">${sec.badge || '重点掌握'}</span>
          </div>
          <h3 class="tj-card-title" style="font-size:15.5px;font-weight:700;margin-bottom:12px;color:var(--ink-primary);">${sec.title || ''}</h3>
          <div class="tj-sentence-flow">${sentsHtml}</div>
        </article>
      `;
    });

    let pointsHtml = '';
    if (dayItem.points && dayItem.points.length > 0) {
      pointsHtml = `
        <div class="tj-points-box" style="margin-top:24px;padding:18px;background:var(--paper-subtle, var(--bg-card));border-radius:12px;border:1.5px dashed var(--vermilion, #b91c1c);">
          <div class="tj-points-title" style="font-size:15px;font-weight:800;color:var(--vermilion, #b91c1c);margin-bottom:12px;display:flex;align-items:center;gap:6px;">
            <span style="display:inline-flex;align-items:center;gap:6px;"><svg class="pol-btn-svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></svg> 高频命题与辨析考点</span>
          </div>
          <div class="tj-points-list" style="display:flex;flex-direction:column;gap:10px;">
            ${dayItem.points.map(p => {
              const targetSec = findTuijiePointTargetSection(sections, p);
              const firstS = targetSec ? secFirstSentMap.get(targetSec) : null;
              const jumpAttrs = firstS
                ? ` data-jump-sent-id="tj_s_${firstS.idx}" data-jump-start="${firstS.start}" title="点击跳转至《${(targetSec.title || '').replace(/"/g, '&quot;')}》精讲音频"`
                : '';
              const jumpPill = firstS ? '<span class="tj-point-jump-pill">跳转精讲 ›</span>' : '';
              return `
              <div class="tj-point-card" style="padding:10px 14px;background:var(--bg-card);border-radius:8px;border:1px solid var(--line-subtle, rgba(0,0,0,0.08));"${jumpAttrs}>
                <span class="tj-point-label" style="font-weight:700;color:var(--vermilion, #b91c1c);margin-right:6px;">【${p.label}】</span>
                <span class="tj-point-text">${p.text}</span>${jumpPill}
              </div>`;
            }).join('')}
          </div>
        </div>
      `;
    }

    el.paperContent.innerHTML = `${topBarHtml}${secHtml}${pointsHtml}`;

    if (dayItem.audio) {
      assignAudioSource(dayItem.audio, autoPlay);
      tryRestoreAudioTime(restoreTime, getPlaybackTimeKey());
      if (autoPlay) playAudioWithStateSync('Tuijie autoplay', true);
    } else {
      clearAudioSource();
    }
    updatePlayBtnUI();

    state.activeSentences = sanitizeSentences(allSentences);
    stampSentenceIndices();
    renderRangeLoopUI();
    el.paperContent.querySelectorAll('.tj-point-card[data-jump-sent-id]').forEach(pCard => {
      const targetId = pCard.dataset.jumpSentId;
      let resolvedIdx = state.activeSentences.findIndex(s => s.id === targetId);
      if (resolvedIdx < 0) {
        const jStart = parseFloat(pCard.dataset.jumpStart);
        if (!isNaN(jStart)) {
          resolvedIdx = state.activeSentences.findIndex(s => Math.abs(s.start - jStart) < 0.05);
        }
      }
      if (resolvedIdx >= 0) {
        pCard.dataset.jumpIdx = String(resolvedIdx);
        pCard.dataset.jumpStart = String(state.activeSentences[resolvedIdx].start);
      }
    });
    bindSentenceClickHandlers(el.paperContent);
    bindCardSectionClickHandlers(el.paperContent);

    el.paperContent.querySelectorAll('.tj-point-card').forEach(pCard => {
      pCard.addEventListener('click', (e) => {
        if (hasActiveTextSelection()) return;
        if (e.target.closest('.card-ai-btn, .card-relay-btn, .relay-toolbar, .relay-t1-drawer, .relay-t1-chain-bar, .relay-origin-drawer')) return;
        if (e.target.closest('.relay-sent.masked')) return;
        if (e.target.closest('.relay-chain-bar') && !e.target.closest('.relay-narrative-hook .recite-sent')) return;
        const jIdx = pCard.dataset.jumpIdx !== undefined ? parseInt(pCard.dataset.jumpIdx, 10) : NaN;
        if (state.rangeSelection && (state.rangeSelection.step === 'pick-start' || state.rangeSelection.step === 'pick-end')) {
          if (!isNaN(jIdx) && jIdx >= 0) {
            handleRangeSentencePick(jIdx);
          } else {
            showToast('请在上方讲义正文句段中点选区间起止句', 1800);
          }
          return;
        }
        if (state.clozeMode === 'keyword' && e.target.closest('.cloze, .kw-red, .stream-kw')) return;
        if (state.clozeMode === 'body' && !pCard.classList.contains('cloze-revealed')) {
          pCard.classList.add('cloze-revealed');
          return;
        }
        const jStart = parseFloat(pCard.dataset.jumpStart);
        if (!isNaN(jIdx) && jIdx >= 0 && state.activeSentences && jIdx < state.activeSentences.length) {
          e.stopPropagation();
          seekToSentence(jIdx, state.activeSentences[jIdx].start);
          showToast('已跳转至该考点精讲音频', 1600);
        } else if (!isNaN(jStart)) {
          e.stopPropagation();
          seekToSentence(jIdx, jStart);
          showToast('已跳转至该考点精讲音频', 1600);
        }
      });
    });

    attachSealButtonListeners(dayItem.id);
    buildFrameworkIndex();
    enhanceClozeKeywords();
    notifyPaperRendered();
  }

  function openSprintMindmapLightbox(imgSrc, titleText) {
    let overlay = document.getElementById('spMindmapLightbox');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'spMindmapLightbox';
      overlay.className = 'sp-mm-lightbox';
      overlay.innerHTML = `
        <div class="sp-mm-lb-bar">
          <span class="sp-mm-lb-title"></span>
          <div class="sp-mm-lb-tools">
            <button type="button" class="sp-mm-lb-zoom is-active" data-zoom="1">1x</button>
            <button type="button" class="sp-mm-lb-zoom" data-zoom="1.6">1.6x</button>
            <button type="button" class="sp-mm-lb-zoom" data-zoom="2.2">2.2x</button>
            <button type="button" class="sp-mm-lb-close" aria-label="关闭大图">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          </div>
        </div>
        <div class="sp-mm-lb-canvas">
          <img class="sp-mm-lb-img" alt="苏一原版思维导图" />
        </div>
      `;
      document.body.appendChild(overlay);
      overlay.querySelector('.sp-mm-lb-close').addEventListener('click', () => overlay.classList.remove('open'));
      overlay.querySelector('.sp-mm-lb-canvas').addEventListener('click', (e) => {
        if (e.target === e.currentTarget) overlay.classList.remove('open');
      });
      overlay.querySelectorAll('.sp-mm-lb-zoom').forEach(zBtn => {
        zBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const z = parseFloat(zBtn.dataset.zoom || '1');
          overlay.querySelectorAll('.sp-mm-lb-zoom').forEach(b => b.classList.toggle('is-active', b === zBtn));
          const lbImg = overlay.querySelector('.sp-mm-lb-img');
          if (lbImg) {
            lbImg.style.width = z === 1 ? '100%' : `${Math.round(z * 100)}%`;
            lbImg.style.maxWidth = z === 1 ? '100%' : 'none';
          }
        });
      });
    }
    const lbTitle = overlay.querySelector('.sp-mm-lb-title');
    const lbImg = overlay.querySelector('.sp-mm-lb-img');
    if (lbTitle) lbTitle.textContent = titleText || '苏一原版助记小图图';
    if (lbImg) {
      lbImg.src = imgSrc;
      lbImg.style.width = '100%';
      lbImg.style.maxWidth = '100%';
    }
    overlay.querySelectorAll('.sp-mm-lb-zoom').forEach(b => b.classList.toggle('is-active', b.dataset.zoom === '1'));
    overlay.classList.add('open');
  }

  function renderPolSprint5Pages(modItem, autoPlay = false, restoreTime = false) {
    resetAudioTrackPlayback(autoPlay);
    resetAudioProgressUI();
    if (!el.paperContent || !modItem) return;
    el.paperContent.classList.add('pol-scope');
    applyClozeClassToPaper();

    const points = Array.isArray(modItem.points) ? modItem.points : [];
    const isMastered = getMasteryStatus(modItem.id) === 'mastered';
    const CHEV_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>`;
    const PLAY_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l10.6-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>`;
    const ZOOM_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>`;
    const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
    const savedAnsMode = (typeof localStorage !== 'undefined' && localStorage.getItem('sp_mindmap_ans_mode') === 'all') ? 'all' : 'map';

    const topBarHtml = `
      <div class="sp-top-header sp-d-top-header">
        <div>
          <div class="sp-track-title">
            <svg class="pol-btn-svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
            <span>冲刺大题轨 · 苏一肖四原版导图速背（${escapeHtml(modItem.module_id || '')} · ${points.length} 问）</span>
          </div>
          <div class="sp-track-meta">${escapeHtml(modItem.cadence || modItem.subtitle || '')} · 原版导图点按放大 · 顺口原句听背</div>
        </div>
        <div class="sp-d-top-controls">
          <div class="sp-d-mode-seg" role="group" aria-label="视图模式切换">
            <button type="button" class="sp-d-seg-btn ${savedAnsMode === 'map' ? 'is-active' : ''}" data-sp-view="map">仅看导图</button>
            <button type="button" class="sp-d-seg-btn ${savedAnsMode === 'all' ? 'is-active' : ''}" data-sp-view="all">导图+答案</button>
          </div>
          <button type="button" class="seal-btn ${isMastered ? 'sealed' : ''}" id="sealBtn_${modItem.id}">
            <span class="seal-mark">研毕</span>
            <span>${isMastered ? '已完成带背' : '打卡研毕'}</span>
          </button>
        </div>
      </div>`;

    const allSentences = [];
    const cardsHtml = `
      <div class="xt-day-points-grid sp-cards-grid sp-d-grid ${savedAnsMode === 'all' ? 'view-full' : ''}" id="spCardsGrid">
        ${points.map((p, idx) => {
          const isStar = String(p.priority || '').includes('★');
          const hasLeadAudio = typeof p.lead_start === 'number' && typeof p.lead_end === 'number' && p.lead_end > p.lead_start;
          const leadId = `${p.id}_lead`;
          const fbStart = typeof p.anlang_start === 'number' ? p.anlang_start : 0;
          if (hasLeadAudio) {
            allSentences.push({
              id: leadId,
              start: p.lead_start,
              end: p.lead_end,
              text: `${p.code || ''} ${p.title || ''}`.trim()
            });
          }

          const mmImgs = Array.isArray(p.mindmap_imgs) ? p.mindmap_imgs : [];
          const mmHtml = mmImgs.length > 0 ? `
            <div class="sp-mm-stage">
              ${mmImgs.map((src, mIdx) => {
                const verSrc = `${src}?v=${APP_BUILD_ID}`;
                return `
                <div class="sp-mm-frame" data-mm-src="${escapeHtml(verSrc)}" data-mm-title="${escapeHtml(p.title || p.code || '')}" role="button" tabindex="0" title="点击全屏放大查看思维导图">
                  <img class="sp-mm-img" src="${escapeHtml(verSrc)}" alt="${escapeHtml(p.title || '苏一思维导图')} 导图${mmImgs.length > 1 ? ` ${mIdx + 1}` : ''}" loading="${idx < 2 ? 'eager' : 'lazy'}" decoding="async" />
                  <span class="sp-mm-zoom-badge">${ZOOM_SVG}<span>点图放大</span></span>
                </div>`;
              }).join('')}
            </div>` : '';

          const groups = Array.isArray(p.groups) ? p.groups : [];
          const groupsHtml = groups.map((g, gIdx) => {
            const gSt = typeof g.start === 'number' ? g.start : fbStart;
            const gEd = typeof g.end === 'number' ? g.end : gSt + 0.5;
            const gId = g.id || `${p.id}_g${gIdx}`;
            const numLabel = gIdx < CN_NUM.length ? `${CN_NUM[gIdx]}、` : `${gIdx + 1}. `;
            allSentences.push({
              id: gId,
              start: gSt,
              end: gEd,
              text: g.title || ''
            });

            const itemsHtml = (g.items || []).map((it, iIdx) => {
              const itId = it.id || `${gId}_i${iIdx}`;
              const st = typeof it.start === 'number' ? it.start : gEd;
              const ed = typeof it.end === 'number' ? it.end : st + 0.5;
              allSentences.push({
                id: itId,
                start: st,
                end: ed,
                text: it.sentence_plain || ''
              });
              const cueHtml = it.tag ? `<span class="sp-d-cue">${escapeHtml(it.tag)}</span>` : '';
              return `
                <div class="sp-d-row sp-mm-ans-row recite-sent${it.is_note ? ' is-note' : ''}" data-sent-id="${escapeHtml(itId)}" data-start="${st}" data-end="${ed}">
                  <div class="sp-d-sent-text">${cueHtml}${it.sentence_html || ''}</div>
                </div>`;
            }).join('');

            return `
              <section class="sp-d-group" data-gi="${gIdx}">
                <div class="sp-d-ghead recite-sent" data-sent-id="${escapeHtml(gId)}" data-start="${gSt}" data-end="${gEd}">
                  <span class="sp-d-gtitle"><span class="sp-d-gnum">${numLabel}</span>${escapeHtml(g.title || '')}</span>
                </div>
                <div class="sp-d-list">
                  ${itemsHtml}
                </div>
              </section>`;
          }).join('');

          const titleTag = hasLeadAudio
            ? `<span class="sp-card-title recite-sent" data-sent-id="${escapeHtml(leadId)}" data-start="${p.lead_start}" data-end="${p.lead_end}">${escapeHtml(p.title || '')}</span>`
            : `<span class="sp-card-title">${escapeHtml(p.title || '')}</span>`;

          const promptBarHtml = (p.question || p.approach) ? `
            <div class="prompt-bar sp-d-prompt-bar" data-action="toggle-prompt" role="button" tabindex="0" aria-expanded="false">
              <div class="prompt-bar-head">
                <span class="prompt-preview"><strong>设问与思路</strong>${escapeHtml(p.question || p.approach || '')}</span>
                <span class="prompt-chev">${CHEV_SVG}</span>
              </div>
              <div class="prompt-detail">
                ${p.question ? `<p><b>原题设问：</b>${escapeHtml(p.question)}</p>` : ''}
                ${p.approach ? `<p><b>苏一思路：</b>${escapeHtml(p.approach)}</p>` : ''}
              </div>
            </div>` : '';

          return `
          <article class="sp-micro-card sp-d-card" data-point-id="${escapeHtml(p.id)}" data-point-idx="${idx}" data-card-code="${escapeHtml(p.code || '')}">
            <div class="sp-micro-card-header sp-d-head">
              <div class="sp-d-title-row">
                <span class="q-id-pill sp-code-tag">${escapeHtml(p.code || `#${idx + 1}`)}</span>
                ${titleTag}
                ${p.priority ? `<span class="sp-priority-pill ${isStar ? 'is-star' : ''}">${escapeHtml(p.priority)}</span>` : ''}
                <div class="sp-d-card-btns">
                  <button type="button" class="sp-d-toggle-card-btn" title="展开/收起完整考场参考答案">答案</button>
                  <button type="button" class="sp-d-q-play" title="从本题标题开始顺口原句听背">${PLAY_SVG}<span>听背</span></button>
                </div>
              </div>
              ${promptBarHtml}
            </div>
            ${mmHtml}
            <div class="sp-mm-ans-wrap">
              <button type="button" class="sp-mm-ans-toggle" aria-expanded="false">
                <span>完整考场原句（点击展开 · 听背自动对照）</span>
                <span class="sp-mm-ans-chev">${CHEV_SVG}</span>
              </button>
              <div class="xt-point-content sp-card-body sp-d-body sp-mm-ans-body">
                ${groupsHtml}
              </div>
            </div>
          </article>`;
        }).join('')}
      </div>`;

    el.paperContent.innerHTML = `${topBarHtml}${cardsHtml}`;

    if (modItem.audio) {
      assignAudioSource(modItem.audio, autoPlay);
    } else {
      clearAudioSource();
    }

    state.activeSentences = sanitizeSentences(allSentences);
    stampSentenceIndices();
    renderRangeLoopUI();

    if (modItem.audio) {
      tryRestoreAudioTime(restoreTime, getPlaybackTimeKey());
      if (autoPlay) {
        playAudioWithStateSync('Sprint5 autoplay', true);
      }
    }
    updatePlayBtnUI();

    const gridEl = document.getElementById('spCardsGrid');
    el.paperContent.querySelectorAll('.sp-d-seg-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = btn.dataset.spView === 'all' ? 'all' : 'map';
        el.paperContent.querySelectorAll('.sp-d-seg-btn').forEach(b => b.classList.toggle('is-active', b === btn));
        if (gridEl) gridEl.classList.toggle('view-full', mode === 'all');
        if (mode === 'map') {
          el.paperContent.querySelectorAll('.sp-d-card.card-show-full').forEach(c => {
            c.classList.remove('card-show-full');
            const tb = c.querySelector('.sp-d-toggle-card-btn');
            if (tb) { tb.textContent = '答案'; tb.classList.remove('is-active'); }
          });
        }
        try { localStorage.setItem('sp_mindmap_ans_mode', mode); } catch (_) {}
      });
    });

    el.paperContent.querySelectorAll('.sp-mm-frame').forEach(frame => {
      frame.addEventListener('click', (e) => {
        e.stopPropagation();
        const src = frame.dataset.mmSrc;
        if (src) openSprintMindmapLightbox(src, frame.dataset.mmTitle || '');
      });
    });

    el.paperContent.querySelectorAll('.sp-d-prompt-bar').forEach(bar => {
      bar.addEventListener('click', (e) => {
        e.stopPropagation();
        bar.classList.toggle('open');
        bar.setAttribute('aria-expanded', bar.classList.contains('open') ? 'true' : 'false');
      });
    });

    const toggleCardAnswer = (card) => {
      if (!card) return;
      const isFull = card.classList.toggle('card-show-full');
      const hdrBtn = card.querySelector('.sp-d-toggle-card-btn');
      if (hdrBtn) {
        hdrBtn.textContent = isFull ? '收起' : '答案';
        hdrBtn.classList.toggle('is-active', isFull);
      }
      const barBtn = card.querySelector('.sp-mm-ans-toggle');
      if (barBtn) barBtn.setAttribute('aria-expanded', isFull ? 'true' : 'false');
    };

    el.paperContent.querySelectorAll('.sp-d-toggle-card-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleCardAnswer(btn.closest('.sp-d-card'));
      });
    });

    el.paperContent.querySelectorAll('.sp-mm-ans-toggle').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleCardAnswer(btn.closest('.sp-d-card'));
      });
    });

    el.paperContent.querySelectorAll('.sp-d-q-play').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const qCard = btn.closest('.sp-d-card');
        const titleEl = qCard ? qCard.querySelector('.sp-card-title') : null;
        if (titleEl) {
          const sIdx = titleEl.dataset.sentIdx !== undefined ? parseInt(titleEl.dataset.sentIdx, 10) : NaN;
          const st = parseFloat(titleEl.dataset.start);
          if (!isNaN(sIdx)) seekToSentence(sIdx, isNaN(st) ? undefined : st);
        }
      });
    });

    el.paperContent.querySelectorAll('.sp-mm-ans-body .xt-keyword.cloze').forEach(kw => {
      kw.addEventListener('click', (e) => {
        if (state.clozeMode !== 'off') return;
        e.stopPropagation();
        e.preventDefault();
        kw.classList.toggle('solo-masked');
      });
    });

    bindSentenceClickHandlers(el.paperContent);
    bindCardSectionClickHandlers(el.paperContent);
    attachSealButtonListeners(modItem.id);
    buildFrameworkIndex();
    enhanceClozeKeywords();
    syncVoiceBadges();
    notifyPaperRendered();
  }

  function applyClozeClassToPaper() {
    if (!el.paperContent) return;
    if (state.clozeMode === 'keyword') {
      el.paperContent.classList.remove('cloze-body');
      el.paperContent.classList.add('cloze-keyword', 'cloze-keyword-active');
    } else if (state.clozeMode === 'body') {
      el.paperContent.classList.remove('cloze-keyword', 'cloze-keyword-active');
      el.paperContent.classList.add('cloze-body');
    } else {
      el.paperContent.classList.remove('cloze-keyword', 'cloze-keyword-active', 'cloze-body');
    }
  }

  const CLOZE_SKIP_ANCESTOR = '.cloze, .kw-red, .stream-kw, .xt-keyword, .thesis-pill, svg, button, a';
  const ZH_CLOZE_STRUCT_SKIP = /^(以下|下列|如下|上述|这么|这样|这种|这些|这一|此处|其(?:中|实)|[一二三四五六七八九十]+[方面维度层面点条]|第[一二三四五六])/;
  const ZH_CLOZE_GREET_SKIP = /^(早上好|同学们|今天我们|欢迎来到)/;
  const EN_CLOZE_STOPWORDS = new Set([
    'that', 'this', 'these', 'those', 'with', 'from', 'into', 'onto', 'upon',
    'which', 'what', 'when', 'where', 'while', 'there', 'their', 'they', 'have',
    'been', 'will', 'would', 'could', 'should', 'must', 'being', 'more', 'most',
    'such', 'very', 'also', 'some', 'many', 'much', 'only', 'both', 'each', 'every',
    'through', 'about', 'after', 'before', 'under', 'over', 'between', 'among',
    'against', 'during', 'within', 'without', 'along', 'across', 'around', 'your',
    'them', 'were', 'then', 'than', 'here', 'whose', 'whom', 'having', 'first',
    'second', 'third', 'lastly', 'below', 'above', 'concerning', 'regarding',
    'including', 'following', 'providing', 'ensuring'
  ]);

  function collectClozeTextNodes(rootEl) {
    const textNodes = [];
    if (!rootEl) return textNodes;
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      const parentEl = node.parentElement;
      if (!parentEl || parentEl.closest(CLOZE_SKIP_ANCESTOR)) continue;
      textNodes.push(node);
    }
    return textNodes;
  }

  function wrapTargetsInTextNode(txtNode, targets) {
    const text = txtNode.nodeValue || '';
    const hits = [];
    for (const target of targets) {
      if (!target) continue;
      const idx = text.indexOf(target);
      if (idx === -1) continue;
      const overlaps = hits.some(h => !(idx + target.length <= h.start || idx >= h.end));
      if (!overlaps) {
        hits.push({ start: idx, end: idx + target.length, text: target });
      }
    }
    if (hits.length === 0) return false;
    hits.sort((a, b) => a.start - b.start);
    const frag = document.createDocumentFragment();
    let cursor = 0;
    for (const h of hits) {
      if (h.start > cursor) {
        frag.appendChild(document.createTextNode(text.slice(cursor, h.start)));
      }
      const span = document.createElement('span');
      span.className = 'cloze pol-auto-cloze';
      span.textContent = h.text;
      frag.appendChild(span);
      cursor = h.end;
    }
    if (cursor < text.length) {
      frag.appendChild(document.createTextNode(text.slice(cursor)));
    }
    txtNode.parentNode.replaceChild(frag, txtNode);
    return true;
  }

  function pickZhClozeTargets(text, options = {}) {
    const { allowWholeFallback = false, skipGreeting = false } = options;
    const clean = (text || '').trim();
    if (clean.length < 4) return [];
    if (skipGreeting && ZH_CLOZE_GREET_SKIP.test(clean)) return [];

    const quotes = [...text.matchAll(/[“《][^”》]{2,32}[”》]/g)].map(m => m[0]).slice(0, 2);
    if (quotes.length > 0) return quotes;

    const markerRe = /(：|主要有|突出特点是|主要特点是|历史趋势是|基本前提条件是|关键因素是|最基本方法是|根本方法是|客观依据是|社会历史条件是|社会根源是|基本立场是|基本方法是|在于|包括|经历了|分为|取决于|源于|表现为|体现为|归结为|成为|被称为|称为|是指|指的是|乃是|则是|其实是|根本是|本质是|是)([^，。；！？\n]{2,36})/;
    const mm = text.match(markerRe);
    if (mm && mm[2]) {
      const cand = mm[2].replace(/^[：:\s]+/, '').replace(/[。；！？]+$/, '').trim();
      if (cand.length >= 2 && !ZH_CLOZE_STRUCT_SKIP.test(cand) && !/^(指|说|看|有)$/.test(cand)) {
        return [cand];
      }
    }

    const pm = text.match(/[（(]([^）)]{3,24})[）)]/);
    if (pm) return [pm[0]];

    const vm = clean.match(/(?:完成了|确立了|开辟了|摒弃了|构建了|体现了|提供了|秉持了|实现了|标志着|形成了|揭示了|开创了|提出了|采取了|决定了|突破了|彰显了|承载了|蕴含了|呈现了|熔铸了|具有|赋予了)([^，。；！？\n]{3,22})/);
    if (vm && vm[1]) {
      const cand = vm[1].replace(/[。；！？]+$/, '').trim();
      if (cand.length >= 3 && !ZH_CLOZE_STRUCT_SKIP.test(cand)) return [cand];
    }

    if (clean.includes('，')) {
      const parts = clean.split('，').map(s => s.replace(/[。；！？]+$/, '').trim()).filter(Boolean);
      for (let i = parts.length - 1; i >= 1; i--) {
        if (parts[i].length >= 4 && parts[i].length <= 26 && !ZH_CLOZE_STRUCT_SKIP.test(parts[i])) {
          return [parts[i]];
        }
      }
    }

    if (allowWholeFallback) {
      const core = clean.replace(/[。；！？\n]+$/, '').trim();
      if (core.length >= 6) {
        return [core.length > 10 ? core.substring(2, core.length - 2) : core];
      }
      if (core.length >= 4) return [core];
    }
    return [];
  }

  function pickEnClozeTargets(text) {
    const clean = (text || '').trim();
    if (clean.length < 36 || /^(Dear |Yours |Sincerely|Best regards|Li Ming)/i.test(clean)) {
      return [];
    }
    const re = /\b([a-zA-Z]{4,}\s+[a-zA-Z]{4,}(?:\s+[a-zA-Z]{4,})?)\b/g;
    const cands = [];
    for (let m; (m = re.exec(clean)) !== null; re.lastIndex = m.index + 1) {
      const phrase = m[1];
      const parts = phrase.split(/\s+/);
      if (parts.some(p => EN_CLOZE_STOPWORDS.has(p.toLowerCase()))) continue;
      if (phrase.length >= 11 && phrase.length <= 34) {
        const score = parts.length * 4 + phrase.length * 0.2;
        cands.push({ phrase, score });
      }
    }
    if (cands.length === 0) return [];
    cands.sort((a, b) => b.score - a.score);
    return [cands[0].phrase];
  }

  function applyAutoClozeToElement(targetEl, options = {}) {
    if (!targetEl || targetEl.querySelector('.cloze, .kw-red, .stream-kw')) return false;
    const { lang = 'zh' } = options;
    const textNodes = collectClozeTextNodes(targetEl);
    for (const txtNode of textNodes) {
      const targets = lang === 'en'
        ? pickEnClozeTargets(txtNode.nodeValue)
        : pickZhClozeTargets(txtNode.nodeValue, options);
      if (targets.length > 0 && wrapTargetsInTextNode(txtNode, targets)) {
        return true;
      }
    }
    return false;
  }

  const AI_CLOZE_SKIP_ANCESTOR = '.thesis-pill, .card-ai-btn, .card-relay-btn, .relay-glue-row, .relay-inter-glue, .relay-guard-strip, .relay-chain-bar, .relay-toolbar, .relay-t1-chain-bar, .relay-t1-drawer-head, .relay-bookend-label, .relay-role, .relay-origin-tip, .en-audio-jump-pill, .tj-point-jump-pill, .seal-btn, .pol-subcard-pills, .xt-voice-switcher, .section-card-header, .xt-day-point-header, .tj-card-header, .en-intro-badge, .en-task-prompt-box, .en-outline-box, .en-audio-pill-note, .en-vocab-row, .en-blank-cue, .en-redline-list, .logic-block-title, .card-title, .tj-card-title, .tj-points-title, .xt-part-title, h1, h2, h3, h4, svg, button, a, script, style';

  function resetDynamicClozeDom() {
    if (!el.paperContent) return;
    const affectedParents = new Set();
    el.paperContent.querySelectorAll('[data-ai-cloze="1"], .pol-auto-cloze').forEach(span => {
      const parent = span.parentNode;
      if (!parent) return;
      parent.replaceChild(document.createTextNode(span.textContent || ''), span);
      affectedParents.add(parent);
    });
    affectedParents.forEach(p => {
      try { p.normalize(); } catch (e) {}
    });
    el.paperContent.querySelectorAll('.cloze-blank, .cloze-tier-scoring, .cloze-tier-skeleton, [data-cloze-tier]').forEach(node => {
      node.classList.remove('cloze-blank', 'cloze-tier-scoring', 'cloze-tier-skeleton');
      delete node.dataset.clozeTier;
    });
    el.paperContent.querySelectorAll('[data-cloze-filtered-out="1"]').forEach(node => {
      node.classList.remove('revealed');
      if (node.dataset.clozeAddedForFilter === '1') {
        node.classList.remove('cloze');
        delete node.dataset.clozeAddedForFilter;
      }
      delete node.dataset.clozeFilteredOut;
    });
  }

  function wrapAiTargetsAcrossNodes(rootEl, sortedTargets, caseInsensitive = false) {
    // Match logical sentence text first, then map offsets back to individual text
    // nodes. Inline emphasis and sentence IDs/listeners remain untouched.
    const runs = [];
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    let node, run = null;
    while ((node = walker.nextNode())) {
      const parentEl = node.parentElement;
      if (!parentEl || parentEl.closest(AI_CLOZE_SKIP_ANCESTOR)) {
        run = null;
        continue;
      }
      const scope = parentEl.closest('.recite-sent, .recite-sentence, .recite-sent-item, .tj-sent-span, [data-sent-id]')
        || parentEl.closest('p, li, .xt-point-content, .tj-point-text') || parentEl;
      if (!run || run.scope !== scope) {
        run = { scope, text: '', nodes: [] };
        runs.push(run);
      }
      const text = node.nodeValue || '';
      run.nodes.push({ node, start: run.text.length, end: run.text.length + text.length });
      run.text += text;
    }

    let groupIndex = 0;
    runs.forEach(({ text, nodes, scope }) => {
      const hay = caseInsensitive ? text.toLowerCase() : text;
      const hits = [];
      sortedTargets.forEach(target => {
        let from = 0, index;
        while ((index = hay.indexOf(target.needle, from)) !== -1) {
          hits.push({ start: index, end: index + target.needle.length, tier: target.tier });
          from = index + 1;
        }
      });
      hits.sort((a, b) => a.start - b.start || b.end - a.end);
      const ranges = [];
      hits.forEach(hit => {
        const prev = ranges[ranges.length - 1];
        if (prev && hit.start < prev.end) {
          prev.end = Math.max(prev.end, hit.end);
          if (hit.tier === 'scoring') prev.tier = 'scoring';
        } else {
          ranges.push({ ...hit, group: `ai-${groupIndex++}` });
        }
      });
      nodes.forEach(({ node: textNode, start, end }) => {
        const parts = ranges.filter(r => r.start < end && r.end > start);
        if (!parts.length) return;
        // Existing curated annotations become formatting containers. Their inner
        // fragments own the mask, avoiding nested masks and partial reveals.
        let ancestor = textNode.parentElement;
        while (ancestor && ancestor !== scope.parentElement) {
          if (ancestor.matches('.cloze, .kw-red, .stream-kw, strong:not(.quote-gold-core)')) {
            if (!ancestor.classList.contains('cloze')) {
              ancestor.classList.add('cloze');
              ancestor.dataset.clozeAddedForFilter = '1';
            }
            ancestor.dataset.clozeFilteredOut = '1';
            ancestor.classList.add('revealed');
            ancestor.classList.remove('cloze-blank', 'cloze-tier-scoring', 'cloze-tier-skeleton');
            delete ancestor.dataset.clozeTier;
          }
          ancestor = ancestor.parentElement;
        }
        const frag = document.createDocumentFragment();
        let cursor = 0;
        parts.forEach(r => {
          const left = Math.max(start, r.start) - start;
          const right = Math.min(end, r.end) - start;
          if (left > cursor) frag.appendChild(document.createTextNode(textNode.nodeValue.slice(cursor, left)));
          const span = document.createElement('span');
          span.className = `cloze cloze-blank cloze-tier-${r.tier}`;
          span.dataset.aiCloze = '1';
          span.dataset.clozeGroup = r.group;
          span.dataset.clozeTier = r.tier;
          span.textContent = textNode.nodeValue.slice(left, right);
          frag.appendChild(span);
          cursor = right;
        });
        if (cursor < end - start) frag.appendChild(document.createTextNode(textNode.nodeValue.slice(cursor)));
        textNode.parentNode.replaceChild(frag, textNode);
      });
    });
  }

  function classifyCuratedTextTier(rawText, scoringList, skeletonList, caseInsensitive = false) {
    const clean = String(rawText || '').trim();
    if (clean.length < 2) return '';
    const norm = caseInsensitive ? clean.toLowerCase() : clean;
    let bestTier = '';
    let bestLen = 0;

    const testList = (list, tier) => {
      for (const phrase of list) {
        const p = caseInsensitive ? phrase.toLowerCase() : phrase;
        if (p.length < 2) continue;
        if (norm === p || norm.includes(p) || p.includes(norm)) {
          const matchLen = Math.min(norm.length, p.length);
          if (matchLen > bestLen || (matchLen === bestLen && tier === 'scoring' && bestTier !== 'scoring')) {
            bestLen = matchLen;
            bestTier = tier;
          }
        }
      }
    };

    testList(scoringList, 'scoring');
    testList(skeletonList, 'skeleton');
    return bestTier;
  }

  function enhanceClozeKeywords() {
    if (!el.paperContent) return;

    resetDynamicClozeDom();

    const aiCloze = state.activeItemId ? getAiClozeData(state.activeItemId) : null;
    const hasAiCloze = Boolean(aiCloze && ((aiCloze.scoring && aiCloze.scoring.length > 0) || (aiCloze.skeleton && aiCloze.skeleton.length > 0)));
    const isKeywordMode = state.clozeMode === 'keyword';
    const filterMode = state.clozeFilterMode || 'all';
    const caseInsensitive = state.currentSubject === 'en';

    if (el.paperContent.classList.contains('pol-scope')) {
      el.paperContent.querySelectorAll('.stream-kw:not(.cloze)').forEach(elKw => {
        elKw.classList.add('cloze');
      });
      el.paperContent.querySelectorAll('.xt-point-content strong:not(.cloze)').forEach(st => {
        st.classList.add('cloze');
      });
      el.paperContent.querySelectorAll('.tj-point-text strong:not(.cloze)').forEach(st => {
        st.classList.add('cloze');
      });
    }

    if (isKeywordMode && hasAiCloze) {
      const scoringList = aiCloze.scoring || [];
      const skeletonList = aiCloze.skeleton || [];

      // 1. 为已有标注词条匹配采分眼/骨架词层级，并按当前层级筛选控制是否遮罩
      el.paperContent.querySelectorAll('.cloze, .kw-red, .stream-kw').forEach(kw => {
        const tier = classifyCuratedTextTier(kw.textContent, scoringList, skeletonList, caseInsensitive);
        if (tier) {
          kw.dataset.clozeTier = tier;
        }
        if (filterMode === 'all') {
          if (tier) {
            kw.classList.add('cloze-blank', `cloze-tier-${tier}`);
          }
        } else if (tier === filterMode) {
          kw.classList.add('cloze-blank', `cloze-tier-${filterMode}`);
        } else {
          kw.dataset.clozeFilteredOut = '1';
          kw.classList.add('revealed');
        }
      });

      if (filterMode !== 'all') {
        el.paperContent.querySelectorAll('.recite-sent strong:not(.quote-gold-core):not(.cloze):not(.kw-red)').forEach(st => {
          const tier = classifyCuratedTextTier(st.textContent, scoringList, skeletonList, caseInsensitive);
          if (tier === filterMode) {
            st.dataset.clozeTier = filterMode;
            st.dataset.clozeAddedForFilter = '1';
            st.classList.add('cloze', 'cloze-blank', `cloze-tier-${filterMode}`);
          } else {
            st.dataset.clozeFilteredOut = '1';
            st.dataset.clozeAddedForFilter = '1';
            st.classList.add('cloze', 'revealed');
          }
        });
      }

      // 2. 构建最长优先（scoring 优先于 skeleton）短语列表并包裹正文文本节点
      const phraseTierMap = new Map();
      if (filterMode === 'all' || filterMode === 'skeleton') {
        skeletonList.forEach(p => {
          const raw = String(p || '').trim();
          const key = caseInsensitive ? raw.toLowerCase() : raw;
          if (raw.length >= 2 && !phraseTierMap.has(key)) {
            phraseTierMap.set(key, { text: raw, needle: key, tier: 'skeleton' });
          }
        });
      }
      if (filterMode === 'all' || filterMode === 'scoring') {
        scoringList.forEach(p => {
          const raw = String(p || '').trim();
          const key = caseInsensitive ? raw.toLowerCase() : raw;
          if (raw.length >= 2) {
            phraseTierMap.set(key, { text: raw, needle: key, tier: 'scoring' });
          }
        });
      }

      const sortedTargets = Array.from(phraseTierMap.values()).sort((a, b) => {
        if (b.needle.length !== a.needle.length) return b.needle.length - a.needle.length;
        if (a.tier !== b.tier) return a.tier === 'scoring' ? -1 : 1;
        return 0;
      });

      if (sortedTargets.length > 0) {
        wrapAiTargetsAcrossNodes(el.paperContent, sortedTargets, caseInsensitive);
      }
    } else {
      // 0. 无 AI 采分眼数据时优雅回退至全科本地正则挖空规则
      if (el.paperContent.classList.contains('pol-scope')) {
        el.paperContent.querySelectorAll('.xt-point-content').forEach(pt => {
          if (!pt.querySelector('strong, .cloze, .kw-red, .stream-kw')) {
            applyAutoClozeToElement(pt, { lang: 'zh', allowWholeFallback: true });
          }
        });

        el.paperContent.querySelectorAll('.tj-point-text').forEach(pText => {
          if (!pText.querySelector('strong, .cloze')) {
            applyAutoClozeToElement(pText, { lang: 'zh', allowWholeFallback: true });
          }
        });
        el.paperContent.querySelectorAll('.tj-handbook-card:not(.intro) .tj-sent-span').forEach(sent => {
          applyAutoClozeToElement(sent, { lang: 'zh', skipGreeting: true });
        });

        const polSubcardBody = el.paperContent.querySelector('#polSubcardBody') || el.paperContent.querySelector('.lecture-structured-wrap');
        if (polSubcardBody) {
          const sents = polSubcardBody.querySelectorAll('.recite-sentence, .stream-takeaway-text .recite-sentence, .stream-outline-row .recite-sentence, .stream-intro-row .recite-sentence');
          sents.forEach(sent => applyAutoClozeToElement(sent, { lang: 'zh', allowWholeFallback: true }));
        }

        if (el.paperContent.querySelectorAll('.cloze, .kw-red, .stream-kw').length === 0) {
          el.paperContent.querySelectorAll('.recite-sent, .recite-sent-item').forEach(sent => {
            applyAutoClozeToElement(sent, { lang: 'zh', skipGreeting: true });
          });
        }
      } else if (state.currentSubject === 'en') {
        el.paperContent.querySelectorAll('.en-full-essay-box .recite-sent:not(.en-salutation):not(.en-signoff)').forEach(sent => {
          applyAutoClozeToElement(sent, { lang: 'en' });
        });
        el.paperContent.querySelectorAll('.quote-gold-core').forEach(qgc => {
          if (!qgc.querySelector('.kw-red, .cloze')) {
            applyAutoClozeToElement(qgc, { lang: 'en' });
          }
        });
      } else {
        const sentPool = el.paperContent.querySelectorAll('.recite-sent, .recite-sent-item');
        const hasCuratedKw = Array.from(sentPool).some(s => s.querySelector('.kw-red, .cloze, strong:not(.quote-gold-core)'));
        if (!hasCuratedKw) {
          sentPool.forEach(sent => applyAutoClozeToElement(sent, { lang: 'zh' }));
        }
      }
    }

    // 1. 全科通用首字弱提示 (Ghost Hint)：为 .kw-red 与 .cloze/.cloze-blank 自动补充 data-ghost
    const needGhosts = el.paperContent.querySelectorAll('.kw-red:not([data-ghost]), .cloze:not([data-ghost]), .stream-kw:not([data-ghost]), .cloze-blank:not([data-ghost])');
    needGhosts.forEach(kw => {
      if (kw.dataset.clozeFilteredOut === '1') return;
      const text = kw.textContent.trim().replace(/^[“《(\[{【（]+/, '');
      if (text.length > 0) {
        const isEn = /^[a-zA-Z]/.test(text);
        if (isEn) kw.classList.add('en-cloze');
        const compactEnLen = isEn ? text.replace(/\s+/g, '').length : text.length;
        const ghostPrefix = (isEn && compactEnLen >= 8) ? text.slice(0, 2) : text.charAt(0);
        kw.setAttribute('data-ghost', `${ghostPrefix}···`);
      }
    });

    // 2. 为所有 .cloze 与 .kw-red 绑定独立单点揭晓/遮蔽事件，并阻止冒泡
    const allClozes = el.paperContent.querySelectorAll('.cloze, .kw-red, .stream-kw, .cloze-blank');
    allClozes.forEach(kw => {
      if (kw.dataset.clozeBound) return;
      kw.dataset.clozeBound = '1';
      kw.addEventListener('click', (e) => {
        const isRangePicking = Boolean(
          state.rangeSelection &&
          (state.rangeSelection.step === 'pick-start' || state.rangeSelection.step === 'pick-end') &&
          state.rangeSelection.itemKey === getCurrentRangeItemKey()
        );
        if (isRangePicking) return;
        if (state.clozeMode === 'keyword' && kw.dataset.clozeFilteredOut !== '1') {
          e.stopPropagation();
          e.preventDefault();
          if (kw.dataset.clozeGroup) {
            const reveal = !kw.classList.contains('revealed');
            el.paperContent.querySelectorAll(`[data-cloze-group="${kw.dataset.clozeGroup}"]`).forEach(part => {
              part.classList.toggle('revealed', reveal);
            });
          } else {
            kw.classList.toggle('revealed');
          }
        }
      });
    });
  }

  function attachSealButtonListeners(itemId) {
    const sealBtns = el.paperContent.querySelectorAll(`[id^="sealBtn_${itemId}"]`);
    sealBtns.forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const current = getMasteryStatus(itemId);
        const next = current === 'mastered' ? 'unlearned' : 'mastered';
        setMasteryStatus(itemId, next);
      });
    });
  }


  // 全局安全兜底垫片函数 (Global Shims)
  window.seekChapterReciteSentence = function(chId, start, idx) {
    if (idx !== undefined) {
      const parsedIdx = parseInt(idx, 10);
      if (!isNaN(parsedIdx) && state.activeSentences && parsedIdx >= 0 && parsedIdx < state.activeSentences.length) {
        seekToSentence(parsedIdx, state.activeSentences[parsedIdx].start);
        return;
      }
    }
    seekToSentence(idx !== undefined ? idx : chId, start);
  };
  window.seekReciteSentence = function(cardId, start, idx) {
    if (idx !== undefined) {
      const parsedIdx = parseInt(idx, 10);
      if (!isNaN(parsedIdx) && state.activeSentences && parsedIdx >= 0 && parsedIdx < state.activeSentences.length) {
        seekToSentence(parsedIdx, state.activeSentences[parsedIdx].start);
        return;
      }
    }
    seekToSentence(idx !== undefined ? idx : cardId, start);
  };
  window.toggleChapterReciteAudio = function(chId, ev) {
    if (ev && ev.stopPropagation) ev.stopPropagation();
    toggleAudioPlayback();
  };
  window.togglePlayCardAudio = function(cardId, title, chId, ev) {
    if (ev && ev.stopPropagation) ev.stopPropagation();
    const firstSent = (state.activeSentences && state.activeSentences.length > 0) ? state.activeSentences[0] : null;
    if (!state.isPlaying && firstSent) {
      seekToSentence(firstSent.idx, firstSent.start);
      if (audio.paused) {
        audio.play().catch(e => console.log(e));
      }
    } else {
      toggleAudioPlayback();
    }
  };

  // 确保 IIFE 内部所有变量、函数与垫片完全初始化后启动
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startApp);
  } else {
    startApp();
  }

})();
