// NTFY notifications (https://docs.ntfy.sh/publish/). Uses JSON publishing so
// French accents in titles work (HTTP headers are ASCII-only).

import { hhmm } from './time.mjs';

const LABEL = {
  FORGOT_OUT: 'Sortie oubliée',
  NO_BREAK_RETURN: 'Pas de reprise après pause',
  SHORT_BREAK: 'Pause trop courte',
  OVERLAP: 'Chevauchement',
  ORDER: 'Ordre entrée/sortie',
  DOUBLE_TAP: 'Double badge',
};

export function formatRun({ date, fixes, reviews, applied, dryRun, errors = [] }) {
  const done = applied.filter((a) => a.ok);
  const failed = applied.filter((a) => !a.ok);
  const fr = date.split('-').reverse().join('/');
  const lines = [];

  if (fixes.length) {
    lines.push(dryRun ? '🧪 Corrections proposées (mode test, rien n’a été modifié) :' : '✅ Corrigé automatiquement :');
    for (const f of (dryRun ? fixes : done.map((a) => a.fix))) {
      lines.push(`• ${f.name} — ${f.summary}`);
      lines.push(`   ↳ ${f.team}, ${f.basis}, consensus ${f.evidence}`);
    }
  }
  if (failed.length) {
    lines.push('', '⚠️ Échec d’application :');
    for (const a of failed) lines.push(`• ${a.fix.name} — ${a.fix.summary} : ${a.error}`);
  }
  if (reviews.length) {
    lines.push('', `👀 À vérifier manuellement (${reviews.length}) :`);
    for (const r of reviews.slice(0, 15)) lines.push(`• ${r.name} — ${LABEL[r.type] || r.type} : ${r.reason}`);
    if (reviews.length > 15) lines.push(`… et ${reviews.length - 15} autre(s)`);
  }
  if (errors.length) lines.push('', '❌ Erreurs :', ...errors.map((e) => `• ${e}`));
  if (!lines.length) lines.push('Aucune anomalie détectée. 👍');

  const n = dryRun ? fixes.length : done.length;
  const title = `${dryRun ? '[TEST] ' : ''}Pointages ${fr} : ${n} correction(s) auto, ${reviews.length} à vérifier`;
  const priority = failed.length || errors.length ? 4 : n || reviews.length ? 3 : 2;
  const tags = failed.length || errors.length ? ['warning'] : n ? ['wrench'] : ['white_check_mark'];
  return { title, message: lines.join('\n'), priority, tags };
}

/**
 * @param {any} cfg
 * @param {{title: string, message: string, priority?: number, tags?: string[], actions?: any[]}} msg
 * @param {typeof fetch} [fetchImpl]
 */
export async function sendNtfy(cfg, { title, message, priority = 3, tags = [], actions = [] }, fetchImpl = (...a) => fetch(...a)) {
  if (!cfg.ntfyTopic) {
    console.log('[ntfy] NTFY_TOPIC not set — notification skipped:\n' + title + '\n' + message);
    return { skipped: true };
  }
  const headers = { 'content-type': 'application/json' };
  if (cfg.ntfyToken) headers.authorization = `Bearer ${cfg.ntfyToken}`;
  // cfg.ntfyFetch lets the Edge Function send through the database (see index.ts)
  const send = cfg.ntfyFetch || fetchImpl;
  const res = await send(cfg.ntfyServer + '/', {
    method: 'POST',
    headers,
    // ntfy caps messages at 4096 bytes; trim politely
    body: JSON.stringify({ topic: cfg.ntfyTopic, title, message: message.slice(0, 3900), priority, tags, actions }),
  });
  if (!res.ok) throw new Error(`ntfy ${res.status}: ${await res.text().catch(() => '')}`);
  return { ok: true };
}

export { hhmm };
