/**
 * common.js – pieces shared by the Behavior Scoring views.
 *
 * - ``fieldsDialog``: a form dialog with text, textarea, number, select and
 *   checkbox fields (ui.js's formDialog only has text / number).
 * - ``fmtTime``: seconds -> "m:ss.mmm" for tables and the player.
 * - ``nowStamp``: local "YYYY-MM-DD HH:MM:SS".
 */
import { h, toast, openModal, closeModal } from '../../ui.js';

/**
 * Form dialog with mixed field types.
 * @param {string} title - Header.
 * @param {{key:string, label:string, type?:'text'|'textarea'|'number'|'select'|'checkbox',
 *          value?:any, options?:{value:string,text:string}[], required?:boolean,
 *          min?:number, max?:number, step?:number, placeholder?:string, help?:string}[]} fields
 * @param {string} [okText='OK'] - Submit button text.
 * @returns {Promise<Object|null>} Values keyed by field key, or null if cancelled.
 */
export async function fieldsDialog(title, fields, okText = 'OK') {
  const inputs = {};
  const grid = h('div.form-grid');
  for (const f of fields) {
    let inp;
    if (f.type === 'textarea') inp = h('textarea', { rows: 3, placeholder: f.placeholder || '' }, f.value ?? '');
    else if (f.type === 'select') {
      inp = h('select', {}, ...(f.options || []).map((o) => h('option', { value: o.value, text: o.text })));
      inp.value = f.value ?? '';
    } else if (f.type === 'checkbox') inp = h('input', { type: 'checkbox', checked: Boolean(f.value) });
    else inp = h('input', { type: f.type || 'text', value: f.value ?? '', placeholder: f.placeholder || '', min: f.min, max: f.max, step: f.step || 'any' });
    inputs[f.key] = inp;
    grid.append(h('label', { text: f.label }), f.help ? h('div', {}, inp, h('div.note', { text: f.help })) : inp);
  }
  const submit = () => {
    const out = {};
    for (const f of fields) {
      const el = inputs[f.key];
      if (f.type === 'checkbox') { out[f.key] = el.checked; continue; }
      const v = (el.value ?? '').trim();
      if (f.required && !v) { toast(`${f.label}: enter a value`, 'warn'); el.focus(); return; }
      if (f.type === 'number') {
        const n = Number(v);
        if (v === '' || Number.isNaN(n) || (f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) {
          toast(`${f.label}: enter a number${f.min !== undefined ? ` from ${f.min}` : ''}${f.max !== undefined ? ` to ${f.max}` : ''}`, 'warn');
          el.focus(); return;
        }
        out[f.key] = n;
      } else out[f.key] = v;
    }
    closeModal(out);
  };
  grid.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') submit(); });
  const res = openModal(title, grid, [h('button.btn', { text: 'Cancel', onclick: () => closeModal(null) }),
    h('button.btn.primary', { text: okText, onclick: submit })]);
  setTimeout(() => inputs[fields[0]?.key]?.focus(), 0);
  return res;
}

/**
 * Seconds as "m:ss.mmm" (or "h:mm:ss.mmm" past an hour).
 * @param {number|null} s - Seconds.
 * @param {number} [digits=3] - Decimals.
 * @returns {string}
 */
export function fmtTime(s, digits = 3) {
  if (s === null || s === undefined || Number.isNaN(s)) return '–';
  const neg = s < 0; s = Math.abs(s);
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  const sec = ss.toFixed(digits).padStart(digits ? digits + 3 : 2, '0');
  return `${neg ? '-' : ''}${hh ? `${hh}:${String(mm).padStart(2, '0')}` : mm}:${sec}`;
}

/** @returns {string} Local time as "YYYY-MM-DD HH:MM:SS". */
export function nowStamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Deep copy of JSON data. @param {any} x @returns {any} */
export const clone = (x) => JSON.parse(JSON.stringify(x));

/** Short random id like the backend's. @returns {string} */
export const uid = () => Math.random().toString(16).slice(2, 10).padEnd(8, '0');
