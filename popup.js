(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const STORAGE_KEY = 'wvcEnabled';
  const enabledToggle = document.getElementById('enabledToggle');
  const toggleStateText = document.getElementById('toggleStateText');
  const videoCount = document.getElementById('videoCount');
  const controllerState = document.getElementById('controllerState');
  const message = document.getElementById('message');
  const refreshBtn = document.getElementById('refreshBtn');
  const copyBtn = document.getElementById('copyBtn');
  let lastReport = '';
  let enabled = true;

  /**
   * 팝업 하단 상태 메시지의 텍스트와 성공/오류 스타일을 갱신한다.
   * @param {string} text - 표시할 메시지.
   * @param {string} kind - success/error 등 선택적 스타일 구분값.
   * @returns {void}
   */
  function setMessage(text, kind = '') {
    message.textContent = text;
    message.className = `message${kind ? ` ${kind}` : ''}`;
  }

  /**
   * 저장된 활성화 상태를 팝업의 토글 스위치와 상태 텍스트에 반영한다.
   * @param {boolean} value - 현재 WVC 활성화 여부.
   * @returns {void}
   */
  function updateToggleUI(value) {
    enabled = Boolean(value);
    enabledToggle.checked = enabled;
    toggleStateText.textContent = enabled ? '켜짐' : '꺼짐';
    toggleStateText.classList.toggle('off', !enabled);
  }

  /**
   * 브라우저 로컬 저장소에서 WVC ON/OFF 값을 읽는다.
   * @returns {Promise<boolean>} 저장된 활성화 상태. 값이 없으면 기본값 true.
   */
  function storageGetEnabled() {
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
   * WVC ON/OFF 값을 브라우저 로컬 저장소에 저장한다.
   * @param {boolean} value - 저장할 활성화 상태.
   * @returns {Promise<boolean>} 저장 성공 여부.
   */
  function storageSetEnabled(value) {
    const payload = { [STORAGE_KEY]: Boolean(value) };
    if (globalThis.browser?.storage?.local) {
      return globalThis.browser.storage.local.set(payload).then(() => true).catch(() => false);
    }

    return new Promise((resolve) => {
      try {
        globalThis.chrome.storage.local.set(payload, () => {
          resolve(!globalThis.chrome?.runtime?.lastError);
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  /**
   * Chrome/Firefox 차이를 흡수해 tabs.query 결과를 Promise로 반환한다.
   * @param {Object} query - tabs.query에 전달할 검색 조건.
   * @returns {Promise<Array>} 조건에 맞는 탭 목록.
   */
  function tabsQuery(query) {
    if (globalThis.browser?.tabs?.query) {
      return globalThis.browser.tabs.query(query).catch(() => []);
    }

    return new Promise((resolve) => {
      try {
        globalThis.chrome.tabs.query(query, (tabs) => {
          const err = globalThis.chrome?.runtime?.lastError;
          resolve(err ? [] : (tabs || []));
        });
      } catch (_) {
        resolve([]);
      }
    });
  }

  /**
   * 현재 탭의 content script에 WVC 메시지를 보내고 응답을 Promise로 받는다.
   * @param {number} tabId - 메시지를 보낼 탭 ID.
   * @param {string} type - WVC 메시지 유형.
   * @returns {Promise<Object|null>} content script 응답 또는 null.
   */
  function send(tabId, type) {
    if (globalThis.browser?.tabs?.sendMessage) {
      return globalThis.browser.tabs.sendMessage(tabId, { type }).catch(() => null);
    }

    return new Promise((resolve) => {
      try {
        globalThis.chrome.tabs.sendMessage(tabId, { type }, (response) => {
          const err = globalThis.chrome?.runtime?.lastError;
          resolve(err ? null : (response || null));
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  /**
   * 현재 페이지에서 content script 상태를 확인할 수 없을 때 팝업을 사용 불가 상태로 표시한다.
   * @returns {void}
   */
  function renderUnavailable() {
    videoCount.textContent = '-';
    controllerState.textContent = enabled ? '확인 불가' : '꺼짐';
    lastReport = '';
    setMessage(
      enabled ? '이 페이지에서는 상태를 확인할 수 없습니다. 지원되는 웹페이지에서 다시 확인해 주세요.' : '확장 기능이 꺼져 있습니다.',
      enabled ? 'error' : ''
    );
  }

  /**
   * content script의 상태 응답을 비디오 개수·컨트롤러 상태·진단 보고서에 반영한다.
   * @param {Object|null} response - WVC_DEBUG_GET/REFRESH 응답.
   * @returns {void}
   */
  function render(response) {
    const summary = response?.summary;
    if (!response?.ok || !summary) {
      renderUnavailable();
      return;
    }

    const count = Number(summary.videos || 0);
    const active = summary.enabled !== false;
    updateToggleUI(active);
    videoCount.textContent = `${count}개`;
    controllerState.textContent = active ? '정상 동작' : '꺼짐';
    lastReport = response.report || '';
    if (!active) {
      setMessage('확장 기능이 꺼져 있습니다. 스위치를 켜면 컨트롤러가 다시 표시됩니다.');
    } else {
      setMessage(count > 0 ? '비디오 컨트롤러가 정상적으로 동작하고 있습니다.' : '현재 페이지에서 HTML5 비디오가 감지되지 않았습니다.', 'success');
    }
  }

  /**
   * 현재 활성 탭을 찾고 content script에 상태 또는 새로고침 요청을 보내 팝업을 갱신한다.
   * @param {string} type - 보낼 메시지 유형. 기본값 WVC_DEBUG_GET.
   * @returns {Promise<void>} 
   */
  async function load(type = 'WVC_DEBUG_GET') {
    const tabs = await tabsQuery({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (!tab?.id) {
      renderUnavailable();
      return;
    }

    const response = await send(tab.id, type);
    render(response);
  }

  /**
   * 문자열을 클립보드에 복사하고 실패 시 textarea 기반 복사를 시도한다.
   * @param {string} text - 복사할 문자열.
   * @returns {Promise<boolean>} 복사 성공 여부.
   */
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      try {
        const area = document.createElement('textarea');
        area.value = text;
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

  enabledToggle.addEventListener('change', async () => {
    const next = enabledToggle.checked;
    enabledToggle.disabled = true;
    updateToggleUI(next);
    const ok = await storageSetEnabled(next);
    if (!ok) {
      updateToggleUI(!next);
      setMessage('설정을 저장하지 못했습니다.', 'error');
      enabledToggle.disabled = false;
      return;
    }
    setMessage(next ? '비디오 컨트롤러를 켰습니다.' : '비디오 컨트롤러를 껐습니다.', next ? 'success' : '');
    window.setTimeout(() => load(), 80);
    enabledToggle.disabled = false;
  });

  refreshBtn.addEventListener('click', () => load('WVC_DEBUG_REFRESH'));
  copyBtn.addEventListener('click', async () => {
    if (!lastReport) {
      setMessage('복사할 진단 정보가 없습니다.', 'error');
      return;
    }
    const ok = await copyText(lastReport);
    setMessage(ok ? '진단 정보를 복사했습니다.' : '진단 정보를 복사하지 못했습니다.', ok ? 'success' : 'error');
  });

  (async () => {
    updateToggleUI(await storageGetEnabled());
    await load();
  })();
})();
