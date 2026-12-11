// Edge Function "autofix"
//   • called every morning by pg_cron (header x-autofix-cron)
//   • called by the dashboard with the logged-in user's token (staff only)
//
// POST body: { action: 'run', date?: 'YYYY-MM-DD', dry?: boolean }
//            { action: 'apply' | 'undo' | 'dismiss', fixId }
//            { action: 'status' } | { action: 'test_ntfy' }

import { createClient } from 'npm:@supabase/supabase-js@2';
import { loadConfig } from './config.mjs';
import { FactorialClient } from './factorial.mjs';
import { runAutofix, undoFix, applyProposed } from './engine.mjs';
import { sendNtfy } from './ntfy.mjs';
import { localDate } from './time.mjs';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } });

async function getCfg() {
  const { data } = await admin.from('autofix_settings').select('config').eq('id', 1).single();
  const cfg: any = loadConfig(data?.config || {});
  cfg.apiKey = Deno.env.get('FACTORIAL_API_KEY') || '';
  // ntfy.sh limits shared server IPs: an account token (secret NTFY_TOKEN) lifts that limit
  cfg.ntfyToken = Deno.env.get('NTFY_TOKEN') || cfg.ntfyToken || '';
  // Send NTFY from the database (pg_net, own IP) — ntfy.sh rate-limits the shared Edge IPs.
  cfg.ntfyFetch = async (url: string, init: any) => {
    const { authorization } = init.headers || {};
    const { error } = await admin.rpc('autofix_ntfy', { p_url: url, p_body: JSON.parse(init.body), p_headers: authorization ? { authorization } : {} });
    return { ok: !error, text: async () => error?.message || '' };
  };
  return cfg;
}

function factorial(cfg: any) {
  if (!cfg.apiKey) throw new Error('Clé API Factorial absente : ajoutez le secret FACTORIAL_API_KEY (Supabase → Edge Functions → Secrets).');
  return new FactorialClient(cfg);
}

// Supabase-backed store used by the engine
const store = {
  async createRun(r: any) {
    const { data, error } = await admin.from('autofix_runs').insert(r).select('id').single();
    if (error) throw error;
    return data.id;
  },
  async finishRun(id: string, p: any) {
    await admin.from('autofix_runs').update({ ...p, finished_at: new Date().toISOString() }).eq('id', id);
  },
  async saveResults(runId: string, date: string, fixes: any[], reviews: any[]) {
    // a new run for the same day replaces earlier proposals / open items
    await admin.from('autofix_fixes').delete().eq('work_date', date).eq('status', 'proposed').neq('run_id', runId);
    await admin.from('autofix_reviews').delete().eq('work_date', date).eq('handled', false).neq('run_id', runId);
    const { data: done } = await admin.from('autofix_reviews').select('employee_id,type').eq('work_date', date).eq('handled', true);
    const handled = new Set((done || []).map((r: any) => `${r.employee_id}|${r.type}`));

    if (fixes.length) {
      const { error } = await admin.from('autofix_fixes').insert(fixes.map((f) => ({
        run_id: runId, work_date: date, employee_id: String(f.employeeId), employee_name: f.name, team: f.team,
        type: f.type, summary: f.summary, basis: f.basis, evidence: f.evidence, ops: f.ops,
        results: f.results, status: f.status, error: f.error,
      })));
      if (error) throw error;
    }
    const rows = reviews.filter((r) => !handled.has(`${r.employeeId}|${r.type}`)).map((r) => ({
      run_id: runId, work_date: date, employee_id: String(r.employeeId), employee_name: r.name, type: r.type, reason: r.reason,
    }));
    if (rows.length) {
      const { error } = await admin.from('autofix_reviews').insert(rows);
      if (error) throw error;
    }
  },
};

async function whoIs(req: Request): Promise<{ kind: 'cron' | 'user'; name: string } | null> {
  const cronSecret = req.headers.get('x-autofix-cron');
  if (cronSecret) {
    const { data } = await admin.rpc('autofix_check_cron_secret', { p_secret: cronSecret });
    return data === true ? { kind: 'cron', name: 'planification' } : null;
  }
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const { data: u } = await admin.auth.getUser(token);
  const email = u?.user?.email;
  if (!email) return null;
  const { data: staff } = await admin.from('autofix_staff').select('username,display_name').ilike('email', email).maybeSingle();
  return staff ? { kind: 'user', name: staff.display_name || staff.username } : null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  const who = await whoIs(req);
  if (!who) return json({ error: 'non autorisé' }, 401);
  const body = await req.json().catch(() => ({}));
  const action = body.action || 'run';

  try {
    const cfg = await getCfg();

    if (action === 'status') {
      return json({ factorialKey: !!cfg.apiKey, ntfyToken: !!cfg.ntfyToken, apiVersion: cfg.apiVersion, ntfyTopic: cfg.ntfyTopic, dryRun: cfg.dryRun, user: who.name });
    }

    if (action === 'test_ntfy') {
      await sendNtfy(cfg, { title: 'Pointages : notification de test', message: `Envoyée par ${who.name}. Les notifications fonctionnent. 👍`, priority: 2, tags: ['bell'] });
      return json({ ok: true });
    }

    if (action === 'run') {
      const dryRun = typeof body.dry === 'boolean' ? body.dry : cfg.dryRun;
      const date = body.date || localDate(cfg.timezone, -1);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date >= localDate(cfg.timezone, 0)) {
        return json({ error: 'Choisissez un jour passé (aujourd’hui n’est pas terminé).' }, 400);
      }
      const client = factorial(cfg);
      const trigger = who.kind === 'cron' ? 'cron' : 'manual';
      const id = await store.createRun({ work_date: date, dry_run: dryRun, trigger, triggered_by: who.name });
      const task = runAutofix({ cfg, date, dryRun, client, store, trigger, by: who.name, runId: id })
        .catch((e) => console.error('[autofix] run failed', e));
      // @ts-ignore EdgeRuntime is provided by Supabase
      EdgeRuntime.waitUntil(task);
      return json({ runId: id, date, dryRun }, 202);
    }

    if (['apply', 'undo', 'dismiss'].includes(action)) {
      if (who.kind !== 'user') return json({ error: 'action réservée aux utilisateurs' }, 403);
      const { data: fix, error } = await admin.from('autofix_fixes').select('*').eq('id', body.fixId).single();
      if (error || !fix) return json({ error: 'correction introuvable' }, 404);
      const acted = { acted_by: who.name, acted_at: new Date().toISOString() };

      if (action === 'dismiss') {
        if (fix.status !== 'proposed') return json({ error: 'seules les propositions peuvent être écartées' }, 400);
        await admin.from('autofix_fixes').update({ status: 'dismissed', ...acted }).eq('id', fix.id);
        return json({ ok: true });
      }
      const client = factorial(cfg);
      if (action === 'apply') {
        try {
          const results = await applyProposed({ client, fix });
          await admin.from('autofix_fixes').update({ status: 'applied', results, error: null, ...acted }).eq('id', fix.id);
          await sendNtfy(cfg, { title: `Pointages : correction appliquée par ${who.name}`, message: `${fix.employee_name} (${fix.work_date}) — ${fix.summary}`, priority: 2, tags: ['wrench'] }).catch(() => {});
          return json({ ok: true });
        } catch (e) {
          await admin.from('autofix_fixes').update({ error: String((e as Error).message), ...acted }).eq('id', fix.id);
          return json({ error: String((e as Error).message) }, 409);
        }
      }
      // undo
      const res = await undoFix({ client, fix });
      await admin.from('autofix_fixes').update({ status: res.ok ? 'undone' : 'undo_failed', error: res.errors.join(' ; ') || null, ...acted }).eq('id', fix.id);
      await sendNtfy(cfg, {
        title: `Pointages : correction annulée par ${who.name}`,
        message: `${fix.employee_name} (${fix.work_date}) — ${fix.summary}` + (res.ok ? '' : `\n⚠️ Annulation partielle, à reprendre dans Factorial : ${res.errors.join(' ; ')}`),
        priority: res.ok ? 2 : 4, tags: ['leftwards_arrow_with_hook'],
      }).catch(() => {});
      return res.ok ? json({ ok: true }) : json({ error: res.errors.join(' ; ') }, 409);
    }

    return json({ error: `action inconnue : ${action}` }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
