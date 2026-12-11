import { test } from 'node:test';
import assert from 'node:assert/strict';
const F = '../supabase/functions/autofix/';
const { loadConfig } = await import(F + 'config.mjs');
const { analyze, consensus } = await import(F + 'analyze.mjs');
const { runAutofix, undoFix, applyProposed } = await import(F + 'engine.mjs');
const { addDays } = await import(F + 'time.mjs');

const cfg = { ...loadConfig({}), ntfyTopic: '' };

// in-memory equivalent of the Supabase tables
function memStore() {
  const s = { runs: [], fixes: [], reviews: [] };
  return {
    s,
    createRun: async (r) => { s.runs.push({ ...r, id: 'run' + s.runs.length, status: 'running' }); return 'run' + (s.runs.length - 1); },
    finishRun: async (id, p) => Object.assign(s.runs.find((r) => r.id === id), p),
    saveResults: async (runId, date, fixes, reviews) => { s.fixes.push(...fixes.map((f) => ({ ...f, runId }))); s.reviews.push(...reviews.map((r) => ({ ...r, runId }))); },
  };
}
const D = '2026-12-10';
let sid = 1;
const sh = (emp, date, i, o, extra = {}) => ({ id: String(sid++), employee_id: emp, date, clock_in: i, clock_out: o, workable: true, ...extra });
const fullDay = (emp, date, bs = '12:00', be = '12:30', end = '16:00') => [sh(emp, date, '08:00', bs), sh(emp, date, be, end)];

function world(todayShifts, extraEmployees = []) {
  const team = ['1', '2', '3', '4', '5', '6', '7', ...extraEmployees];
  const employees = team.map((id) => ({ id, full_name: `Emp ${id}` }));
  const membersByTeam = new Map([['T1', new Set(team)]]);
  const teamsByEmployee = new Map(team.map((id) => [id, [{ id: 'T1', name: 'Cuisine' }]]));
  const shifts = [];
  // history: 4 weeks, everyone does full days except part-timer 7 (mornings)
  for (let i = 1; i <= 28; i++) {
    const d = addDays(D, -i);
    for (const e of ['1', '2', '3', '4', '5', '6']) shifts.push(...fullDay(e, d));
    shifts.push(sh('7', d, '08:00', '12:00'));
  }
  // today: colleagues 4,5,6 normal (12:05 break start variation, 15:55 end variation)
  shifts.push(...fullDay('4', D), ...fullDay('5', D, '12:05', '12:35', '16:05'), ...fullDay('6', D, '12:00', '12:30', '15:55'));
  shifts.push(...todayShifts);
  return { date: D, employees, membersByTeam, teamsByEmployee, shifts, leaves: [], cfg };
}

test('consensus finds the dense cluster and its share', () => {
  const c = consensus([960, 965, 955, 1080, 700], 10);
  assert.equal(c.count, 3);
  assert.equal(c.n, 5);
  assert.equal(c.value, 960);
});

test('forgotten clock-out is closed at the team end time', () => {
  const { fixes, reviews } = analyze(world([sh('1', D, '08:00', '12:00'), sh('1', D, '12:30', null)]));
  const f = fixes.find((x) => x.employeeId === '1');
  assert.equal(f.type, 'FORGOT_OUT');
  assert.equal(f.ops[0].after.clock_out, '16:00');
  assert.ok(!reviews.some((r) => r.employeeId === '1'));
});

test('no return after break → afternoon segment created from team break length + end', () => {
  const { fixes } = analyze(world([sh('2', D, '08:00', '12:02')]));
  const f = fixes.find((x) => x.employeeId === '2');
  assert.equal(f.type, 'NO_BREAK_RETURN');
  assert.equal(f.ops[0].op, 'create');
  assert.equal(f.ops[0].fields.clock_in, '12:30');
  assert.equal(f.ops[0].fields.clock_out, '16:00');
});

test('part-timer who always leaves at noon is left alone', () => {
  const { fixes, reviews } = analyze(world([sh('7', D, '08:00', '12:00')]));
  assert.ok(!fixes.some((x) => x.employeeId === '7'));
  assert.ok(!reviews.some((x) => x.employeeId === '7'));
});

test('3-minute break aligned to the team 30-minute break', () => {
  const { fixes } = analyze(world([sh('3', D, '08:00', '12:00'), sh('3', D, '12:03', '16:00')]));
  const f = fixes.find((x) => x.employeeId === '3');
  assert.equal(f.type, 'SHORT_BREAK');
  assert.equal(f.ops[0].after.clock_in, '12:30');
});

test('no consensus → manual review, no fix', () => {
  const w = world([sh('1', D, '08:00', '12:00'), sh('1', D, '12:30', null)]);
  // colleagues end at wildly different times today and there is no usable history
  w.shifts = w.shifts.filter((s) => s.date === D && !['4', '5', '6'].includes(s.employee_id));
  w.shifts.push(...fullDay('4', D, '12:00', '12:30', '14:00'), ...fullDay('5', D, '12:00', '12:30', '16:00'), ...fullDay('6', D, '12:00', '12:30', '18:00'));
  const { fixes, reviews } = analyze(w);
  assert.ok(!fixes.some((x) => x.employeeId === '1'));
  assert.equal(reviews.find((x) => x.employeeId === '1').type, 'FORGOT_OUT');
});

test('fewer than MIN_PEERS colleagues today → falls back to same-weekday history', () => {
  const w = world([sh('1', D, '08:00', '12:00'), sh('1', D, '12:30', null)]);
  w.shifts = w.shifts.filter((s) => !(s.date === D && ['4', '5', '6'].includes(s.employee_id)));
  const f = analyze(w).fixes.find((x) => x.employeeId === '1');
  assert.match(f.basis, /historique/);
  assert.equal(f.ops[0].after.clock_out, '16:00');
});

test('double badge and leave days are never auto-corrected', () => {
  const w = world([sh('1', D, '08:00', '12:00'), sh('1', D, '12:00', '16:00'), sh('2', D, '08:00', null)]);
  w.leaves = [{ employee_id: '2', start_on: D, finish_on: D }];
  const { fixes, reviews } = analyze(w);
  assert.ok(!fixes.some((x) => ['1', '2'].includes(x.employeeId)));
  assert.equal(reviews.find((x) => x.employeeId === '1').type, 'DOUBLE_TAP');
  assert.equal(reviews.find((x) => x.employeeId === '2').type, 'FORGOT_OUT');
});

test('ISO datetimes are read and written back in the same style', () => {
  const iso = (t) => `${D}T${t}:00+01:00`;
  const w = world([sh('1', D, iso('08:00'), iso('12:00')), sh('1', D, iso('12:30'), null)]);
  const f = analyze(w).fixes.find((x) => x.employeeId === '1');
  assert.equal(f.ops[0].after.clock_out, `${D}T16:00:00+01:00`);
});

// ── end-to-end with a fake Factorial client ──
function fakeClient(w) {
  const calls = [];
  const byId = new Map(w.shifts.map((s) => [s.id, { ...s }]));
  return {
    calls,
    employees: async () => w.employees,
    teams: async () => [{ id: 'T1', name: 'Cuisine', employee_ids: [...w.membersByTeam.get('T1')] }],
    teamMemberships: async () => [],
    shifts: async () => w.shifts,
    leaves: async () => w.leaves,
    getShift: async (id) => ({ data: byId.get(id) }),
    updateShift: async (id, f) => { calls.push(['PUT', id, f]); Object.assign(byId.get(id), f); },
    createShift: async (f) => { calls.push(['POST', f]); return { data: { id: 'new1' } }; },
    deleteShift: async (id) => calls.push(['DELETE', id]),
  };
}

test('dry run writes nothing; live run writes and stores results', async () => {
  const w = world([sh('1', D, '08:00', '12:00'), sh('1', D, '12:30', null), sh('2', D, '08:00', '12:02')]);
  const c1 = fakeClient(w), st1 = memStore();
  const r1 = await runAutofix({ cfg, date: D, dryRun: true, client: c1, store: st1 });
  assert.equal(c1.calls.length, 0);
  assert.equal(r1.fixes.length, 2);
  assert.ok(st1.s.fixes.every((f) => f.status === 'proposed'));
  assert.equal(st1.s.runs[0].status, 'done');

  const c2 = fakeClient(w), st2 = memStore();
  const r2 = await runAutofix({ cfg, date: D, dryRun: false, client: c2, store: st2 });
  assert.equal(r2.applied.filter((a) => a.ok).length, 2);
  assert.deepEqual(c2.calls.map((c) => c[0]).sort(), ['POST', 'PUT']);
  assert.match(c2.calls.find((c) => c[0] === 'PUT')[2].observations, /Auto-corrigé/);
  assert.ok(st2.s.fixes.every((f) => f.status === 'applied'));

  // undo restores the edited shift and deletes the created one
  for (const f of st2.s.fixes) assert.ok((await undoFix({ client: c2, fix: f })).ok);
  assert.ok(c2.calls.some((c) => c[0] === 'DELETE' && c[1] === 'new1'));
  const restore = c2.calls.filter((c) => c[0] === 'PUT').at(-1)[2];
  assert.equal(restore.clock_out, null);
});

test('a proposed (test-mode) fix can be applied later from the dashboard', async () => {
  const w = world([sh('1', D, '08:00', '12:00'), sh('1', D, '12:30', null)]);
  const c = fakeClient(w), st = memStore();
  await runAutofix({ cfg, date: D, dryRun: true, client: c, store: st });
  const res = await applyProposed({ client: c, fix: st.s.fixes[0] });
  assert.equal(res[0].done, true);
  assert.equal(c.calls[0][2].clock_out, '16:00');
});

test('circuit breaker: too many fixes → nothing applied', async () => {
  const w = world([sh('1', D, '08:00', '12:00'), sh('1', D, '12:30', null), sh('2', D, '08:00', '12:02')]);
  const c = fakeClient(w);
  const r = await runAutofix({ cfg: { ...cfg, maxFixesPerRun: 1 }, date: D, dryRun: false, client: c, store: memStore() });
  assert.equal(c.calls.length, 0);
  assert.match(r.errors[0], /limite/);
});

test('refuses to touch today or future', async () => {
  await assert.rejects(runAutofix({ cfg, date: '2999-01-01', client: fakeClient(world([])), store: memStore() }), /jours passés/);
});
