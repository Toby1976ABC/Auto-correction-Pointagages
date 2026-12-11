// Defaults. The live values come from the `autofix_settings` table (editable in
// the dashboard) and are merged on top of these at each run.

export const DEFAULTS = {
  apiVersion: '2026-10-01', // Factorial supports each quarterly version for 1 year
  apiBase: 'https://api.factorialhr.com',
  dryRun: true, // test mode: notify what WOULD change, write nothing
  timezone: 'Europe/Paris',
  rules: { forgottenClockOut: true, missingBreakReturn: true, shortBreak: true },
  consensusShare: 0.5, // ≥ 50 % of comparable colleagues must agree
  minPeers: 3,
  toleranceMin: 10,
  sameSlotMin: 45,
  breakStartToleranceMin: 20,
  minBreakGapMin: 2,
  roundToMin: 5,
  historyDays: 28,
  maxFixesPerRun: 25,
  excludedTeams: [],
  excludedEmployeeIds: [],
  ntfyServer: 'https://ntfy.sh',
  ntfyTopic: '',
  ntfyToken: '',
  dashboardUrl: '',
};

export function loadConfig(overrides = {}) {
  const o = overrides || {};
  const cfg = { ...DEFAULTS, ...o, rules: { ...DEFAULTS.rules, ...(o.rules || {}) } };
  cfg.excludedTeams = (cfg.excludedTeams || []).map((s) => String(s).toLowerCase());
  cfg.excludedEmployeeIds = (cfg.excludedEmployeeIds || []).map(String);
  cfg.ntfyServer = String(cfg.ntfyServer || DEFAULTS.ntfyServer).replace(/\/$/, '');
  return cfg;
}
