if(typeof Chart!=='undefined'){ Chart.defaults.font.size=15; }
/* ============================================================
   STATE & PERSISTENCE
   ============================================================ */
const DEFAULTS = {
  account: { username: 'admin', password: 'trihybrid2026' },
  thresholds: { salinityHigh: 38, phLow: 7.6, phHigh: 8.4, humidityHigh: 85, socLow: 30, tempHigh: 31 },
  devices: { solar: true, wind: true, wave: true }
};

function loadJSON(key, fallback){
  try{
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  }catch(e){ return fallback; }
}
function saveJSON(key, val){ localStorage.setItem(key, JSON.stringify(val)); }

let account = loadJSON('th_account', DEFAULTS.account);
let thresholds = { ...DEFAULTS.thresholds, ...loadJSON('th_thresholds', {}) };
let devices = loadJSON('th_devices', DEFAULTS.devices);
let history = loadJSON('th_history', []); // array of {t, humidity, salinity, waterTemp, ph, soc, solarW, windW, waveW}
let session = { role: 'viewer', username: null, adminKey: null }; // adminKey: null = main admin (/account), otherwise key in /admins
let admins = loadJSON('th_admins', {});   // extra admins: { key: { username, password } } — synced with Firebase /admins

// Pull the latest admin account once at page load (before login), so a
// password/username changed on another device is honored here too.
if (window.__db) {
  window.__dbOnValue(window.__dbRef(window.__db, '/account'), (snapshot) => {
    const data = snapshot.val();
    if (data) account = data;
  }, { onlyOnce: true });
}

/* ============================================================
   SIMULATED SENSOR MODEL
   ============================================================ */
let live = {
  humidity: 68, salinity: 34.5, waterTemp: 27.2, ph: null,   // pH comes only from LoRa (/live)
  soc: 76, solarW: 420, windW: 180, waveW: 95, loadW: 260
};

let liveBuffer = []; // fallback for charts when /history is empty
let phUpdatedAt = null;            // when the last real pH reading arrived (from LoRa via /live)
const PH_STALE_MS = 65 * 60 * 1000; // LoRa sends every 30 min; no reading for 65 min (2 missed) = stale
let sensorUpdatedAt = null;        // time of the last LoRa reading (any sensor) from /live

function wander(val, min, max, step){
  let v = val + (Math.random()-0.5)*step;
  return Math.max(min, Math.min(max, v));
}

function tick(){
  const hour = new Date().getHours();
  const daylight = hour > 6 && hour < 18 ? Math.sin(((hour-6)/12)*Math.PI) : 0;

  live.humidity = wander(live.humidity, 40, 95, 1.2);
  live.salinity = wander(live.salinity, 30, 40, 0.3);
  live.waterTemp = wander(live.waterTemp, 22, 33, 0.25);
  live.ph = wander(live.ph, 7.2, 8.8, 0.04);

  live.solarW = devices.solar ? Math.max(0, wander(320*daylight+60*daylight, 0, 600, 25)) : 0;
  live.windW = devices.wind ? wander(live.windW, 20, 380, 30) : 0;
  live.waveW = devices.wave ? wander(live.waveW, 20, 220, 15) : 0;
  live.loadW = wander(live.loadW, 180, 320, 20);

  const genTotal = live.solarW + live.windW + live.waveW;
  const net = genTotal - live.loadW;
  live.soc = Math.max(0, Math.min(100, live.soc + net/4000));

  const entry = {
    t: Date.now(),
    humidity: +live.humidity.toFixed(1),
    salinity: +live.salinity.toFixed(2),
    waterTemp: +live.waterTemp.toFixed(2),
    ph: +live.ph.toFixed(2),
    soc: +live.soc.toFixed(1),
    solarW: Math.round(live.solarW),
    windW: Math.round(live.windW),
    waveW: Math.round(live.waveW),
    loadW: Math.round(live.loadW)
  };
  history.push(entry);
  if(history.length > 2000) history.shift();
  saveJSON('th_history', history);
  checkAlerts(entry);
}

/* seed some history if empty, so charts/logs aren't blank on first run */
function seedHistory(){
  if(history.length) return;
  const now = Date.now();
  for(let i=200;i>=0;i--){
    const t = now - i*5*60*1000;
    const hourOfPoint = new Date(t).getHours();
    const daylight = hourOfPoint>6 && hourOfPoint<18 ? Math.sin(((hourOfPoint-6)/12)*Math.PI) : 0;
    history.push({
      t,
      humidity: +(60+Math.random()*20).toFixed(1),
      salinity: +(32+Math.random()*5).toFixed(2),
      waterTemp: +(24+Math.random()*6).toFixed(2),
      ph: +(7.6+Math.random()*0.8).toFixed(2),
      soc: +(50+Math.random()*40).toFixed(1),
      solarW: Math.round(300*daylight+Math.random()*80),
      windW: Math.round(80+Math.random()*200),
      waveW: Math.round(40+Math.random()*140),
      loadW: Math.round(200+Math.random()*100)
    });
  }
  saveJSON('th_history', history);
}

let alerts = loadJSON('th_alerts', []);
function pushAlert(source, event, level){
  alerts.unshift({ t: Date.now(), source, event, level });
  if(alerts.length > 50) alerts.pop();
  saveJSON('th_alerts', alerts);
}
function checkAlerts(entry){
  if(entry.salinity > thresholds.salinityHigh) pushAlert('Environment', `Salinity elevated at ${entry.salinity} ppt`, 'warn');
  if(typeof entry.ph === 'number' && (entry.ph < thresholds.phLow || entry.ph > thresholds.phHigh)) pushAlert('Environment', `pH out of range at ${entry.ph}`, 'bad');
  if(entry.waterTemp > thresholds.tempHigh) pushAlert('Environment', `Water temperature high at ${entry.waterTemp}°C`, 'warn');
  if(entry.humidity > thresholds.humidityHigh) pushAlert('Environment', `Humidity high at ${entry.humidity}%`, 'warn');
  if(entry.soc < thresholds.socLow) pushAlert('Battery', `State of charge low at ${entry.soc}%`, 'bad');
}

/* ============================================================
   LOGIN
   ============================================================ */
const sidebar = document.querySelector('.sidebar');
const mobileNavToggle = document.getElementById('mobileNavToggle');

mobileNavToggle.addEventListener('click', () => {
  const isOpen = sidebar.classList.toggle('mobile-menu-open');
  mobileNavToggle.setAttribute('aria-expanded', isOpen);
  mobileNavToggle.setAttribute('aria-label', isOpen ? 'Close navigation menu' : 'Open navigation menu');
});

/* ---- Phone alerts: Warning/Critical alerts are sent by the shore receiver to the ntfy app ----
   This button opens the alert topic; subscribe to it in the ntfy app to get the alerts. */
const NTFY_TOPIC_URL = 'https://ntfy.sh/trihybrid-buoy-alerts-7k3q9';
document.getElementById('enablePushBtn').addEventListener('click', () => {
  if(session.role !== 'admin') return;
  window.open(NTFY_TOPIC_URL, '_blank', 'noopener');
  const msg = document.getElementById('adminSaveMsg');
  msg.textContent = 'In the ntfy app, subscribe to: trihybrid-buoy-alerts-7k3q9';
  setTimeout(() => msg.textContent = '', 8000);
});

/* ---- Login button (top right): viewer -> opens login box; admin -> opens account menu ---- */
const loginModal = document.getElementById('loginModal');
const accountMenu = document.getElementById('accountMenu');

function openLogin(){
  document.getElementById('loginMsg').textContent = '';
  loginModal.classList.add('open');
  setTimeout(() => document.getElementById('loginUser').focus(), 50);
}
function closeLogin(){
  loginModal.classList.remove('open');
  document.getElementById('loginUser').value = '';
  document.getElementById('loginPass').value = '';
  document.getElementById('loginMsg').textContent = '';
}
function doLogin(){
  const u = document.getElementById('loginUser').value.trim();
  const p = document.getElementById('loginPass').value;
  const msg = document.getElementById('loginMsg');
  if(!u || !p){ msg.textContent = 'Enter both a username and password.'; return; }
  let matchKey;   // undefined = no match, null = main admin, string = extra admin key
  if(u === account.username && p === account.password) matchKey = null;
  else matchKey = Object.keys(admins).find(k => admins[k] && admins[k].username === u && admins[k].password === p);
  if(matchKey !== undefined){
    session.role = 'admin';
    session.username = u;
    session.adminKey = matchKey;
    closeLogin();
    applyRole();
  } else {
    msg.textContent = 'Incorrect username or password.';
  }
}
document.getElementById('accountBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  if(session.role === 'admin') accountMenu.classList.toggle('open');
  else openLogin();
});
document.addEventListener('click', (e) => {
  if(!e.target.closest('.account-wrap')) accountMenu.classList.remove('open');
});
document.getElementById('loginBtn').addEventListener('click', doLogin);
['loginUser','loginPass'].forEach(id => document.getElementById(id).addEventListener('keydown', (e) => { if(e.key === 'Enter') doLogin(); }));
document.getElementById('guestBtn').addEventListener('click', closeLogin);
document.getElementById('loginClose').addEventListener('click', closeLogin);
loginModal.addEventListener('click', (e) => { if(e.target === loginModal) closeLogin(); });
document.addEventListener('keydown', (e) => { if(e.key === 'Escape') closeLogin(); });
document.getElementById('logoutBtn').addEventListener('click', () => {
  session.role = 'viewer';
  session.username = null;
  session.adminKey = null;
  accountMenu.classList.remove('open');
  applyRole();
});

/* ---- Mobile menu: Login / Switch to viewer (the top Login button is hidden on phones) ---- */
document.getElementById('mobileLoginBtn').addEventListener('click', () => {
  sidebar.classList.remove('mobile-menu-open');
  mobileNavToggle.setAttribute('aria-expanded', 'false');
  mobileNavToggle.setAttribute('aria-label', 'Open navigation menu');
  if(session.role === 'admin') document.getElementById('logoutBtn').click();
  else openLogin();
});

// Applies viewer/admin state to the whole page
function applyRole(){
  const isAdmin = session.role === 'admin';
  document.getElementById('adminNavGroup').style.display = isAdmin ? 'flex' : 'none';
  const me = session.username || account.username;
  document.getElementById('whoName').textContent = isAdmin ? me : 'Guest viewer';
  document.getElementById('whoRole').textContent = isAdmin ? 'Administrator' : 'Read‑only session';
  document.getElementById('menuName').textContent = me;
  document.getElementById('accountBtn').textContent = isAdmin ? '👤 ' + me : 'Login';
  document.getElementById('mobileLoginText').textContent = isAdmin ? 'Logout (' + me + ')' : 'Admin login';
  renderAdminList();
  if(!isAdmin && document.getElementById('page-admin').classList.contains('active')){
    document.querySelector('.nav-btn[data-page="home"]').click();
  }
  populateAdminFields();
  renderAll();
}

/* ============================================================
   FIREBASE SYNC (replaces the old simulated tick() loop)
   Reads live sensor data pushed by the ESP32 instead of
   generating fake values locally.
   ============================================================ */
function startFirebaseSync(){
  const db = window.__db;
  const dbRef = window.__dbRef;
  const onValue = window.__dbOnValue;
  const dbQuery = window.__dbQuery;
  const orderByKey = window.__dbOrderByKey;
  const limitToLast = window.__dbLimitToLast;

  // 1) Live sensor + power readings from the ESP32
  onValue(dbRef(db, '/live'), (snapshot) => {
    const data = snapshot.val();
    if (!data) return;
    live.humidity = data.humidity ?? live.humidity;
    live.salinity = data.salinity ?? live.salinity;
    live.waterTemp = data.waterTemp ?? live.waterTemp;
    if (typeof data.ph === 'number') {
      live.ph = data.ph;
      phUpdatedAt = (typeof data.t === 'number') ? data.t : Date.now();
    }
    if (typeof data.t === 'number') {
      if (sensorUpdatedAt && data.t > sensorUpdatedAt && sensorNotice) sensorNotice = null;  // new reading arrived
      sensorUpdatedAt = data.t;
    }
    live.soc = data.soc ?? live.soc;
    live.solarW = data.solarW ?? live.solarW;
    live.windW = data.windW ?? live.windW;
    live.waveW = data.waveW ?? live.waveW;
    live.loadW = data.loadW ?? live.loadW;

    liveBuffer.push({
      t: Date.now(), humidity: live.humidity, salinity: live.salinity, waterTemp: live.waterTemp,
      ph: live.ph, soc: live.soc, solarW: live.solarW, windW: live.windW, waveW: live.waveW, loadW: live.loadW
    });
    if(liveBuffer.length > 500) liveBuffer.shift();
    if(!history.length && document.getElementById('page-battery').classList.contains('active')) renderPowerChart();
    if(!history.length && document.getElementById('page-env').classList.contains('active')) renderEnvChart();

    checkAlerts({ salinity: live.salinity, ph: live.ph, humidity: live.humidity, waterTemp: live.waterTemp, soc: live.soc });
    renderAll();
  }, (error) => console.error('Firebase /live read failed:', error));

  // 2) Historical readings for charts and Data Logs
  onValue(dbQuery(dbRef(db, '/history'), orderByKey(), limitToLast(500)), (snapshot) => {
    const val = snapshot.val() || {};
    history = Object.values(val);
    if (document.getElementById('page-env').classList.contains('active')) renderEnvChart();
    if (document.getElementById('page-battery').classList.contains('active')) renderPowerChart();
    if (document.getElementById('page-logs').classList.contains('active')) renderLogsTable();
  }, (error) => console.error('Firebase /history read failed:', error));

  // 3) Thresholds — read from Firebase so ESP32-side logic (if any) stays in sync too
  onValue(dbRef(db, '/thresholds'), (snapshot) => {
    const data = snapshot.val();
    if (data) { thresholds = { ...DEFAULTS.thresholds, ...data }; populateAdminFields(); }
  }, (error) => console.error('Firebase /thresholds read failed:', error));

  // 4) Device on/off state
  onValue(dbRef(db, '/devices'), (snapshot) => {
    const data = snapshot.val();
    if (data) {
      devices = { ...DEFAULTS.devices, ...data };
      document.querySelectorAll('.toggle').forEach(t => {
        t.classList.toggle('on', devices[t.dataset.device]);
      });
      renderAll();
    }
  }, (error) => console.error('Firebase /devices read failed:', error));

  // 5) Admin account — synced so login works across devices/browsers
  onValue(dbRef(db, '/account'), (snapshot) => {
    const data = snapshot.val();
    if (data) {
      account = data;
      renderAdminList();
    }
  }, (error) => console.error('Firebase /account read failed:', error));

  // 5b) Extra admins (added in Site Settings → Admins)
  onValue(dbRef(db, '/admins'), (snapshot) => {
    admins = snapshot.val() || {};
    saveJSON('th_admins', admins);
    // if the logged-in extra admin was removed on another device, log them out
    if (session.role === 'admin' && session.adminKey && !admins[session.adminKey]) {
      document.getElementById('logoutBtn').click();
      return;
    }
    renderAdminList();
  }, (error) => console.error('Firebase /admins read failed:', error));

  // 6) ESP32-CAM snapshots (every 30 min) — see CAMERA SNAPSHOTS section
  startCameraSync();
}

/* ============================================================
   NAVIGATION
   ============================================================ */
const pageTitles = {
  home: ['Home', 'Overview of the Coastal Monitoring Station'],
  env: ['Environmental Monitoring', 'Humidity, salinity, water temperature and pH'],
  battery: ['Power & Battery Management', 'Solar, wind and wave generation with battery bank status'],
  camera: ['Surveillance', 'Snapshots from the station perimeter and equipment bay'],
  logs: ['Data Logs', 'Historical sensor and power readings'],
  admin: ['Site Settings', 'Admin‑only configuration for thresholds and devices']
};

document.querySelectorAll('.nav-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const page = btn.dataset.page;
    if(page === 'admin' && session.role !== 'admin') return;
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    document.getElementById('page-' + page).classList.add('active');
    document.getElementById('pageTitle').textContent = pageTitles[page][0];
    document.getElementById('pageSub').textContent = pageTitles[page][1];
    sidebar.classList.remove('mobile-menu-open');
    mobileNavToggle.setAttribute('aria-expanded', 'false');
    mobileNavToggle.setAttribute('aria-label', 'Open navigation menu');
    if(page === 'env') renderEnvChart();
    if(page === 'battery'){ renderBattery(); renderPowerChart(); }
    if(page === 'logs') renderLogsTable();
    if(page === 'camera') renderCamFrames();
  });
});

function startClock(){
  function upd(){ document.getElementById('clock').textContent = new Date().toLocaleTimeString(); }
  upd();
  setInterval(upd, 1000);
}

/* ============================================================
   RENDER: HOME
   ============================================================ */
function renderAll(){
  renderHome();
  if(document.getElementById('page-env').classList.contains('active')) renderEnvMetrics();
  if(document.getElementById('page-battery').classList.contains('active')) renderBattery();
}

function statusFor(val, low, high){
  if(low !== undefined && val < low) return 'bad';
  if(high !== undefined && val > high) return 'warn';
  return 'ok';
}

function renderHome(){
  const m = document.getElementById('homeMetrics');
  const genTotal = Math.round(live.solarW + live.windW + live.waveW);
  m.innerHTML = `
    ${metricCard('Water temperature', live.waterTemp.toFixed(1), '°C', statusFor(live.waterTemp, undefined, thresholds.tempHigh))}
    ${phCard()}
    ${metricCard('Battery charge', live.soc.toFixed(0), '%', statusFor(live.soc, thresholds.socLow, undefined))}
    ${metricCard('Total generation', genTotal, 'W', 'ok')}
  `;
  const p = document.getElementById('homePower');
  p.innerHTML = `
    ${sourceMini('Solar', live.solarW, '#e08a00', devices.solar)}
    ${sourceMini('Wind', live.windW, '#2a7bc0', devices.wind)}
    ${sourceMini('Wave', live.waveW, '#1d4f8c', devices.wave)}
  `;
  const tbody = document.querySelector('#homeAlerts tbody');
  if(alerts.length === 0){
    tbody.innerHTML = `<tr><td colspan="4" class="empty">No alerts recorded yet.</td></tr>`;
  } else {
    tbody.innerHTML = alerts.slice(0,6).map(a => `
      <tr><td>${new Date(a.t).toLocaleTimeString()}</td><td>${a.source}</td><td>${a.event}</td>
      <td><span class="badge ${a.level}">${a.level === 'bad' ? 'Critical' : 'Warning'}</span></td></tr>
    `).join('');
  }
}

// pH card: shows only the real LoRa reading, with its age
function phCard(){
  if (typeof live.ph !== 'number') {
    return `<div class="card"><h3>pH level</h3><div class="metric">--<span class="unit"></span></div><div class="metric-sub">Waiting for LoRa data…</div></div>`;
  }
  const age = phUpdatedAt ? Date.now() - phUpdatedAt : 0;
  const when = phUpdatedAt ? new Date(phUpdatedAt).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}) : '';
  if (phUpdatedAt && age > PH_STALE_MS) {
    return `<div class="card"><h3>pH level</h3><div class="metric" style="color:var(--foam-dim);">${live.ph.toFixed(2)}<span class="unit"></span></div><div class="metric-sub down">No recent data · last ${when}</div></div>`;
  }
  const status = statusFor(live.ph, thresholds.phLow, thresholds.phHigh);
  const subMap = { ok: ['metric-sub up','Within normal range'], warn: ['metric-sub down','Approaching limit'], bad: ['metric-sub down','Outside safe range'] };
  const [cls, txt] = subMap[status];
  return `<div class="card"><h3>pH level</h3><div class="metric">${live.ph.toFixed(2)}<span class="unit"></span></div><div class="${cls}">${txt}${when ? ' · ' + when : ''}</div></div>`;
}

function metricCard(label, value, unit, status){
  const subMap = { ok: ['metric-sub up','Within normal range'], warn: ['metric-sub down','Approaching limit'], bad: ['metric-sub down','Outside safe range'] };
  const [cls, txt] = subMap[status];
  return `<div class="card"><h3>${label}</h3><div class="metric">${value}<span class="unit">${unit}</span></div><div class="${cls}">${txt}</div></div>`;
}
function sourceMini(name, watts, color, on){
  return `<div class="card"><h3>${name}</h3><div class="metric" style="color:${on?'inherit':'var(--foam-dim)'};">${on?Math.round(watts):'—'}<span class="unit">W</span></div>
  <div class="bar-track"><div class="bar-fill" style="width:${on?Math.min(100,watts/6):0}%;background:${color};"></div></div></div>`;
}

/* ============================================================
   TIME RANGE HELPERS (30 min / 1 hr) — for admins and viewers
   ============================================================ */
function getRangeMinutes(id, def){
  const el = document.getElementById(id);
  const n = el ? parseInt(el.value, 10) : NaN;
  return Number.isFinite(n) ? n : def;
}
// Filters history by timestamp; falls back to the last N points if too little data is in range.
function sliceByMinutes(mins, fallbackCount){
  const src = history.length ? history : liveBuffer;
  const cutoff = Date.now() - mins * 60 * 1000;
  const s = src.filter(h => h.t >= cutoff);
  return s.length >= 2 ? s : src.slice(-fallbackCount);
}
function updatePowerTitle(){
  const m = getRangeMinutes('powerRange', 60);
  document.getElementById('powerTitle').textContent =
    'Combined generation — last ' + (m === 30 ? '30 minutes' : '1 hour');
}

/* ============================================================
   RENDER: ENVIRONMENT
   ============================================================ */
function renderEnvMetrics(){
  const el = document.getElementById('envMetrics');
  el.innerHTML = `
    ${metricCard('Humidity', live.humidity.toFixed(1), '%', statusFor(live.humidity, undefined, thresholds.humidityHigh))}
    ${metricCard('Salinity', live.salinity.toFixed(2), 'ppt', statusFor(live.salinity, undefined, thresholds.salinityHigh))}
    ${metricCard('Water temperature', live.waterTemp.toFixed(2), '°C', statusFor(live.waterTemp, undefined, thresholds.tempHigh))}
    ${phCard()}
  `;
}

let envChartObj = null;
function renderEnvChart(){
  renderEnvMetrics();
  const key = document.getElementById('envChartSelect').value;
  const slice = sliceByMinutes(getRangeMinutes('envRange', 1440), 96);
  const labels = slice.map(h => new Date(h.t).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}));
  const data = slice.map(h => h[key]);
  const ctx = document.getElementById('envChart');
  if(envChartObj) envChartObj.destroy();
  envChartObj = new Chart(ctx, {
    type: 'line',
    data: { labels, datasets: [{ data, borderColor: '#006b5e', backgroundColor: 'rgba(0,107,94,0.12)', fill: true, tension: 0.35, pointRadius: 0, borderWidth: 3 }] },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { ticks: { color: '#40586a', maxTicksLimit: 8 }, grid: { color: 'rgba(0,0,0,0.08)' } },
        y: { ticks: { color: '#40586a' }, grid: { color: 'rgba(0,0,0,0.10)' } }
      }
    }
  });
}
document.getElementById('envChartSelect').addEventListener('change', renderEnvChart);

/* ============================================================
   RENDER: BATTERY / POWER
   ============================================================ */
function renderBattery(){
  document.getElementById('socValue').innerHTML = `${live.soc.toFixed(0)}<span class="unit">%</span>`;
  document.getElementById('socBar').style.width = live.soc + '%';
  document.getElementById('socBar').style.background = live.soc < thresholds.socLow ? 'var(--danger)' : 'var(--teal)';
  document.getElementById('socSub').textContent = live.soc < thresholds.socLow ? 'Below configured minimum — consider load shedding' : 'Battery bank healthy';

  const gen = (devices.solar ? live.solarW : 0) + (devices.wind ? live.windW : 0) + (devices.wave ? live.waveW : 0);
  const net = Math.round(gen - live.loadW);
  document.getElementById('netPower').innerHTML = `${net>0?'+':''}${net}<span class="unit">W</span>`;
  document.getElementById('netPowerSub').textContent = net >= 0 ? 'Charging — generation exceeds load' : 'Discharging — load exceeds generation';

  const cards = document.getElementById('sourceCards');
  cards.innerHTML = `
    ${sourceCard('solar','Solar array','#e08a00', live.solarW, devices.solar, '☀')}
    ${sourceCard('wind','Wind turbine','#2a7bc0', live.windW, devices.wind, '🌬')}
    ${sourceCard('wave','Wave converter','#1d4f8c', live.waveW, devices.wave, '🌊')}
  `;
}
function sourceCard(id,name,color,watts,on,glyph){
  return `<div class="card source-card source-${id}">
    <div class="icon-wrap" style="background:${color}22;">
      <span style="font-size:16px;">${glyph}</span>
    </div>
    <h3>${name}</h3>
    <div class="metric" style="color:${on?'inherit':'var(--foam-dim)'};">${on?Math.round(watts):'0'}<span class="unit">W</span></div>
    <div class="metric-sub">${on ? 'Online' : 'Offline (disabled in Site Settings)'}</div>
  </div>`;
}

let powerChartObj = null;
function renderPowerChart(){
  const slice = sliceByMinutes(getRangeMinutes('powerRange', 60), 60);
  const labels = slice.map(h => new Date(h.t).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}));
  const ctx = document.getElementById('powerChart');
  if(powerChartObj) powerChartObj.destroy();
  powerChartObj = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        { label: 'Solar', data: slice.map(h=>h.solarW), borderColor:'#e08a00', backgroundColor:'transparent', tension:0.35, pointRadius:0, borderWidth:3 },
        { label: 'Wind', data: slice.map(h=>h.windW), borderColor:'#2a7bc0', backgroundColor:'transparent', tension:0.35, pointRadius:0, borderWidth:3 },
        { label: 'Wave', data: slice.map(h=>h.waveW), borderColor:'#1d4f8c', backgroundColor:'transparent', tension:0.35, pointRadius:0, borderWidth:3 }
      ]
    },
    options: {
      responsive:true, maintainAspectRatio:false,
      plugins:{ legend:{ labels:{ color:'#10232e' } } },
      scales:{
        x:{ ticks:{ color:'#40586a', maxTicksLimit:8 }, grid:{ color:'rgba(0,0,0,0.08)' } },
        y:{ ticks:{ color:'#40586a' }, grid:{ color:'rgba(0,0,0,0.10)' } }
      }
    }
  });
}

// Range selectors: remembered per browser, available to admin and viewers
[['envRange','th_envRange'], ['powerRange','th_powerRange']].forEach(([id, key]) => {
  const el = document.getElementById(id);
  const saved = loadJSON(key, null);
  if(saved && [...el.options].some(o => o.value === String(saved))) el.value = String(saved);
  el.addEventListener('change', () => {
    saveJSON(key, el.value);
    if(id === 'envRange') renderEnvChart();
    else { updatePowerTitle(); renderPowerChart(); }
  });
});
updatePowerTitle();

/* ============================================================
   READ SENSORS NOW (admin only) — same idea as "Snapshot now"
   Website writes /sensorConfig/readNow → shore receiver sees it (≤30 s)
   → asks the buoy over LoRa → buoy sends a reading right away
   ============================================================ */
const SENSOR_INTERVAL_MIN = 30;       // buoy sends every 30 minutes
let sensorNotice = null;              // { text, until }

function requestSensorRead(){
  if(session.role !== 'admin'){ showSensorNotice('Admin login required for Read sensors now'); return; }
  if(!window.__db) return;
  window.__dbSet(window.__dbRef(window.__db, '/sensorConfig/readNow'), Date.now())
    .then(() => showSensorNotice('Reading requested — new values in about 1–2 minutes', 150000))
    .catch(() => showSensorNotice('Could not send request (check Firebase rules)'));
}
function showSensorNotice(text, ms = 6000){
  sensorNotice = { text, until: Date.now() + ms };
  updateSensorInfo();
}
// Countdown label: last reading + 30 min
function updateSensorInfo(){
  const el = document.getElementById('sensorNextInfo');
  if(!el) return;
  if(sensorNotice && Date.now() < sensorNotice.until){ el.textContent = sensorNotice.text; return; }
  sensorNotice = null;
  if(!sensorUpdatedAt){ el.textContent = 'Next reading in --:--'; return; }
  const s = Math.round((sensorUpdatedAt + SENSOR_INTERVAL_MIN * 60000 - Date.now()) / 1000);
  el.textContent = s > 0
    ? 'Next reading in ' + String(Math.floor(s/60)).padStart(2,'0') + ':' + String(s%60).padStart(2,'0')
    : 'Next reading any moment';
}
document.getElementById('sensorReadNow')?.addEventListener('click', requestSensorRead);
setInterval(updateSensorInfo, 1000);

/* ============================================================
   CAMERA SNAPSHOTS — real photos from the 4 ESP32-CAMs
   Each camera takes 1 photo every 30 minutes → gateway (4G) →
   Firebase /camHistory/cam1..cam4 { ts, size, img(base64 jpeg) }
   Dropdown #camInterval:  "30" = latest snapshot of each camera
                           "60" = hourly summary (each hour = its two 30-min shots)
   "Snapshot now" (admin) writes /camConfig/snapNow → cameras shoot in ~1–3 min
   ============================================================ */
const camNames = ['Perimeter — North Dock','Perimeter — South Dock','Equipment Bay (East)','Turbine Mast (West)'];
const CAM_INTERVAL_MIN = 30;          // fixed in the camera firmware
const CAM_SUMMARY_HOURS = 12;         // hours shown in the hourly summary
let camPhotos = camNames.map(() => []);   // per camera: [{ts, img}] oldest → newest
let camNextAt = null;
let camNotice = null;                 // { text, until }

function camView(){
  return document.getElementById('camInterval').value === '60' ? 'summary' : 'latest';
}
function camImgSrc(p){ return 'data:image/jpeg;base64,' + p.img; }
function fmtCamTime(ts){
  return new Date(ts).toLocaleString([], {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'});
}
function fmtCamHour(ts){ return new Date(ts).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}); }

function buildCameraGrid(){
  const sel = document.getElementById('camInterval');
  const saved = loadJSON('th_camView', null);
  if(saved && [...sel.options].some(o => o.value === String(saved))) sel.value = String(saved);
  sel.addEventListener('change', () => { saveJSON('th_camView', sel.value); renderCamFrames(); });
  document.getElementById('camSnapNow').addEventListener('click', requestSnapshot);

  setInterval(updateCamCountdown, 1000);
  // refresh online/offline labels every minute while the page is open
  setInterval(() => {
    if(document.getElementById('page-camera').classList.contains('active') && !document.fullscreenElement) renderCamFrames();
  }, 60000);
  document.addEventListener('fullscreenchange', () => {
    if(!document.fullscreenElement) document.querySelectorAll('#camGrid img').forEach(im => im.style.objectFit = 'cover');
  });
  renderCamFrames();
}

// Called by startFirebaseSync(): listens to the latest photos of each camera
function startCameraSync(){
  const db = window.__db;
  camNames.forEach((_, i) => {
    const q = window.__dbQuery(window.__dbRef(db, `/camHistory/cam${i+1}`), window.__dbLimitToLast(CAM_SUMMARY_HOURS * 2 + 6));
    window.__dbOnValue(q, (snapshot) => {
      const list = [];
      snapshot.forEach(child => {
        const d = child.val();
        if(d && d.img) list.push({ ts: d.ts || 0, img: d.img });
      });
      list.sort((a, b) => a.ts - b.ts);
      camPhotos[i] = list;
      if(!document.fullscreenElement) renderCamFrames();
    }, (error) => console.error(`Firebase /camHistory/cam${i+1} read failed:`, error));
  });
}

// Draws the camera grid (latest view or hourly summary)
function renderCamFrames(){
  const grid = document.getElementById('camGrid');
  if(!grid) return;
  const summary = camView() === 'summary';
  grid.innerHTML = camNames.map((name, i) => summary ? camSummaryTile(name, i) : camLatestTile(name, i)).join('');
  updateCamCountdown();
}

function camStatus(i){
  const last = camPhotos[i][camPhotos[i].length - 1];
  if(!last) return { text: 'Waiting for snapshot…', online: true, last: null };
  const online = Date.now() - last.ts < (CAM_INTERVAL_MIN * 2 + 5) * 60000;   // 2 missed shots = offline
  return { text: 'Snapshot: ' + fmtCamTime(last.ts) + (online ? '' : ' · OFFLINE'), online, last };
}

function camLatestTile(name, i){
  const st = camStatus(i);
  const media = st.last
    ? `<img id="camImg${i}" src="${camImgSrc(st.last)}" alt="CAM ${i+1} snapshot" style="width:100%;height:100%;object-fit:cover;display:block;">`
    : `<div style="width:100%;height:100%;min-height:180px;display:flex;align-items:center;justify-content:center;color:var(--foam-dim);">No snapshot yet</div>`;
  return `
    <div>
      <div class="cam-feed">
        ${media}
        <div class="cam-overlay"><span>CAM ${i+1} · ${name}</span></div>
      </div>
      <div class="cam-caption">
        <span id="camTime${i}" style="${st.online ? '' : 'color:var(--danger);'}">${st.text}</span>
        <div class="cam-actions">
          <div class="icon-btn" title="Download snapshot" onclick="snapCam(${i})">📷</div>
          <div class="icon-btn" title="Fullscreen" onclick="camFullscreen(${i})">⛶</div>
        </div>
      </div>
    </div>`;
}

function camSummaryTile(name, i){
  const byHour = new Map();
  camPhotos[i].forEach(p => {
    const h = Math.floor(p.ts / 3600000) * 3600000;
    if(!byHour.has(h)) byHour.set(h, []);
    byHour.get(h).push(p);
  });
  const hours = [...byHour.keys()].sort((a, b) => b - a).slice(0, CAM_SUMMARY_HOURS);
  const rows = hours.length ? hours.map(h => {
    const shots = byHour.get(h);
    return `
      <div style="margin-top:10px;">
        <div style="font-size:14px;color:var(--foam-dim);margin-bottom:6px;">
          ${new Date(h).toLocaleDateString([], {month:'short', day:'numeric'})} · ${fmtCamHour(h)} – ${fmtCamHour(h + 3600000)} · ${shots.length} snapshot${shots.length === 1 ? '' : 's'}
        </div>
        <div style="display:flex;gap:8px;">
          ${shots.map(p => `
            <figure style="margin:0;flex:1;min-width:0;">
              <img src="${camImgSrc(p)}" alt="CAM ${i+1} at ${fmtCamHour(p.ts)}" onclick="camOpenImage(this)"
                   style="width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:8px;display:block;cursor:zoom-in;">
              <figcaption style="font-size:13px;color:var(--foam-dim);margin-top:3px;">${fmtCamHour(p.ts)}</figcaption>
            </figure>`).join('')}
          ${shots.length < 2 ? `<div style="flex:1;aspect-ratio:4/3;border:1px dashed var(--foam-dim);border-radius:8px;display:flex;align-items:center;justify-content:center;color:var(--foam-dim);">—</div>` : ''}
        </div>
      </div>`;
  }).join('') : `<div style="padding:20px 0;color:var(--foam-dim);">No snapshots yet</div>`;
  return `
    <div class="card" style="padding:14px;">
      <div style="font-weight:600;">CAM ${i+1} · ${name}</div>
      <div style="max-height:460px;overflow-y:auto;">${rows}</div>
    </div>`;
}

// "Snapshot now" — admin only
function requestSnapshot(){
  if(session.role !== 'admin'){ showCamNotice('Admin login required for Snapshot now'); return; }
  if(!window.__db) return;
  window.__dbSet(window.__dbRef(window.__db, '/camConfig/snapNow'), Date.now())
    .then(() => showCamNotice('Snapshot requested — new photos in about 1–3 minutes', 120000))
    .catch(() => showCamNotice('Could not send request (check Firebase rules)'));
}
function showCamNotice(text, ms = 6000){
  camNotice = { text, until: Date.now() + ms };
  updateCamCountdown();
}

// Countdown label: newest snapshot + 30 min
function updateCamCountdown(){
  const el = document.getElementById('camNextInfo');
  if(!el) return;
  if(camNotice && Date.now() < camNotice.until){ el.textContent = camNotice.text; return; }
  camNotice = null;
  const newest = Math.max(0, ...camPhotos.map(a => a.length ? a[a.length - 1].ts : 0));
  if(!newest){ el.textContent = 'Next snapshot in --:--'; return; }
  camNextAt = newest + CAM_INTERVAL_MIN * 60000;
  const s = Math.round((camNextAt - Date.now()) / 1000);
  el.textContent = s > 0
    ? 'Next snapshot in ' + String(Math.floor(s/60)).padStart(2,'0') + ':' + String(s%60).padStart(2,'0')
    : 'Next snapshot any moment';
}

// Download the latest snapshot of a camera as .jpg
function snapCam(i){
  const last = camPhotos[i][camPhotos[i].length - 1];
  if(!last) return;
  const link = document.createElement('a');
  link.download = `cam${i+1}_${new Date(last.ts).toISOString().replace(/[:.]/g, '-')}.jpg`;
  link.href = camImgSrc(last);
  link.click();
}
function camFullscreen(i){
  const img = document.getElementById('camImg' + i);
  if(img) camOpenImage(img);
}
function camOpenImage(img){
  if(!img.requestFullscreen) return;
  img.style.objectFit = 'contain';
  img.requestFullscreen();
}

/* ============================================================
   DATA LOGS
   ============================================================ */
let logsPage = 0;
const LOGS_PER_PAGE = 12;
function flattenLogs(){
  const rows = [];
  history.forEach(h => {
    rows.push({ t:h.t, param:'humidity', label:'Humidity', value:h.humidity+' %', raw:h.humidity, status: h.humidity>thresholds.humidityHigh?'warn':'ok' });
    rows.push({ t:h.t, param:'salinity', label:'Salinity', value:h.salinity+' ppt', raw:h.salinity, status: h.salinity>thresholds.salinityHigh?'warn':'ok' });
    rows.push({ t:h.t, param:'waterTemp', label:'Water Temperature', value:h.waterTemp+' °C', raw:h.waterTemp, status: h.waterTemp>thresholds.tempHigh?'warn':'ok' });
    rows.push({ t:h.t, param:'ph', label:'pH', value:h.ph, raw:h.ph, status: (h.ph<thresholds.phLow||h.ph>thresholds.phHigh)?'bad':'ok' });
    rows.push({ t:h.t, param:'soc', label:'Battery SOC', value:h.soc+' %', raw:h.soc, status: h.soc<thresholds.socLow?'bad':'ok' });
  });
  return rows.sort((a,b)=>b.t-a.t);
}
function renderLogsTable(){
  const typeFilter = document.getElementById('logFilterType').value;
  const dateFilter = document.getElementById('logFilterDate').value;
  const search = document.getElementById('logSearch').value.trim().toLowerCase();
  let rows = flattenLogs();
  if(typeFilter !== 'all') rows = rows.filter(r => r.param === typeFilter);
  if(dateFilter) rows = rows.filter(r => new Date(r.t).toISOString().slice(0,10) === dateFilter);
  if(search) rows = rows.filter(r => r.label.toLowerCase().includes(search));

  const totalPages = Math.max(1, Math.ceil(rows.length / LOGS_PER_PAGE));
  logsPage = Math.min(logsPage, totalPages-1);
  const pageRows = rows.slice(logsPage*LOGS_PER_PAGE, logsPage*LOGS_PER_PAGE + LOGS_PER_PAGE);

  const tbody = document.querySelector('#logsTable tbody');
  tbody.innerHTML = pageRows.length ? pageRows.map(r => `
    <tr><td>${new Date(r.t).toLocaleString()}</td><td>${r.label}</td><td>${r.value}</td>
    <td><span class="badge ${r.status}">${r.status==='ok'?'Normal':r.status==='warn'?'Warning':'Critical'}</span></td></tr>
  `).join('') : `<tr><td colspan="4" class="empty">No log entries match these filters.</td></tr>`;
  document.getElementById('logsPageInfo').textContent = `Page ${logsPage+1} of ${totalPages}`;
  window.__filteredLogsForExport = rows;
}
['change','input'].forEach(evt => {
  document.getElementById('logFilterType').addEventListener(evt, () => { logsPage=0; renderLogsTable(); });
  document.getElementById('logFilterDate').addEventListener(evt, () => { logsPage=0; renderLogsTable(); });
  document.getElementById('logSearch').addEventListener(evt, () => { logsPage=0; renderLogsTable(); });
});
document.getElementById('logsPrev').addEventListener('click', () => { if(logsPage>0){ logsPage--; renderLogsTable(); } });
document.getElementById('logsNext').addEventListener('click', () => { logsPage++; renderLogsTable(); });
document.getElementById('clearFilterBtn').addEventListener('click', () => {
  document.getElementById('logFilterType').value = 'all';
  document.getElementById('logFilterDate').value = '';
  document.getElementById('logSearch').value = '';
  logsPage = 0; renderLogsTable();
});
document.getElementById('exportCsvBtn').addEventListener('click', () => {
  const rows = window.__filteredLogsForExport || flattenLogs();
  const csv = ['Timestamp,Parameter,Value,Status', ...rows.map(r => `${new Date(r.t).toISOString()},${r.label},${r.value},${r.status}`)].join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `tri-hybrid-logs-${Date.now()}.csv`;
  link.click();
});

/* ============================================================
   ADMIN SETTINGS
   ============================================================ */
function populateAdminFields(){
  document.getElementById('thSalinity').value = thresholds.salinityHigh;
  document.getElementById('thPhLow').value = thresholds.phLow;
  document.getElementById('thPhHigh').value = thresholds.phHigh;
  document.getElementById('thHumidity').value = thresholds.humidityHigh;
  document.getElementById('thSoc').value = thresholds.socLow;
  document.getElementById('thTemp').value = thresholds.tempHigh;
  document.querySelectorAll('.toggle').forEach(t => {
    const dev = t.dataset.device;
    t.classList.toggle('on', devices[dev]);
  });
}
document.querySelectorAll('.toggle').forEach(t => {
  t.addEventListener('click', () => {
    if(session.role !== 'admin') return;
    const dev = t.dataset.device;
    devices[dev] = !devices[dev];
    t.classList.toggle('on', devices[dev]);
    saveJSON('th_devices', devices);
    if (window.__db) window.__dbSet(window.__dbRef(window.__db, `/devices/${dev}`), devices[dev]);
  });
});
document.getElementById('saveThresholdsBtn').addEventListener('click', () => {
  thresholds.salinityHigh = parseFloat(document.getElementById('thSalinity').value);
  thresholds.phLow = parseFloat(document.getElementById('thPhLow').value);
  thresholds.phHigh = parseFloat(document.getElementById('thPhHigh').value);
  thresholds.humidityHigh = parseFloat(document.getElementById('thHumidity').value);
  thresholds.socLow = parseFloat(document.getElementById('thSoc').value);
  thresholds.tempHigh = parseFloat(document.getElementById('thTemp').value);
  saveJSON('th_thresholds', thresholds);
  if (window.__db) window.__dbSet(window.__dbRef(window.__db, '/thresholds'), thresholds);
  const msg = document.getElementById('adminSaveMsg');
  msg.textContent = 'Settings saved.';
  setTimeout(() => msg.textContent = '', 2500);
});
document.getElementById('saveAccountBtn').addEventListener('click', () => {
  const u = document.getElementById('newUsername').value.trim();
  const p = document.getElementById('newPassword').value;
  if(session.role !== 'admin') return;
  if(u && u !== session.username && usernameTaken(u)){
    const m = document.getElementById('adminSaveMsg');
    m.style.color = 'var(--danger)'; m.textContent = 'That username is already used by another admin.';
    setTimeout(() => { m.textContent = ''; m.style.color = ''; }, 3500);
    return;
  }
  if(session.adminKey){
    // extra admin: update only their own entry in /admins
    const me = admins[session.adminKey];
    if(u) me.username = u;
    if(p) me.password = p;
    saveJSON('th_admins', admins);
    if (window.__db) window.__dbSet(window.__dbRef(window.__db, `/admins/${session.adminKey}`), me);
    session.username = me.username;
  } else {
    // main admin: update /account
    if(u) account.username = u;
    if(p) account.password = p;
    saveJSON('th_account', account);
    if (window.__db) window.__dbSet(window.__dbRef(window.__db, '/account'), account);
    session.username = account.username;
  }
  applyRole();
  document.getElementById('newUsername').value = '';
  document.getElementById('newPassword').value = '';
  const msg = document.getElementById('adminSaveMsg');
  msg.textContent = 'Account updated.';
  setTimeout(() => msg.textContent = '', 2500);
});

/* ============================================================
   ADMINS — add / remove extra admin accounts (Site Settings)
   Main admin = /account (cannot be removed). Extra admins = /admins/{key}
   ============================================================ */
function usernameTaken(u){
  const name = u.toLowerCase();
  if(account.username.toLowerCase() === name) return true;
  return Object.values(admins).some(a => a && a.username.toLowerCase() === name);
}
function escapeHtml(s){
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function showAdminListMsg(text, ok = true){
  const m = document.getElementById('adminListMsg');
  m.style.color = ok ? 'var(--ok)' : 'var(--danger)';
  m.textContent = text;
  setTimeout(() => m.textContent = '', 3500);
}
function renderAdminList(){
  const el = document.getElementById('adminList');
  if(!el) return;
  const rows = [`<div class="settings-row"><div><div class="lbl">${escapeHtml(account.username)}</div><div class="desc">Main admin${session.adminKey === null && session.role === 'admin' ? ' · you' : ''}</div></div></div>`];
  Object.keys(admins).forEach(k => {
    const a = admins[k];
    if(!a) return;
    const isMe = session.adminKey === k;
    rows.push(`<div class="settings-row"><div><div class="lbl">${escapeHtml(a.username)}</div><div class="desc">Admin${isMe ? ' · you' : ''}</div></div>
      ${isMe ? '' : `<button class="btn ghost small" type="button" data-remove-admin="${k}">Remove</button>`}</div>`);
  });
  el.innerHTML = rows.join('');
}
document.getElementById('adminList').addEventListener('click', (e) => {
  const key = e.target.closest('[data-remove-admin]')?.dataset.removeAdmin;
  if(!key || session.role !== 'admin' || !admins[key]) return;
  const name = admins[key].username;
  if(!confirm(`Remove admin "${name}"?`)) return;
  delete admins[key];
  saveJSON('th_admins', admins);
  if (window.__db) window.__dbSet(window.__dbRef(window.__db, `/admins/${key}`), null);
  renderAdminList();
  showAdminListMsg(`Removed ${name}.`);
});
document.getElementById('addAdminBtn').addEventListener('click', () => {
  if(session.role !== 'admin') return;
  const uEl = document.getElementById('addAdminUser');
  const pEl = document.getElementById('addAdminPass');
  const u = uEl.value.trim();
  const p = pEl.value;
  if(!u || !p){ showAdminListMsg('Enter a username and password.', false); return; }
  if(p.length < 6){ showAdminListMsg('Password must be at least 6 characters.', false); return; }
  if(usernameTaken(u)){ showAdminListMsg('That username already exists.', false); return; }
  const entry = { username: u, password: p };
  if (window.__db) {
    const newRef = window.__dbPush(window.__dbRef(window.__db, '/admins'));
    admins[newRef.key] = entry;
    window.__dbSet(newRef, entry).catch(() => showAdminListMsg('Could not save (check Firebase rules for /admins).', false));
  } else {
    admins['local' + Date.now()] = entry;
  }
  saveJSON('th_admins', admins);
  uEl.value = ''; pEl.value = '';
  renderAdminList();
  showAdminListMsg(`Added ${u}.`);
});

/* ============================================================
   SHOW / HIDE PASSWORD — adds an eye button to every password box
   (login, admin account, add admin)
   ============================================================ */
const EYE_OPEN = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_SHUT = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M17.9 17.9A10.9 10.9 0 0 1 12 19c-7 0-11-7-11-7a19.8 19.8 0 0 1 5.1-5.9M9.9 4.2A10.4 10.4 0 0 1 12 4c7 0 11 7 11 7a19.9 19.9 0 0 1-2.2 3.2"/><path d="M14.1 14.1a3 3 0 1 1-4.2-4.2"/><path d="M1 1l22 22"/></svg>';
function addPasswordToggles(){
  document.querySelectorAll('input[type=password]').forEach(input => {
    if(input.parentElement.classList.contains('pw-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'pw-wrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pw-toggle';
    btn.setAttribute('aria-label', 'Show password');
    btn.innerHTML = EYE_OPEN;
    btn.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.innerHTML = show ? EYE_SHUT : EYE_OPEN;
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      input.focus();
    });
    wrap.appendChild(btn);
  });
}
// hide the password again when the login box closes or the admin saves
function hideAllPasswords(){
  document.querySelectorAll('.pw-wrap input').forEach(i => { i.type = 'password'; });
  document.querySelectorAll('.pw-toggle').forEach(b => { b.innerHTML = EYE_OPEN; b.setAttribute('aria-label', 'Show password'); });
}
addPasswordToggles();
['loginBtn','loginClose','guestBtn','saveAccountBtn','addAdminBtn'].forEach(id =>
  document.getElementById(id)?.addEventListener('click', () => setTimeout(hideAllPasswords, 0)));

/* ============================================================
   INIT
   ============================================================ */
buildCameraGrid();
applyRole();
startClock();
setInterval(renderAll, 30000);   // keeps the pH "updated / no recent data" label current
// Firebase module loads after this script, so start syncing once the page is ready
window.addEventListener('DOMContentLoaded', () => {
  if(!window.__firebaseStarted){ window.__firebaseStarted = true; startFirebaseSync(); }
});
