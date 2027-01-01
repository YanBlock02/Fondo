'use strict';
const $ = id => document.getElementById(id);
const REDIRECT = location.origin + location.pathname.replace(/index\.html$/, '').replace(/\/?$/, '/');
const SCOPES = 'user-read-playback-state user-modify-playback-state';
const store = {
  get: k => localStorage.getItem('fs_' + k),
  set: (k, v) => localStorage.setItem('fs_' + k, v),
  del: k => localStorage.removeItem('fs_' + k)
};
let state = null, trackId = null, fetchedAt = 0, timer = null, dragging = false, refreshing = null, waitUntil = 0;

const say = text => { $('msg').textContent = text; $('panelMsg').textContent = text; };
const fmt = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const connected = () => !!store.get('refresh');

/* ---------- OAuth con PKCE ---------- */
const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
const random = () => b64(crypto.getRandomValues(new Uint8Array(64)));

function saveClientId() {
  const id = $('clientId').value.trim();
  if (!/^[0-9a-f]{32}$/i.test(id)) { say('El Client ID debe tener 32 caracteres (0-9, a-f).'); return false; }
  if (id !== store.get('client')) { disconnect(); store.set('client', id); }
  say('Configuración guardada.');
  return true;
}

async function connect() {
  if (!saveClientId()) return;
  const verifier = random(), st = random();
  store.set('verifier', verifier); store.set('state', st);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  location.assign('https://accounts.spotify.com/authorize?' + new URLSearchParams({
    response_type: 'code', client_id: store.get('client'), redirect_uri: REDIRECT, scope: SCOPES,
    state: st, code_challenge_method: 'S256', code_challenge: b64(hash)
  }));
}

async function tokenRequest(params) {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', body: new URLSearchParams({ client_id: store.get('client'), ...params })
  });
  const data = await res.json();
  if (!res.ok) { const e = new Error(data.error_description || data.error); e.code = data.error; throw e; }
  store.set('access', data.access_token);
  store.set('expires', Date.now() + (data.expires_in - 60) * 1000);
  if (data.refresh_token) store.set('refresh', data.refresh_token);
}

async function finishLogin(url) {
  try {
    const q = new URL(url).searchParams;
    if (q.get('error')) throw new Error('Autorización cancelada.');
    if (!q.get('code') || q.get('state') !== store.get('state')) throw new Error('La dirección no corresponde a este intento. Pulsa Conectar de nuevo.');
    await tokenRequest({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: REDIRECT, code_verifier: store.get('verifier') });
    store.del('verifier'); store.del('state');
    say('Spotify conectado.'); renderStatus(); poll();
  } catch (e) { say('No se pudo conectar: ' + e.message); }
}

function disconnect() {
  ['access', 'refresh', 'expires', 'verifier', 'state'].forEach(store.del);
  clearTimeout(timer); render(null); renderStatus();
}

async function token() {
  if (Date.now() > Number(store.get('expires'))) {
    refreshing ||= tokenRequest({ grant_type: 'refresh_token', refresh_token: store.get('refresh') })
      .finally(() => refreshing = null);
    await refreshing;
  }
  return store.get('access');
}

/* ---------- API ---------- */
async function api(path, method = 'GET') {
  if (Date.now() < waitUntil) throw new Error('Spotify pide esperar unos segundos.');
  const res = await fetch('https://api.spotify.com/v1/me/player' + path, {
    method, headers: { Authorization: 'Bearer ' + await token() }
  });
  if (res.status === 429) waitUntil = Date.now() + (Number(res.headers.get('Retry-After')) || 10) * 1000;
  if (res.status === 401) store.set('expires', 0);
  if (!res.ok) {
    const reason = (await res.json().catch(() => ({}))).error?.message || res.status;
    throw new Error(res.status === 403 ? 'Spotify lo rechazó (requiere Premium y usuario autorizado): ' + reason : 'Error de Spotify: ' + reason);
  }
  if (method !== 'GET' || res.status === 204) return null;
  return res.json();
}

async function poll() {
  clearTimeout(timer);
  if (!connected() || document.hidden) return;
  try {
    render(await api('?additional_types=episode'));
    say(state ? '' : 'Abre Spotify y reproduce una canción.');
  } catch (e) {
    if (e.code === 'invalid_grant') { disconnect(); say('La sesión caducó. Vuelve a conectar.'); return; }
    say(e.message);
  }
  clearTimeout(timer);
  timer = setTimeout(poll, 3000);
}

async function command(path, method) {
  try { await api(path, method); setTimeout(poll, 500); }
  catch (e) { say(e.message); }
}

/* ---------- Pantalla ---------- */
function render(data) {
  state = data && data.item ? data : null;
  fetchedAt = Date.now();
  const item = state?.item, off = state?.actions?.disallows || {};
  $('prev').disabled = !state || !!off.skipping_prev;
  $('next').disabled = !state || !!off.skipping_next;
  $('play').disabled = !state || !!(state.is_playing ? off.pausing : off.resuming);
  $('seek').disabled = !state || !!off.seeking;
  $('play').textContent = state?.is_playing ? '❚❚' : '▶︎';
  $('play').setAttribute('aria-label', state?.is_playing ? 'Pausar' : 'Reproducir');
  const dev = state?.device;
  $('device').textContent = dev ? 'En ' + dev.name : '';
  $('volBox').hidden = !dev?.supports_volume;
  if (dev?.supports_volume && document.activeElement !== $('vol')) $('vol').value = dev.volume_percent;
  const id = item ? item.uri : null;
  if (id !== trackId) { trackId = id; showTrack(item); }
  tick();
}

function showTrack(item) {
  $('title').textContent = item?.name || 'Nada sonando';
  $('artist').textContent = item ? (item.artists?.map(a => a.name).join(', ') || item.show?.name || '') : (connected() ? '' : 'Conecta Spotify en ⚙️');
  $('album').textContent = item?.album?.name || '';
  const url = (item?.album?.images || item?.images)?.[0]?.url || 'icon.png';
  $('cover').classList.add('swap');
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    if ((item?.uri || null) !== trackId) return;
    $('cover').src = url; $('cover').classList.remove('swap');
    $('bg').style.backgroundImage = 'url("' + url + '")';
    tint(img);
  };
  img.onerror = () => $('cover').classList.remove('swap');
  img.src = url;
}

// Color medio de la portada (ponderado por saturación)
function tint(img) {
  try {
    const c = document.createElement('canvas'); c.width = c.height = 24;
    const x = c.getContext('2d'); x.drawImage(img, 0, 0, 24, 24);
    const d = x.getImageData(0, 0, 24, 24).data, sum = [0, 0, 0]; let total = 0;
    for (let i = 0; i < d.length; i += 4) {
      const w = Math.max(d[i], d[i+1], d[i+2]) - Math.min(d[i], d[i+1], d[i+2]) + 1;
      sum.forEach((_, k) => sum[k] += d[i+k] * w); total += w;
    }
    document.documentElement.style.setProperty('--tint', sum.map(v => Math.round(v / total)).join(','));
  } catch (e) { /* Sin acceso a los píxeles: queda el color anterior */ }
}

function position() {
  if (!state) return 0;
  const extra = state.is_playing ? Date.now() - fetchedAt : 0;
  return Math.min(state.progress_ms + extra, state.item.duration_ms);
}

function tick() {
  if (dragging) return;
  const dur = state?.item.duration_ms || 0, pos = position();
  $('seek').max = dur || 1; $('seek').value = pos;
  $('elapsed').textContent = fmt(pos); $('left').textContent = '-' + fmt(dur - pos);
}

function renderStatus() {
  $('status').textContent = connected() ? '🟢 Conectado a Spotify' : '⚪️ Sin conectar';
  if (!state) $('artist').textContent = connected() ? '' : 'Conecta Spotify en ⚙️';
  $('connect').hidden = connected(); $('disconnect').hidden = !connected();
}

/* ---------- Eventos ---------- */
$('openSettings').onclick = () => { $('panel').hidden = false; renderStatus(); };
$('closeSettings').onclick = () => $('panel').hidden = true;
$('panel').onclick = e => { if (e.target === $('panel')) $('panel').hidden = true; };
$('save').onclick = () => { saveClientId(); renderStatus(); };
$('connect').onclick = () => connect().catch(e => say(e.message));
$('disconnect').onclick = () => { disconnect(); say('Desconectado.'); };
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText(REDIRECT); say('URI copiada.'); }
  catch (e) { $('redirect').select(); say('Mantén pulsado el texto y elige Copiar.'); }
};
$('usePasted').onclick = () => finishLogin($('pasted').value.trim());
$('play').onclick = () => command(state.is_playing ? '/pause' : '/play', 'PUT');
$('prev').onclick = () => command('/previous', 'POST');
$('next').onclick = () => command('/next', 'POST');
$('seek').oninput = () => { dragging = true; $('elapsed').textContent = fmt($('seek').value); };
$('seek').onchange = () => { dragging = false; command('/seek?position_ms=' + Math.round($('seek').value), 'PUT'); };
$('vol').onchange = () => command('/volume?volume_percent=' + $('vol').value, 'PUT');
document.addEventListener('visibilitychange', poll);

/* ---------- Arranque ---------- */
$('redirect').value = REDIRECT;
$('clientId').value = store.get('client') || '';
renderStatus();
setInterval(tick, 500);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('service-worker.js').catch(() => {});

const query = new URLSearchParams(location.search);
if (query.has('code') || query.has('error')) {
  const back = location.href;
  history.replaceState(null, '', REDIRECT);
  if (store.get('verifier')) finishLogin(back);
  else {
    // Safari y la app instalada no comparten datos: hay que llevar la URL a la app
    $('panel').hidden = false; $('redirect').value = back;
    $('copy').textContent = 'Copiar dirección de retorno';
    $('copy').onclick = () => navigator.clipboard.writeText(back).then(() => say('Copiada. Pégala en la app instalada.'));
    say('Copia esta dirección y pégala en los ajustes de la app instalada.');
  }
} else poll();
