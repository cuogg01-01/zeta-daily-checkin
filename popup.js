const attendancePopupPort = chrome.runtime.connect({
  name: 'zeta-attendance-popup'
});

const elements = {
  trackingStatus: document.getElementById('tracking-status'),
  activeTime: document.getElementById('active-time'),
  requiredTime: document.getElementById('required-time'),
  progressFill: document.getElementById('progress-fill'),
  progressTrack: document.getElementById('progress-track'),
  progressCopy: document.getElementById('progress-copy'),
  checkinButton: document.getElementById('checkin-button'),
  actionMessage: document.getElementById('action-message'),
  monthAttendance: document.getElementById('month-attendance'),
  monthPieces: document.getElementById('month-pieces'),
  monthLabel: document.getElementById('month-label'),
  calendarDays: document.getElementById('calendar-days'),
  prevMonth: document.getElementById('prev-month'),
  nextMonth: document.getElementById('next-month')
};

let latestState = null;
let liveClock = null;
let visibleMonth = new Date();
let isRefreshing = false;
visibleMonth.setDate(1);

function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes >= 60) {
    return Math.floor(minutes / 60) + '시간 ' + (minutes % 60) + '분 ' +
      String(remainder).padStart(2, '0') + '초';
  }
  return minutes + '분 ' + String(remainder).padStart(2, '0') + '초';
}

function getTrackingMessage(reason) {
  const messages = {
    tracking: '제타 탭을 활성 상태로 이용 중입니다.',
    'tracking-popup': '출석 창을 열어둔 상태에서도 제타 이용시간을 측정하고 있습니다.',
    idle: '키보드나 마우스 입력이 2분간 없어 측정을 잠시 멈췄습니다.',
    locked: '기기가 잠겨 있어 측정을 멈췄습니다.',
    'window-unfocused': '제타가 열린 Chrome 창을 사용하면 측정합니다.',
    'other-tab': '제타 탭을 활성화하면 측정합니다.',
    'no-tab': '활성 탭을 확인할 수 없습니다.',
    unavailable: '탭 상태를 확인하지 못해 측정을 멈췄습니다.',
    starting: '제타 이용 상태를 확인하고 있습니다.'
  };
  return messages[reason] || '제타 탭에서 활동하면 이용시간을 측정합니다.';
}

// 서버에서 받은 누적값을 단조 증가 시계(performance.now)에 연결합니다.
// 브라우저의 화면 갱신이 늦어져도 실제 경과시간을 기준으로 다시 계산하므로
// 초를 단순히 1씩 더하면서 누적 오차가 생기지 않습니다.
function setLiveClock(state) {
  const wallNow = Date.now();
  const dateKey = ZetaAttendanceCore.getLocalDateKey(wallNow);
  const isSameDate = state.today.date === dateKey;
  const baseSeconds = isSameDate
    ? ZetaAttendanceCore.getLiveActiveSeconds(
      state.today.activeSeconds,
      state.tracker.lastCheckpointAt,
      wallNow,
      state.tracker.active
    )
    : 0;

  liveClock = {
    dateKey: dateKey,
    baseSeconds: baseSeconds,
    startedAt: performance.now(),
    isTracking: Boolean(state.tracker.active)
  };
}

function getLiveToday(state, wallNow, monotonicNow) {
  const dateKey = ZetaAttendanceCore.getLocalDateKey(wallNow);
  if (!liveClock || liveClock.dateKey !== dateKey) {
    setLiveClock(state);
  }

  let elapsedMilliseconds = 0;
  if (liveClock.isTracking) {
    elapsedMilliseconds = Math.max(0, monotonicNow - liveClock.startedAt);
    // 앵커가 자정 이전에 만들어진 상태라면 오늘 00:00 이후 시간까지만 반영합니다.
    const todayStart = new Date(wallNow);
    todayStart.setHours(0, 0, 0, 0);
    const millisecondsSinceMidnight = Math.max(0, wallNow - todayStart.getTime());
    elapsedMilliseconds = Math.min(elapsedMilliseconds, millisecondsSinceMidnight);
  }

  const activeSecondsPrecise = ZetaAttendanceCore.getLiveActiveSecondsFromElapsed(
    liveClock.baseSeconds,
    elapsedMilliseconds,
    liveClock.isTracking
  );
  const requiredSeconds = state.requiredSeconds;
  const checkedIn = state.today.date === dateKey && state.today.checkedIn;

  return {
    date: dateKey,
    activeSeconds: activeSecondsPrecise,
    requiredSeconds: requiredSeconds,
    progressPercent: Math.min(100, (activeSecondsPrecise / requiredSeconds) * 100),
    checkedIn: checkedIn,
    canCheckIn: !checkedIn && activeSecondsPrecise >= requiredSeconds
  };
}

function renderLiveActivity() {
  if (!latestState) return;

  const wallNow = Date.now();
  const currentDateKey = ZetaAttendanceCore.getLocalDateKey(wallNow);
  if (latestState.today.date !== currentDateKey && !isRefreshing) {
    refresh();
  }

  const today = getLiveToday(latestState, wallNow, performance.now());
  const isCheckedIn = today.checkedIn;
  const displayTime = formatDuration(today.activeSeconds);
  const progress = Math.min(100, today.progressPercent);

  if (elements.activeTime.textContent !== displayTime) {
    elements.activeTime.textContent = displayTime;
  }
  elements.requiredTime.textContent = '출석 기준 ' +
    Math.floor(latestState.requiredSeconds / 60) + '분';

  const progressWidth = progress.toFixed(3) + '%';
  if (elements.progressFill.style.width !== progressWidth) {
    elements.progressFill.style.width = progressWidth;
  }
  elements.progressTrack.setAttribute('aria-valuenow', progress.toFixed(1));

  if (isCheckedIn) {
    elements.progressCopy.textContent = '오늘 출석을 완료했습니다. 내일 다시 만나요!';
    elements.checkinButton.textContent = '오늘 출석 완료';
  } else if (today.canCheckIn) {
    elements.progressCopy.textContent = '출석 조건을 달성했습니다. 버튼을 눌러 출석하세요.';
    elements.checkinButton.textContent = '출석 체크하기';
  } else {
    const remaining = Math.max(0, today.requiredSeconds - today.activeSeconds);
    elements.progressCopy.textContent =
      '출석까지 ' + formatDuration(remaining) + ' 더 활동하면 됩니다.';
    elements.checkinButton.textContent = '5분 활동 후 출석 가능';
  }

  elements.checkinButton.disabled = isCheckedIn || !today.canCheckIn;
  elements.trackingStatus.textContent = latestState.tracker.active ? '측정 중' : '대기 중';
  elements.trackingStatus.classList.toggle('active', Boolean(latestState.tracker.active));
}

function renderCalendar() {
  const year = visibleMonth.getFullYear();
  const month = visibleMonth.getMonth();
  const firstDay = new Date(year, month, 1).getDay();
  const totalDays = new Date(year, month + 1, 0).getDate();
  const todayDate = new Date();
  const todayKey = todayDate.getFullYear() + '-' +
    String(todayDate.getMonth() + 1).padStart(2, '0') + '-' +
    String(todayDate.getDate()).padStart(2, '0');

  elements.monthLabel.textContent = new Intl.DateTimeFormat('ko-KR', {
    year: 'numeric',
    month: 'long'
  }).format(visibleMonth);

  elements.calendarDays.innerHTML = '';

  for (let i = 0; i < firstDay; i += 1) {
    const blank = document.createElement('span');
    blank.className = 'calendar-day other-month';
    blank.setAttribute('aria-hidden', 'true');
    elements.calendarDays.appendChild(blank);
  }

  for (let day = 1; day <= totalDays; day += 1) {
    const dateKey = year + '-' + String(month + 1).padStart(2, '0') + '-' +
      String(day).padStart(2, '0');
    const record = latestState.days[dateKey];
    const cell = document.createElement('span');
    cell.className = 'calendar-day';
    if (record && record.checkedInAt) cell.classList.add('checked');
    if (dateKey === todayKey) cell.classList.add('today');
    cell.textContent = String(day);
    if (record && record.checkedInAt) {
      cell.title = '출석 완료';
      cell.setAttribute('aria-label', day + '일 출석 완료');
    } else {
      cell.setAttribute('aria-label', day + '일');
    }
    elements.calendarDays.appendChild(cell);
  }

  const trailingCells = (7 - ((firstDay + totalDays) % 7)) % 7;
  for (let i = 0; i < trailingCells; i += 1) {
    const blank = document.createElement('span');
    blank.className = 'calendar-day other-month';
    blank.setAttribute('aria-hidden', 'true');
    elements.calendarDays.appendChild(blank);
  }

  const now = new Date();
  elements.nextMonth.disabled =
    year > now.getFullYear() ||
    (year === now.getFullYear() && month >= now.getMonth());
  elements.prevMonth.disabled = false;
}

function getVisibleMonthSummary(days, year, month) {
  const prefix = String(year) + '-' + String(month + 1).padStart(2, '0') + '-';
  let attendanceDays = 0;
  let earnedPieces = 0;
  for (const [dateKey, record] of Object.entries(days || {})) {
    if (dateKey.startsWith(prefix) && record && record.checkedInAt) {
      attendanceDays += 1;
      earnedPieces += Number(record.pieces) || 0;
    }
  }
  return { attendanceDays: attendanceDays, earnedPieces: earnedPieces };
}

function render(state) {
  latestState = state;
  setLiveClock(state);

  const current = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth(), 1);
  const now = new Date();
  const monthSummary = current.getFullYear() === now.getFullYear() &&
    current.getMonth() === now.getMonth()
    ? state.month
    : getVisibleMonthSummary(state.days, current.getFullYear(), current.getMonth());

  elements.monthAttendance.textContent = monthSummary.attendanceDays + '일';
  elements.monthPieces.textContent = monthSummary.earnedPieces + ' 피스';
  renderCalendar();
  renderLiveActivity();

  if (!elements.actionMessage.classList.contains('success')) {
    elements.actionMessage.textContent = getTrackingMessage(state.tracker.reason);
  }
}

async function refresh() {
  if (isRefreshing) return;
  isRefreshing = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    if (!response || !response.ok) throw new Error('상태를 불러오지 못했습니다.');
    render(response);
  } catch (error) {
    elements.trackingStatus.textContent = '연결 오류';
    elements.progressCopy.textContent = '확장 프로그램을 새로고침한 뒤 다시 시도해 주세요.';
    elements.actionMessage.textContent = error.message;
  } finally {
    isRefreshing = false;
  }
}

attendancePopupPort.onMessage.addListener((message) => {
  if (message && message.type === 'TRACKER_STATE' && message.state) {
    // 유휴/탭/창 상태가 바뀌면 최신 추적 상태로 시계 기준점을 다시 잡습니다.
    render(message.state);
  }
});

elements.checkinButton.addEventListener('click', async () => {
  elements.checkinButton.disabled = true;
  elements.actionMessage.textContent = '출석을 기록하고 있습니다.';
  try {
    const response = await chrome.runtime.sendMessage({ type: 'CHECK_IN' });
    if (response && response.ok) {
      render(response.state);
      elements.actionMessage.textContent = '+' + response.pieces + ' 피스 출석 기록 완료';
      elements.actionMessage.classList.add('success');
    } else if (response && response.reason === 'already-checked-in') {
      elements.actionMessage.textContent = '오늘은 이미 출석했습니다.';
      await refresh();
    } else if (response && response.reason === 'not-enough-activity') {
      elements.actionMessage.textContent = '출석 기준 활동시간을 먼저 채워주세요.';
      await refresh();
    } else {
      elements.actionMessage.textContent = '출석을 처리하지 못했습니다. 다시 시도해 주세요.';
      await refresh();
    }
  } catch (error) {
    elements.actionMessage.textContent = '출석 요청에 실패했습니다.';
    await refresh();
  }
});

elements.prevMonth.addEventListener('click', () => {
  visibleMonth.setMonth(visibleMonth.getMonth() - 1);
  if (latestState) render(latestState);
});

elements.nextMonth.addEventListener('click', () => {
  visibleMonth.setMonth(visibleMonth.getMonth() + 1);
  if (latestState) render(latestState);
});

function animationFrame() {
  renderLiveActivity();
  requestAnimationFrame(animationFrame);
}

refresh();
// 화면은 브라우저의 실제 페인트 주기에 맞춰 갱신하고,
// 경과시간은 performance.now()로 계산해 초 단위 누적 오차를 방지합니다.
requestAnimationFrame(animationFrame);
// 달력과 서버 저장 데이터는 기존처럼 30초마다 동기화합니다.
setInterval(refresh, 30000);
