import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeMark, evaluateStudentAttendance } from '../src/core/attendance.js';
import { createDatabase, seedDevStaff } from '../src/db/client.js';
import { createEmailProvider } from '../src/email/provider.js';
import { createAttendanceService } from '../src/services/sync-service.js';

test('normalizeMark handles canonical marks, shorthand, whitespace, blank, and invalid values', () => {
  assert.equal(normalizeMark('Present'), 'Present');
  assert.equal(normalizeMark(' p '), 'Present');
  assert.equal(normalizeMark('Late'), 'Late');
  assert.equal(normalizeMark('L'), 'Late');
  assert.equal(normalizeMark('Excused'), 'Excused');
  assert.equal(normalizeMark('e'), 'Excused');
  assert.equal(normalizeMark('Absent'), 'Absent');
  assert.equal(normalizeMark('A'), 'Absent');
  assert.equal(normalizeMark(''), 'Not recorded');
  assert.equal(normalizeMark('   '), 'Not recorded');
  assert.equal(normalizeMark(null), 'Not recorded');
  assert.equal(normalizeMark('Medical?'), 'Invalid');
});

test('evaluateStudentAttendance counts only Held + Absent and records { col_index, title, session_date }', () => {
  const sessions = [
    { col_index: 2, title: 'Orientation', session_date: '2026-10-01', state: 'Held' },
    { col_index: 3, title: 'Git & GitHub', session_date: '2026-10-08', state: 'Held' },
    { col_index: 4, title: 'HTTP & REST', session_date: '2026-10-15', state: 'Held' },
  ];
  const marks = new Map([
    [2, 'Absent'],
    [3, 'Present'],
    [4, 'A'],
  ]);

  const res = evaluateStudentAttendance(sessions, marks);
  assert.equal(res.absence_count, 2);
  assert.equal(res.held_sessions_count, 3);
  assert.equal(res.present_count, 1);
  assert.deepEqual(res.missed_sessions, [
    { col_index: 2, title: 'Orientation', session_date: '2026-10-01' },
    { col_index: 4, title: 'HTTP & REST', session_date: '2026-10-15' },
  ]);
});

test('evaluateStudentAttendance treats Present, Late, and Excused as 0 absences', () => {
  const sessions = [
    { col_index: 2, title: 'S1', session_date: '2026-10-01', state: 'Held' },
    { col_index: 3, title: 'S2', session_date: '2026-10-08', state: 'Held' },
    { col_index: 4, title: 'S3', session_date: '2026-10-15', state: 'Held' },
  ];
  const res = evaluateStudentAttendance(sessions, {
    2: 'Present',
    3: 'Late',
    4: 'Excused',
  });

  assert.equal(res.absence_count, 0);
  assert.equal(res.present_count, 1);
  assert.equal(res.late_count, 1);
  assert.equal(res.excused_count, 1);
  assert.equal(res.missing_count, 0);
  assert.deepEqual(res.missed_sessions, []);
  assert.deepEqual(res.missing_records, []);
});

test('evaluateStudentAttendance records blank Held cells as Not recorded in missing_records with 0 absences', () => {
  const sessions = [
    { col_index: 2, title: 'S1', session_date: '2026-10-01', state: 'Held' },
    { col_index: 3, title: 'S2', session_date: '2026-10-08', state: 'Held' },
  ];
  const res = evaluateStudentAttendance(sessions, [
    { col_index: 2, raw_mark: '' },
    { col_index: 3, raw_mark: 'Present' },
  ]);

  assert.equal(res.absence_count, 0);
  assert.equal(res.missing_count, 1);
  assert.equal(res.present_count, 1);
  assert.deepEqual(res.missing_records, [
    { col_index: 2, title: 'S1', session_date: '2026-10-01' },
  ]);
  assert.equal(res.marks[0].normalized_mark, 'Not recorded');
});

test('evaluateStudentAttendance skips Planned and Cancelled sessions completely even with Absent or blank', () => {
  const sessions = [
    { col_index: 2, title: 'Held Session', session_date: '2026-10-01', state: 'Held' },
    { col_index: 3, title: 'Planned Session', session_date: '2026-10-08', state: 'Planned' },
    { col_index: 4, title: 'Planned Blank', session_date: '2026-10-15', state: 'Planned' },
    { col_index: 5, title: 'Cancelled Absent', session_date: '2026-10-22', state: 'Cancelled' },
    { col_index: 6, title: 'Cancelled Blank', session_date: '2026-10-29', state: 'Cancelled' },
  ];
  const res = evaluateStudentAttendance(sessions, {
    2: 'Present',
    3: 'Absent',
    4: '',
    5: 'Absent',
    6: '',
  });

  assert.equal(res.held_sessions_count, 1);
  assert.equal(res.absence_count, 0);
  assert.equal(res.missing_count, 0);
  assert.equal(res.present_count, 1);
  assert.deepEqual(res.missed_sessions, []);
  assert.deepEqual(res.missing_records, []);
  assert.equal(res.marks.length, 5);
});

function buildTrackCsv({ sessions, rows }) {
  const lines = [
    'GDG AASTMT Attendance',
    '',
    '',
    '',
    '',
    ['', '', ...sessions.map((s) => s.title), ''].join(','),
    ['', '', ...sessions.map((s) => s.date), ''].join(','),
    ['', '', ...sessions.map((s) => s.state), ''].join(','),
    '',
    ['Student ID', 'Full Name', ...sessions.map((s, i) => `S${i + 1}`), 'Session boundary'].join(','),
    ...rows.map((r) => [r.code, r.name, ...r.marks, ''].join(',')),
  ];
  return lines.join('\n');
}

test('attendance counts remain isolated per student, per track, and per attendance period in PGlite', async () => {
  const db = await createDatabase();
  try {
    const userIds = await seedDevStaff(db);
    const opsActor = { user_id: userIds.get('ops@gdg.test'), role: 'operations' };
    const emailProvider = createEmailProvider({ mode: 'memory_test' });
    const service = createAttendanceService({ db, emailProvider });

    const tracks = (await db.query(`select id, slug from public.tracks`)).rows;
    const fullStack = tracks.find((t) => t.slug === 'full-stack');
    const flutter = await service.createTrack(opsActor, {
      name: 'Flutter',
      sheetGid: '222222',
      enabled: true,
    });

    const period2026 = await service.getActivePeriod();

    // Sync Full Stack in Period 2026 with two students having different counts
    const fullStack2026Csv = buildTrackCsv({
      sessions: [
        { title: 'FS-1', date: '2026-10-01', state: 'Held' },
        { title: 'FS-2', date: '2026-10-08', state: 'Held' },
      ],
      rows: [
        { code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent'] },
        { code: '00009', name: 'Omar Hassan', marks: ['Present', 'Absent'] },
      ],
    });
    await service.syncTrack({ actor: opsActor, trackId: fullStack.id, source: 'csv', csvText: fullStack2026Csv });

    // Sync Flutter in Period 2026 for the same student 00412 with 0 absences
    const flutter2026Csv = buildTrackCsv({
      sessions: [
        { title: 'FL-1', date: '2026-10-02', state: 'Held' },
        { title: 'FL-2', date: '2026-10-09', state: 'Held' },
      ],
      rows: [
        { code: '00412', name: 'Sara Ahmed', marks: ['Present', 'Late'] },
      ],
    });
    await service.syncTrack({ actor: opsActor, trackId: flutter.id, source: 'csv', csvText: flutter2026Csv });

    // Switch active attendance period to 2027 and sync Full Stack with 1 absence for 00412
    await db.transaction(async (client) => {
      await client.query(`update public.attendance_periods set is_active = false where id = $1`, [period2026.id]);
      await client.query(`insert into public.attendance_periods (name, is_active) values ('2027', true)`);
    });
    const period2027 = await service.getActivePeriod();
    assert.notEqual(period2027.id, period2026.id);

    const fullStack2027Csv = buildTrackCsv({
      sessions: [
        { title: 'FS-2027-1', date: '2027-02-01', state: 'Held' },
      ],
      rows: [
        { code: '00412', name: 'Sara Ahmed', marks: ['Absent'] },
      ],
    });
    await service.syncTrack({ actor: opsActor, trackId: fullStack.id, source: 'csv', csvText: fullStack2027Csv });

    // Verify per-student isolation in Full Stack 2026
    const fs2026 = await service.getTrackAttendance(fullStack.id, { periodId: period2026.id });
    const saraFs2026 = fs2026.students.find((s) => s.student_code === '00412');
    const omarFs2026 = fs2026.students.find((s) => s.student_code === '00009');
    assert.equal(saraFs2026.absence_count, 2);
    assert.equal(omarFs2026.absence_count, 1);

    // Verify per-track isolation in Flutter 2026
    const fl2026 = await service.getTrackAttendance(flutter.id, { periodId: period2026.id });
    const saraFl2026 = fl2026.students.find((s) => s.student_code === '00412');
    assert.equal(saraFl2026.absence_count, 0);
    assert.equal(saraFl2026.present_count, 1);
    assert.equal(saraFl2026.late_count, 1);

    // Verify per-period isolation in Full Stack 2027 vs 2026
    const fs2027 = await service.getTrackAttendance(fullStack.id, { periodId: period2027.id });
    const saraFs2027 = fs2027.students.find((s) => s.student_code === '00412');
    assert.equal(saraFs2027.absence_count, 1);
    assert.equal(fs2027.students.length, 1);

    // Confirm 2026 state was not overwritten by 2027 sync
    const fs2026After = await service.getTrackAttendance(fullStack.id, { periodId: period2026.id });
    assert.equal(fs2026After.students.find((s) => s.student_code === '00412').absence_count, 2);
  } finally {
    await db.close();
  }
});
