# cabane-pointages-autofix

Every morning this service checks **yesterday's** Factorial clock-ins. It fixes clocking mistakes automatically when the employee's team clearly shows what should have happened, and sends an NTFY notification. Melissa, Hélène and Pauline review everything in a web dashboard that needs a username and password.

```
pg_cron (06:15 Paris) ─► Edge Function "autofix" ─► Factorial API (2026-10-01)
                                   │
                                   ├─► tables autofix_* (Supabase)  ◄── dashboard (docs/index.html, GitHub Pages)
                                   └─► NTFY (sent from the database, like the maintenance app)
```

Supabase project: **toby.wright@cabaneetcie.fr's Project** (`imshktitkfqtszpuwcwf`). Every table and function is prefixed `autofix_`, so the HR and maintenance apps in that project are never touched.

## The rule: "≥ 50 % of the team did the same"

For an employee with an anomaly on day D:

1. **Comparable colleagues** are members of the same Factorial team who had a *clean* day on D and started within ±45 min of the employee.
2. If fewer than 3 colleagues match, the service falls back to the **same weekday over the last 28 days**.
3. If **≥ 50 %** of those colleagues share the same value (within ±10 min), that value is applied. If not, the anomaly goes to **"À vérifier"**.

| Anomaly | Automatic fix |
|---|---|
| Forgotten clock-out | Clock-out set to the team's usual end time |
| No clock-in after the break | Afternoon segment added: break length and end time taken from the team |
| Break much shorter than the team's | Return time moved to stop time + team break length |
| Double badge, overlap, out-before-in, declared absence | **Never** fixed automatically, only reported |

**Safety rails:**

- Part-timers who usually leave at that time are left alone.
- If more than 25 fixes are found in one day, nothing is applied and you get an alert.
- If a shift was edited by hand in the meantime, it is skipped.
- Every fixed shift gets `Auto-corrigé (consensus équipe)` in its Factorial observations.
- Every change can be undone from the dashboard.
- Requests refused by Factorial's API-version retirement (HTTP 410) are retried automatically.

## Dashboard

`docs/index.html` is served by GitHub Pages. Sign in with a **username** (`melissa`, `helene`, `pauline`) or an email address, plus a password.

| Tab | What you can do |
|---|---|
| Corrections | See each fix. **Appliquer** / **Écarter** a test-mode proposal, or **Annuler** an applied fix |
| À vérifier | Anomalies with no team consensus. Add a note and **Marquer traité** |
| Passages | History of each daily run |
| Lancer un jour | Analyse any past day, in test or real mode |
| Réglages | Test/real mode, thresholds, rules, excluded teams, NTFY topic, test notification |

Accounts (table `autofix_staff`):

| Username | Supabase Auth account | Status |
|---|---|---|
| helene | helene@cabaneetcie.fr | already exists (maintenance app); same password |
| pauline | pauline@gmao.cabane | already exists (maintenance app); same password |
| melissa | melissa@pointages.cabane | **to create**: Supabase → Authentication → Add user → *Create new user*, tick *Auto Confirm* |

To add someone later:

```sql
insert into autofix_staff (username, email, display_name) values ('prenom', 'their@email', 'Prénom');
```

## One-time setup

1. **Factorial key:** Supabase → Edge Functions → Secrets → add `FACTORIAL_API_KEY`. Create the key in Factorial → Paramètres → Configuration avancée → Clés API, from an admin account.
2. **Melissa's account:** create it as described above.
3. **GitHub Pages:** in the repo, go to Settings → Pages → *Deploy from a branch* → `main` / `/docs`. Then paste the Pages URL into Réglages → *Lien du tableau de bord*, so the notifications get an "Ouvrir" button.
4. **NTFY:** subscribe to the topic shown in Réglages (`cabaneetcie-pointages-…`) in the NTFY app.
5. Leave **test mode** on for about a week. Check the proposals, then switch Réglages → Mode → *Réel*.

## Repo layout

```
supabase/functions/autofix/   Edge Function (Deno) — analyze.mjs is pure logic, engine.mjs orchestrates
supabase/migrations/          tables, access rules, pg_cron schedule
docs/index.html               dashboard (single file, supabase-js)
test/                         13 scenario tests:  npm test
```

To redeploy after a change:

```bash
supabase functions deploy autofix --no-verify-jwt --project-ref imshktitkfqtszpuwcwf
```

Bump `apiVersion` in `config.mjs` about every 6 months, since Factorial supports each quarterly version for one year.
