// One run: fetch Factorial → analyse → apply (unless test mode) → save → NTFY.
// Storage is injected (`store`) so the same code runs in the Edge Function
// (Supabase tables) and in the unit tests (in-memory).

import { analyze } from './analyze.mjs';
import { formatRun, sendNtfy } from './ntfy.mjs';
import { localDate, addDays } from './time.mjs';

const AUTO_NOTE = 'Auto-corrigé (consensus équipe)';
const shiftOf = (r) => r?.data ?? r;

export async function buildTeamIndex(client) {
  const teams = await client.teams();
  const membersByTeam = new Map();
  for (const t of teams) membersByTeam.set(String(t.id), new Set((t.employee_ids || []).map(String)));
  if (![...membersByTeam.values()].some((s) => s.size)) {
    for (const m of await client.teamMemberships().catch(() => [])) {
      const k = String(m.team_id);
      if (!membersByTeam.has(k)) membersByTeam.set(k, new Set());
      membersByTeam.get(k).add(String(m.employee_id));
    }
  }
  const teamsByEmployee = new Map();
  for (const t of teams) {
    for (const e of membersByTeam.get(String(t.id)) || []) {
      if (!teamsByEmployee.has(e)) teamsByEmployee.set(e, []);
      teamsByEmployee.get(e).push({ id: String(t.id), name: t.name });
    }
  }
  return { teamsByEmployee, membersByTeam };
}

async function applyFix(client, fix) {
  const results = [];
  for (const op of fix.ops) {
    if (op.op === 'update') {
      const cur = shiftOf(await client.getShift(op.id));
      // someone fixed it by hand in the meantime → don't overwrite
      const unchanged = Object.entries(op.before).every(([k, v]) => (cur?.[k] ?? null) === (v ?? null));
      if (!unchanged) throw new Error('pointage modifié entre-temps, ignoré');
      const obs = cur?.observations;
      await client.updateShift(op.id, { ...op.after, observations: obs ? `${obs} | ${AUTO_NOTE}` : AUTO_NOTE });
      results.push({ ...op, done: true, beforeObservations: obs ?? null });
    } else if (op.op === 'create') {
      const created = shiftOf(await client.createShift({ ...op.fields, observations: AUTO_NOTE }));
      results.push({ ...op, done: true, createdId: created?.id ?? null });
    }
  }
  return results;
}

/**
 * @param {object} p
 * @param {any} p.cfg
 * @param {string} [p.date]     YYYY-MM-DD, default yesterday (Europe/Paris)
 * @param {boolean} [p.dryRun]
 * @param {any} p.client     FactorialClient-like
 * @param {any} p.store      see test/ for the in-memory implementation
 * @param {string} [p.trigger]  'cron' | 'manual'
 * @param {string} [p.by]       who triggered it
 * @param {boolean} [p.notify]
 * @param {string|null} [p.runId]  existing run row to fill in
 * @param {any} [p.log]
 */
export async function runAutofix({ cfg, date, dryRun = cfg.dryRun, client, store, trigger = 'cron', by = null, notify = true, runId = null, log = console }) {
  const today = localDate(cfg.timezone, 0);
  date ||= localDate(cfg.timezone, -1);
  if (date >= today) throw new Error(`Refus de corriger le ${date} : seuls les jours passés sont corrigés.`);

  runId ||= await store.createRun({ work_date: date, dry_run: dryRun, trigger, triggered_by: by });
  const errors = [];
  try {
    const [employees, teamIdx, shifts, leaves] = await Promise.all([
      client.employees(),
      buildTeamIndex(client),
      client.shifts(addDays(date, -cfg.historyDays), date),
      client.leaves(date, date).catch((e) => { errors.push(`Absences non lues : ${e.message}`); return []; }),
    ]);

    const { fixes, reviews } = analyze({ date, employees, ...teamIdx, shifts, leaves, cfg });

    let toApply = fixes;
    if (fixes.length > cfg.maxFixesPerRun) {
      errors.push(`${fixes.length} corrections détectées > limite ${cfg.maxFixesPerRun} : rien n’a été appliqué (bug Factorial global ?)`);
      toApply = [];
    }

    const applied = [];
    for (const fix of fixes) {
      let row = { ...fix, status: 'proposed', results: null, error: null };
      if (!dryRun && toApply.includes(fix)) {
        try {
          row = { ...row, status: 'applied', results: await applyFix(client, fix) };
          applied.push({ fix, ok: true });
        } catch (e) {
          row = { ...row, status: 'failed', error: e.message };
          applied.push({ fix, ok: false, error: e.message });
        }
      }
      fix._row = row;
    }

    await store.saveResults(runId, date, fixes.map((f) => f._row), reviews);
    const stats = { fixes: fixes.length, applied: applied.filter((a) => a.ok).length, failed: applied.filter((a) => !a.ok).length, reviews: reviews.length, errors };
    await store.finishRun(runId, { status: 'done', stats });

    if (notify) {
      const msg = formatRun({ date, fixes: dryRun ? fixes : toApply, reviews, applied, dryRun, errors });
      const actions = cfg.dashboardUrl ? [{ action: 'view', label: 'Ouvrir le tableau de bord', url: cfg.dashboardUrl, clear: true }] : [];
      await sendNtfy(cfg, { ...msg, actions }).catch((e) => log.error?.('[ntfy] ' + e.message));
    }
    return { runId, date, dryRun, fixes, reviews, applied, errors };
  } catch (e) {
    await store.finishRun(runId, { status: 'error', error: String(e.message || e) }).catch(() => {});
    if (notify) await sendNtfy(cfg, { title: `Pointages ${date} : échec du contrôle automatique`, message: String(e.message || e), priority: 4, tags: ['rotating_light'] }).catch(() => {});
    throw e;
  }
}

/** Revert one applied fix: created shifts deleted, edited fields restored. */
export async function undoFix({ client, fix }) {
  if (fix.status !== 'applied') throw new Error(`correction non annulable (statut : ${fix.status})`);
  const errors = [];
  for (const r of [...(fix.results || [])].reverse()) {
    try {
      if (r.op === 'create' && r.createdId) await client.deleteShift(r.createdId);
      if (r.op === 'update') await client.updateShift(r.id, { ...r.before, observations: r.beforeObservations ?? '' });
    } catch (e) {
      errors.push(e.message);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Apply a fix that was only proposed (test mode) — "Appliquer" button in the dashboard. */
export async function applyProposed({ client, fix }) {
  if (fix.status !== 'proposed') throw new Error(`correction non applicable (statut : ${fix.status})`);
  return applyFix(client, fix);
}
