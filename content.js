/**
 * 웹(AAGAG) 비디오 컨트롤러 1.3.5
 *
 * HTML5 video에 재생/배속 컨트롤을 붙인다.
 * 기본 원칙은 '영상 바로 아래 + 영상 너비와 동일한 인라인 바'이다.
 * 사이트 자체 컨트롤러가 영상 위에 있더라도 겹치지 않도록 영상 밖에 배치한다.
 *
 * DOM 구조상 안전한 인라인 삽입 위치를 찾기 어려운 경우에만
 * 실제 화면에 렌더링된 video의 하단 좌표를 따라가는 폴백을 사용한다.
 * 복잡한 VOD 플레이어(iMBC 등)를 위해 조상 컨테이너를 점수화하여 탐색한다.
 */

(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const STORAGE_KEY = 'wvcEnabled';
  let extensionEnabled = false;

  // 대상 영상 필터. 너무 작은 <video>까지 잡으면 광고·썸네일·움짤에 UI가 붙는다.
  // 데스크톱 150×100px은 일반 게시물 내 소형 미디어를 거르면서 실제 플레이어는 놓치지 않는 하한이다.
  const DESKTOP_MIN_WIDTH = 150;
  const DESKTOP_MIN_HEIGHT = 100;

  // 모바일은 화면 자체가 작으므로 절대 크기 기준을 낮춘다.
  // 대신 아래의 viewport 비율 조건을 함께 적용해 작은 장식용 video가 통과하지 않게 한다.
  const MOBILE_MIN_WIDTH = 100;
  const MOBILE_MIN_HEIGHT = 80;
  const MOBILE_MIN_WIDTH_RATIO = 0.5;   // 화면 너비의 절반 이상이면 주 콘텐츠일 가능성이 높다.
  const MOBILE_MIN_AREA_RATIO = 0.08;   // 화면 면적의 8% 이상이면 세로형/비정형 플레이어도 허용한다.

  // 사용자가 직접 터치한 영상은 의도가 명확하므로 필터를 완화한다.
  // 80×45는 16:9 기준으로도 조작 UI를 붙일 수 있는 현실적인 최소 크기다.
  const ACTIVATED_MIN_WIDTH = 80;
  const ACTIVATED_MIN_HEIGHT = 45;

  // 기본 슬라이더 상한. 3.0x면 일반적인 학습/탐색 용도는 충분히 커버한다.
  // 사이트가 이미 3.0x를 넘는 playbackRate를 사용 중이면 해당 값을 보존하도록 UI에서 동적으로 확장한다.
  const DEFAULT_MAX_RATE = 3.0;

  // 플레이어 셸 판별 허용치. 사이트별 border/padding 때문에 video와 부모 폭이 정확히 같지 않다.
  // 32px 또는 12%까지는 플레이어 크롬(chrome)으로 보고, 그 이상은 페이지 레이아웃일 가능성이 높아 제외한다.
  const INLINE_WIDTH_TOLERANCE = 32;
  const INLINE_WIDTH_RATIO_LIMIT = 1.12;

  // 자막·자체 컨트롤·포스터 레이어를 포함한 셸은 video보다 조금 높을 수 있다.
  // 2.25배를 넘으면 카드/본문 컨테이너를 플레이어로 오인할 가능성이 커진다.
  const INLINE_HEIGHT_RATIO_LIMIT = 2.25;

  // iMBC/커뮤니티 플레이어는 래퍼가 5~7단계인 경우가 흔하다.
  // 9단계면 충분히 탐색하면서도 document 전체 레이아웃까지 올라갈 가능성을 제한할 수 있다.
  const MAX_CONTAINER_DEPTH = 9;

  // id/class 이름에 아래 단어가 있으면 플레이어 전용 래퍼일 가능성에 가산점을 준다.
  const PLAYER_HINT_RE = /(player|video|media|vod|movie|clip|stream|contents?)/i;

  // 아래 태그 안에 div/button 기반 컨트롤러를 직접 삽입하면 HTML 의미가 깨지거나
  // 원래 클릭 이벤트를 가로챌 수 있다. 이런 부모에서는 한 단계 바깥의 안전한 위치를 찾는다.
  const UNSAFE_PARENT_TAGS = new Set([
    'a', 'button', 'label', 'p', 'span', 'em', 'strong', 'small',
    'table', 'tbody', 'thead', 'tfoot', 'tr', 'select', 'option'
  ]);

  // video 노드별 런타임 상태. WeakMap을 써서 video가 DOM에서 제거되면 GC를 방해하지 않는다.
  const videoStateMap = new WeakMap();

  // 위치 재계산이 필요한 현재 활성 video만 추적한다. Set은 requestAnimationFrame 배치 루프에서 순회하기 편하다.
  const trackedVideos = new Set();

  // 같은 프레임에서 resize/scroll 이벤트가 여러 번 와도 레이아웃 계산은 한 번만 수행한다.
  let layoutFramePending = false;
  // DOM mutation이 연속 발생할 때 cleanup을 중복 예약하지 않기 위한 플래그다.
  let cleanupScheduled = false;

  // 아래 debug* 변수는 진단 정보 생성 상태를 관리한다. 페이지에 상시 버튼은 표시하지 않고
  // popup.js가 메시지로 보고서를 요청할 때 동일한 데이터 모델을 재사용한다.
  let debugEnabled = false;
  let debugRoot = null;
  let debugPanel = null;
  let debugToggle = null;
  let debugRefreshPending = false;
  let debugSequence = 0;



  // ---------------------------------------------------------------------------
  // 모바일 디버그 모드 (강화판)
  // ---------------------------------------------------------------------------

  /**
   * 디버그 보고서에 사용할 수 있도록 DOM 요소를 짧은 선택자 형태의 문자열로 변환한다.
   * @param {Element} element - 표시할 DOM 요소.
   * @returns {string} 요소의 태그/id/class를 조합한 짧은 라벨.
   */
  function elementLabel(element) {
    if (!(element instanceof Element)) return '-';
    const tag = element.tagName.toLowerCase();
    const id = element.id ? `#${element.id}` : '';
    let cls = '';
    if (typeof element.className === 'string' && element.className.trim()) {
      cls = '.' + element.className.trim().split(/\s+/).slice(0, 3).join('.');
    }
    return `${tag}${id}${cls}`.slice(0, 110);
  }

  /**
   * 디버그용으로 요소에서 가까운 상위 요소까지의 간단한 DOM 경로를 만든다.
   * @param {Element} element - 경로를 만들 기준 DOM 요소.
   * @returns {string} 축약된 DOM 경로.
   */
  function elementPath(element) {
    if (!(element instanceof Element)) return '-';
    const parts = [];
    let current = element;
    for (let depth = 0; current && depth < 6; depth += 1) {
      let part = current.tagName.toLowerCase();
      if (current.id) {
        part += `#${current.id}`;
        parts.unshift(part);
        break;
      }
      if (typeof current.className === 'string' && current.className.trim()) {
        part += '.' + current.className.trim().split(/\s+/).slice(0, 2).join('.');
      }
      parts.unshift(part);
      current = current.parentElement;
    }
    return parts.join(' > ').slice(-320);
  }

  /**
   * 비디오 소스 URL을 디버그 보고서에 안전하고 짧게 표시할 수 있는 형태로 정규화한다.
   * @param {string} value - 원본 비디오 URL 또는 상대 경로.
   * @returns {string} origin과 pathname 중심으로 정리된 URL 문자열.
   */
  function sanitizeSourceForDebug(value) {
    if (!value) return '-';
    try {
      let raw = String(value).trim();

      // 일부 플레이어가 절대 URL 앞에 현재 origin을 한 번 더 붙인 값을 노출한다.
      // 진단 보고서에서는 실제 소스 식별에 필요한 URL만 남기도록 중복 origin을 정리한다.
      const doubledOrigin = `${location.origin}${location.origin}`;
      if (raw.startsWith(doubledOrigin)) raw = raw.slice(location.origin.length);

      const url = new URL(raw, location.href);
      return `${url.origin}${url.pathname}`.slice(0, 220);
    } catch (_) {
      return String(value).slice(0, 220);
    }
  }

  /**
   * 플레이어 셸 후보의 깊이·점수·라벨을 한 줄의 디버그 문자열로 포맷한다.
   * @param {Object} candidate - findPlayerShell에서 계산한 후보 정보.
   * @returns {string} 포맷된 후보 설명.
   */
  function formatCandidate(candidate) {
    if (!candidate) return '-';
    const score = Number.isFinite(candidate.score) ? candidate.score.toFixed(1) : String(candidate.score);
    return `d${candidate.depth} ${score} ${candidate.label}`;
  }

  /**
   * 하나의 video 요소와 런타임 상태에서 진단 보고서에 필요한 정보를 수집한다.
   * @param {HTMLVideoElement} videoEl - 진단할 video 요소.
   * @param {Object} state - 해당 video의 WVC 런타임 상태.
   * @returns {Object} 크기, 모드, 배속, 셸, 경로 등 진단 데이터.
   */
  function getVideoDebugData(videoEl, state) {
    const rect = videoEl.getBoundingClientRect();
    const gifLike = isGifLikeVideo(videoEl, state);
    const shell = state?.debugShell || state?.inlineAnchor || null;
    const rate = Number.isFinite(videoEl.playbackRate) ? videoEl.playbackRate : 1;
    return {
      id: state?.debugId || '?',
      size: `${Math.round(rect.width)}×${Math.round(rect.height)}`,
      type: gifLike ? 'GIF형' : 'VIDEO',
      mode: state?.mode || (gifLike ? 'hidden' : '대기'),
      rate: `${rate.toFixed(1)}×`,
      shell: elementLabel(shell),
      path: elementPath(videoEl),
      reason: state?.debugReason || '-',
      controls: videoEl.controls ? 'yes' : 'no',
      autoplay: videoEl.autoplay ? 'yes' : 'no',
      muted: videoEl.muted ? 'yes' : 'no',
      loop: videoEl.loop ? 'yes' : 'no',
      activated: state?.userActivated ? 'yes' : 'no',
      source: sanitizeSourceForDebug(videoEl.currentSrc || videoEl.src),
      candidates: Array.isArray(state?.debugCandidates) ? state.debugCandidates.slice(0, 5) : []
    };
  }

  /**
   * 디버그 UI에 사용할 단일 텍스트 div를 생성한다.
   * @param {string} className - 적용할 CSS 클래스 이름.
   * @param {string} text - 표시할 텍스트.
   * @returns {HTMLDivElement} 생성된 텍스트 요소.
   */
  function createTextLine(className, text) {
    const line = document.createElement('div');
    line.className = className;
    line.textContent = text;
    return line;
  }

  /**
   * 현재 프레임의 video와 WVC 상태를 사람이 읽을 수 있는 진단 보고서 문자열로 만든다.
   * @returns {string} 전체 디버그 보고서.
   */
  function buildDebugReport() {
    const videos = [...document.querySelectorAll('video')];
    const lines = [
      'Web Video Controller 1.3.4 DEBUG REPORT',
      `time: ${new Date().toISOString()}`,
      `url: ${location.origin}${location.pathname}`,
      `frame: ${isEmbeddedFrame() ? 'iframe' : 'top'}`,
      `viewport: ${window.innerWidth}x${window.innerHeight}`,
      `visualViewport: ${window.visualViewport ? `${Math.round(window.visualViewport.width)}x${Math.round(window.visualViewport.height)} scale=${window.visualViewport.scale}` : '-'}`,
      `touchLayout: ${isTouchLayout()}`,
      `fullscreen: ${Boolean(document.fullscreenElement)}`,
      `enabled: ${extensionEnabled}`,
      `videos: ${videos.length}`,
      `ua: ${navigator.userAgent}`,
      ''
    ];

    videos.forEach((videoEl, index) => {
      let state = videoStateMap.get(videoEl);
      if (!state) {
        state = { debugId: ++debugSequence };
        videoStateMap.set(videoEl, state);
      }
      const d = getVideoDebugData(videoEl, state);
      lines.push(`#${d.id} video ${index + 1}`);
      lines.push(`type=${d.type} mode=${d.mode} rate=${d.rate} size=${d.size}`);
      lines.push(`reason=${d.reason}`);
      lines.push(`controls=${d.controls} autoplay=${d.autoplay} muted=${d.muted} loop=${d.loop} activated=${d.activated}`);
      lines.push(`shell=${d.shell}`);
      lines.push(`path=${d.path}`);
      lines.push(`source=${d.source}`);
      if (d.candidates.length) {
        lines.push('shellCandidates:');
        d.candidates.forEach((candidate) => lines.push(`  ${formatCandidate(candidate)}`));
      }
      lines.push('');
    });

    return lines.join('\n');
  }

  /**
   * 현재 진단 보고서를 클립보드에 복사한다. Clipboard API 실패 시 textarea 방식으로 폴백한다.
   * @returns {Promise<boolean>} 복사 성공 여부.
   */
  async function copyDebugReport() {
    const report = buildDebugReport();
    try {
      await navigator.clipboard.writeText(report);
      return true;
    } catch (_) {
      try {
        const area = document.createElement('textarea');
        area.value = report;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        return ok;
      } catch (_) {
        return false;
      }
    }
  }

  /**
   * 페이지 내 개발용 디버그 루트와 토글 패널이 없을 때 한 번만 생성한다.
   * @returns {void}
   */
  function ensureDebugUI() {
    if (debugRoot?.isConnected) return;

    debugRoot = document.createElement('div');
    debugRoot.className = 'wvc-debug-root';
    debugRoot.setAttribute('data-wvc-internal', 'debug');

    debugToggle = document.createElement('button');
    debugToggle.type = 'button';
    debugToggle.className = 'wvc-debug-toggle';
    debugToggle.textContent = 'DBG';
    debugToggle.title = 'Web Video Controller 디버그 모드';

    debugPanel = document.createElement('div');
    debugPanel.className = 'wvc-debug-panel';

    debugToggle.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      debugEnabled = !debugEnabled;
      renderDebugPanel();
    });

    debugRoot.append(debugPanel, debugToggle);
    (document.documentElement || document.body).appendChild(debugRoot);
    renderDebugPanel();
  }

  /**
   * 현재 video 상태를 기준으로 페이지 내 개발용 디버그 패널 내용을 갱신한다.
   * @returns {void}
   */
  function renderDebugPanel() {
    ensureDebugUI();
    debugRoot.classList.toggle('wvc-debug-enabled', debugEnabled);
    debugToggle.textContent = debugEnabled ? 'DBG ✓' : 'DBG';
    debugToggle.setAttribute('aria-pressed', String(debugEnabled));

    if (!debugEnabled) {
      debugPanel.replaceChildren();
      return;
    }

    const videos = [...document.querySelectorAll('video')];
    const header = document.createElement('div');
    header.className = 'wvc-debug-header';

    const title = createTextLine('wvc-debug-title', `WVC 1.3.4 · ${videos.length} video · ${isEmbeddedFrame() ? 'iframe' : 'top'}`);
    const env = createTextLine('wvc-debug-env', `${location.hostname || 'local'} · ${window.innerWidth}×${window.innerHeight} · touch:${isTouchLayout() ? 'Y' : 'N'}`);

    const actions = document.createElement('div');
    actions.className = 'wvc-debug-actions';

    const refreshButton = document.createElement('button');
    refreshButton.type = 'button';
    refreshButton.textContent = '새로고침';
    refreshButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      document.querySelectorAll('video').forEach(attachControllerToVideo);
      renderDebugPanel();
    });

    const copyButton = document.createElement('button');
    copyButton.type = 'button';
    copyButton.textContent = '보고서 복사';
    copyButton.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const original = copyButton.textContent;
      const ok = await copyDebugReport();
      copyButton.textContent = ok ? '복사됨 ✓' : '복사 실패';
      window.setTimeout(() => { copyButton.textContent = original; }, 1400);
    });

    actions.append(refreshButton, copyButton);
    header.append(title, env, actions);

    const host = document.createElement('div');
    host.className = 'wvc-debug-list';

    if (videos.length === 0) {
      host.appendChild(createTextLine('wvc-debug-empty', '감지된 <video> 없음'));
    } else {
      videos.slice(0, 12).forEach((videoEl) => {
        let state = videoStateMap.get(videoEl);
        if (!state) {
          state = { debugId: ++debugSequence };
          videoStateMap.set(videoEl, state);
        }
        if (!state.debugId) state.debugId = ++debugSequence;
        const d = getVideoDebugData(videoEl, state);
        const row = document.createElement('div');
        row.className = 'wvc-debug-row';

        row.appendChild(createTextLine('wvc-debug-primary', `#${d.id} ${d.type} · ${d.size} · ${d.mode} · ${d.rate}`));
        row.appendChild(createTextLine('wvc-debug-reason', `reason: ${d.reason}`));
        row.appendChild(createTextLine('wvc-debug-detail', `controls:${d.controls} auto:${d.autoplay} muted:${d.muted} loop:${d.loop} touched:${d.activated}`));
        row.appendChild(createTextLine('wvc-debug-detail', `shell: ${d.shell}`));
        row.appendChild(createTextLine('wvc-debug-detail', `path: ${d.path}`));
        if (d.candidates.length) {
          row.appendChild(createTextLine('wvc-debug-detail', `candidates: ${d.candidates.map(formatCandidate).join(' | ')}`));
        }
        host.appendChild(row);
      });

      if (videos.length > 12) {
        host.appendChild(createTextLine('wvc-debug-empty', `외 ${videos.length - 12}개 video · 전체 내용은 보고서 복사 사용`));
      }
    }

    debugPanel.replaceChildren(header, host);
  }

  /**
   * 연속된 상태 변경을 requestAnimationFrame 한 번으로 묶어 디버그 패널 갱신을 예약한다.
   * @returns {void}
   */
  function scheduleDebugRefresh() {
    if (!debugEnabled || debugRefreshPending) return;
    debugRefreshPending = true;
    window.requestAnimationFrame(() => {
      debugRefreshPending = false;
      renderDebugPanel();
    });
  }

  // ---------------------------------------------------------------------------
  // 환경 / 대상 판별
  // ---------------------------------------------------------------------------

  /**
   * 현재 스크립트가 최상위 문서가 아닌 iframe 안에서 실행 중인지 확인한다.
   * @returns {boolean} iframe 내부이면 true.
   */
  function isEmbeddedFrame() {
    return window.self !== window.top;
  }

  /**
   * iframe 내부에서 영상이 프레임 하단에 가까워 외부 인라인 배치가 어려운지 판단한다.
   * @param {HTMLVideoElement} videoEl - 배치 모드를 판단할 video 요소.
   * @returns {boolean} 임베디드 안전 모드를 사용해야 하면 true.
   */
  function shouldUseEmbeddedFrameMode(videoEl) {
    if (!isEmbeddedFrame()) return false;
    // 일반 임베드도 영상이 iframe 높이를 거의 다 차지하면 아래쪽에 DOM을 추가해도
    // 부모 페이지에서는 잘려 보이기 쉽다. 이런 경우에만 내부 안전 모드로 전환한다.
    const rect = videoEl.getBoundingClientRect();
    return rect.bottom >= window.innerHeight - 56;
  }

  /**
   * 화면에서 충분히 크게 보이는 주 콘텐츠 영상인지 판별한다.
   * @param {HTMLVideoElement} videoEl - 판별할 video 요소.
   * @returns {boolean} 주요 영상으로 볼 수 있으면 true.
   */
  function isProminentMainVideo(videoEl) {
    const rect = videoEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;

    const viewportWidth = Math.max(window.innerWidth, 1);
    const viewportHeight = Math.max(window.innerHeight, 1);
    const viewportArea = viewportWidth * viewportHeight;
    const videoArea = rect.width * rect.height;

    // AAGAG처럼 본문 핵심 영상도 autoplay+muted+loop 형태로 제공되는 경우가 있다.
    // 화면에서 충분히 큰 주 콘텐츠 영상은 'GIF형 장식 영상'으로 숨기지 않는다.
    const substantialWidth = rect.width >= Math.min(480, viewportWidth * 0.28);
    const substantialArea = videoArea >= viewportArea * 0.18;
    const mobileMainMedia = isTouchLayout() && rect.width >= viewportWidth * 0.72;
    return (substantialWidth && substantialArea) || mobileMainMedia;
  }

  /**
   * GIF형 MP4 여부 판별 인터페이스를 유지한다. 1.3.3 이후 지원 사이트의 모든 video를 제어하므로 항상 false를 반환한다.
   * @param {HTMLVideoElement} _videoEl - 호환성을 위해 받는 video 요소.
   * @param {Object} _state - 호환성을 위해 받는 상태 객체.
   * @returns {boolean} 항상 false.
   */
  function isGifLikeVideo(_videoEl, _state = {}) {
    // 1.3.4: 지원 사이트에서는 autoplay/muted/loop 여부와 관계없이 모든 <video>를 제어한다.
    // GIF처럼 보이는 짧은 MP4도 사용자가 일시정지/배속을 조절할 수 있도록 더 이상 숨기지 않는다.
    return false;
  }

  /**
   * 현재 입력 환경이 터치 중심의 coarse pointer 레이아웃인지 확인한다.
   * @returns {boolean} 터치 중심 환경이면 true.
   */
  function isTouchLayout() {
    return window.matchMedia?.('(hover: none) and (pointer: coarse)').matches ?? false;
  }

  /**
   * video가 현재 WVC 컨트롤러 부착 대상인지 판단한다. 표시 크기가 0인 요소만 제외한다.
   * @param {HTMLVideoElement} videoEl - 판별할 video 요소.
   * @param {Object} _state - 향후 확장을 위한 상태 인자.
   * @returns {boolean} 컨트롤러 부착 대상이면 true.
   */
  function isControllerTarget(videoEl, _state = {}) {
    // 썸네일/짧은 영상/자동재생 영상 크기 필터를 제거한다.
    // DOM에 연결되어 실제 크기가 있는 모든 <video>가 컨트롤러 대상이다.
    const rect = videoEl.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /**
   * 연결되어 있고 대상 조건을 만족하는 video의 현재 화면 좌표를 반환한다.
   * @param {HTMLVideoElement} videoEl - 좌표를 구할 video 요소.
   * @param {Object} state - video의 WVC 상태.
   * @returns {DOMRect|null} 유효한 화면 좌표 또는 null.
   */
  function getVisibleRect(videoEl, state) {
    if (!videoEl.isConnected || !isControllerTarget(videoEl, state)) return null;
    return videoEl.getBoundingClientRect();
  }

  // ---------------------------------------------------------------------------
  // 컨트롤러 UI
  // ---------------------------------------------------------------------------

  /**
   * 특정 video를 제어하는 재생 버튼·배속 슬라이더·배속 텍스트 UI를 생성하고 이벤트를 연결한다.
   * @param {HTMLVideoElement} videoEl - 이 컨트롤러가 제어할 video 요소.
   * @returns {HTMLDivElement} 완성된 WVC 컨트롤러 요소.
   */
  function createWidgetUI(videoEl) {
    const widget = document.createElement('div');
    widget.className = 'web-speed-controller-container';
    widget.setAttribute('role', 'group');
    widget.setAttribute('aria-label', '비디오 재생 및 속도 조절');

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'web-speed-btn';

    const updatePlayButton = () => {
      const paused = videoEl.paused;
      // 화면에는 상태 아이콘만 보여 공간을 아낀다. 접근성 이름은 aria-label로 유지한다.
      playBtn.textContent = paused ? '▶' : '❚❚';
      playBtn.setAttribute('aria-label', paused ? '비디오 재생' : '비디오 일시정지');
      playBtn.title = paused ? '재생' : '일시정지';
    };

    updatePlayButton();
    videoEl.addEventListener('play', updatePlayButton);
    videoEl.addEventListener('pause', updatePlayButton);
    videoEl.addEventListener('ended', updatePlayButton);

    playBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();

      if (videoEl.paused) {
        const playResult = videoEl.play();
        if (playResult && typeof playResult.catch === 'function') {
          playResult.catch(updatePlayButton);
        }
      } else {
        videoEl.pause();
      }
    });

    const sliderGroup = document.createElement('div');
    sliderGroup.className = 'web-speed-slider-group';

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'web-speed-slider';
    // 0.1x는 브라우저가 허용하는 HTMLMediaElement playbackRate 범위 안에서
    // 프레임 단위 확인/언어 학습처럼 극저속 재생이 필요한 사용 사례를 지원하기 위한 하한이다.
    // 0.1 단위는 모바일 슬라이더에서도 값 선택이 과도하게 촘촘해지지 않는 절충값이다.
    slider.min = '0.1';
    slider.step = '0.1';
    slider.setAttribute('aria-label', '비디오 재생 속도');

    const speedText = document.createElement('span');
    speedText.className = 'web-speed-text';

    const syncRateUI = () => {
      const rate = Number.isFinite(videoEl.playbackRate) ? videoEl.playbackRate : 1;
      const maxRate = Math.max(DEFAULT_MAX_RATE, Math.ceil(rate * 10) / 10);
      slider.max = String(maxRate);
      slider.value = String(Math.max(0.1, rate));
      speedText.textContent = `${rate.toFixed(1)}x`;
      slider.setAttribute('aria-valuetext', `${rate.toFixed(1)}배속`);
    };

    syncRateUI();

    slider.addEventListener('input', (event) => {
      const newRate = Number.parseFloat(event.target.value);
      if (!Number.isFinite(newRate)) return;

      videoEl.playbackRate = newRate;
      speedText.textContent = `${newRate.toFixed(1)}x`;
      slider.setAttribute('aria-valuetext', `${newRate.toFixed(1)}배속`);
    });

    videoEl.addEventListener('ratechange', () => { syncRateUI(); scheduleDebugRefresh(); });

    for (const eventName of ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup']) {
      widget.addEventListener(eventName, (event) => event.stopPropagation());
    }

    sliderGroup.append(slider, speedText);
    widget.append(playBtn, sliderGroup);
    return widget;
  }

  /**
   * 상태 객체에 컨트롤러 UI가 없으면 생성하고 기존 UI가 있으면 재사용한다.
   * @param {HTMLVideoElement} videoEl - 제어 대상 video.
   * @param {Object} state - video의 WVC 상태.
   * @returns {HTMLDivElement} 재사용 또는 생성된 컨트롤러 요소.
   */
  function ensureWidget(videoEl, state) {
    if (!state.widget) state.widget = createWidgetUI(videoEl);
    return state.widget;
  }

  /**
   * 컨트롤러 폭을 영상 폭에 맞추되 최소 조작 가능 폭을 보장하고 compact 모드를 갱신한다.
   * @param {HTMLElement} widget - 폭을 조정할 WVC 컨트롤러.
   * @param {number} width - 기준이 되는 영상 폭(px).
   * @returns {void}
   */
  function setWidgetWidth(widget, width) {
    // 120px 미만에서는 재생 버튼·슬라이더·배속 텍스트를 한 줄에 유지하기 어렵다.
    // 실제 video가 더 작더라도 컨트롤러 자체의 최소 조작성은 보장한다.
    const safeWidth = Math.max(120, Math.round(width));
    widget.style.setProperty('width', `${safeWidth}px`, 'important');
    widget.style.setProperty('max-width', `${safeWidth}px`, 'important');
    widget.classList.toggle('web-speed-compact', safeWidth < 320);
  }

  // ---------------------------------------------------------------------------
  // 지원 사이트 공통: 안전한 플레이어 컨테이너를 찾아 바로 아래에 인라인 삽입
  // ---------------------------------------------------------------------------

  /**
   * 컨트롤러를 자식/형제 요소로 삽입하기 위험한 부모 요소인지 판별한다.
   * @param {Element} element - 검사할 부모 요소.
   * @returns {boolean} 인라인 삽입에 위험하면 true.
   */
  function isUnsafeInlineParent(element) {
    if (!element || element === document.body || element === document.documentElement) return true;
    const tag = element.tagName?.toLowerCase();
    if (UNSAFE_PARENT_TAGS.has(tag)) return true;
    if (element.closest?.('a, button, label')) return true;
    return false;
  }

  /**
   * 후보 셸 안에서 video 아래에 별도의 버튼·링크·입력 UI가 존재하는지 확인한다.
   * @param {Element} element - 검사할 셸 후보.
   * @param {DOMRect} videoRect - video의 화면 좌표.
   * @returns {boolean} video 아래에 별도 인터랙티브 UI가 있으면 true.
   */
  function hasTrailingInteractiveContent(element, videoRect) {
    if (!(element instanceof Element)) return false;

    // 플레이어 후보 래퍼가 video 아래의 별도 링크/버튼까지 감싸는 경우
    // 그 래퍼 뒤에 WVC를 삽입하면 '영상 바로 아래'가 아니라 부가 UI 뒤에 붙게 된다.
    // 실제 화면 좌표를 기준으로 video 하단 아래에 보이는 인터랙티브 요소가 있는지 검사한다.
    const interactive = element.querySelectorAll('a, button, input, select, textarea, [role=\"button\"], [role=\"link\"]');
    let checked = 0;
    for (const node of interactive) {
      if (!(node instanceof Element)) continue;
      if (node.closest?.('[data-wvc-internal], .web-speed-controller-container')) continue;
      if (++checked > 24) break;

      const r = node.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;

      const horizontallyRelevant =
        r.right > videoRect.left + 4 &&
        r.left < videoRect.right - 4;
      const belowVideo = r.top >= videoRect.bottom - 2;
      const insideCandidate = r.bottom <= element.getBoundingClientRect().bottom + 2;

      if (horizontallyRelevant && belowVideo && insideCandidate) return true;
    }
    return false;
  }

  /**
   * DOM 조상 하나가 실제 비디오 플레이어 셸일 가능성을 크기·위치·클래스·레이아웃 특성으로 점수화한다.
   * @param {Element} element - 점수화할 조상 요소.
   * @param {DOMRect} videoRect - video의 화면 좌표.
   * @param {number} depth - video에서 해당 조상까지의 DOM 깊이.
   * @returns {number} 후보 점수. 부적합하면 -Infinity.
   */
  function getContainerScore(element, videoRect, depth) {
    if (!(element instanceof Element) || isUnsafeInlineParent(element)) return -Infinity;

    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return -Infinity;

    const containsVideo =
      rect.left <= videoRect.left + 3 &&
      rect.right >= videoRect.right - 3 &&
      rect.top <= videoRect.top + 3 &&
      rect.bottom >= videoRect.bottom - 3;
    if (!containsVideo) return -Infinity;

    const widthDelta = Math.abs(rect.width - videoRect.width);
    const widthRatio = rect.width / Math.max(videoRect.width, 1);
    const heightRatio = rect.height / Math.max(videoRect.height, 1);
    const bottomDelta = Math.max(0, rect.bottom - videoRect.bottom);
    const topDelta = Math.max(0, videoRect.top - rect.top);

    // 영상보다 지나치게 넓거나 높은 레이아웃 컨테이너는 플레이어 셸로 보지 않는다.
    if (widthDelta > INLINE_WIDTH_TOLERANCE && widthRatio > INLINE_WIDTH_RATIO_LIMIT) return -Infinity;
    if (heightRatio > INLINE_HEIGHT_RATIO_LIMIT && rect.height - videoRect.height > 180) return -Infinity;

    const style = window.getComputedStyle(element);
    const identity = `${element.id || ''} ${element.className || ''}`;
    const tag = element.tagName?.toLowerCase();
    const hasPlayerHint = PLAYER_HINT_RE.test(identity);

    // video 아래에 사이트 자체의 별도 링크/버튼(새창, 다운로드, 소리 켜기 등)이
    // 포함된 래퍼는 '영상 본체 셸'이 아니다. 이 래퍼를 anchor로 쓰면 WVC가
    // 해당 버튼들 뒤에 붙으므로 후보에서 제외하고 더 안쪽(video에 가까운) 셸을 사용한다.
    if (hasTrailingInteractiveContent(element, videoRect)) return -Infinity;

    // 플레이어 셸은 영상과 거의 같은 세로 영역을 차지해야 한다.
    // 게시글 본문처럼 video 아래에 텍스트/이미지까지 함께 포함하는 큰 래퍼를 선택하면
    // 컨트롤러가 실제 영상과 멀리 떨어져 삽입된다. 플레이어임을 명확히 나타내는 래퍼도
    // 하단 여유가 과도하면 후보에서 제외한다. 일반 컨테이너에는 더 엄격한 기준을 쓴다.
    const maxBottomDelta = hasPlayerHint ? 96 : 48;
    if (bottomDelta > maxBottomDelta) return -Infinity;

    // article/section/main 같은 콘텐츠 레이아웃 래퍼는 폭이 우연히 영상과 같아도
    // 플레이어 셸이 아니다. 단, class/id가 player/video/media/vod 등을 명시하면 허용한다.
    if (['section', 'article', 'main'].includes(tag) && !PLAYER_HINT_RE.test(identity)) return -Infinity;

    let score = 100;
    score -= Math.min(widthDelta, 100) * 1.6;

    // '영상 바로 아래' 배치를 위해 세로 방향의 밀착도를 폭보다 강하게 본다.
    // 특히 bottomDelta는 영상 뒤의 본문까지 포함하는 조상 래퍼를 강하게 감점한다.
    score -= bottomDelta * 1.15;
    score -= topDelta * 0.35;
    score -= Math.max(0, rect.height - videoRect.height) * 0.08;

    // 예전에는 depth 보너스가 커서 바깥 게시글 래퍼가 이기는 경우가 있었다.
    // 이제는 점수가 거의 같을 때만 실제 플레이어 외곽 셸을 약하게 선호한다.
    score += Math.min(depth, 6) * 0.6;
    if (hasPlayerHint) score += 22;
    if (style.position === 'relative' || style.position === 'absolute') score += 5;
    if (style.overflow === 'hidden' || style.overflowX === 'hidden' || style.overflowY === 'hidden') score += 4;

    return score;
  }

  /**
   * video의 여러 단계 조상을 끝까지 비교해 실제 플레이어 셸에 가장 가까운 요소를 고른다.
   * 중간 래퍼 하나가 영상보다 넓더라도 그 위에 더 적절한 플레이어 셸이 있을 수 있으므로
   * 예전처럼 첫 실패에서 탐색을 멈추지 않는다.
   */
  /**
   * 여러 단계의 video 조상을 점수화해 컨트롤러 배치 기준이 될 가장 적절한 플레이어 셸을 선택한다.
   * @param {HTMLVideoElement} videoEl - 기준 video 요소.
   * @param {DOMRect} videoRect - video의 화면 좌표.
   * @param {Object|null} state - 디버그 후보/점수를 기록할 상태 객체.
   * @returns {Element} 선택된 플레이어 셸. 적절한 조상이 없으면 video 자체.
   */
  function findPlayerShell(videoEl, videoRect, state = null) {
    let current = videoEl;
    let best = videoEl;
    let bestScore = 0;
    const candidates = [];

    for (let depth = 1; depth <= MAX_CONTAINER_DEPTH; depth += 1) {
      const parent = current.parentElement;
      if (!parent || parent === document.body || parent === document.documentElement) break;

      const score = getContainerScore(parent, videoRect, depth);
      candidates.push({ depth, score, label: elementLabel(parent) });
      if (score > bestScore) {
        best = parent;
        bestScore = score;
      }

      current = parent;
    }

    if (state) {
      state.debugCandidates = candidates;
      state.debugShellScore = bestScore;
    }
    return best;
  }

  /**
   * 컨테이너가 고정 높이/overflow/contain 등의 이유로 자식 추가 시 세로 공간을 늘릴 수 없는지 확인한다.
   * @param {Element} container - 검사할 컨테이너.
   * @param {Element} child - 컨테이너 안의 기준 자식 요소.
   * @returns {boolean} 세로 확장이 제한되면 true.
   */
  function isVerticallyConstrained(container, child) {
    if (!(container instanceof Element) || !(child instanceof Element)) return false;

    const containerRect = container.getBoundingClientRect();
    const childRect = child.getBoundingClientRect();
    if (containerRect.height <= 0 || childRect.height <= 0) return false;

    // 자식이 컨테이너의 세로 공간을 사실상 전부 차지하는 경우에만 판단한다.
    // 일반 auto-height 문서 흐름 컨테이너를 불필요하게 거부하지 않기 위한 조건이다.
    const fillsHeight =
      childRect.height >= containerRect.height * 0.86 &&
      Math.abs(containerRect.bottom - childRect.bottom) <= 12;
    if (!fillsHeight) return false;

    const style = window.getComputedStyle(container);
    const positionedViewportBox = ['fixed', 'sticky', 'absolute'].includes(style.position);
    const clipsOverflow = [style.overflow, style.overflowY].some((value) =>
      value === 'hidden' || value === 'clip'
    );
    const sizeContained = /(^|\s)(size|strict|content)(\s|$)/.test(style.contain || '');

    // 이런 컨테이너 안에 video의 sibling을 추가하면 새 공간이 생기지 않고
    // 기존 영상 위에 겹치거나 잘리는 경우가 많다. sticky/fixed 플레이어뿐 아니라
    // 일반적인 고정 높이/클리핑 플레이어에도 동일하게 적용되는 공통 규칙이다.
    return positionedViewportBox || clipsOverflow || sizeContained;
  }

  /**
   * 특정 anchor 바로 뒤에 컨트롤러를 넣어도 레이아웃이 깨지지 않을지 검사한다.
   * @param {Element} anchor - 컨트롤러 앞에 올 기준 요소.
   * @param {Object|null} state - 거부 사유를 기록할 상태 객체.
   * @returns {boolean} 안전하게 삽입할 수 있으면 true.
   */
  function canInsertAfter(anchor, state = null) {
    const parent = anchor?.parentNode;
    if (!(parent instanceof Element)) { if (state) state.debugInlineReject = 'anchor parent is not Element'; return false; }
    if (isUnsafeInlineParent(parent)) { if (state) state.debugInlineReject = `unsafe parent: ${elementLabel(parent)}`; return false; }
    if (isVerticallyConstrained(parent, anchor)) {
      if (state) state.debugInlineReject = `constrained parent: ${elementLabel(parent)}`;
      return false;
    }

    const style = window.getComputedStyle(parent);
    if (style.display === 'inline' || style.display === 'inline-block' || style.display === 'contents') { if (state) state.debugInlineReject = `parent display=${style.display}`; return false; }

    // grid에 새 sibling을 직접 추가하면 CSS auto-placement가 다른 열/행에 배치할 수 있다.
    // 이 함수에서는 거부하고, 호출부가 영상 전용 grid cell 내부(inline-local) 또는 안전한 바깥 위치를 찾게 한다.
    if (style.display === 'grid' || style.display === 'inline-grid') { if (state) state.debugInlineReject = `parent display=${style.display}`; return false; }

    // 가로 flex에 sibling을 넣으면 영상 옆에 붙는 경우가 많다.
    // wrap이 허용되고 플레이어가 사실상 한 줄 전체를 차지하는 경우만 허용한다.
    if (style.display === 'flex' || style.display === 'inline-flex') {
      if (style.flexDirection.startsWith('column')) { if (state) state.debugInlineReject = ''; return true; }
      if (style.flexWrap === 'nowrap') { if (state) state.debugInlineReject = 'horizontal flex nowrap'; return false; }

      const parentRect = parent.getBoundingClientRect();
      const anchorRect = anchor.getBoundingClientRect();
      // 가로 flex에서도 영상이 부모 폭의 85% 이상이면 사실상 한 줄 전체를 차지한다고 본다.
      // 85%는 우측의 작은 배지/버튼 정도는 허용하면서 2-column 레이아웃은 확실히 거르는 값이다.
      const ok = anchorRect.width >= parentRect.width * 0.85;
      if (state) state.debugInlineReject = ok ? '' : 'horizontal flex: anchor < 85% parent width';
      return ok;
    }

    if (state) state.debugInlineReject = '';
    return true;
  }

  /**
   * border와 padding을 반영한 요소의 실제 콘텐츠 시작 x 좌표를 계산한다.
   * @param {Element} element - 기준 요소.
   * @returns {number} viewport 기준 콘텐츠 왼쪽 좌표(px).
   */
  function getContentLeft(element) {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    const borderLeft = Number.parseFloat(style.borderLeftWidth) || 0;
    const paddingLeft = Number.parseFloat(style.paddingLeft) || 0;
    return rect.left + borderLeft + paddingLeft;
  }

  /**
   * 인라인 컨트롤러의 왼쪽 여백을 조정해 video의 실제 왼쪽 시작점과 맞춘다.
   * @param {HTMLElement} widget - 정렬할 컨트롤러.
   * @param {DOMRect} videoRect - video의 화면 좌표.
   * @param {Element} parent - 컨트롤러가 들어간 부모 요소.
   * @returns {void}
   */
  function setInlineAlignment(widget, videoRect, parent) {
    const contentLeft = getContentLeft(parent);
    const offset = Math.max(0, Math.round(videoRect.left - contentLeft));
    widget.style.setProperty('margin-left', `${offset}px`, 'important');
  }

  /**
   * anchor의 margin-bottom 때문에 영상과 컨트롤러가 벌어지는 간격을 상쇄하고 다음 콘텐츠 간격은 보존한다.
   * @param {HTMLElement} widget - WVC 컨트롤러.
   * @param {Element} anchor - 컨트롤러 바로 앞의 기준 요소.
   * @returns {void}
   */
  function compensateAnchorBottomGap(widget, anchor) {
    if (!(anchor instanceof Element)) return;
    const style = window.getComputedStyle(anchor);
    const marginBottom = Math.max(0, Number.parseFloat(style.marginBottom) || 0);
    // 플레이어 래퍼 자체의 하단 margin 때문에 속도바가 영상에서 떨어지는 현상을 상쇄한다.
    // 속도바 아래 여백에는 원래 간격을 되돌려 다음 콘텐츠와의 간격은 유지한다.
    widget.style.setProperty('margin-top', `${-marginBottom}px`, 'important');
    widget.style.setProperty('margin-bottom', `${10 + marginBottom}px`, 'important');
  }

  /**
   * 플레이어 셸 내부에서 video 바로 뒤에 컨트롤러를 넣을 수 있는 구조인지 판별한다.
   * @param {Element} shell - 검사할 플레이어 셸.
   * @param {HTMLVideoElement} videoEl - 기준 video 요소.
   * @returns {boolean} 셸 내부 삽입이 가능하면 true.
   */
  function canInsertInsideShell(shell, videoEl) {
    if (!(shell instanceof Element) || shell === videoEl || isUnsafeInlineParent(shell)) return false;
    if (!shell.contains(videoEl)) return false;
    const style = window.getComputedStyle(shell);
    if (style.display === 'inline' || style.display === 'contents') return false;

    // video가 셸 높이를 거의 전부 차지하고 셸이 고정/클리핑 컨테이너라면
    // 그 내부에 컨트롤러를 추가해도 문서 공간이 늘지 않아 영상과 겹친다.
    if (isVerticallyConstrained(shell, videoEl)) return false;

    // 영상 전용 열/셀 내부라면 flex/grid의 바깥 자동배치를 건드리지 않고 안정적으로 아래에 둘 수 있다.
    return true;
  }

  /**
   * video를 직접 감싸는 근접 미디어 래퍼 중 로컬 인라인 배치에 적합한 요소를 찾는다.
   * @param {HTMLVideoElement} videoEl - 기준 video 요소.
   * @returns {Element|null} 적합한 근접 미디어 래퍼 또는 null.
   */
  function findTightLocalMediaHost(videoEl) {
    // 루리웹처럼 <p> 안에 블록형 video wrapper가 들어가는 비정상/복구 DOM에서는
    // 바깥 <p> 뒤로 승격시키기보다 영상 전용 래퍼 안에서 video 바로 뒤가 더 정확하다.
    let host = videoEl.parentElement;
    if (!(host instanceof Element) || isUnsafeInlineParent(host)) return null;
    if (!host.contains(videoEl)) return null;

    const hostRect = host.getBoundingClientRect();
    const videoRect = videoEl.getBoundingClientRect();
    if (hostRect.width <= 0 || hostRect.height <= 0) return null;

    const identity = `${host.id || ''} ${host.className || ''}`;
    const widthRatio = hostRect.width / Math.max(videoRect.width, 1);
    const heightExtra = Math.max(0, hostRect.height - videoRect.height);
    const tightGeometry = widthRatio <= 1.18 && heightExtra <= 120;
    const mediaHint = PLAYER_HINT_RE.test(identity) || /(^|[-_])rv[-_]?video|video[-_]?wrapper/i.test(identity);

    if (!tightGeometry && !mediaHint) return null;

    const style = window.getComputedStyle(host);
    if (style.display === 'inline' || style.display === 'contents') return null;
    if (isVerticallyConstrained(host, videoEl)) return null;
    return host;
  }

  /**
   * 근접 미디어 래퍼 내부에서 video 바로 뒤에 컨트롤러를 배치하고 안정성을 검사한다.
   * @param {HTMLVideoElement} videoEl - 기준 video.
   * @param {HTMLElement} widget - 배치할 WVC 컨트롤러.
   * @param {Element} host - 근접 미디어 래퍼.
   * @param {Object} state - video의 WVC 상태.
   * @returns {boolean} 정상적으로 배치되면 true.
   */
  function tryInsertInsideLocalHost(videoEl, widget, host, state) {
    if (!(host instanceof Element)) return false;
    const videoRect = videoEl.getBoundingClientRect();
    setInlineAlignment(widget, videoRect, host);

    if (widget.parentNode !== host || widget.previousSibling !== videoEl) {
      videoEl.insertAdjacentElement('afterend', widget);
    }
    compensateAnchorBottomGap(widget, videoEl);

    const issue = getInlinePlacementIssue(videoEl, widget);
    if (issue) {
      if (state) state.debugInlineReject = issue;
      return false;
    }
    return true;
  }

  /**
   * 현재 video에서 바깥쪽으로 올라가며 문서 흐름에 안전하게 형제 삽입할 위치를 찾는다.
   * @param {HTMLVideoElement} videoEl - 기준 video 요소.
   * @returns {Object|null} {anchor, parent} 형태의 안전한 배치 위치 또는 null.
   */
  function findSafeOuterPlacement(videoEl) {
    let node = videoEl;

    // 안쪽부터 바깥쪽으로 올라가며 "이 요소 바로 뒤에 넣었을 때 실제 문서 흐름이
    // 늘어나는가"를 동일한 규칙으로 검사한다. 특정 사이트 DOM 이름에 의존하지 않는다.
    while (node && node !== document.body && node !== document.documentElement) {
      if (canInsertAfter(node)) {
        return { anchor: node, parent: node.parentElement };
      }
      node = node.parentElement;
    }
    return null;
  }

  /**
   * 두 DOMRect가 지정한 허용 오차보다 실제로 겹치는지 확인한다.
   * @param {DOMRect} a - 첫 번째 사각형.
   * @param {DOMRect} b - 두 번째 사각형.
   * @param {number} tolerance - 경계 접촉을 무시할 허용 오차(px).
   * @returns {boolean} 두 영역이 겹치면 true.
   */
  function rectsOverlap(a, b, tolerance = 2) {
    return (
      a.right > b.left + tolerance &&
      a.left < b.right - tolerance &&
      a.bottom > b.top + tolerance &&
      a.top < b.bottom - tolerance
    );
  }

  /**
   * 컨트롤러를 overflow/contain 등으로 잘라낼 수 있는 가장 가까운 조상 요소를 찾는다.
   * @param {Element} element - 검사를 시작할 요소.
   * @returns {Element|null} 클리핑 가능 조상 또는 null.
   */
  function getClippingAncestor(element) {
    if (!(element instanceof Element) || !element.isConnected) return null;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    // 실제 렌더링 결과를 기준으로, overflow/paint containment 조상이 컨트롤러의
    // 일부를 잘라내는지 확인한다. 사이트별 class/id를 알 필요가 없는 공통 검사다.
    let ancestor = element.parentElement;
    while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
      const style = window.getComputedStyle(ancestor);
      const overflowX = style.overflowX || style.overflow;
      const overflowY = style.overflowY || style.overflow;
      const clipsX = ['hidden', 'clip', 'auto', 'scroll'].includes(overflowX);
      const clipsY = ['hidden', 'clip', 'auto', 'scroll'].includes(overflowY);
      const paintContained = /(^|\s)(paint|strict)(\s|$)/.test(style.contain || '');

      if (clipsX || clipsY || paintContained) {
        const a = ancestor.getBoundingClientRect();
        const clippedX = clipsX && (rect.left < a.left - 2 || rect.right > a.right + 2);
        const clippedY = clipsY && (rect.top < a.top - 2 || rect.bottom > a.bottom + 2);
        const clippedByContain = paintContained && (
          rect.left < a.left - 2 || rect.right > a.right + 2 ||
          rect.top < a.top - 2 || rect.bottom > a.bottom + 2
        );
        if (clippedX || clippedY || clippedByContain) return ancestor;
      }
      ancestor = ancestor.parentElement;
    }
    return null;
  }

  /**
   * 현재 인라인 배치가 video/다른 video와 겹치거나 조상에 의해 잘리는지 검사한다.
   * @param {HTMLVideoElement} videoEl - 연결된 기준 video.
   * @param {HTMLElement} widget - 검사할 WVC 컨트롤러.
   * @returns {string} 문제가 없으면 빈 문자열, 있으면 문제 설명.
   */
  function getInlinePlacementIssue(videoEl, widget) {
    if (!(widget instanceof Element) || !widget.isConnected) return null;
    const widgetRect = widget.getBoundingClientRect();
    if (widgetRect.width <= 0 || widgetRect.height <= 0) return null;

    const ownRect = videoEl.getBoundingClientRect();
    // 컨트롤러는 자기 영상의 아래에 있어야 한다. 2px 이상 영상 영역으로 올라오면 실패.
    if (widgetRect.top < ownRect.bottom - 2 && widgetRect.bottom > ownRect.top + 2) {
      return 'own video';
    }

    // 부모의 overflow/contain 때문에 컨트롤러 일부가 잘리는 경우도 실패로 본다.
    // 특히 게시물의 마지막 video처럼 뒤 콘텐츠가 없어 collision만으로 발견하기
    // 어려운 경우를 잡아내기 위한 검사다.
    const clippingAncestor = getClippingAncestor(widget);
    if (clippingAncestor) {
      return `clipped by: ${elementLabel(clippingAncestor)}`;
    }

    // 여러 영상이 연속된 게시물에서 다음 플레이어가 컨트롤러 영역을 덮는지 확인한다.
    // 삽입 직후의 실제 렌더링 좌표를 사용하므로 fixed-height/absolute/staking-context 등
    // CSS 구조를 사이트별로 추측하지 않아도 된다.
    for (const otherVideo of document.querySelectorAll('video')) {
      if (otherVideo === videoEl || !otherVideo.isConnected) continue;
      const otherRect = otherVideo.getBoundingClientRect();
      if (otherRect.width <= 0 || otherRect.height <= 0) continue;
      if (rectsOverlap(widgetRect, otherRect)) {
        return `video collision: ${elementLabel(otherVideo)}`;
      }
    }

    return null;
  }

  /**
   * anchor 뒤에 컨트롤러를 임시 삽입한 뒤 실제 렌더링 결과까지 검사해 안전할 때만 확정한다.
   * @param {HTMLVideoElement} videoEl - 기준 video.
   * @param {HTMLElement} widget - 배치할 컨트롤러.
   * @param {Element} anchor - 바로 앞에 둘 기준 요소.
   * @param {Object} state - 배치 결과/디버그 상태.
   * @returns {boolean} 안전한 배치가 확정되면 true.
   */
  function tryInsertAfterSafely(videoEl, widget, anchor, state) {
    if (!(anchor instanceof Element) || !canInsertAfter(anchor, state)) return false;
    const parent = anchor.parentElement;
    if (!parent) return false;

    const videoRect = videoEl.getBoundingClientRect();
    setInlineAlignment(widget, videoRect, parent);
    if (widget.parentNode !== parent || widget.previousSibling !== anchor) {
      parent.insertBefore(widget, anchor.nextSibling);
    }
    compensateAnchorBottomGap(widget, anchor);

    // DOM 삽입 자체가 성공했더라도 다른 비디오가 그 영역을 덮으면 안전한 inline이 아니다.
    // 강제 레이아웃 후 충돌을 검사하고, 실패하면 호출부가 더 바깥 조상을 시도한다.
    const collision = getInlinePlacementIssue(videoEl, widget);
    if (collision) {
      if (state) state.debugInlineReject = collision;
      return false;
    }

    return true;
  }

  /**
   * 시작 노드에서 바깥쪽 조상을 순회하며 겹침·클리핑이 없는 형제 배치 위치를 찾고 적용한다.
   * @param {HTMLVideoElement} videoEl - 기준 video.
   * @param {HTMLElement} widget - 배치할 컨트롤러.
   * @param {Element} startNode - 바깥 탐색 시작 요소.
   * @param {Object} state - video의 WVC 상태.
   * @returns {boolean} 안전한 바깥 배치에 성공하면 true.
   */
  function findAndPlaceSafeOuter(videoEl, widget, startNode, state) {
    let node = startNode instanceof Element ? startNode : videoEl;
    const visited = new Set();

    while (node && node !== document.body && node !== document.documentElement) {
      if (!visited.has(node)) {
        visited.add(node);
        if (tryInsertAfterSafely(videoEl, widget, node, state)) {
          return { anchor: node, parent: node.parentElement };
        }
      }
      node = node.parentElement;
    }
    return null;
  }

  /**
   * 루리웹 rv-video 플레이어에서 video와 자체 컨트롤 패널 사이에 WVC를 배치한다.
   * @param {HTMLVideoElement} videoEl - 루리웹의 video 요소.
   * @param {Object} state - video의 WVC 상태.
   * @returns {boolean} 루리웹 전용 위치에 배치했으면 true.
   */
  function attachRuliwebController(videoEl, state) {
    const hostname = location.hostname;
    if (!(hostname === 'ruliweb.com' || hostname.endsWith('.ruliweb.com'))) return false;

    const wrapper = videoEl.closest?.('.rv-video-wrapper');
    if (!(wrapper instanceof Element)) return false;

    const rect = getVisibleRect(videoEl, state);
    if (!rect) return false;

    const panel = wrapper.querySelector(':scope > .rv-video-control-panel, .rv-video-control-panel');
    const widget = ensureWidget(videoEl, state);
    widget.className = 'web-speed-controller-container web-speed-inline';
    setWidgetWidth(widget, rect.width);
    setInlineAlignment(widget, rect, wrapper);

    // 루리웹은 video와 별도의 자체 control panel을 같은 wrapper 안에 둔다.
    // WVC는 사이트 조작부 뒤가 아니라 video 직후, control panel 직전에 둔다.
    if (panel && panel.parentNode === wrapper) {
      if (widget.parentNode !== wrapper || widget.nextSibling !== panel) {
        wrapper.insertBefore(widget, panel);
      }
    } else if (videoEl.parentNode === wrapper) {
      if (widget.parentNode !== wrapper || widget.previousSibling !== videoEl) {
        videoEl.insertAdjacentElement('afterend', widget);
      }
    } else {
      return false;
    }

    widget.style.setProperty('margin-top', '0', 'important');
    widget.style.setProperty('margin-bottom', '0', 'important');

    // 루리웹 진행 막대는 플레이어 hover 중 높이가 커지면서 video 아래로 돌출된다.
    // 래퍼의 hover 상태에 맞춰 WVC를 같은 높이만큼 내려 진행 막대 바로 아래에 붙인다.
    if (state.ruliwebHoverWrapper !== wrapper) {
      state.ruliwebHoverCleanup?.();

      const updateHoverClearance = () => {
        const hovered = wrapper.matches(':hover');
        widget.classList.toggle('web-speed-player-hovered', hovered);
        widget.style.setProperty('margin-top', hovered ? '8px' : '0', 'important');
      };

      wrapper.addEventListener('pointerenter', updateHoverClearance);
      wrapper.addEventListener('pointerleave', updateHoverClearance);
      state.ruliwebHoverWrapper = wrapper;
      state.ruliwebHoverCleanup = () => {
        wrapper.removeEventListener('pointerenter', updateHoverClearance);
        wrapper.removeEventListener('pointerleave', updateHoverClearance);
        state.ruliwebHoverWrapper = null;
        state.ruliwebHoverCleanup = null;
      };
    }

    const hovered = wrapper.matches(':hover');
    widget.classList.toggle('web-speed-player-hovered', hovered);
    widget.style.setProperty('margin-top', hovered ? '8px' : '0', 'important');

    state.mode = 'inline-ruliweb';
    state.debugReason = panel ? 'Ruliweb: before native control panel' : 'Ruliweb: directly after video';
    state.debugShell = wrapper;
    state.inlineAnchor = videoEl;
    state.hasController = true;
    trackedVideos.add(videoEl);
    scheduleDebugRefresh();
    return true;
  }

  /**
   * AAGAG 플레이어가 hover 중 진행 막대를 아래로 확장할 때 WVC를 그 아래로 이동시킨다.
   * 플레이어 셸을 우선 감시하되, 셸을 찾지 못한 경우 video 자체를 사용한다.
   * @param {HTMLVideoElement} videoEl - 기준 video 요소.
   * @param {Object} state - video의 WVC 상태.
   * @returns {void}
   */
  function syncAagagHoverClearance(videoEl, state) {
    const hostname = location.hostname;
    const isAagag = hostname === 'aagag.com' || hostname.endsWith('.aagag.com');
    if (!isAagag || !state.widget) return;

    const shell = state.debugShell;
    const hoverTarget = shell instanceof Element && shell.contains(videoEl) ? shell : videoEl;

    if (state.aagagHoverTarget !== hoverTarget) {
      state.aagagHoverCleanup?.();

      const updateHoverClearance = () => {
        state.widget?.classList.toggle('web-speed-aagag-hovered', hoverTarget.matches(':hover'));
      };

      hoverTarget.addEventListener('pointerenter', updateHoverClearance);
      hoverTarget.addEventListener('pointerleave', updateHoverClearance);
      state.aagagHoverTarget = hoverTarget;
      state.aagagHoverCleanup = () => {
        hoverTarget.removeEventListener('pointerenter', updateHoverClearance);
        hoverTarget.removeEventListener('pointerleave', updateHoverClearance);
        state.aagagHoverTarget = null;
        state.aagagHoverCleanup = null;
      };
    }

    state.widget.classList.toggle('web-speed-aagag-hovered', hoverTarget.matches(':hover'));
  }

  /**
   * 일반 지원 사이트에서 셸 탐색→근접 래퍼→바깥 문서 흐름 순으로 가장 안전한 인라인 배치를 시도한다.
   * @param {HTMLVideoElement} videoEl - 제어 대상 video.
   * @param {Object} state - video의 WVC 상태.
   * @returns {boolean} 인라인 계열 배치에 성공하면 true.
   */
  function attachGeneralInlineController(videoEl, state) {
    const rect = getVisibleRect(videoEl, state);
    if (!rect) return false;

    // 지원 사이트별로 DOM 계약이 명확한 경우 공통 추측보다 작은 어댑터를 우선한다.
    if (attachRuliwebController(videoEl, state)) return true;

    // 이미 고정된 inline 위치도 실제 렌더링 결과가 안전할 때만 유지한다.
    // 연속된 여러 비디오처럼 뒤 콘텐츠가 컨트롤러를 덮는 구조가 생기면 잠금을 풀고
    // 더 바깥쪽의 정상 문서 흐름 위치를 다시 찾는다.
    if (state.mode?.startsWith('inline') && state.widget?.isConnected) {
      const collision = getInlinePlacementIssue(videoEl, state.widget);
      if (!collision) {
        setWidgetWidth(state.widget, rect.width);
        state.debugReason = `inline stable; anchor=${elementLabel(state.inlineAnchor)}`;
        state.hasController = true;
        trackedVideos.add(videoEl);
        return true;
      }
      state.debugInlineReject = collision;
      state.mode = '';
      state.inlineAnchor = null;
    }

    const shell = findPlayerShell(videoEl, rect, state);
    state.debugShell = shell;

    const widget = ensureWidget(videoEl, state);
    widget.className = 'web-speed-controller-container web-speed-inline';
    setWidgetWidth(widget, rect.width);

    // 1) 플레이어 셸 바로 뒤에 넣고, 실제 화면에서 다른 비디오와 겹치거나 조상에 의해 잘리지 않는지 검증한다.
    if (tryInsertAfterSafely(videoEl, widget, shell, state)) {
      state.mode = 'inline';
      state.debugReason = `inline success; shell score=${Number(state.debugShellScore || 0).toFixed(1)}`;
      state.inlineAnchor = shell;
      state.hasController = true;
      trackedVideos.add(videoEl);
      scheduleDebugRefresh();
      return true;
    }

    const firstReject = state.debugInlineReject || 'unsafe layout';

    // 2) 셸 내부의 로컬 삽입도 실제 좌표의 겹침/클리핑 검사를 통과해야 채택한다.
    if (canInsertInsideShell(shell, videoEl)) {
      setInlineAlignment(widget, rect, shell);
      if (widget.parentNode !== shell || widget.previousSibling !== videoEl) {
        videoEl.insertAdjacentElement('afterend', widget);
      }
      compensateAnchorBottomGap(widget, videoEl);

      const collision = getInlinePlacementIssue(videoEl, widget);
      if (!collision) {
        state.mode = 'inline-local';
        state.debugReason = `stable local inline; outer rejected: ${firstReject}`;
        state.inlineAnchor = videoEl;
        state.hasController = true;
        trackedVideos.add(videoEl);
        scheduleDebugRefresh();
        return true;
      }
      state.debugInlineReject = collision;
    }

    // 3) shell 판정이 video 자체로 끝났지만 바로 위에 영상 전용 래퍼가 있는 경우,
    //    위험한 <p> 같은 바깥 부모로 승격하기 전에 그 로컬 래퍼 안을 우선 시도한다.
    const localHost = findTightLocalMediaHost(videoEl);
    if (localHost && localHost !== shell && tryInsertInsideLocalHost(videoEl, widget, localHost, state)) {
      state.mode = 'inline-local';
      state.debugReason = `tight local media host: ${elementLabel(localHost)}`;
      state.debugShell = localHost;
      state.inlineAnchor = videoEl;
      state.hasController = true;
      trackedVideos.add(videoEl);
      scheduleDebugRefresh();
      return true;
    }

    // 4) 안쪽 삽입이 겹치거나 잘리면 video/shell의 조상을 한 단계씩 올라가며 실제로
    //    다음 콘텐츠를 밀어내는 위치가 나올 때까지 반복한다.
    const outer = findAndPlaceSafeOuter(videoEl, widget, shell?.parentElement || videoEl.parentElement, state);
    if (outer) {
      state.mode = 'inline-outer';
      state.debugReason = `collision-safe outer inline; initial reject: ${firstReject}`;
      state.inlineAnchor = outer.anchor;
      state.hasController = true;
      trackedVideos.add(videoEl);
      scheduleDebugRefresh();
      return true;
    }

    state.debugReason = `inline rejected: ${state.debugInlineReject || firstReject}`;
    return false;
  }

  // ---------------------------------------------------------------------------
  // 임베디드 iframe: iframe 바깥에 DOM을 삽입할 수 없으므로 내부 안전 모드 사용
  // ---------------------------------------------------------------------------

  /**
   * iframe 바깥으로 DOM을 추가할 수 없는 경우 프레임 내부의 안전한 위치에 컨트롤러를 고정 배치한다.
   * @param {HTMLVideoElement} videoEl - iframe 내부 video.
   * @param {Object} state - video의 WVC 상태.
   * @returns {boolean} 임베디드 모드 배치 성공 여부.
   */
  function attachEmbeddedFrameController(videoEl, state) {
    const rect = getVisibleRect(videoEl, state);
    if (!rect) return false;

    const widget = ensureWidget(videoEl, state);
    widget.className = 'web-speed-controller-container web-speed-embedded';
    widget.style.setProperty('margin-left', '0', 'important');

    const width = Math.min(rect.width, Math.max(120, window.innerWidth - 8));
    setWidgetWidth(widget, width);

    const host = document.body || document.documentElement;
    if (widget.parentNode !== host) host.appendChild(widget);

    const left = Math.min(Math.max(4, rect.left), Math.max(4, window.innerWidth - width - 4));
    widget.style.setProperty('position', 'fixed', 'important');
    widget.style.left = `${left}px`;
    // iframe 내부에서는 바깥쪽 '영상 아래'를 만들 수 없다. 자체 하단 컨트롤과 덜 겹치도록 상단에 둔다.
    widget.style.top = `${Math.max(4, rect.top + 6)}px`;
    widget.style.bottom = 'auto';

    state.mode = 'embedded';
    state.debugReason = 'embedded iframe: video reaches iframe bottom';
    state.inlineAnchor = null;
    state.hasController = true;
    trackedVideos.add(videoEl);
    scheduleDebugRefresh();
    return true;
  }

  // ---------------------------------------------------------------------------
  // 폴백 / 전체화면: 영상 위가 아니라 가능한 한 영상 바로 아래에 배치
  // ---------------------------------------------------------------------------

  /**
   * 폴백/전체화면 컨트롤러가 들어갈 최상위 호스트 요소를 선택한다.
   * @param {HTMLVideoElement} videoEl - 기준 video.
   * @returns {Element} 전체화면 요소 또는 document body/documentElement.
   */
  function getFloatingHost(videoEl) {
    const fullscreenElement = document.fullscreenElement;
    if (fullscreenElement && fullscreenElement.contains(videoEl)) return fullscreenElement;
    return document.body || document.documentElement;
  }

  /**
   * fallback 모드 컨트롤러의 현재 좌표와 표시 여부를 video의 화면 위치에 맞춰 갱신한다.
   * @param {HTMLVideoElement} videoEl - 기준 video.
   * @param {Object} state - video의 WVC 상태.
   * @returns {void}
   */
  function updateFallbackLayout(videoEl, state) {
    const widget = state.widget;
    if (!widget || state.mode !== 'fallback' || state.inPictureInPicture) return;

    const rect = getVisibleRect(videoEl, state);
    const intersectsViewport = rect && rect.bottom > 0 && rect.top < window.innerHeight;
    if (!rect || !intersectsViewport) {
      widget.classList.remove('show-widget');
      return;
    }

    const host = getFloatingHost(videoEl);
    if (widget.parentNode !== host) host.appendChild(widget);

    const inFullscreen = host !== document.body && host !== document.documentElement;
    setWidgetWidth(widget, Math.min(rect.width, inFullscreen ? host.clientWidth : window.innerWidth - 8));

    if (inFullscreen) {
      // 전체화면에서는 영상 밖 공간이 없으므로 하단에 최소한으로 겹치는 예외 처리.
      const hostRect = host.getBoundingClientRect();
      widget.style.setProperty('position', 'absolute', 'important');
      widget.style.left = `${Math.max(4, rect.left - hostRect.left)}px`;
      widget.style.top = 'auto';
      widget.style.bottom = '8px';
    } else {
      const width = Math.min(rect.width, Math.max(120, window.innerWidth - 8));
      const left = Math.min(Math.max(4, rect.left), Math.max(4, window.innerWidth - width - 4));
      const top = rect.bottom + 2;

      widget.style.setProperty('position', 'fixed', 'important');
      widget.style.left = `${left}px`;
      widget.style.top = `${top}px`;
      widget.style.bottom = 'auto';
    }

    widget.classList.add('show-widget');
  }

  /**
   * 모든 인라인 배치가 실패했을 때 video의 화면 좌표를 추적하는 fallback 컨트롤러를 설치한다.
   * @param {HTMLVideoElement} videoEl - 제어 대상 video.
   * @param {Object} state - video의 WVC 상태.
   * @returns {boolean} fallback 모드 설치 성공 여부.
   */
  function attachFallbackController(videoEl, state) {
    const rect = getVisibleRect(videoEl, state);
    if (!rect) return false;

    const widget = ensureWidget(videoEl, state);
    widget.className = 'web-speed-controller-container web-speed-fallback show-widget';
    widget.style.setProperty('margin-left', '0', 'important');

    state.mode = 'fallback';
    if (!state.debugReason || state.debugReason.startsWith('inline success')) state.debugReason = 'fallback: no safe inline placement';
    state.inlineAnchor = null;
    state.hasController = true;
    trackedVideos.add(videoEl);
    updateFallbackLayout(videoEl, state);
    return true;
  }

  // ---------------------------------------------------------------------------
  // video 상태 / 이벤트
  // ---------------------------------------------------------------------------

  /**
   * 한 video에 필요한 재생/사용자 상호작용/PiP 관련 이벤트 리스너를 중복 없이 설치한다.
   * @param {HTMLVideoElement} videoEl - 이벤트를 감시할 video.
   * @param {Object} state - 리스너 설치 여부를 저장할 상태.
   * @returns {void}
   */
  function ensureVideoListeners(videoEl, state) {
    if (state.videoListenersAdded) return;
    state.videoListenersAdded = true;

    const retryAttach = () => attachControllerToVideo(videoEl);
    videoEl.addEventListener('loadedmetadata', retryAttach);
    videoEl.addEventListener('play', retryAttach);
    videoEl.addEventListener('playing', retryAttach);

    videoEl.addEventListener('pointerdown', () => {
      state.userActivated = true;
      attachControllerToVideo(videoEl);
    }, { passive: true });

    videoEl.addEventListener('enterpictureinpicture', () => {
      state.inPictureInPicture = true;
      state.widget?.classList.remove('show-widget');
      if (state.widget) state.widget.style.display = 'none';
    });

    videoEl.addEventListener('leavepictureinpicture', () => {
      state.inPictureInPicture = false;
      if (state.widget) state.widget.style.display = '';
      attachControllerToVideo(videoEl);
    });
  }

  /**
   * video 또는 주변 레이아웃 크기 변경을 감지해 컨트롤러 재배치를 예약하는 ResizeObserver를 설치한다.
   * @param {HTMLVideoElement} videoEl - 크기 변화를 감시할 video.
   * @param {Object} state - observer 참조를 저장할 상태.
   * @returns {void}
   */
  function ensureResizeObserver(videoEl, state) {
    if (!window.ResizeObserver || state.resizeObserver) return;

    state.resizeObserver = new ResizeObserver(() => {
      // 크기 변화만으로는 기존 DOM 삽입 위치를 다시 고르지 않는다.
      // anchor가 사라진 경우에만 재부착하고, 평상시에는 폭/좌표만 갱신한다.
      const anchorMissing = state.mode?.startsWith('inline') && state.inlineAnchor && !state.inlineAnchor.isConnected;
      if (!state.widget || anchorMissing) {
        attachControllerToVideo(videoEl);
        return;
      }

      if (state.mode === 'fallback') updateFallbackLayout(videoEl, state);
      if (state.mode === 'embedded') attachEmbeddedFrameController(videoEl, state);
      if (state.mode?.startsWith('inline') && state.widget) {
        const rect = getVisibleRect(videoEl, state);
        if (rect) setWidgetWidth(state.widget, rect.width);
      }
    });

    state.resizeObserver.observe(videoEl);
  }

  /**
   * 하나의 video를 WVC 관리 대상으로 등록하고 현재 환경에 맞는 최적 배치 모드로 컨트롤러를 부착한다.
   * @param {HTMLVideoElement} videoEl - 처리할 video 요소.
   * @returns {void}
   */
  function attachControllerToVideo(videoEl) {
    if (!(videoEl instanceof HTMLVideoElement)) return;

    let state = videoStateMap.get(videoEl);
    if (!extensionEnabled) {
      if (state?.widget) state.widget.remove();
      if (state) {
        state.aagagHoverCleanup?.();
        state.hasController = false;
        state.mode = 'disabled';
        state.inlineAnchor = null;
      }
      trackedVideos.delete(videoEl);
      return;
    }

    if (!state) {
      state = { debugId: ++debugSequence };
      videoStateMap.set(videoEl, state);
    }

    ensureVideoListeners(videoEl, state);
    ensureResizeObserver(videoEl, state);

    if (!videoEl.isConnected) return;

    const visible = Boolean(getVisibleRect(videoEl, state));
    if (!visible) {
      state.debugReason = 'hidden: video has no rendered size';
      if (state.widget) state.widget.style.display = 'none';
      scheduleDebugRefresh();
      return;
    }

    if (state.widget) state.widget.style.display = '';
    state.debugCandidates = [];
    state.debugInlineReject = '';

    // 전체화면에서는 문서 흐름의 '영상 아래'가 보이지 않으므로 별도 폴백 처리.
    if (document.fullscreenElement?.contains(videoEl)) {
      state.debugReason = 'fullscreen: document-flow below-video area unavailable';
      attachFallbackController(videoEl, state);
      syncAagagHoverClearance(videoEl, state);
      return;
    }

    // 제3자 iframe은 iframe 바깥 아래에 삽입할 수 없다.
    // 영상이 iframe을 거의 꽉 채우면 아래에 넣어도 부모 페이지에서 잘리므로 내부 안전 모드로 처리한다.
    if (shouldUseEmbeddedFrameMode(videoEl)) {
      state.debugReason = 'embedded iframe: video reaches iframe bottom';
      attachEmbeddedFrameController(videoEl, state);
      syncAagagHoverClearance(videoEl, state);
      return;
    }

    // 최상위 문서의 지원 대상 사이트에 동일한 배치 알고리즘을 적용한다.
    // 사이트별 DOM 예외를 두면 플레이어 마크업 변경 때마다 유지보수 비용이 커지므로
    // 안전한 문서 흐름 삽입 → 바깥 안전 앵커 → 폴백 순서만 사용한다.
    if (attachGeneralInlineController(videoEl, state)) {
      syncAagagHoverClearance(videoEl, state);
      return;
    }

    attachFallbackController(videoEl, state);
    syncAagagHoverClearance(videoEl, state);
  }

  // ---------------------------------------------------------------------------
  // 동적 video / 레이아웃 변경 대응
  // ---------------------------------------------------------------------------

  /**
   * MutationObserver에서 전달된 새 DOM 노드와 그 하위 video들을 처리한다.
   * @param {Node} node - 새로 추가되거나 변경된 DOM 노드.
   * @returns {void}
   */
  function processNode(node) {
    if (!extensionEnabled || !(node instanceof Element)) return;
    if (node.matches('video')) attachControllerToVideo(node);
    node.querySelectorAll?.('video').forEach(attachControllerToVideo);
  }

  /**
   * 지정한 루트 아래의 모든 video를 찾아 attachControllerToVideo를 실행한다.
   * @param {Document|Element} root - video 탐색을 시작할 루트. 기본값은 document.
   * @returns {void}
   */
  function scanAndAttachVideos(root = document) {
    if (!extensionEnabled) return;
    root.querySelectorAll('video').forEach(attachControllerToVideo);
  }

  /**
   * DOM에서 제거된 video를 추적 목록에서 정리하고 관련 observer/컨트롤러 참조를 해제한다.
   * @returns {void}
   */
  function cleanupDetachedVideos() {
    for (const videoEl of trackedVideos) {
      if (videoEl.isConnected) continue;

      const state = videoStateMap.get(videoEl);
      state?.resizeObserver?.disconnect();
      state?.widget?.remove();
      trackedVideos.delete(videoEl);
    }
  }

  /**
   * scroll/resize 등 연속 이벤트를 한 프레임으로 묶어 추적 중인 컨트롤러들의 위치 갱신을 예약한다.
   * @returns {void}
   */
  function scheduleAllLayouts() {
    if (!extensionEnabled || layoutFramePending) return;
    layoutFramePending = true;

    window.requestAnimationFrame(() => {
      layoutFramePending = false;

      // 스크롤/visualViewport 이동은 위치 갱신 사유이지 DOM 재삽입 사유가 아니다.
      // 기존 컨트롤러의 배치 모드는 유지하고 필요한 좌표/폭만 갱신한다.
      for (const videoEl of trackedVideos) {
        const state = videoStateMap.get(videoEl);
        if (!state?.widget) continue;

        if (state.mode === 'fallback') {
          updateFallbackLayout(videoEl, state);
        } else if (state.mode === 'embedded') {
          attachEmbeddedFrameController(videoEl, state);
        } else if (state.mode?.startsWith('inline')) {
          const rect = getVisibleRect(videoEl, state);
          if (rect) setWidgetWidth(state.widget, rect.width);
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 확장 기능 ON/OFF 상태
  // ---------------------------------------------------------------------------

  /**
   * 현재 문서에서 WVC가 만든 모든 컨트롤러와 관련 런타임 추적을 제거한다.
   * @returns {void}
   */
  function removeAllControllers() {
    document.querySelectorAll('video').forEach((videoEl) => {
      const state = videoStateMap.get(videoEl);
      if (!state) return;
      state.widget?.remove();
      state.hasController = false;
      state.mode = 'disabled';
      state.inlineAnchor = null;
      trackedVideos.delete(videoEl);
    });
  }

  /**
   * 확장 기능의 ON/OFF 상태를 현재 페이지에 적용한다. OFF면 컨트롤러를 제거하고 ON이면 다시 스캔한다.
   * @param {boolean} value - 적용할 활성화 상태.
   * @returns {void}
   */
  function applyEnabledState(value) {
    const next = value !== false;
    if (extensionEnabled === next) return;
    extensionEnabled = next;
    if (extensionEnabled) {
      scanAndAttachVideos();
      scheduleAllLayouts();
    } else {
      removeAllControllers();
    }
    scheduleDebugRefresh();
  }

  /**
   * chrome/browser.storage에서 저장된 WVC 활성화 상태를 읽어 초기 상태를 결정한다.
   * @returns {void}
   */
  function readInitialEnabledState() {
    if (globalThis.browser?.storage?.local) {
      return globalThis.browser.storage.local
        .get({ [STORAGE_KEY]: true })
        .then((data) => data?.[STORAGE_KEY] !== false)
        .catch(() => true);
    }

    return new Promise((resolve) => {
      try {
        globalThis.chrome.storage.local.get({ [STORAGE_KEY]: true }, (result) => {
          const err = globalThis.chrome?.runtime?.lastError;
          resolve(err ? true : result?.[STORAGE_KEY] !== false);
        });
      } catch (_) {
        resolve(true);
      }
    });
  }

  /**
   * 다른 팝업/탭에서 ON/OFF 설정이 바뀔 때 현재 페이지에 즉시 반영하도록 storage 변경 리스너를 설치한다.
   * @returns {void}
   */
  function installEnabledStateListener() {
    if (!api?.storage?.onChanged?.addListener) return;
    api.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes?.[STORAGE_KEY]) return;
      applyEnabledState(changes[STORAGE_KEY].newValue !== false);
    });
  }

  // ---------------------------------------------------------------------------
  // 확장 popup용 디버그 API
  // ---------------------------------------------------------------------------

  /**
   * 진단 새로고침 요청 시 현재 video들을 다시 스캔하고 상태를 최신화한다.
   * @returns {void}
   */
  function refreshControllersForDebug() {
    if (extensionEnabled) document.querySelectorAll('video').forEach(attachControllerToVideo);
    scheduleAllLayouts();
  }

  /**
   * 팝업에 표시할 현재 페이지의 video 개수와 컨트롤러 상태 요약을 만든다.
   * @returns {Object} 팝업용 상태 요약 객체.
   */
  function getDebugSummary() {
    const videos = [...document.querySelectorAll('video')];
    const modes = {};
    for (const videoEl of videos) {
      const state = videoStateMap.get(videoEl);
      const gifLike = isGifLikeVideo(videoEl, state || {});
      const mode = state?.mode || (gifLike ? 'hidden' : '대기');
      modes[mode] = (modes[mode] || 0) + 1;
    }
    return {
      version: '1.3.4',
      enabled: extensionEnabled,
      frame: isEmbeddedFrame() ? 'iframe' : 'top',
      url: `${location.origin}${location.pathname}`,
      hostname: location.hostname || 'local',
      viewport: `${window.innerWidth}×${window.innerHeight}`,
      videos: videos.length,
      modes
    };
  }

  /**
   * 팝업에서 보내는 상태 조회/새로고침/진단 요청 메시지를 처리하는 runtime 리스너를 설치한다.
   * @returns {void}
   */
  function installDebugMessageListener() {
    const runtime = globalThis.browser?.runtime || globalThis.chrome?.runtime;
    if (!runtime?.onMessage?.addListener) return;

    runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message !== 'object') return undefined;

      // 팝업 진단은 최상위 문서만 응답한다. iframe의 컨트롤러 동작 자체는 그대로 유지한다.
      if (window !== window.top && (message.type === 'WVC_DEBUG_GET' || message.type === 'WVC_DEBUG_REFRESH')) {
        return undefined;
      }

      if (message.type === 'WVC_DEBUG_GET') {
        sendResponse({ ok: true, summary: getDebugSummary(), report: buildDebugReport() });
        return true;
      }

      if (message.type === 'WVC_DEBUG_REFRESH') {
        refreshControllersForDebug();
        window.setTimeout(() => {
          try { sendResponse({ ok: true, summary: getDebugSummary(), report: buildDebugReport() }); }
          catch (error) { sendResponse({ ok: false, error: String(error) }); }
        }, 60);
        return true;
      }

      return undefined;
    });
  }

  installDebugMessageListener();
  installEnabledStateListener();

  // ---------------------------------------------------------------------------
  // 초기화
  // ---------------------------------------------------------------------------

  // 저장된 ON/OFF 설정을 먼저 확인해 OFF 상태에서 컨트롤러가 잠깐 나타나는 것을 방지한다.
  readInitialEnabledState().then((value) => {
    extensionEnabled = value !== false;
    if (extensionEnabled) scanAndAttachVideos();
    else removeAllControllers();
    scheduleDebugRefresh();
  });

  window.addEventListener('scroll', scheduleAllLayouts, { passive: true, capture: true });
  window.addEventListener('resize', scheduleAllLayouts, { passive: true });
  window.addEventListener('orientationchange', scheduleAllLayouts, { passive: true });
  document.addEventListener('fullscreenchange', scheduleAllLayouts);

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', scheduleAllLayouts, { passive: true });
    window.visualViewport.addEventListener('scroll', scheduleAllLayouts, { passive: true });
  }

  const observer = new MutationObserver((mutations) => {
    let sawAddedNodes = false;
    let sawRemovedNodes = false;

    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        // 우리가 넣은 컨트롤러 자체로 인한 observer 재진입은 무시한다.
        if (node instanceof Element && (node.classList?.contains('web-speed-controller-container') || node.closest?.('[data-wvc-internal="debug"]') || node.matches?.('[data-wvc-internal="debug"]'))) {
          continue;
        }
        sawAddedNodes = true;
        processNode(node);
      }

      if (mutation.removedNodes.length > 0) sawRemovedNodes = true;
    }

    // SPA에서 플레이어 셸/메타데이터가 교체되면 기존 video의 삽입 위치도 재검사한다.
    if (extensionEnabled && sawAddedNodes) {
      document.querySelectorAll('video').forEach(attachControllerToVideo);
    }

    scheduleDebugRefresh();

    if (sawRemovedNodes && !cleanupScheduled) {
      cleanupScheduled = true;
      window.requestAnimationFrame(() => {
        cleanupScheduled = false;
        cleanupDetachedVideos();
      });
    }
  });

  const observerRoot = document.body || document.documentElement;
  observer.observe(observerRoot, { childList: true, subtree: true });
})();
