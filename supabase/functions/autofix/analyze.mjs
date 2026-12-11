// Pure analysis engine: no network, no side effects → fully unit-testable.
//
// Idea: an anomaly is corrected automatically only when the employee's
// comparable colleagues (same team, same shift slot) agree. "Agree" means at
// least `consensusShare` (default 50 %) of them have the same value within
// ±`toleranceMin`, computed on at least `minPeers` colleagues. Otherwise the
// anomaly is only reported for manual review.

import { toMin, fromMin, hhmm, round, weekday, addDays } from './time.mjs';

// ─────────────────────────── day model ───────────────────────────

/** Build { work:[{id,in,out,raw}], breaks:[...] } for one employee-day. */
export function buildDay(shifts, dateStr, tz) {
  const segs = shifts
    .map((s) => ({
      id: s.id,
      in: toMin(s.clock_in, s.date || dateStr, tz),
      out: toMin(s.clock_out, s.date || dateStr, tz),
      workable: s.workable !== false,
      raw: s,
    }))
    .filter((s) => s.in !== null)
    .sort((a, b) => a.in - b.in);
  return { work: segs.filter((s) => s.workable), breaks: segs.filter((s) => !s.workable) };
}

/** Features of a clean day, or null if the day itself has an anomaly. */
export function dayFeatures(day, cfg) {
  const w = day.work;
  if (!w.length) return null;
  if (day.breaks.some((b) => b.out === null)) return null;
  for (let i = 0; i < w.length; i++) {
    if (w[i].out === null || w[i].out <= w[i].in) return null;
    if (i > 0 && w[i].in - w[i - 1].out < cfg.minBreakGapMin) return null; // overlap / double tap
  }
  const gaps = [];
  for (let i = 1; i < w.length; i++) gaps.push({ start: w[i - 1].out, len: w[i].in - w[i - 1].out });
  // explicit non-workable break shifts count too
  for (const b of day.breaks) gaps.push({ start: b.in, len: b.out - b.in });
  gaps.sort((a, b) => a.start - b.start);
  return { start: w[0].in, end: w[w.length - 1].out, firstBreak: gaps[0] || null, hasBreak: gaps.length > 0 };
}

// ─────────────────────────── consensus ───────────────────────────

/**
 * Densest cluster of values within ±tol. Returns {value, share, n, count}.
 * value = median of the cluster (stable against outliers).
 */
export function consensus(values, tol) {
  const v = values.filter((x) => x !== null && x !== undefined).sort((a, b) => a - b);
  if (!v.length) return { value: null, share: 0, n: 0, count: 0 };
  let best = [];
  for (const c of v) {
    const cluster = v.filter((x) => Math.abs(x - c) <= tol);
    if (cluster.length > best.length) best = cluster;
  }
  const value = best[Math.floor((best.length - 1) / 2)];
  return { value, share: best.length / v.length, n: v.length, count: best.length };
}

const ok = (c, cfg) => c.n >= cfg.minPeers && c.share >= cfg.consensusShare;
const pct = (c) => `${c.count}/${c.n} (${Math.round(c.share * 100)} %)`;

// ─────────────────────────── main ───────────────────────────

/**
 * @param {object} p
 * @param {string} p.date              target day YYYY-MM-DD
 * @param {Array}  p.employees         [{id, full_name}]
 * @param {Map}    p.teamsByEmployee   employeeId → [{id, name}]
 * @param {Map}    p.membersByTeam     teamId → Set(employeeId)
 * @param {Array}  p.shifts            shifts covering [date - historyDays, date]
 * @param {Array}  p.leaves            leaves overlapping date
 * @param {object} p.cfg
 * @returns {{fixes: Array, reviews: Array}}
 */
export function analyze({ date, employees, teamsByEmployee, membersByTeam, shifts, leaves = [], cfg }) {
  const tz = cfg.timezone;
  const nameOf = new Map(employees.map((e) => [String(e.id), e.full_name || `${e.first_name || ''} ${e.last_name || ''}`.trim() || `#${e.id}`]));
  const activeIds = new Set(employees.map((e) => String(e.id)));

  // index shifts by employee|date
  const byKey = new Map();
  for (const s of shifts) {
    const d = s.date || s.reference_date;
    const k = `${s.employee_id}|${d}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(s);
  }
  const dayCache = new Map();
  const getDay = (emp, d) => {
    const k = `${emp}|${d}`;
    if (!dayCache.has(k)) dayCache.set(k, buildDay(byKey.get(k) || [], d, tz));
    return dayCache.get(k);
  };
  const featCache = new Map();
  const getFeat = (emp, d) => {
    const k = `${emp}|${d}`;
    if (!featCache.has(k)) featCache.set(k, dayFeatures(getDay(emp, d), cfg));
    return featCache.get(k);
  };

  const onLeave = new Set();
  for (const l of leaves) {
    const from = l.start_on, to = l.finish_on || l.start_on;
    if (from && from <= date && (!to || to >= date)) onLeave.add(String(l.employee_id));
  }

  /** Comparable colleagues' features: same team, same slot. Same day first, then same weekday history. */
  function peerSample(empId, startMin) {
    const teams = (teamsByEmployee.get(empId) || []).filter((t) => !cfg.excludedTeams.includes(String(t.name).toLowerCase()));
    if (!teams.length) return null;
    const inSlot = (f) => f && Math.abs(f.start - startMin) <= cfg.sameSlotMin;
    let best = null;
    for (const t of teams) {
      const members = [...(membersByTeam.get(String(t.id)) || [])].filter((m) => m !== empId && activeIds.has(m));
      const sameDay = members.map((m) => getFeat(m, date)).filter(inSlot);
      if (!best || sameDay.length > best.feats.length) best = { team: t, feats: sameDay, basis: 'même jour' };
    }
    if (best.feats.length >= cfg.minPeers) return best;
    // fallback: same weekday over history window
    const wd = weekday(date);
    for (const t of teams) {
      const members = [...(membersByTeam.get(String(t.id)) || [])].filter((m) => m !== empId && activeIds.has(m));
      const feats = [];
      for (let i = 7; i <= cfg.historyDays; i += 7) {
        const d = addDays(date, -i);
        if (weekday(d) !== wd) continue;
        for (const m of members) {
          const f = getFeat(m, d);
          if (inSlot(f)) feats.push(f);
        }
      }
      if (feats.length > best.feats.length) best = { team: t, feats, basis: `historique ${cfg.historyDays} j (même jour de semaine)` };
    }
    return best;
  }

  const fixes = [];
  const reviews = [];
  const review = (empId, type, reason) => reviews.push({ type, employeeId: empId, name: nameOf.get(empId) || `#${empId}`, date, reason });

  for (const empId of activeIds) {
    if (cfg.excludedEmployeeIds.includes(empId)) continue;
    const day = getDay(empId, date);
    const w = day.work;
    if (!w.length) continue;
    const name = nameOf.get(empId) || `#${empId}`;

    // ── structural problems → always manual ──
    const openIdx = w.map((s, i) => (s.out === null ? i : -1)).filter((i) => i >= 0);
    if (openIdx.some((i) => i !== w.length - 1)) { review(empId, 'OVERLAP', 'Pointage ouvert suivi d’un autre pointage'); continue; }
    if (w.some((s) => s.out !== null && s.out <= s.in)) { review(empId, 'ORDER', 'Sortie avant ou égale à l’entrée (inversion ?)'); continue; }
    let dbl = false;
    for (let i = 1; i < w.length; i++) if (w[i - 1].out !== null && w[i].in - w[i - 1].out < cfg.minBreakGapMin) dbl = true;
    if (dbl) { review(empId, 'DOUBLE_TAP', 'Deux pointages collés/chevauchants (double badge ?)'); continue; }

    const openBreak = day.breaks.find((b) => b.out === null);
    const last = w[w.length - 1];
    const forgotOut = last.out === null;

    const peers = peerSample(empId, w[0].in);
    const ctx = () => (peers ? `${peers.team.name} · ${peers.basis}` : 'aucune équipe');

    // ── A. Forgotten clock-out ──
    if (forgotOut && !openBreak) {
      if (onLeave.has(empId)) { review(empId, 'FORGOT_OUT', 'Sortie manquante (absence déclarée ce jour)'); continue; }
      const c = consensus((peers?.feats || []).map((f) => f.end), cfg.toleranceMin);
      if (!cfg.rules.forgottenClockOut || !ok(c, cfg) || c.value <= last.in + 30) {
        review(empId, 'FORGOT_OUT', `Sortie manquante — pas de consensus équipe (${c.n ? pct(c) : '0 collègue'}, ${ctx()})`);
        continue;
      }
      const newOut = round(c.value, cfg.roundToMin);
      fixes.push({
        type: 'FORGOT_OUT', employeeId: empId, name, date, team: peers.team.name, basis: peers.basis,
        evidence: pct(c),
        summary: `Sortie manquante → ${hhmm(newOut)} (fin habituelle de l’équipe)`,
        ops: [{ op: 'update', id: last.id, before: { clock_out: last.raw.clock_out ?? null }, after: { clock_out: fromMin(newOut, date, tz, last.raw.clock_in) } }],
      });
      continue;
    }

    // ── B. Missing return after break ──
    // (a) explicit break still open, or (b) day ends right at the team's usual break time
    const breakStarts = consensus((peers?.feats || []).filter((f) => f.firstBreak).map((f) => f.firstBreak.start), cfg.toleranceMin);
    const breakLens = consensus((peers?.feats || []).filter((f) => f.firstBreak).map((f) => f.firstBreak.len), cfg.toleranceMin);
    const ends = consensus((peers?.feats || []).map((f) => f.end), cfg.toleranceMin);
    const shareWithBreak = peers?.feats.length ? peers.feats.filter((f) => f.hasBreak).length / peers.feats.length : 0;

    const stopAt = openBreak ? openBreak.in : last.out;
    const looksLikeBreakNoReturn =
      openBreak ||
      (w.length === 1 && breakStarts.value !== null && Math.abs(stopAt - breakStarts.value) <= cfg.breakStartToleranceMin &&
        ends.value !== null && ends.value - stopAt >= 60);

    // Guard for part-timers: if this employee *usually* stops around this time, it's not an error.
    const ownHistory = [];
    for (let i = 1; i <= cfg.historyDays; i++) {
      const f = getFeat(empId, addDays(date, -i));
      if (f) ownHistory.push(f);
    }
    const usuallyStopsHere = ownHistory.length > 0 &&
      ownHistory.filter((f) => Math.abs(f.end - stopAt) <= cfg.toleranceMin * 2).length / ownHistory.length >= 0.3;

    if (looksLikeBreakNoReturn && !openBreak && usuallyStopsHere) continue; // normal short day for them

    if (looksLikeBreakNoReturn) {
      const why = [];
      if (!openBreak && ownHistory.length < 3) why.push('trop peu d’historique pour ce salarié');
      if (onLeave.has(empId)) why.push('absence déclarée ce jour');
      if (!cfg.rules.missingBreakReturn) why.push('règle désactivée');
      if (shareWithBreak < cfg.consensusShare) why.push(`peu de collègues prennent une pause (${Math.round(shareWithBreak * 100)} %)`);
      if (!ok(breakLens, cfg)) why.push(`durée de pause non consensuelle (${breakLens.n ? pct(breakLens) : '0'})`);
      if (!ok(ends, cfg)) why.push(`heure de fin non consensuelle (${ends.n ? pct(ends) : '0'})`);
      const resume = breakLens.value !== null ? round(stopAt + breakLens.value, cfg.roundToMin) : null;
      const end = ends.value !== null ? round(ends.value, cfg.roundToMin) : null;
      if (resume !== null && end !== null && end - resume < 30) why.push('reprise trop proche de la fin');
      if (why.length) {
        review(empId, 'NO_BREAK_RETURN', `Pas de reprise après pause à ${hhmm(stopAt)} — ${why.join(', ')} (${ctx()})`);
        continue;
      }
      const ops = [];
      if (openBreak) {
        ops.push({ op: 'update', id: openBreak.id, before: { clock_out: openBreak.raw.clock_out ?? null }, after: { clock_out: fromMin(resume, date, tz, openBreak.raw.clock_in) } });
      }
      ops.push({
        op: 'create',
        fields: {
          employee_id: Number(empId) || empId, date, reference_date: date,
          clock_in: fromMin(resume, date, tz, last.raw.clock_in), clock_out: fromMin(end, date, tz, last.raw.clock_in),
          workable: true,
        },
      });
      fixes.push({
        type: 'NO_BREAK_RETURN', employeeId: empId, name, date, team: peers.team.name, basis: peers.basis,
        evidence: `pause ${pct(breakLens)}, fin ${pct(ends)}`,
        summary: `Pas de reprise après pause → ajout ${hhmm(resume)}–${hhmm(end)} (pause ${breakLens.value} min, fin équipe)`,
        ops,
      });
      continue;
    }
    if (openBreak) continue; // handled above

    // ── C. Break shorter than the team's (e.g. 3 min instead of 15) ──
    if (w.length >= 2 && cfg.rules.shortBreak) {
      for (let i = 1; i < w.length; i++) {
        const gapStart = w[i - 1].out, gap = w[i].in - gapStart;
        if (!ok(breakLens, cfg) || !ok(breakStarts, cfg)) break;
        if (Math.abs(gapStart - breakStarts.value) > cfg.breakStartToleranceMin) continue;
        if (gap >= breakLens.value - cfg.toleranceMin) continue;
        const newIn = gapStart + breakLens.value;
        if (newIn >= (w[i].out ?? Infinity) - 15) { review(empId, 'SHORT_BREAK', `Pause de ${gap} min (équipe : ${breakLens.value} min) — segment suivant trop court pour corriger`); break; }
        fixes.push({
          type: 'SHORT_BREAK', employeeId: empId, name, date, team: peers.team.name, basis: peers.basis,
          evidence: pct(breakLens),
          summary: `Pause de ${gap} min → ${breakLens.value} min (reprise ${hhmm(w[i].in)} → ${hhmm(newIn)})`,
          ops: [{ op: 'update', id: w[i].id, before: { clock_in: w[i].raw.clock_in }, after: { clock_in: fromMin(newIn, date, tz, w[i].raw.clock_in) } }],
        });
        break;
      }
    }
  }

  return { fixes, reviews };
}
