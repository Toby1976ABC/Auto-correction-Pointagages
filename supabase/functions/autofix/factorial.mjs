// Minimal Factorial API client (versioned v2 "resources" API).
// Retries transient failures — including the HTTP 410 "brownout" Factorial
// returns at random while it retires an old API version.

const RETRY_STATUSES = new Set([408, 410, 425, 429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class FactorialClient {
  constructor({ apiKey, apiVersion, apiBase, fetchImpl = (...a) => fetch(...a), maxRetries = 5, log = console }) {
    if (!apiKey) throw new Error('FACTORIAL_API_KEY is missing');
    this.apiKey = apiKey;
    this.root = `${apiBase}/api/${apiVersion}/resources`;
    this.fetch = fetchImpl;
    this.maxRetries = maxRetries;
    this.log = log;
  }

  async request(method, path, { query, body } = {}) {
    const url = new URL(this.root + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(`${k}[]`, x));
      else url.searchParams.set(k, String(v));
    }
    let lastErr;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const res = await this.fetch(url, {
        method,
        headers: { accept: 'application/json', 'content-type': 'application/json', 'x-api-key': this.apiKey },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.ok) return res.status === 204 ? null : res.json().catch(() => null);
      const text = await res.text().catch(() => '');
      lastErr = new Error(`Factorial ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
      lastErr.status = res.status;
      if (!RETRY_STATUSES.has(res.status) || attempt === this.maxRetries) break;
      const retryAfter = Number(res.headers.get?.('retry-after')) || 0;
      const wait = Math.max(retryAfter * 1000, 500 * 2 ** attempt) + Math.random() * 250;
      this.log.warn?.(`[factorial] ${res.status} on ${path}, retry ${attempt + 1} in ${Math.round(wait)}ms`);
      await sleep(wait);
    }
    throw lastErr;
  }

  /** Cursor pagination: follows meta.end_cursor via after_id until has_next_page=false. */
  async list(path, query = {}) {
    const out = [];
    let after;
    for (let page = 0; page < 200; page++) {
      const json = await this.request('GET', path, { query: { ...query, limit: 100, after_id: after } });
      const data = Array.isArray(json) ? json : json?.data || [];
      out.push(...data);
      const meta = json?.meta;
      if (!meta?.has_next_page || !meta.end_cursor) break;
      after = meta.end_cursor;
    }
    return out;
  }

  employees() {
    return this.list('/employees/employees', { only_active: true });
  }
  teams() {
    return this.list('/teams/teams');
  }
  teamMemberships() {
    return this.list('/teams/memberships');
  }
  shifts(startOn, endOn, employeeIds) {
    return this.list('/attendance/shifts', { start_on: startOn, end_on: endOn, employee_ids: employeeIds });
  }
  leaves(from, to) {
    return this.list('/timeoff/leaves', { from, to, include_pending: true, approved: true });
  }
  getShift(id) {
    return this.request('GET', `/attendance/shifts/${id}`);
  }
  updateShift(id, fields) {
    return this.request('PUT', `/attendance/shifts/${id}`, { body: { id, ...fields } });
  }
  createShift(fields) {
    return this.request('POST', '/attendance/shifts', { body: fields });
  }
  deleteShift(id) {
    return this.request('DELETE', `/attendance/shifts/${id}`);
  }
}
