/* ════════════════════════════════════════════════════════════════
   Parabolic Trough Solar Receiver Analyzer  ·  script.js
   All physics is computed by the Flask backend (app.py).
   This file handles:  tabs · API calls · charts · export
   ════════════════════════════════════════════════════════════════ */

/* ── Chart.js global theme ───────────────────────────────────── */
Chart.defaults.font.family = "'Inter', sans-serif";
Chart.defaults.color       = '#6172a0';
Chart.defaults.borderColor = '#1e2740';

const G = {               // grid / tick helpers
  grid:  { color: '#1a2035', drawBorder: false },
  ticks: { color: '#3d4f78', font: { size:11, family:"'JetBrains Mono',monospace" } },
};

/* ── Chart instances ─────────────────────────────────────────── */
const C = {};             // keyed by canvas id

/* ── Presets ─────────────────────────────────────────────────── */
const PRESETS = {
  default:  { D_ri:.066, D_ro:.070, L:7.8,  D_gi:.115, D_go:.120, m_dot:.50,  T_in:350, G_b:800,  wind_speed:2.5 },
  summer:   { D_ri:.066, D_ro:.070, L:7.8,  D_gi:.115, D_go:.120, m_dot:.60,  T_in:380, G_b:1000, wind_speed:1.5 },
  winter:   { D_ri:.066, D_ro:.070, L:7.8,  D_gi:.115, D_go:.120, m_dot:.40,  T_in:320, G_b:500,  wind_speed:5.0 },
  highflow: { D_ri:.066, D_ro:.070, L:7.8,  D_gi:.115, D_go:.120, m_dot:1.50, T_in:350, G_b:800,  wind_speed:2.5 },
  lowflow:  { D_ri:.066, D_ro:.070, L:7.8,  D_gi:.115, D_go:.120, m_dot:.15,  T_in:400, G_b:800,  wind_speed:2.5 },
  ls3:      { D_ri:.066, D_ro:.070, L:9.0,  D_gi:.115, D_go:.120, m_dot:.68,  T_in:370, G_b:900,  wind_speed:2.0 },
};

const SWEEP_CFG = {
  m_dot:      { min:.05,  max:2.0,  steps:35, lbl:'Mass Flow Rate (kg/s)' },
  G_b:        { min:200,  max:1200, steps:35, lbl:'Solar Irradiance (W/m\u00B2)' },
  T_in:       { min:300,  max:600,  steps:35, lbl:'Inlet Temperature (K)' },
  wind_speed: { min:.1,   max:12,   steps:35, lbl:'Wind Speed (m/s)' },
  L:          { min:2,    max:20,   steps:35, lbl:'Receiver Length (m)' },
};

let lastResult    = null;
let currentSweep  = 'm_dot';
let liveTimer     = null;

/* ════════════════════════════════════════════════════════════════
   UTILS
   ════════════════════════════════════════════════════════════════ */
const $ = id => document.getElementById(id);

function fmt(v, d=2) {
  if (v === null || v === undefined || !isFinite(v)) return '—';
  if (Math.abs(v) >= 1e6)  return v.toExponential(2);
  if (Math.abs(v) < 1e-3 && v !== 0) return v.toExponential(2);
  return v.toLocaleString('en-US', { minimumFractionDigits:d, maximumFractionDigits:d });
}

function readInputs() {
  const ids = ['D_ri','D_ro','L','D_gi','D_go','m_dot','T_in','G_b','wind_speed'];
  return Object.fromEntries(ids.map(k => [k, parseFloat($(k).value)]));
}

function applyPreset(name) {
  const p = PRESETS[name] || PRESETS.default;
  Object.entries(p).forEach(([k,v]) => { const el=$(k); if(el) el.value=v; });
  updateGeomSummary();
  runSimulation(false);
}

function setBadge(text, cls) {
  ['idle','running','ok','err'].forEach(c => $('solve-badge').classList.remove(c));
  $('solve-badge').classList.add(cls);
  $('solve-badge').textContent = text;
}

/* ── Geometry summary (live, no API needed) ──────────────────── */
function updateGeomSummary() {
  const p = readInputs();
  if (!isFinite(p.D_ri) || !isFinite(p.D_ro)) return;
  const wall  = (p.D_ro - p.D_ri)/2*1000;
  const gwall = (p.D_go - p.D_gi)/2*1000;
  const gap   = (p.D_gi - p.D_ro)/2*1000;
  const W     = p.D_go * 5.0;
  const CR    = W / (Math.PI * p.D_ro);
  const Aro   = Math.PI * p.D_ro * p.L;
  const Ac    = Math.PI/4 * p.D_ri**2 * 1e4;

  $('gs_wall').textContent  = fmt(wall,2) + ' mm';
  $('gs_gwall').textContent = fmt(gwall,2) + ' mm';
  $('gs_gap').textContent   = fmt(gap,2) + ' mm';
  $('gs_W').textContent     = fmt(W,4) + ' m';
  $('gs_CR').textContent    = fmt(CR,2);
  $('gs_Aro').textContent   = fmt(Aro,3) + ' m²';
  $('gs_Ac').textContent    = fmt(Ac,3) + ' cm²';

  // Update SVG dimension labels
  if ($('lbl_Dri')) $('lbl_Dri').textContent = `D_ri=${fmt(p.D_ri*1000,0)}mm`;
  if ($('lbl_Dro')) $('lbl_Dro').textContent = `D_ro=${fmt(p.D_ro*1000,0)}mm`;
  if ($('lbl_Dgi')) $('lbl_Dgi').textContent = `D_gi=${fmt(p.D_gi*1000,0)}mm`;
  if ($('lbl_Dgo')) $('lbl_Dgo').textContent = `D_go=${fmt(p.D_go*1000,0)}mm`;
  if ($('lbl_W'))   $('lbl_W').textContent   = `W = ${fmt(W,3)} m`;
}

/* ════════════════════════════════════════════════════════════════
   API CALLS
   ════════════════════════════════════════════════════════════════ */
async function apiFetch(url, opts={}) {
  const res  = await fetch(url, { headers:{'Content-Type':'application/json'}, ...opts });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const apiCalc  = inputs  => apiFetch('/api/calculate',       { method:'POST', body:JSON.stringify(inputs) });
const apiSweep = payload => apiFetch('/api/sweep',           { method:'POST', body:JSON.stringify(payload) });
const apiFluid = ()      => apiFetch('/api/fluid_properties');

/* ════════════════════════════════════════════════════════════════
   RENDER  ·  Ribbon + KPIs + Gauges
   ════════════════════════════════════════════════════════════════ */
function renderRibbon(r) {
  $('rb_eth').textContent  = fmt(r.thermal_eff,2);
  $('rb_eex').textContent  = fmt(r.exergy_eff,2);
  $('rb_Tro').textContent  = fmt(r.T_ro,1);
  $('rb_Re').textContent   = fmt(r.Re,0);
  $('rb_Qu').textContent   = fmt(r.Q_useful,0);
  $('rb_dT').textContent   = fmt(r.delta_T,1);

  const pill = $('rb_regime');
  pill.textContent = r.flow_regime;
  pill.className   = 'regime-pill ' + r.flow_regime.toLowerCase();
}

function renderKPIs(r) {
  $('k_h_conv').textContent = fmt(r.h_conv,2);
  $('k_Nu').textContent     = fmt(r.Nu,2);
  $('k_dP').textContent     = fmt(r.deltaP,1);
  $('k_f').textContent      = fmt(r.f,4);
  $('k_Re').textContent     = fmt(r.Re,0);
  $('k_Br').textContent     = r.Br.toExponential(2);
  $('k_Qc').textContent     = fmt(r.Q_conv,1);
  $('k_Qr').textContent     = fmt(r.Q_rad,1);
  $('k_Qt').textContent     = fmt(r.Q_total,1);
  $('k_Tro').textContent    = fmt(r.T_ro,2);
  $('k_eth').textContent    = fmt(r.thermal_eff,2);
  $('k_eex').textContent    = fmt(r.exergy_eff,2);

  $('g_Qu').textContent = `Q_useful: ${fmt(r.Q_useful,0)} W`;
  $('g_Qs').textContent = `Q_solar:  ${fmt(r.Q_solar_total,0)} W`;

  const exIn  = r.Q_solar_total * (1 - (4/3)*(300/5770) + Math.pow(300/5770,4)/3);
  const exOut = r.Q_useful * (1 - 300/((readInputs().T_in + r.T_ro)/2));
  $('g_Exi').textContent = `Ex_in:  ${fmt(exIn,0)} W`;
  $('g_Exo').textContent = `Ex_out: ${fmt(exOut,0)} W`;
}

function renderGauges(r) {
  animGauge('arc-thermal', 'gauge-thermal-val', r.thermal_eff);
  animGauge('arc-exergy',  'gauge-exergy-val',  r.exergy_eff);
}

function animGauge(arcId, txtId, pct) {
  const arc = $(arcId); const txt = $(txtId);
  if (!arc || !txt) return;
  const circ = 2 * Math.PI * 66;
  const cl   = Math.max(0, Math.min(100, pct));
  arc.style.transition = 'stroke-dashoffset .9s cubic-bezier(.4,0,.2,1)';
  arc.setAttribute('stroke-dasharray', circ);
  arc.setAttribute('stroke-dashoffset', circ * (1 - cl/100));
  txt.textContent = fmt(pct,1);
}

/* ════════════════════════════════════════════════════════════════
   RENDER  ·  Results Table (Report tab)
   ════════════════════════════════════════════════════════════════ */
const TABLE_ROWS = [
  // [key, label, symbol, unit, category, decimals]
  ['h_conv',       'Convective Heat Transfer Coeff.',    'h',       'W/m²·K',  'heat',   2],
  ['Nu',           'Nusselt Number',                     'Nu',      '—',       'fluid',  2],
  ['deltaP',       'Pressure Drop',                      'ΔP',      'Pa',      'fluid',  2],
  ['f',            'Darcy Friction Factor',              'f',       '—',       'fluid',  4],
  ['Re',           'Reynolds Number',                    'Re',      '—',       'fluid',  0],
  ['Br',           'Brinkman Number',                    'Br',      '—',       'fluid',  null], // scientific
  ['Q_conv',       'Convective Heat Loss',               'Q_conv',  'W',       'loss',   2],
  ['Q_rad',        'Radiative Heat Loss',                'Q_rad',   'W',       'loss',   2],
  ['Q_total',      'Total Heat Loss',                    'Q_loss',  'W',       'loss',   2],
  ['T_ro',         'Receiver Outer Temperature',         'T_ro',    'K',       'heat',   2],
  ['thermal_eff',  'Thermal Efficiency',                 'η_th',    '%',       'eff',    2],
  ['exergy_eff',   'Exergy Efficiency (Petela)',          'η_ex',    '%',       'eff',    2],
  // derived
  ['T_gi',         'Glass Cover Inner Temperature',      'T_gi',    'K',       'derived',2],
  ['velocity',     'Bulk Fluid Velocity',                'v',       'm/s',     'derived',3],
  ['Pr',           'Prandtl Number',                     'Pr',      '—',       'derived',2],
  ['Pe',           'Peclet Number',                      'Pe',      '—',       'derived',0],
  ['St',           'Stanton Number',                     'St',      '—',       'derived',5],
  ['q_flux',       'Absorber Surface Heat Flux',         "q''",     'W/m²',    'derived',1],
  ['W_pump',       'Pump Power Requirement',             'W_pump',  'W',       'derived',3],
  ['delta_T',      'Fluid Temperature Rise',             'ΔT_f',    'K',       'derived',2],
  ['CR',           'Geometric Concentration Ratio',      'CR',      '—',       'derived',2],
  ['Q_solar_total','Total Solar Input',                  'Q_sol',   'W',       'heat',   1],
  ['Q_absorbed',   'Optically Absorbed Power',           'Q_abs',   'W',       'heat',   1],
  ['Q_useful',     'Useful Heat Gain',                   'Q_u',     'W',       'eff',    1],
  ['Q_optical_loss','Optical Loss',                      'Q_opt',   'W',       'loss',   1],
];

function renderTable(r) {
  const tbody = $('results-tbody');
  tbody.innerHTML = '';
  TABLE_ROWS.forEach(([key, label, sym, unit, cat, dec], i) => {
    const v   = r[key];
    const val = (dec === null) ? v.toExponential(3) : fmt(v, dec);
    const tr  = document.createElement('tr');
    tr.innerHTML = `
      <td class="col-num">${String(i+1).padStart(2,'0')}</td>
      <td>${label}</td>
      <td class="col-sym">${sym}</td>
      <td class="col-val" style="color:${cat==='heat'?'#fcd34d':cat==='fluid'?'#22d3ee':cat==='eff'?'#34d399':cat==='loss'?'#f87171':'#a78bfa'}">${val}</td>
      <td class="col-unit">${unit}</td>
      <td><span class="col-cat ${cat}">${cat}</span></td>
    `;
    tbody.appendChild(tr);
  });
}

function renderSolverInfo(r, inp) {
  $('si_iter').textContent   = r.iter_used;
  $('si_Tfilm').textContent  = fmt(r.T_film,1) + ' K';
  $('si_Tgi').textContent    = fmt(r.T_gi,1) + ' K';
  $('si_regime').textContent = r.flow_regime;
  $('si_CR').textContent     = fmt(r.CR,2);
  $('si_gniel').textContent  = r.gnielinski_ok ? '✓ Valid' : '⚠ Outside range';
  $('si_gniel').style.color  = r.gnielinski_ok ? '#34d399' : '#f59e0b';

  // Fluid table (Fluid tab)
  $('pt_Tfilm').textContent = `(T_film = ${fmt(r.T_film,1)} K)`;
  $('pt_k').textContent     = fmt(r.fp_k,4);
  $('pt_rho').textContent   = fmt(r.fp_rho,2);
  $('pt_cp').textContent    = fmt(r.fp_cp,1);
  $('pt_mu').textContent    = r.fp_mu.toExponential(4);
  $('pt_Pr').textContent    = fmt(r.Pr,2);
  $('pt_Pe').textContent    = fmt(r.Pe,0);
  $('pt_St').textContent    = r.St.toExponential(4);

  // Warnings
  const warns = [];
  if (!r.gnielinski_ok) warns.push(`⚠ Gnielinski correlation: valid for 3000 < Re < 5×10⁶ and 0.5 < Pr < 2000. Current: Re=${fmt(r.Re,0)}, Pr=${fmt(r.Pr,2)}.`);
  if (r.Re < 2300)      warns.push(`⚠ Laminar flow (Re=${fmt(r.Re,0)}). Gnielinski is a turbulent correlation.`);
  if (r.T_film < 300 || r.T_film > 650)
                         warns.push(`⚠ Film temperature (${fmt(r.T_film,1)} K) outside Syltherm-800 table range [300–650 K].`);
  const box = $('warnings-box');
  if (warns.length) {
    box.innerHTML = warns.join('<br>');
    box.style.display = 'block';
  } else {
    box.style.display = 'none';
  }
}

/* ════════════════════════════════════════════════════════════════
   CHARTS  ·  Helpers
   ════════════════════════════════════════════════════════════════ */
function makeOpts(override={}) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { intersect:false, mode:'index' },
    plugins: {
      legend: { labels: { color:'#6172a0', font:{size:12}, usePointStyle:true, pointStyle:'circle', padding:16 } },
      tooltip: {
        backgroundColor:'#0b0f1a', titleColor:'#f1f4fa', bodyColor:'#a8b4cc',
        borderColor:'#1e2740', borderWidth:1, padding:12, cornerRadius:6,
        titleFont:{ family:"'Space Grotesk',sans-serif", size:14, weight:'600' },
        bodyFont: { family:"'JetBrains Mono',monospace", size:12 },
      },
    },
    scales: {
      x: { grid:G.grid, ticks:G.ticks },
      y: { grid:G.grid, ticks:G.ticks },
    },
    ...override,
  };
}

function lineDS(label, data, color, yAxis='y', fill=false) {
  return {
    label, data, borderColor:color, backgroundColor: fill ? color+'28' : 'transparent',
    borderWidth:2.5, tension:.3, pointRadius:0, pointHoverRadius:5,
    fill, yAxisID: yAxis,
  };
}

function destroyAndCreate(id, type, data, opts) {
  if (C[id]) { C[id].destroy(); delete C[id]; }
  const ctx = $(id);
  if (!ctx) return;
  C[id] = new Chart(ctx, { type, data, options:opts });
}

/* ════════════════════════════════════════════════════════════════
   CHARTS  ·  Dashboard quick charts
   ════════════════════════════════════════════════════════════════ */
function renderLossDoughnut(r) {
  const data = {
    labels: ['Convective Loss', 'Radiative Loss'],
    datasets:[{ data:[Math.max(0,r.Q_conv), Math.max(0,r.Q_rad)],
      backgroundColor:['#06b6d4','#dc2626'], borderColor:'#0b0f1a', borderWidth:3, hoverOffset:8 }]
  };
  destroyAndCreate('ch_loss_donut','doughnut', data, {
    responsive:true, maintainAspectRatio:false, cutout:'65%',
    plugins:{
      legend:{ position:'bottom', labels:{color:'#6172a0',usePointStyle:true,padding:16} },
      tooltip:{ backgroundColor:'#0b0f1a',titleColor:'#f1f4fa',bodyColor:'#a8b4cc',
                borderColor:'#1e2740',borderWidth:1,padding:12,cornerRadius:6,
                callbacks:{ label:ctx=>`${ctx.label}: ${fmt(ctx.parsed,1)} W` } },
    },
  });
}

function renderEnergyBar(r) {
  destroyAndCreate('ch_energy_bar','bar',
    { labels:['Q_solar','Q_optical_loss','Q_thermal_loss','Q_useful'],
      datasets:[{ data:[r.Q_solar_total,r.Q_optical_loss,r.Q_total,Math.max(0,r.Q_useful)],
        backgroundColor:['#f59e0b','#a78bfa','#ef4444','#10b981'],
        borderRadius:6, borderSkipped:false }] },
    makeOpts({ plugins:{
      legend:{display:false},
      tooltip:{ backgroundColor:'#0b0f1a',titleColor:'#f1f4fa',bodyColor:'#a8b4cc',
                borderColor:'#1e2740',borderWidth:1,padding:12,cornerRadius:6,
                callbacks:{ label:ctx=>`${fmt(ctx.parsed.y,0)} W` } },
    },
    scales:{ x:{grid:{display:false},ticks:G.ticks}, y:{grid:G.grid,ticks:{...G.ticks,callback:v=>`${fmt(v,0)} W`},beginAtZero:true} } })
  );
}

/* ════════════════════════════════════════════════════════════════
   CHARTS  ·  Analysis tab (6 charts)
   ════════════════════════════════════════════════════════════════ */
async function renderAnalysisCharts() {
  if (!lastResult) return;
  const inp = readInputs();

  // 1. Nu vs Re  (log-log, sweep over m_dot range)
  await renderNuRe();

  // 2. Energy Sankey (stacked bar)
  renderSankeyBar(lastResult);

  // 3. Heat loss vs Tro  (sweep T_in to see T_ro range)
  await renderLossVsTemp();

  // 4. Efficiency vs m_dot
  await renderEffVsMdot();

  // 5. T_outlet vs G_b
  await renderToutVsGb();

  // 6. Pressure drop vs m_dot
  await renderDpVsMdot();
}

async function renderNuRe() {
  const inp  = readInputs();
  const resp = await apiSweep({ base:inp, variable:'m_dot', min:.05, max:2.5, steps:50 });
  const rows = resp.data;
  const ReArr  = rows.map(r=>r.Re);
  const NuArr  = rows.map(r=>r.Nu);

  // Gnielinski curve (smooth)
  const ReRef = []; const NuRef = [];
  const Pr    = lastResult.Pr;
  for (let Re=3000; Re<=80000; Re += (Re<10000?200:1000)) {
    const f  = Math.pow(1.82*Math.log10(Re)-1.64,-2);
    const Nu = (f/8)*(Re-1000)*Pr / (1+12.7*Math.sqrt(f/8)*(Math.pow(Pr,.6667)-1));
    ReRef.push(Re); NuRef.push(Nu);
  }

  destroyAndCreate('ch_nu_re','line',
    { datasets:[
        { label:`Simulation (Pr=${fmt(Pr,1)})`, data:rows.map(r=>({x:r.Re,y:r.Nu})),
          borderColor:'#f59e0b', backgroundColor:'#f59e0b22', borderWidth:2.5,
          tension:.25, pointRadius:0, pointHoverRadius:5, fill:true },
        { label:'Gnielinski Curve', data:ReRef.map((re,i)=>({x:re,y:NuRef[i]})),
          borderColor:'#22d3ee', borderWidth:1.5, borderDash:[5,4],
          tension:.3, pointRadius:0, fill:false },
        // current operating point
        { label:'Current Point', data:[{x:lastResult.Re, y:lastResult.Nu}],
          borderColor:'#f4f5f8', backgroundColor:'#f4f5f8',
          borderWidth:0, pointRadius:8, pointStyle:'crossRot', showLine:false },
      ] },
    makeOpts({ scales:{
      x:{ type:'logarithmic', grid:G.grid, ticks:{...G.ticks,callback:v=>v.toLocaleString()}, title:{display:true,text:'Reynolds Number (log scale)',color:'#6172a0'} },
      y:{ grid:G.grid, ticks:G.ticks, title:{display:true,text:'Nusselt Number',color:'#6172a0'} },
    } })
  );
}

function renderSankeyBar(r) {
  destroyAndCreate('ch_sankey','bar',
    { labels:['Energy Flows'],
      datasets:[
        { label:`Optical Loss (${fmt(r.Q_optical_loss,0)} W)`,  data:[r.Q_optical_loss],  backgroundColor:'#a78bfa', borderRadius:6 },
        { label:`Thermal Loss (${fmt(r.Q_total,0)} W)`,          data:[r.Q_total],          backgroundColor:'#ef4444', borderRadius:6 },
        { label:`Useful Heat (${fmt(r.Q_useful,0)} W)`,          data:[Math.max(0,r.Q_useful)], backgroundColor:'#10b981', borderRadius:6 },
      ] },
    makeOpts({ indexAxis:'y',
      scales:{
        x:{stacked:true,grid:G.grid,ticks:{...G.ticks,callback:v=>`${fmt(v,0)} W`},title:{display:true,text:`Total Solar Input: ${fmt(r.Q_solar_total,0)} W`,color:'#6172a0'}},
        y:{stacked:true,grid:{display:false},ticks:G.ticks},
      },
      plugins:{ ...makeOpts().plugins, tooltip:{ ...makeOpts().plugins.tooltip,
        callbacks:{label:ctx=>`${ctx.dataset.label}: ${fmt(ctx.parsed.x,0)} W`} } },
    })
  );
}

async function renderLossVsTemp() {
  const inp  = readInputs();
  const resp = await apiSweep({ base:inp, variable:'T_in', min:300, max:580, steps:40 });
  const rows = resp.data;
  destroyAndCreate('ch_loss_temp','line',
    { labels:rows.map(r=>fmt(r.T_ro,0)),
      datasets:[
        lineDS('Q_conv (W)', rows.map(r=>r.Q_conv), '#22d3ee'),
        lineDS('Q_rad (W)',  rows.map(r=>r.Q_rad),  '#dc2626'),
        lineDS('Q_total(W)', rows.map(r=>r.Q_total), '#f59e0b'),
      ] },
    makeOpts({ scales:{
      x:{ grid:G.grid, ticks:{...G.ticks,maxTicksLimit:8}, title:{display:true,text:'Receiver Temperature T_ro (K)',color:'#6172a0'} },
      y:{ grid:G.grid, ticks:G.ticks, title:{display:true,text:'Heat Loss (W)',color:'#6172a0'} },
    }})
  );
}

async function renderEffVsMdot() {
  const inp  = readInputs();
  const resp = await apiSweep({ base:inp, variable:'m_dot', min:.05, max:2.0, steps:40 });
  const rows = resp.data;
  destroyAndCreate('ch_eff_mdot','line',
    { labels:rows.map(r=>fmt(r.x,2)),
      datasets:[
        lineDS('η_thermal (%)', rows.map(r=>r.thermal_eff), '#f59e0b', 'y', true),
        lineDS('η_exergy (%)',  rows.map(r=>r.exergy_eff),  '#22d3ee', 'y'),
      ] },
    makeOpts({ scales:{
      x:{ grid:G.grid, ticks:{...G.ticks,maxTicksLimit:8}, title:{display:true,text:'Mass Flow Rate (kg/s)',color:'#6172a0'} },
      y:{ grid:G.grid, ticks:{...G.ticks,callback:v=>`${v}%`}, title:{display:true,text:'Efficiency (%)',color:'#6172a0'} },
    }})
  );
}

async function renderToutVsGb() {
  const inp  = readInputs();
  const resp = await apiSweep({ base:inp, variable:'G_b', min:200, max:1200, steps:40 });
  const rows = resp.data;
  destroyAndCreate('ch_T_Gb','line',
    { labels:rows.map(r=>fmt(r.x,0)),
      datasets:[
        lineDS('T_outlet (K)',   rows.map(r=>r.T_ro),        '#ef4444', 'y',  true),
        lineDS('η_thermal (%)',  rows.map(r=>r.thermal_eff),  '#10b981', 'y1'),
      ] },
    makeOpts({ scales:{
      x:{ grid:G.grid, ticks:{...G.ticks,maxTicksLimit:8}, title:{display:true,text:'Solar Irradiance G_b (W/m²)',color:'#6172a0'} },
      y: { position:'left',  grid:G.grid, ticks:G.ticks,             title:{display:true,text:'T_outlet (K)',color:'#ef4444'} },
      y1:{ position:'right', grid:{drawOnChartArea:false}, ticks:{...G.ticks,callback:v=>`${v}%`}, title:{display:true,text:'η_th (%)',color:'#10b981'} },
    }})
  );
}

async function renderDpVsMdot() {
  const inp  = readInputs();
  const resp = await apiSweep({ base:inp, variable:'m_dot', min:.05, max:2.0, steps:40 });
  const rows = resp.data;
  destroyAndCreate('ch_dP_mdot','line',
    { labels:rows.map(r=>fmt(r.x,2)),
      datasets:[
        lineDS('ΔP Pressure Drop (Pa)', rows.map(r=>r.deltaP), '#a78bfa', 'y',  true),
        lineDS('W_pump Power (W)',       rows.map(r=>r.W_pump), '#ec4899', 'y1'),
      ] },
    makeOpts({ scales:{
      x:{ grid:G.grid, ticks:{...G.ticks,maxTicksLimit:8}, title:{display:true,text:'Mass Flow Rate (kg/s)',color:'#6172a0'} },
      y: { position:'left',  grid:G.grid, ticks:G.ticks,           title:{display:true,text:'ΔP (Pa)',color:'#a78bfa'} },
      y1:{ position:'right', grid:{drawOnChartArea:false}, ticks:G.ticks, title:{display:true,text:'W_pump (W)',color:'#ec4899'} },
    }})
  );
}

/* ════════════════════════════════════════════════════════════════
   CHARTS  ·  Sweep tab
   ════════════════════════════════════════════════════════════════ */
async function renderSweepCharts(varName) {
  currentSweep   = varName;
  const cfg      = SWEEP_CFG[varName];
  const inp      = readInputs();
  const resp     = await apiSweep({ base:inp, variable:varName, min:cfg.min, max:cfg.max, steps:cfg.steps });
  const rows     = resp.data;
  if (!rows.length) return;
  const xLabels  = rows.map(r => fmt(r.x, (varName==='G_b'||varName==='T_in') ? 0 : 2));

  // Efficiencies
  destroyAndCreate('sw_eff','line',
    { labels:xLabels, datasets:[
        lineDS('η_thermal (%)', rows.map(r=>r.thermal_eff), '#f59e0b', 'y', true),
        lineDS('η_exergy (%)',  rows.map(r=>r.exergy_eff),  '#22d3ee'),
      ] },
    makeOpts({ scales:{
      x:{ grid:G.grid, ticks:{...G.ticks,maxTicksLimit:10,maxRotation:0}, title:{display:true,text:cfg.lbl,color:'#6172a0'} },
      y:{ grid:G.grid, ticks:{...G.ticks,callback:v=>`${v}%`}, title:{display:true,text:'Efficiency (%)',color:'#6172a0'} },
    }})
  );

  // Heat transfer & temperature
  destroyAndCreate('sw_ht','line',
    { labels:xLabels, datasets:[
        lineDS('T_outlet (K)',     rows.map(r=>r.T_ro),   '#ef4444','y'),
        lineDS('h_conv (W/m²·K)', rows.map(r=>r.h_conv), '#06b6d4','y1'),
      ] },
    makeOpts({ scales:{
      x:{ grid:G.grid, ticks:{...G.ticks,maxTicksLimit:10,maxRotation:0}, title:{display:true,text:cfg.lbl,color:'#6172a0'} },
      y: { position:'left',  grid:G.grid, ticks:G.ticks,           title:{display:true,text:'T_ro (K)',color:'#ef4444'} },
      y1:{ position:'right', grid:{drawOnChartArea:false}, ticks:G.ticks, title:{display:true,text:'h (W/m²·K)',color:'#06b6d4'} },
    }})
  );

  // Losses
  destroyAndCreate('sw_loss','line',
    { labels:xLabels, datasets:[
        lineDS('Q_conv (W)',  rows.map(r=>r.Q_conv),  '#22d3ee'),
        lineDS('Q_rad (W)',   rows.map(r=>r.Q_rad),   '#dc2626'),
        lineDS('Q_total (W)', rows.map(r=>r.Q_total), '#f59e0b'),
      ] },
    makeOpts({ scales:{
      x:{ grid:G.grid, ticks:{...G.ticks,maxTicksLimit:10,maxRotation:0}, title:{display:true,text:cfg.lbl,color:'#6172a0'} },
      y:{ grid:G.grid, ticks:G.ticks, title:{display:true,text:'Heat Loss (W)',color:'#6172a0'} },
    }})
  );

  // Hydraulics
  destroyAndCreate('sw_hyd','line',
    { labels:xLabels, datasets:[
        lineDS('Reynolds Number',    rows.map(r=>r.Re),     '#a78bfa','y'),
        lineDS('Pressure Drop (Pa)', rows.map(r=>r.deltaP), '#ec4899','y1'),
      ] },
    makeOpts({ scales:{
      x:{ grid:G.grid, ticks:{...G.ticks,maxTicksLimit:10,maxRotation:0}, title:{display:true,text:cfg.lbl,color:'#6172a0'} },
      y: { position:'left',  grid:G.grid, ticks:G.ticks,           title:{display:true,text:'Re',color:'#a78bfa'} },
      y1:{ position:'right', grid:{drawOnChartArea:false}, ticks:G.ticks, title:{display:true,text:'ΔP (Pa)',color:'#ec4899'} },
    }})
  );
}

/* ════════════════════════════════════════════════════════════════
   CHARTS  ·  Fluid properties tab
   ════════════════════════════════════════════════════════════════ */
async function renderFluidCharts() {
  const data   = await apiFluid();
  const labels = data.temperatures.map(t=>`${t}`);

  destroyAndCreate('fp_rho_cp','line',
    { labels, datasets:[
        { label:'Density ρ (kg/m³)',     data:data.rho, borderColor:'#06b6d4', backgroundColor:'#06b6d428', borderWidth:2.5, tension:.25, pointRadius:0, fill:true, yAxisID:'y' },
        { label:'Sp. Heat c_p (J/kg·K)', data:data.cp,  borderColor:'#f59e0b', backgroundColor:'transparent', borderWidth:2.5, tension:.25, pointRadius:0, fill:false, yAxisID:'y1' },
      ] },
    makeOpts({ scales:{
      x:{ grid:G.grid, ticks:{...G.ticks,maxTicksLimit:8}, title:{display:true,text:'Temperature (K)',color:'#6172a0'} },
      y: { position:'left',  grid:G.grid, ticks:G.ticks, title:{display:true,text:'ρ (kg/m³)',color:'#06b6d4'} },
      y1:{ position:'right', grid:{drawOnChartArea:false}, ticks:G.ticks, title:{display:true,text:'c_p (J/kg·K)',color:'#f59e0b'} },
    }})
  );

  destroyAndCreate('fp_mu_k','line',
    { labels, datasets:[
        { label:'Viscosity μ (Pa·s)',     data:data.mu, borderColor:'#ef4444', backgroundColor:'#ef444428', borderWidth:2.5, tension:.25, pointRadius:0, fill:true,  yAxisID:'y' },
        { label:'Conductivity k (W/m·K)', data:data.k,  borderColor:'#10b981', backgroundColor:'transparent', borderWidth:2.5, tension:.25, pointRadius:0, fill:false, yAxisID:'y1' },
      ] },
    makeOpts({ scales:{
      x:{ grid:G.grid, ticks:{...G.ticks,maxTicksLimit:8}, title:{display:true,text:'Temperature (K)',color:'#6172a0'} },
      y: { position:'left',  type:'logarithmic', grid:G.grid, ticks:{...G.ticks,callback:v=>v.toExponential(0)}, title:{display:true,text:'μ (Pa·s, log)',color:'#ef4444'} },
      y1:{ position:'right', grid:{drawOnChartArea:false}, ticks:G.ticks, title:{display:true,text:'k (W/m·K)',color:'#10b981'} },
    }})
  );
}

/* ════════════════════════════════════════════════════════════════
   CSV EXPORT
   ════════════════════════════════════════════════════════════════ */
function exportCSV() {
  if (!lastResult) { alert('Run the simulation first.'); return; }
  const inp   = readInputs();
  const r     = lastResult;
  const rows  = [
    ['Parabolic Trough Solar Receiver Analyzer — Results Export'],
    [''],
    ['INPUTS'],
    ['D_ri (m)',        inp.D_ri],
    ['D_ro (m)',        inp.D_ro],
    ['L (m)',           inp.L],
    ['D_gi (m)',        inp.D_gi],
    ['D_go (m)',        inp.D_go],
    ['m_dot (kg/s)',    inp.m_dot],
    ['T_in (K)',        inp.T_in],
    ['G_b (W/m²)',      inp.G_b],
    ['wind_speed (m/s)',inp.wind_speed],
    [''],
    ['OUTPUTS'],
    ...TABLE_ROWS.map(([key,label,,unit]) => [label, r[key], unit]),
  ];
  const csv  = rows.map(r=>r.join(',')).join('\n');
  const blob = new Blob([csv], {type:'text/csv'});
  const a    = document.createElement('a');
  a.href     = URL.createObjectURL(blob);
  a.download = 'ptc_results.csv';
  a.click();
}

/* ════════════════════════════════════════════════════════════════
   MAIN SIMULATION RUN
   ════════════════════════════════════════════════════════════════ */
async function runSimulation(fullUpdate=true) {
  const btns = [$('run-btn'), $('run-btn2')];
  btns.forEach(b => { if(b) b.disabled=true; });
  setBadge('Solving…', 'running');

  try {
    const inp = readInputs();
    const r   = await apiCalc(inp);
    lastResult = r;

    renderRibbon(r);
    renderKPIs(r);
    renderGauges(r);
    renderLossDoughnut(r);
    renderEnergyBar(r);
    renderTable(r);
    renderSolverInfo(r, inp);
    updateGeomSummary();

    if (fullUpdate) {
      renderSweepCharts(currentSweep);
      renderAnalysisCharts();
    }

    setBadge(`Solved · ${r.iter_used} iter`, 'ok');
  } catch (err) {
    console.error(err);
    setBadge('Error', 'err');
    const box = $('warnings-box');
    box.innerHTML = `⛔ ${err.message}`;
    box.style.display = 'block';
  } finally {
    btns.forEach(b => { if(b) b.disabled=false; });
  }
}

/* ════════════════════════════════════════════════════════════════
   TAB SYSTEM
   ════════════════════════════════════════════════════════════════ */
const SWEEP_TAB = 'sweep';
const FLUID_TAB = 'fluid';

function switchTab(name) {
  document.querySelectorAll('.tab-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === name);
  });
  document.querySelectorAll('.panel').forEach(p => {
    p.classList.toggle('active', p.id === `panel-${name}`);
  });

  // Lazy-render charts when tab becomes visible for first time
  if (name === 'analysis' && lastResult) renderAnalysisCharts();
  if (name === FLUID_TAB) renderFluidCharts();
  if (name === SWEEP_TAB && lastResult) renderSweepCharts(currentSweep);
}

/* ════════════════════════════════════════════════════════════════
   BOOT
   ════════════════════════════════════════════════════════════════ */
document.addEventListener('DOMContentLoaded', () => {

  /* Tabs */
  document.querySelectorAll('.tab-btn').forEach(b =>
    b.addEventListener('click', () => switchTab(b.dataset.tab))
  );

  /* Run buttons */
  [$('run-btn'), $('run-btn2')].forEach(b => {
    if (b) b.addEventListener('click', () => runSimulation(true));
  });

  /* Reset */
  $('reset-btn')?.addEventListener('click', () => applyPreset('default'));

  /* Presets */
  document.querySelectorAll('.btn-preset').forEach(b =>
    b.addEventListener('click', () => applyPreset(b.dataset.p))
  );

  /* Sweep tabs */
  document.querySelectorAll('.sw-tab').forEach(t =>
    t.addEventListener('click', () => {
      document.querySelectorAll('.sw-tab').forEach(x=>x.classList.remove('active'));
      t.classList.add('active');
      renderSweepCharts(t.dataset.sw);
    })
  );

  /* CSV / Print */
  $('csv-btn')?.addEventListener('click',   exportCSV);
  $('print-btn')?.addEventListener('click', () => window.print());

  /* Live input debounce */
  document.querySelectorAll('input[type="number"]').forEach(inp => {
    inp.addEventListener('input', () => {
      updateGeomSummary();
      clearTimeout(liveTimer);
      liveTimer = setTimeout(() => runSimulation(false), 400);
    });
  });

  /* Initial load */
  updateGeomSummary();
  renderFluidCharts();
  runSimulation(true);
});
