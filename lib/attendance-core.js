(function (root) {
  'use strict';

  const DEFAULT_REQUIRED_SECONDS = 5 * 60;
  const DEFAULT_REWARD_PIECES = 1;

  function getLocalDateKey(timestamp) {
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) {
      throw new TypeError('유효하지 않은 날짜입니다.');
    }
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return year + '-' + month + '-' + day;
  }

  function getNextLocalMidnight(timestamp) {
    const date = new Date(timestamp);
    date.setHours(24, 0, 0, 0);
    return date.getTime();
  }

  // 팝업 화면에서 백그라운드의 마지막 체크포인트 이후 시간을 실시간으로 보정합니다.
  // 날짜가 바뀌어도 전날의 시간이 오늘 통계에 섞이지 않도록 자정에서 자릅니다.
  function getLiveActiveSeconds(baseSeconds, lastCheckpointAt, now, isTracking) {
    const base = Math.min(DEFAULT_REQUIRED_SECONDS, Math.max(0, Math.floor(Number(baseSeconds) || 0)));
    const checkpoint = Number(lastCheckpointAt);
    if (!isTracking || !Number.isFinite(checkpoint) || !Number.isFinite(now)) {
      return base;
    }

    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const intervalStart = Math.max(checkpoint, todayStart.getTime());
    if (now <= intervalStart) return base;

    return Math.min(DEFAULT_REQUIRED_SECONDS, base + Math.floor((now - intervalStart) / 1000));
  }

  // performance.now()로 측정한 실제 경과시간을 화면 표시용 초 단위 시간으로 변환합니다.
  // requestAnimationFrame에서 반복 계산하므로 setInterval 지연에 영향을 덜 받습니다.
  function getLiveActiveSecondsFromElapsed(baseSeconds, elapsedMilliseconds, isTracking) {
    const base = Math.min(DEFAULT_REQUIRED_SECONDS, Math.max(0, Number(baseSeconds) || 0));
    if (!isTracking || !Number.isFinite(elapsedMilliseconds) || elapsedMilliseconds <= 0) {
      return base;
    }
    return Math.min(DEFAULT_REQUIRED_SECONDS, base + (elapsedMilliseconds / 1000));
  }

  // 툴바의 출석 팝업이 열린 동안은 팝업 자체의 포커스 때문에
  // Chrome 창의 focused 값이 false로 바뀌어도 제타 탭 추적을 유지합니다.
  // 단, 브라우저 창이 최소화된 상태라면 계속 측정하지 않습니다.
  function isWindowEligibleForTracking(windowFocused, windowMinimized, checkinPopupOpen) {
    if (windowMinimized) return false;
    return Boolean(windowFocused || checkinPopupOpen);
  }

  function getOrCreateDay(days, dateKey) {
    if (!days[dateKey] || typeof days[dateKey] !== 'object') {
      days[dateKey] = {
        activeSeconds: 0,
        checkedInAt: null,
        pieces: 0
      };
    }

    const record = days[dateKey];
    record.activeSeconds = Math.min(
      DEFAULT_REQUIRED_SECONDS,
      Math.max(0, Number(record.activeSeconds) || 0)
    );
    record.checkedInAt = record.checkedInAt || null;
    record.pieces = Math.max(0, Number(record.pieces) || 0);
    return record;
  }

  function addIntervalByLocalDay(days, startMs, endMs) {
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      return days;
    }

    let cursor = startMs;
    while (cursor < endMs) {
      const nextMidnight = getNextLocalMidnight(cursor);
      const segmentEnd = Math.min(endMs, nextMidnight);
      if (segmentEnd <= cursor) break;

      const seconds = Math.floor((segmentEnd - cursor) / 1000);
      if (seconds > 0) {
        const dateKey = getLocalDateKey(cursor);
        const record = getOrCreateDay(days, dateKey);
        record.activeSeconds = Math.min(
          DEFAULT_REQUIRED_SECONDS,
          record.activeSeconds + seconds
        );
      }
      cursor = segmentEnd;
    }
    return days;
  }

  function getDailyStatus(days, timestamp, requiredSeconds) {
    const dateKey = getLocalDateKey(timestamp);
    const record = days && days[dateKey] ? days[dateKey] : {};
    const threshold = Number.isFinite(requiredSeconds) && requiredSeconds > 0
      ? requiredSeconds
      : DEFAULT_REQUIRED_SECONDS;
    const activeSeconds = Math.min(
      threshold,
      Math.max(0, Number(record.activeSeconds) || 0)
    );
    const checkedIn = Boolean(record.checkedInAt);
    return {
      date: dateKey,
      activeSeconds: activeSeconds,
      requiredSeconds: threshold,
      progressPercent: Math.min(100, Math.floor((activeSeconds / threshold) * 100)),
      checkedIn: checkedIn,
      canCheckIn: !checkedIn && activeSeconds >= threshold,
      checkedInAt: record.checkedInAt || null,
      pieces: Math.max(0, Number(record.pieces) || 0)
    };
  }

  function claimAttendance(days, timestamp, requiredSeconds, rewardPieces) {
    const status = getDailyStatus(days, timestamp, requiredSeconds);
    if (status.checkedIn) {
      return { ok: false, reason: 'already-checked-in', date: status.date };
    }
    if (status.activeSeconds < status.requiredSeconds) {
      return {
        ok: false,
        reason: 'not-enough-activity',
        date: status.date,
        remainingSeconds: status.requiredSeconds - status.activeSeconds
      };
    }

    const pieces = Number.isFinite(rewardPieces) && rewardPieces >= 0
      ? rewardPieces
      : DEFAULT_REWARD_PIECES;
    const record = getOrCreateDay(days, status.date);
    record.checkedInAt = new Date(timestamp).toISOString();
    record.pieces = pieces;
    return { ok: true, date: status.date, pieces: pieces };
  }

  function getMonthSummary(days, year, monthIndex) {
    const prefix = String(year) + '-' + String(monthIndex + 1).padStart(2, '0') + '-';
    let attendanceDays = 0;
    let earnedPieces = 0;
    let activeSeconds = 0;

    for (const [dateKey, record] of Object.entries(days || {})) {
      if (!dateKey.startsWith(prefix) || !record || !record.checkedInAt) continue;
      attendanceDays += 1;
      earnedPieces += Math.max(0, Number(record.pieces) || 0);
    }

    for (const [dateKey, record] of Object.entries(days || {})) {
      if (dateKey.startsWith(prefix) && record) {
        activeSeconds += Math.max(0, Number(record.activeSeconds) || 0);
      }
    }

    return {
      attendanceDays: attendanceDays,
      earnedPieces: earnedPieces,
      activeSeconds: activeSeconds
    };
  }

  const api = {
    DEFAULT_REQUIRED_SECONDS,
    DEFAULT_REWARD_PIECES,
    getLocalDateKey,
    getNextLocalMidnight,
    getLiveActiveSeconds,
    getLiveActiveSecondsFromElapsed,
    isWindowEligibleForTracking,
    addIntervalByLocalDay,
    getDailyStatus,
    claimAttendance,
    getMonthSummary
  };

  root.ZetaAttendanceCore = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
