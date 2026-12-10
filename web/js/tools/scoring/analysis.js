/**
 * analysis.js – Behavior Scoring "Analysis" view.
 *
 * Left: what to analyse (observations, with a quick filter by observation
 * variable; subjects separately or combined; behaviors; how sequences are
 * built). Right: four analyses, computed in Python (scoring_analysis.py):
 *   Summary          counts, durations, rates, % of time, latency + bar chart
 *   Transitions      lag-1 matrix as counts / probabilities / expected /
 *                    adjusted residuals / p-values / Yule's Q (heatmap) and
 *                    a transition diagram
 *   Lag sequential   criterion behavior, lags ±n or a time window; residuals
 *                    per lag (line chart + heatmap)
 *   Clustering       dendrogram + similarity heatmap
 * Every table can be saved as CSV and every chart as PNG.
 */
import * as api from '../../api.js';
import { h, guard, toast, saveAs } from '../../ui.js';
import { barChart, heatmap, networkChart, lineChart, dendrogram } from './charts.js';

const TABS = [['summary', 'Summary'], ['transitions', 'Transitions'], ['lag', 'Lag sequential'], ['clustering', 'Clustering']];
const SIG = 1.96;
const LINE_COLORS = ['#e8604f', '#4da3ff', '#3ccf8e', '#ffb547', '#b37feb', '#2ec4b0', '#ff7eb6', '#c9b458', '#8fd3ff', '#ff9f40'];

/**
 * CSV text from rows (quotes values that need it).
 * @param {string[]} cols - Header.
 * @param {any[][]} rows - Rows.
 * @returns {string}
 */
function toCsv(cols, rows) {
  const q = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols, ...rows].map((r) => r.map(q).join(',')).join('\n') + '\n';
}

export default {
  /**
   * Build the view.
   * @param {HTMLElement} el - Container.
   * @param {Object} shared - Shared scoring state (see index.js).
   * @returns {Object} View instance.
   */
  create(el, shared) {
    let tab = 'summary';
    const results = {};     // per tab: last result (for saving)

    // ------------------------------------------------------------------
    // Selection panel
    // ------------------------------------------------------------------
    const obsList = h('div.sc-an-list');
    const varSel = h('select', { onchange: () => fillVarValues() });
    const valSel = h('select');
    const subjMode = h('select', {}, h('option', { value: 'separate', text: 'Each subject separately' }), h('option', { value: 'combined', text: 'All subjects combined' }));
    const subjList = h('div.sc-an-list');
    const behList = h('div.sc-an-list.tall');
    const optPoints = h('input', { type: 'checkbox', checked: true });
    const optStates = h('input', { type: 'checkbox', checked: true });
    const optCollapse = h('input', { type: 'checkbox' });
    const allNone = (list, on) => list.querySelectorAll('input[type=checkbox]').forEach((b) => { b.checked = on; });
    const side = h('div.side.sc-an-side', {},
      h('h4', { text: 'Observations' }),
      h('div.row', {}, h('button.btn.small', { text: 'All', onclick: () => allNone(obsList, true) }), h('button.btn.small', { text: 'None', onclick: () => allNone(obsList, false) })),
      obsList,
      h('div.note', { text: 'Tick only the observations where a variable has a value:' }),
      h('div.row', {}, varSel, valSel, h('button.btn.small', { text: 'Tick these', onclick: () => tickByVariable() })),
      h('h4', { text: 'Subjects' }), subjMode,
      h('div.row', {}, h('button.btn.small', { text: 'All', onclick: () => allNone(subjList, true) }), h('button.btn.small', { text: 'None', onclick: () => allNone(subjList, false) })),
      subjList,
      h('h4', { text: 'Behaviors' }),
      h('div.row', {}, h('button.btn.small', { text: 'All', onclick: () => allNone(behList, true) }), h('button.btn.small', { text: 'None', onclick: () => allNone(behList, false) })),
      behList,
      h('h4', { text: 'Sequences' }),
      h('label.row', { title: 'Instant behaviors take part in sequences' }, optPoints, 'Point events'),
      h('label.row', { title: 'A state takes part once, at its START' }, optStates, 'State behaviors (at their start)'),
      h('label.row', { title: 'A A B becomes A B; the diagonal of the transition matrix becomes a structural zero' }, optCollapse, 'Collapse immediate repeats'),
      h('div.note', { text: 'Sequences never cross from one observation (or subject, when separate) to another.' }));

    // ------------------------------------------------------------------
    // Main area
    // ------------------------------------------------------------------
    const tabsEl = h('div.sc-an-tabs');
    const params = h('div.sc-an-params');
    const out = h('div.sc-an-out');
    const page = h('div.sc-page.sc-an-page', {}, tabsEl, params, out);
    const empty = h('div.sc-empty-code', {}, h('div', { text: 'Add observations and code some events first.' }));
    el.append(side, page, empty);

    /** Selection sent to Python. @returns {Object} */
    function selection() {
      const checked = (list) => [...list.querySelectorAll('input:checked')].map((b) => b.value);
      const allBoxes = (list) => list.querySelectorAll('input').length;
      const subs = checked(subjList), behs = checked(behList);
      return {
        uids: checked(obsList),
        subjects: subs.length === allBoxes(subjList) ? [] : subs,
        behaviors: behs.length === allBoxes(behList) ? [] : behs,
        subject_mode: subjMode.value, include_points: optPoints.checked, include_states: optStates.checked, collapse: optCollapse.checked,
      };
    }

    /** Rebuild the selection lists from the project. */
    function renderSelection() {
      const eth = shared.ethogram || { subjects: [], behaviors: [], categories: [], variables: [] };
      const prev = (list) => new Set([...list.querySelectorAll('input')].filter((b) => !b.checked).map((b) => b.value));
      const offO = prev(obsList), offS = prev(subjList), offB = prev(behList);
      obsList.replaceChildren(...shared.observations.map((o) => h('label.row', { title: o.description || '' },
        h('input', { type: 'checkbox', value: o.uid, checked: !offO.has(o.uid) }), `${o.name} (${o.events})`)));
      subjList.replaceChildren(...[...eth.subjects.map((s) => s.name), ''].map((s) => h('label.row', {},
        h('input', { type: 'checkbox', value: s, checked: !offS.has(s) }), s || '(no subject)')));
      const cats = Object.fromEntries(eth.categories.map((c) => [c.id, c.name]));
      const groups = {};
      for (const b of eth.behaviors) (groups[cats[b.category] || 'Other'] ||= []).push(b);
      behList.replaceChildren(...Object.entries(groups).flatMap(([cat, list]) => [
        h('div.sc-leg-cat', {}, cat, ' ', h('button.btn.small.ghost', { text: 'only these', onclick: () => {
          behList.querySelectorAll('input').forEach((x) => { x.checked = list.some((b) => b.code === x.value); });
        } })),
        ...list.map((b) => h('label.row', {}, h('input', { type: 'checkbox', value: b.code, checked: !offB.has(b.code) }),
          h('span.sc-dot', { style: { background: b.color } }), b.code))]));
      varSel.replaceChildren(h('option', { value: '', text: 'variable' }), ...eth.variables.map((v) => h('option', { value: v.name, text: v.name })));
      fillVarValues();
      const none = !shared.observations.length;
      empty.hidden = !none; page.hidden = none; side.hidden = none;
    }

    /** Values used for the chosen observation variable. */
    function fillVarValues() {
      const vals = [...new Set(shared.observations.map((o) => o.variables?.[varSel.value]).filter((v) => v !== undefined && v !== ''))].sort();
      valSel.replaceChildren(...vals.map((v) => h('option', { value: v, text: v })));
    }

    /** Tick exactly the observations whose variable has the chosen value. */
    function tickByVariable() {
      if (!varSel.value) { toast('Choose a variable (define them in the Ethogram).', 'warn'); return; }
      const ok = new Set(shared.observations.filter((o) => o.variables?.[varSel.value] === valSel.value).map((o) => o.uid));
      obsList.querySelectorAll('input').forEach((b) => { b.checked = ok.has(b.value); });
      toast(`${ok.size} observation(s) ticked`, 'ok', 2000);
    }

    // ------------------------------------------------------------------
    // Helpers for results
    // ------------------------------------------------------------------
    const behColor = (code) => (shared.ethogram?.behaviors || []).find((b) => b.code === code)?.color;

    /**
     * Run an analysis in Python.
     * @param {string} kind - summary | transitions | lag | clustering.
     * @param {Object} [extra] - Extra parameters.
     * @returns {Promise<Object|null>}
     */
    async function run(kind, extra = {}) {
      await shared.store.flush();
      const sel = selection();
      if (!sel.uids.length) { toast('Tick at least one observation.', 'warn'); return null; }
      out.replaceChildren(h('div.note', { text: 'Computing…' }));
      const r = await guard(() => api.post(`/api/scoring/analysis/${kind}`, { slug: shared.slug, selection: sel, ...extra }));
      if (!r) { out.replaceChildren(); return null; }
      results[kind] = r;
      return r;
    }

    /**
     * A chart block with a "Save PNG" button.
     * @param {string} name - File name stem.
     * @param {(c:HTMLCanvasElement)=>void} draw - Draws the chart.
     * @returns {HTMLElement}
     */
    function chartBlock(name, draw) {
      const c = h('canvas.sc-chart');
      draw(c);
      return h('div.sc-an-block', {}, c, h('div.row', {}, h('button.btn.small', { text: 'Save chart (PNG)', onclick: () => savePng(c, name) })));
    }

    /**
     * An HTML table with a "Save CSV" button.
     * @param {string} name - File name stem.
     * @param {string[]} cols - Header.
     * @param {any[][]} rows - Rows.
     * @param {(i:number,j:number,v:any)=>string} [cls] - Class for a cell.
     * @returns {HTMLElement}
     */
    function tableBlock(name, cols, rows, cls) {
      const fmt = (v) => (v === null || v === undefined ? '–' : typeof v === 'number' ? String(+v.toFixed(4)) : String(v));
      return h('div.sc-an-block', {},
        h('div.sc-an-tablewrap', {}, h('table.sc-table.sc-an-table', {},
          h('thead', {}, h('tr', {}, ...cols.map((c) => h('th', { text: c })))),
          h('tbody', {}, ...rows.map((r, i) => h('tr', {}, ...r.map((v, j) => h('td', { text: fmt(v), class: cls ? cls(i, j, v) : '' }))))))),
        h('div.row', {}, h('button.btn.small', { text: 'Save table (CSV)', onclick: () => saveCsv(name, cols, rows) })));
    }

    /** Warnings from Python. @param {string[]} w @returns {HTMLElement|null} */
    const warnBox = (w) => (w?.length ? h('div.note.warn', {}, ...w.map((x) => h('div', { text: `⚠ ${x}` }))) : null);

    /**
     * Save a CSV through the Save as dialog.
     * @param {string} name - Suggested name.
     * @param {string[]} cols - Header.
     * @param {any[][]} rows - Rows.
     */
    async function saveCsv(name, cols, rows) {
      const outp = await saveAs({ title: 'Save table', kind: 'scoring_analysis_csv', ext: '.csv', defaultDir: `${shared.project.path}/exports`, defaultName: `${name}.csv` });
      if (!outp) return;
      const r = await guard(() => api.post('/api/scoring/save_table', { out_path: outp, text: toCsv(cols, rows), ext: '.csv' }));
      if (r) toast(`Saved ${r.path.split('/').pop()}`, 'ok');
    }

    /**
     * Save a chart as PNG through the Save as dialog.
     * @param {HTMLCanvasElement} c - Chart canvas.
     * @param {string} name - Suggested name.
     */
    async function savePng(c, name) {
      const outp = await saveAs({ title: 'Save chart', kind: 'scoring_analysis_png', ext: '.png', defaultDir: `${shared.project.path}/exports`, defaultName: `${name}.png` });
      if (!outp) return;
      const r = await guard(() => api.post('/api/scoring/save_png', { out_path: outp, data_url: c.toDataURL('image/png') }));
      if (r) toast(`Saved ${r.path.split('/').pop()}`, 'ok');
    }

    // ------------------------------------------------------------------
    // 1. Summary
    // ------------------------------------------------------------------
    const sumMetric = h('select', {}, ...[['4', 'Count'], ['10', 'Rate (per min)'], ['5', 'Total duration (s)'], ['11', '% of observed time'], ['6', 'Mean duration (s)'], ['12', 'Mean latency (s)']]
      .map(([v, t]) => h('option', { value: v, text: t })));

    /** Run and show the summary. */
    async function doSummary() {
      const r = await run('summary');
      if (!r) return;
      const k = Number(sumMetric.value);
      const rows = r.rows.filter((x) => x[k] !== null);
      out.replaceChildren(warnBox(r.warnings) || '',
        h('div.note', { text: `${r.observations} observation(s), ${(r.observed_s / 60).toFixed(2)} min observed in total.` }),
        chartBlock(`summary_${r.columns[k]}`.replace(/\W+/g, '_'), (c) => barChart(c, {
          title: r.columns[k], labels: rows.map((x) => `${x[0]} · ${x[1]}`), values: rows.map((x) => x[k]), colors: rows.map((x) => behColor(x[1])),
        })),
        tableBlock('summary', r.columns, r.rows));
    }

    // ------------------------------------------------------------------
    // 2. Transitions
    // ------------------------------------------------------------------
    const trView = h('select', {}, ...[['probabilities', 'Probabilities (row = from)'], ['counts', 'Counts'], ['residuals', 'Adjusted residuals (z)'],
      ['p_values', 'p-values'], ['yules_q', "Yule's Q"], ['expected', 'Expected counts']].map(([v, t]) => h('option', { value: v, text: t })));
    const trThresh = h('input', { type: 'number', value: 0.2, min: 0, max: 1, step: 0.05, style: { width: '70px' } });
    const trSig = h('input', { type: 'checkbox' });

    /** Run and show the transition analysis. */
    async function doTransitions() {
      const r = await run('transitions');
      if (!r) return;
      showTransitions(r);
    }

    /** @param {Object} r - Transition result. */
    function showTransitions(r) {
      const view = trView.value;
      const B = r.behaviors, n = B.length;
      const sig = (i, j) => r.residuals[i]?.[j] !== null && Math.abs(r.residuals[i][j]) >= SIG;
      const digits = { counts: 0, expected: 2, probabilities: 2, residuals: 2, p_values: 3, yules_q: 2 }[view];
      const edges = [];
      const thr = Number(trThresh.value) || 0;
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
        const p = r.probabilities[i][j];
        if (i === j || p === null || p < thr || (trSig.checked && !(r.residuals[i][j] >= SIG))) continue;
        edges.push({ from: i, to: j, w: p, label: p.toFixed(2) });
      }
      const sizes = B.map((_, i) => r.counts[i].reduce((a, b) => a + b, 0) + r.counts.reduce((a, row) => a + row[i], 0));
      const long = [];
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
        long.push([B[i], B[j], r.counts[i][j], r.probabilities[i][j], r.expected[i][j], r.residuals[i][j], r.p_values[i][j], r.yules_q[i][j]]);
      }
      out.replaceChildren(warnBox(r.warnings) || '',
        h('div.note', { text: `${r.n} transition(s) from ${r.sequences} sequence(s). Rows = behavior before, columns = behavior after. * = |z| ≥ 1.96 (p < .05).` }),
        chartBlock(`transitions_${view}`, (c) => heatmap(c, {
          title: trView.selectedOptions[0].text, rows: B, cols: B, values: r[view], diverging: view === 'residuals' || view === 'yules_q',
          digits, bold: sig, rowTitle: 'from ↓', colTitle: 'to →',
          legend: view === 'residuals' ? 'Red = more often than chance, blue = less often.' : '',
        })),
        chartBlock('transition_diagram', (c) => networkChart(c, {
          title: `Transition diagram (probability ≥ ${thr}${trSig.checked ? ', significant only' : ''})`, nodes: B, colors: B.map(behColor), edges, sizes,
        })),
        tableBlock('transitions', ['From', 'To', 'Count', 'Probability', 'Expected', 'Adjusted residual', 'p', "Yule's Q"], long,
          (i, j) => (j === 5 && long[i][5] !== null && Math.abs(long[i][5]) >= SIG ? 'sig' : '')));
    }

    // ------------------------------------------------------------------
    // 3. Lag sequential
    // ------------------------------------------------------------------
    const lagCrit = h('select');
    const lagMax = h('input', { type: 'number', value: 3, min: 1, max: 10, step: 1, style: { width: '60px' } });
    const lagWin = h('input', { type: 'number', value: '', min: 0, step: 0.5, placeholder: 'off', style: { width: '70px' }, title: 'Seconds; leave empty to use event lags' });
    const lagShow = h('select', {}, h('option', { value: 'residuals', text: 'Adjusted residuals' }), h('option', { value: 'probabilities', text: 'Conditional probabilities' }));
    const lagTop = h('input', { type: 'number', value: 6, min: 1, max: 30, step: 1, style: { width: '60px' }, title: 'How many targets to draw (largest |z|)' });

    /** Fill the criterion menu. */
    function fillCriterion() {
      const cur = lagCrit.value;
      lagCrit.replaceChildren(...(shared.ethogram?.behaviors || []).map((b) => h('option', { value: b.code, text: b.code })));
      if ([...lagCrit.options].some((o) => o.value === cur)) lagCrit.value = cur;
    }

    /** Run and show the lag sequential analysis. */
    async function doLag() {
      const r = await run('lag', { criterion: lagCrit.value, max_lag: Number(lagMax.value) || 3, window_s: lagWin.value ? Number(lagWin.value) : null });
      if (!r) return;
      const metric = lagShow.value;
      const T = r.targets;
      const score = T.map((_, j) => Math.max(...r.residuals.map((row) => Math.abs(row[j] ?? 0))));
      const top = T.map((t, j) => [t, j]).sort((a, b) => score[b[1]] - score[a[1]]).slice(0, Number(lagTop.value) || 6);
      const long = [];
      r.lags.forEach((l, i) => T.forEach((t, j) => long.push([r.criterion, l, t, r.counts[i][j], r.n[i], r.probabilities[i][j], r.base_rates[i][j], r.residuals[i][j], r.p_values[i][j]])));
      out.replaceChildren(warnBox(r.warnings) || '',
        h('div.note', { text: `Criterion "${r.criterion}" occurs ${r.criterion_count} time(s). Positive lags = after the criterion, negative = before. Dashed lines: z = ±1.96.` }),
        chartBlock(`lag_${r.criterion}_${metric}`, (c) => lineChart(c, {
          title: `${metric === 'residuals' ? 'Adjusted residuals' : 'Conditional probabilities'} around "${r.criterion}"`,
          x: r.lags, yLabel: metric === 'residuals' ? 'z' : 'P(target | criterion)',
          // distinct colours per line (behaviors in one category often share a colour)
          series: top.map(([t, j], k) => ({ name: t, color: LINE_COLORS[k % LINE_COLORS.length], values: r[metric].map((row) => row[j]) })),
          refs: metric === 'residuals' ? [SIG, -SIG] : [],
        })),
        chartBlock(`lag_${r.criterion}_heatmap`, (c) => heatmap(c, {
          title: `Adjusted residuals around "${r.criterion}"`, rows: r.lags, cols: T, values: r.residuals, diverging: true, digits: 1,
          bold: (i, j) => r.residuals[i][j] !== null && Math.abs(r.residuals[i][j]) >= SIG, rowTitle: 'lag', colTitle: 'target',
          legend: 'Red = target happens more often than chance at that lag, blue = less often.',
        })),
        tableBlock(`lag_${r.criterion}`, ['Criterion', 'Lag', 'Target', 'Count', 'N at lag', 'P(target | criterion)', 'Base rate', 'Adjusted residual', 'p'], long,
          (i, j) => (j === 7 && long[i][7] !== null && Math.abs(long[i][7]) >= SIG ? 'sig' : '')));
    }

    // ------------------------------------------------------------------
    // 4. Clustering
    // ------------------------------------------------------------------
    const clMethod = h('select', { onchange: () => { clIndex.disabled = clMethod.value !== 'cooccurrence'; clWin.disabled = clMethod.value !== 'cooccurrence'; } },
      h('option', { value: 'transition', text: 'Transition profiles (correlation)' }), h('option', { value: 'cooccurrence', text: 'Co-occurrence in time' }));
    const clIndex = h('select', { disabled: true }, h('option', { value: 'jaccard', text: 'Jaccard' }), h('option', { value: 'dice', text: 'Dice' }));
    const clWin = h('input', { type: 'number', value: 2, min: 0.05, step: 0.5, style: { width: '60px' }, disabled: true, title: 'Seconds' });
    const clLink = h('select', {}, ...['average', 'complete', 'single', 'ward'].map((x) => h('option', { value: x, text: x })));

    /** Run and show the clustering. */
    async function doClustering() {
      const r = await run('clustering', { method: clMethod.value, index: clIndex.value, window_s: Number(clWin.value) || 2, linkage: clLink.value });
      if (!r) return;
      const colors = Object.fromEntries(r.behaviors.map((b) => [b, behColor(b)]));
      const order = r.dendrogram.leaves;
      const oi = order.map((b) => r.behaviors.indexOf(b));
      const S = oi.map((i) => oi.map((j) => r.similarity[i][j]));
      out.replaceChildren(warnBox(r.warnings) || '',
        h('div.note', { text: `Similarity: ${r.index_name}. Linkage: ${clLink.value}. Cophenetic correlation: ${r.cophenetic ?? '–'} (how well the tree keeps the original similarities; closer to 1 is better).` }),
        chartBlock('dendrogram', (c) => dendrogram(c, { title: 'Behavior clusters', icoord: r.dendrogram.icoord, dcoord: r.dendrogram.dcoord, leaves: order, axis: `similarity (${r.index_name})`, colors })),
        chartBlock('similarity', (c) => heatmap(c, { title: 'Similarity between behaviors (tree order)', rows: order, cols: order, values: S, digits: 2, diverging: clMethod.value === 'transition' })),
        tableBlock('similarity', ['Behavior', ...order], order.map((b, i) => [b, ...S[i]])));
    }

    // ------------------------------------------------------------------
    // Tabs
    // ------------------------------------------------------------------
    /** Show one analysis tab with its parameters. @param {string} id */
    function showTab(id) {
      tab = id;
      tabsEl.replaceChildren(...TABS.map(([k, t]) => h('button.sc-tab', { text: t, class: k === tab ? 'active' : '', onclick: () => showTab(k) })));
      const runBtn = (fn) => h('button.btn.primary', { text: 'Run', onclick: fn });
      const lbl = (t) => h('span.muted', { text: t });
      if (id === 'summary') params.replaceChildren(lbl('Chart'), sumMetric, runBtn(doSummary),
        h('div.note', { text: 'Per subject and behavior: counts, durations (states), rate per minute, % of observed time and latency to the first occurrence.' }));
      if (id === 'transitions') params.replaceChildren(lbl('Matrix'), trView, lbl('Diagram: probability ≥'), trThresh, h('label.row', {}, trSig, 'significant only'), runBtn(doTransitions),
        h('div.note', { text: 'How often each behavior is directly followed by each other behavior (lag 1). Adjusted residuals show which transitions happen more (or less) often than chance.' }));
      if (id === 'lag') { fillCriterion(); params.replaceChildren(lbl('Criterion'), lagCrit, lbl('Lags ±'), lagMax, lbl('or time window (s)'), lagWin, lbl('Show'), lagShow, lbl('Lines'), lagTop, runBtn(doLag),
        h('div.note', { text: 'What happens before and after a criterion behavior: for each target, how likely it is at each lag compared with its overall rate.' })); }
      if (id === 'clustering') params.replaceChildren(lbl('Similarity'), clMethod, lbl('Index'), clIndex, lbl('Window (s)'), clWin, lbl('Linkage'), clLink, runBtn(doClustering),
        h('div.note', { text: 'Groups behaviors that are closely related: similar transition patterns, or often happening close together in time.' }));
      out.replaceChildren(h('div.note', { text: 'Choose what to analyse on the left, then press Run.' }));
      out.dataset.tab = id;
    }
    trView.addEventListener('change', () => { if (results.transitions) showTransitions(results.transitions); });
    trThresh.addEventListener('change', () => { if (results.transitions) showTransitions(results.transitions); });
    trSig.addEventListener('change', () => { if (results.transitions) showTransitions(results.transitions); });

    shared.on('observations', renderSelection);
    shared.on('ethogram', () => { renderSelection(); fillCriterion(); });
    shared.on('project', () => { renderSelection(); showTab(tab); });
    renderSelection(); showTab(tab);

    return { onShow() { shared.refreshObservations(); renderSelection(); } };
  },
};
