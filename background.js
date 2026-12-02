importScripts('lib/attendance-core.js');

const STORAGE_KEY = 'zetaDailyCheckinDataV1';
const HEARTBEAT_ALARM = 'zeta-daily-checkin-heartbeat';
const IDLE_THRESHOLD_SECONDS = 120;
const MAX_CHECKPOINT_GAP_MS = 150 * 1000;
const REQUIRED_SECONDS = ZetaAttendanceCore.DEFAULT_REQUIRED_SECONDS;
const REWARD_PIECES = ZetaAttendanceCore.DEFAULT_REWARD_PIECES;
const CHECKIN_POPUP_PORT_NAME = 'zeta-attendance-popup';

let syncQueue = Promise.resolve();
let checkinPopupConnections = 0;
const checkinPopupPorts = new Set();

function enqueueSync(reason) {
  syncQueue = syncQueue
    .then(() => syncTracker(reason))
    .catch((error) => {
      console.error('출석 활동 측정 오류:', error);
    });
  return syncQueue;
}

async function loadData() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const raw = stored[STORAGE_KEY] || {};
  return {
    days: raw.days && typeof raw.days === 'object' ? raw.days : {},
    tracker: raw.tracker && typeof raw.tracker === 'object'
      ? raw.tracker
      : { active: false, lastCheckpointAt: null, reason: 'starting' }
  };
}

async function saveData(data) {
  await chrome.storage.local.set({ [STORAGE_KEY]: data });
}

function notifyCheckinPopups(data) {
  const state = buildPopupState(data);
  for (const port of checkinPopupPorts) {
    try {
      port.postMessage({ type: 'TRACKER_STATE', state: state });
    } catch (error) {
      checkinPopupPorts.delete(port);
      checkinPopupConnections = checkinPopupPorts.size;
    }
  }
}

function pruneOldDays(days, now) {
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - 400);
  const cutoffKey = ZetaAttendanceCore.getLocalDateKey(cutoff.getTime());

  for (const dateKey of Object.keys(days)) {
    if (dateKey < cutoffKey) delete days[dateKey];
  }
}

async function getActivitySnapshot() {
  const results = await Promise.all([
    chrome.idle.queryState(IDLE_THRESHOLD_SECONDS),
    chrome.tabs.query({ active: true, lastFocusedWindow: true }),
    chrome.windows.getLastFocused({ populate: false })
  ]);

  const idleState = results[0];
  const tabs = results[1];
  const focusedWindow = results[2];
  const tab = Array.isArray(tabs) && tabs.length > 0 ? tabs[0] : null;
  const url = String(tab && (tab.url || tab.pendingUrl) || '');
  const isZeta = /^https:\/\/(?:www\.)?zeta-ai\.io(?:\/|$)/i.test(url);
  const windowFocused = Boolean(focusedWindow && focusedWindow.focused === true);
  const windowMinimized = Boolean(focusedWindow && focusedWindow.state === 'minimized');
  const popupOpen = checkinPopupConnections > 0;
  const windowEligible = ZetaAttendanceCore.isWindowEligibleForTracking(
    windowFocused,
    windowMinimized,
    popupOpen
  );

  if (idleState === 'locked') return { eligible: false, reason: 'locked' };
  if (idleState !== 'active') return { eligible: false, reason: 'idle' };
  if (!windowEligible) return { eligible: false, reason: 'window-unfocused' };
  if (!tab) return { eligible: false, reason: 'no-tab' };
  if (!isZeta) return { eligible: false, reason: 'other-tab' };

  return {
    eligible: true,
    reason: popupOpen && !windowFocused ? 'tracking-popup' : 'tracking'
  };
}

async function syncTracker(_reason) {
  const now = Date.now();
  let snapshot;

  try {
    snapshot = await getActivitySnapshot();
  } catch (error) {
    console.warn('제타 탭 상태를 확인하지 못했습니다:', error);
    snapshot = { eligible: false, reason: 'unavailable' };
  }

  const data = await loadData();
  const tracker = data.tracker;
  const lastCheckpoint = Number(tracker.lastCheckpointAt);

  if (tracker.active && Number.isFinite(lastCheckpoint)) {
    const elapsed = now - lastCheckpoint;
    if (elapsed > 0 && elapsed <= MAX_CHECKPOINT_GAP_MS) {
      ZetaAttendanceCore.addIntervalByLocalDay(data.days, lastCheckpoint, now);
    }
  }

  if (snapshot.eligible) {
    data.tracker = {
      active: true,
      lastCheckpointAt: now,
      reason: snapshot.reason
    };
  } else {
    data.tracker = {
      active: false,
      lastCheckpointAt: null,
      reason: snapshot.reason
    };
  }

  pruneOldDays(data.days, now);
  await saveData(data);
  notifyCheckinPopups(data);
}

function buildPopupState(data) {
  const now = Date.now();
  const today = ZetaAttendanceCore.getDailyStatus(data.days, now, REQUIRED_SECONDS);
  const currentDate = new Date(now);
  const month = ZetaAttendanceCore.getMonthSummary(
    data.days,
    currentDate.getFullYear(),
    currentDate.getMonth()
  );

  return {
    ok: true,
    today: today,
    days: data.days,
    month: month,
    tracker: data.tracker,
    requiredSeconds: REQUIRED_SECONDS,
    rewardPieces: REWARD_PIECES
  };
}

async function getPopupState() {
  await enqueueSync('popup-open');
  return buildPopupState(await loadData());
}

async function checkIn() {
  await enqueueSync('check-in-click');
  const data = await loadData();
  const result = ZetaAttendanceCore.claimAttendance(
    data.days,
    Date.now(),
    REQUIRED_SECONDS,
    REWARD_PIECES
  );

  if (result.ok) await saveData(data);

  return {
    ...result,
    state: buildPopupState(data)
  };
}

async function ensureHeartbeat() {
  const existing = await chrome.alarms.get(HEARTBEAT_ALARM);
  if (!existing) {
    await chrome.alarms.create(HEARTBEAT_ALARM, {
      delayInMinutes: 1,
      periodInMinutes: 1
    });
  }
}

async function initialize() {
  chrome.idle.setDetectionInterval(IDLE_THRESHOLD_SECONDS);
  await ensureHeartbeat();
  await enqueueSync('initialize');
}

chrome.runtime.onInstalled.addListener(() => {
  initialize().catch((error) => console.error('확장 프로그램 초기화 실패:', error));
});

chrome.runtime.onStartup.addListener(() => {
  initialize().catch((error) => console.error('브라우저 시작 처리 실패:', error));
});

// 출석 팝업이 열려 있는 동안 service worker와 연결을 유지합니다.
// 팝업이 포커스를 가져가 window.focused가 false가 되는 경우에도,
// 뒤의 활성 탭이 제타이고 PC가 유휴 상태가 아니라면 이용시간을 계속 측정합니다.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== CHECKIN_POPUP_PORT_NAME) return;

  checkinPopupPorts.add(port);
  checkinPopupConnections = checkinPopupPorts.size;
  enqueueSync('attendance-popup-opened');

  port.onDisconnect.addListener(() => {
    checkinPopupPorts.delete(port);
    checkinPopupConnections = checkinPopupPorts.size;
    enqueueSync('attendance-popup-closed');
  });
});

chrome.tabs.onActivated.addListener(() => enqueueSync('tab-activated'));
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.status === 'complete') {
    enqueueSync('tab-updated');
  }
});
chrome.tabs.onRemoved.addListener(() => enqueueSync('tab-removed'));
chrome.windows.onFocusChanged.addListener(() => enqueueSync('window-focus-changed'));
chrome.idle.onStateChanged.addListener(() => enqueueSync('idle-state-changed'));
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === HEARTBEAT_ALARM) enqueueSync('heartbeat');
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !['GET_STATE', 'CHECK_IN'].includes(message.type)) return false;

  const task = message.type === 'CHECK_IN' ? checkIn() : getPopupState();
  task
    .then((result) => sendResponse(result))
    .catch((error) => {
      console.error('출석 요청 처리 오류:', error);
      sendResponse({ ok: false, reason: 'internal-error' });
    });
  return true;
});
