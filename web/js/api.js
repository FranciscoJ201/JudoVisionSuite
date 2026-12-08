/**
 * api.js – thin client for the local Python backend.
 *
 * Every request carries the per-launch session token that the server injects
 * into index.html. URLs used directly by <video>/<img> elements get the token
 * as a query parameter (``?t=``) because those elements cannot send headers.
 */

const TOKEN = document.querySelector('meta[name="suite-token"]').content;

/**
 * Parse a fetch Response, throwing an Error with the backend's message on failure.
 * @param {Response} res - Fetch response.
 * @returns {Promise<any>} Parsed JSON body.
 */
async function handle(res) {
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON body */ }
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

/**
 * GET a JSON endpoint.
 * @param {string} path - API path, e.g. "/api/models".
 * @param {Object<string,string|number>} [params] - Query parameters.
 * @returns {Promise<any>} Parsed JSON.
 */
export async function get(path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(path + (qs ? `?${qs}` : ''), { headers: { 'X-Suite-Token': TOKEN } });
  return handle(res);
}

/**
 * POST JSON to an endpoint.
 * @param {string} path - API path.
 * @param {Object} [body] - JSON body.
 * @returns {Promise<any>} Parsed JSON.
 */
export async function post(path, body = {}) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Suite-Token': TOKEN },
    body: JSON.stringify(body),
  });
  return handle(res);
}

/**
 * Build a URL with the token in the query string (for <video>, <img>, links).
 * @param {string} path - API path.
 * @param {Object<string,string|number>} params - Query parameters.
 * @returns {string} URL.
 */
export function url(path, params = {}) {
  return `${path}?${new URLSearchParams({ ...params, t: TOKEN }).toString()}`;
}

/** URL that streams a video with range support. @param {string} p absolute path */
export const videoUrl = (p) => url('/api/video/stream', { path: p });
/** URL of one exact frame as JPEG. @param {string} p path @param {number} idx frame */
export const frameUrl = (p, idx, q = 90) => url('/api/video/frame', { path: p, idx, q });
/** URL to open/download a file produced by the suite. */
export const fileUrl = (p, download = false) => url('/api/file', { path: p, download: download ? 1 : 0 });

/**
 * Poll a background job until it finishes.
 * @param {string} jobId - Job id returned by a start endpoint.
 * @param {(job:Object)=>void} [onUpdate] - Called with the job state on every poll.
 * @param {number} [intervalMs=700] - Poll interval.
 * @returns {Promise<Object>} Final job state (status done | error | cancelled).
 */
export async function waitJob(jobId, onUpdate, intervalMs = 700) {
  for (;;) {
    const job = await get(`/api/jobs/${jobId}`, { tail: 20 });
    if (onUpdate) onUpdate(job);
    if (!['queued', 'running'].includes(job.status)) return job;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
