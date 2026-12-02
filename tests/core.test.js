const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../lib/attendance-core.js');

function localTimestamp(year, monthIndex, day, hour, minute, second) {
  return new Date(year, monthIndex, day, hour || 0, minute || 0, second || 0).getTime();
}

test('local date key follows the computer local calendar date', () => {
  const timestamp = localTimestamp(2026, 11, 2, 13, 5, 0);
  assert.equal(core.getLocalDateKey(timestamp), '2026-12-02');
});

test('popup focus does not pause tracking on the active Zeta tab', () => {
  assert.equal(core.isWindowEligibleForTracking(false, false, true), true);
});

test('tracking still pauses when Chrome window is minimized', () => {
  assert.equal(core.isWindowEligibleForTracking(true, true, true), false);
  assert.equal(core.isWindowEligibleForTracking(false, true, false), false);
});

test('tracking requires browser focus when the check-in popup is closed', () => {
  assert.equal(core.isWindowEligibleForTracking(true, false, false), true);
  assert.equal(core.isWindowEligibleForTracking(false, false, false), false);
});

test('live popup display advances by whole seconds between background checkpoints', () => {
  const checkpoint = localTimestamp(2026, 11, 2, 12, 0, 0);
  assert.equal(core.getLiveActiveSeconds(42, checkpoint, checkpoint + 1000, true), 43);
  assert.equal(core.getLiveActiveSeconds(42, checkpoint, checkpoint + 5000, true), 47);
});

test('live popup display does not advance while tracking is paused', () => {
  const checkpoint = localTimestamp(2026, 11, 2, 12, 0, 0);
  assert.equal(core.getLiveActiveSeconds(42, checkpoint, checkpoint + 5000, false), 42);
});

test('live popup display starts from midnight when checkpoint belongs to previous day', () => {
  const previousDay = localTimestamp(2026, 11, 1, 23, 59, 30);
  const todayStart = localTimestamp(2026, 11, 2, 0, 0, 0);
  assert.equal(core.getLiveActiveSeconds(0, previousDay, todayStart + 3000, true), 3);
});

test('active time is split at local midnight', () => {
  const days = {};
  const start = localTimestamp(2026, 11, 1, 23, 59, 0);
  const end = localTimestamp(2026, 11, 2, 0, 1, 0);

  core.addIntervalByLocalDay(days, start, end);

  assert.equal(days['2026-12-01'].activeSeconds, 60);
  assert.equal(days['2026-12-02'].activeSeconds, 60);
});

test('multiple short sessions accumulate toward the daily threshold', () => {
  const days = {};
  const dayStart = localTimestamp(2026, 11, 2, 10, 0, 0);

  core.addIntervalByLocalDay(days, dayStart, dayStart + 120000);
  core.addIntervalByLocalDay(days, dayStart + 300000, dayStart + 480000);

  const status = core.getDailyStatus(days, dayStart, 300);
  assert.equal(status.activeSeconds, 300);
  assert.equal(status.canCheckIn, true);
});

test('attendance cannot be claimed before five active minutes', () => {
  const days = {};
  const timestamp = localTimestamp(2026, 11, 2, 12, 0, 0);
  core.addIntervalByLocalDay(days, timestamp, timestamp + 299000);

  const result = core.claimAttendance(days, timestamp + 299000, 300, 1);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not-enough-activity');
});

test('attendance can be claimed once after the threshold', () => {
  const days = {};
  const timestamp = localTimestamp(2026, 11, 2, 12, 0, 0);
  core.addIntervalByLocalDay(days, timestamp, timestamp + 300000);

  const first = core.claimAttendance(days, timestamp + 300000, 300, 1);
  const second = core.claimAttendance(days, timestamp + 301000, 300, 1);

  assert.equal(first.ok, true);
  assert.equal(first.pieces, 1);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'already-checked-in');
});

test('a new local date has a separate attendance opportunity', () => {
  const days = {};
  const firstDay = localTimestamp(2026, 11, 2, 12, 0, 0);
  const nextDay = localTimestamp(2026, 11, 3, 12, 0, 0);

  core.addIntervalByLocalDay(days, firstDay, firstDay + 300000);
  core.claimAttendance(days, firstDay + 300000, 300, 1);
  core.addIntervalByLocalDay(days, nextDay, nextDay + 300000);

  const nextDayStatus = core.getDailyStatus(days, nextDay + 300000, 300);
  assert.equal(nextDayStatus.checkedIn, false);
  assert.equal(nextDayStatus.canCheckIn, true);
});

test('monthly summary counts only dates with a completed check-in', () => {
  const days = {};
  const firstDay = localTimestamp(2026, 11, 2, 9, 0, 0);
  const secondDay = localTimestamp(2026, 11, 3, 9, 0, 0);

  core.addIntervalByLocalDay(days, firstDay, firstDay + 300000);
  core.claimAttendance(days, firstDay + 300000, 300, 1);
  core.addIntervalByLocalDay(days, secondDay, secondDay + 120000);

  const summary = core.getMonthSummary(days, 2026, 11);
  assert.equal(summary.attendanceDays, 1);
  assert.equal(summary.earnedPieces, 1);
  assert.equal(summary.activeSeconds, 420);
});

test('popup loads the attendance core library before popup.js', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'popup.html'), 'utf8');
  const coreScriptIndex = html.indexOf('<script src="lib/attendance-core.js"></script>');
  const popupScriptIndex = html.indexOf('<script src="popup.js"></script>');

  assert.notEqual(coreScriptIndex, -1, 'attendance core script must be included');
  assert.notEqual(popupScriptIndex, -1, 'popup script must be included');
  assert.ok(coreScriptIndex < popupScriptIndex, 'attendance core must load before popup.js');
});


test('monotonic elapsed time is displayed from actual elapsed milliseconds', () => {
  assert.equal(core.getLiveActiveSecondsFromElapsed(12, 1000, true), 13);
  assert.equal(core.getLiveActiveSecondsFromElapsed(12, 2000, true), 14);
  assert.equal(core.getLiveActiveSecondsFromElapsed(12, 2500, true), 14.5);
});

test('monotonic elapsed time does not increase when tracking is paused', () => {
  assert.equal(core.getLiveActiveSecondsFromElapsed(12, 5000, false), 12);
});

test('popup uses animation frames instead of a one-second interval for its live timer', () => {
  const popup = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  assert.ok(popup.includes('requestAnimationFrame(animationFrame)'));
  assert.equal(popup.includes('setInterval(renderLiveActivity, 1000)'), false);
});


test('stored daily activity stops accumulating after the five-minute attendance threshold', () => {
  const days = {};
  const start = localTimestamp(2026, 11, 2, 12, 0, 0);

  core.addIntervalByLocalDay(days, start, start + 240000);
  core.addIntervalByLocalDay(days, start + 240000, start + 600000);

  assert.equal(days['2026-12-02'].activeSeconds, 300);
  assert.equal(core.getDailyStatus(days, start + 600000, 300).activeSeconds, 300);
});

test('live timer remains at five minutes after the attendance threshold', () => {
  const checkpoint = localTimestamp(2026, 11, 2, 12, 0, 0);
  assert.equal(core.getLiveActiveSeconds(290, checkpoint, checkpoint + 20000, true), 300);
  assert.equal(core.getLiveActiveSecondsFromElapsed(299, 5000, true), 300);
});

test('legacy daily activity values above the threshold are presented as five minutes', () => {
  const days = {
    '2026-12-02': {
      activeSeconds: 999,
      checkedInAt: null,
      pieces: 0
    }
  };
  const status = core.getDailyStatus(days, localTimestamp(2026, 11, 2, 14, 0, 0), 300);
  assert.equal(status.activeSeconds, 300);
  assert.equal(status.progressPercent, 100);
  assert.equal(status.canCheckIn, true);
});


test('popup hides internal tracking explanations from users', () => {
  const popup = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'popup.html'), 'utf8');

  assert.equal(popup.includes('getTrackingMessage'), false);
  assert.equal(popup.includes('출석 창을 열어두셔도'), false);
  assert.equal(popup.includes('키보드나 마우스 입력이 2분간 없어'), false);
  assert.equal(html.includes('오늘도 제타와 함께해 주셔서 감사합니다'), false);
  assert.equal(html.includes('피스는 실제로 지급되지 않으며, 보상 기록만 표시됩니다.'), false);
});
