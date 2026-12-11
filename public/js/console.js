(function () {
  const { api, ui } = SX;
  const { h } = ui;
  let id = null; // server id, diisi setelah me() (login) selesai
  const $ = (x) => document.getElementById(x);
  let lastState = null;
  let lastLog = '';

  // Tunggu login (me) selesai dulu — shell + server id baru benar
  // setelah itu. 401 sudah diarahkan ke login oleh api.js.
  api.me().then(() => {
    ui.shell('console');
    const s = ui.currentServer();
    if (!s) return; // tidak ada bot yang bisa diakses — shell() sudah menampilkan pesannya
    id = s.id;
    $('update').append(renderUpdate(api.server(id)));
    api.onChange(render);
    render();
    refreshPairing();
    setInterval(refreshPairing, 2000);
  }).catch(() => { /* abaikan */ });

  let pairingEpoch = 0;
  let hidden = false;
  let lastPairing = '';
  async function refreshPairing() {
    const box = $('pairing');
    if (!box || hidden || !id || api.selectedBotId() !== id) return;
    const epoch = ++pairingEpoch;
    if (!lastPairing) box.replaceChildren(h('p', {}, 'Memeriksa kode terbaru…'));
    try {
      const data = await api.pairing(id);
      if (hidden || epoch !== pairingEpoch || data.botId !== id || api.selectedBotId() !== id) return;
      if (data.active === false) { lastPairing = 'hidden'; box.replaceChildren(); box.hidden = true; return; }
      box.hidden = false;
      const sig = JSON.stringify([id, data.message, data.code || '']);
      if (sig === lastPairing) return;
      lastPairing = sig;
      box.replaceChildren(h('h2', {}, 'Pairing WhatsApp · ' + api.server(id).name),
        h('p', {}, data.message),
        data.code ? h('strong', { class: 'num' }, data.code) : '',
        h('p', {}, 'Di WhatsApp pada ponsel nomor bot: buka Setelan atau menu ⋮ → Perangkat tertaut → Tautkan perangkat → Tautkan dengan nomor telepon. Masukkan kode terbaru di atas.'),
        h('p', { class: 'small muted' }, 'PM2 online hanya menyatakan proses berjalan. Koneksi WhatsApp belum dapat dipastikan. Kode lama tidak ditawarkan sebagai kode aktif; permintaan kode baru belum tersedia.'));
    } catch (e) {
      if (!hidden && epoch === pairingEpoch && api.selectedBotId() === id) {
        lastPairing = ''; box.hidden = false; box.replaceChildren(h('p', {}, e.message));
      }
    }
  }
  window.addEventListener('pagehide', () => { hidden = true; pairingEpoch++; $('pairing')?.replaceChildren(); });
  window.addEventListener('pageshow', () => { hidden = false; refreshPairing(); });

  async function power(action) {
    const s = api.server(id);
    if (action === 'kill') {
      const yes = await ui.confirm({
        title: 'Kill ' + s.name + '?',
        message: 'Proses dimatikan paksa. Data yang belum tersimpan bisa hilang. PM2 dapat menyalakan bot kembali.',
        ok: 'Kill', danger: true,
      });
      if (!yes) return;
    }
    try { $('pairing')?.replaceChildren(); pairingEpoch++; lastPairing = ''; await api.power(id, action, action === 'kill'); await refreshPairing(); }
    catch (e) { ui.toast(e.message); }
  }

  function renderPower(state) {
    const off = state === 'offline';
    const running = state === 'running';
    $('power').replaceChildren(
      ui.button('Start', { icon: 'play', class: off ? 'primary' : '', disabled: !off, onclick: () => power('start') }),
      ui.button('Restart', { icon: 'restart', disabled: !running, onclick: () => power('restart') }),
      ui.button('Stop', { icon: 'stop', disabled: !running, onclick: () => power('stop') }),
      ui.button('Kill', { icon: 'kill', class: 'danger', disabled: off, onclick: () => power('kill') }));
    $('command').disabled = !running;
    $('send').disabled = !running;
    $('command').placeholder = running ? 'Ketik perintah' : 'Bot tidak berjalan';
  }

  function renderLog(s) {
    const tail = s.logs[s.logs.length - 1];
    const sig = s.logs.length + ':' + (tail ? tail.t + tail.text : '');
    if (sig === lastLog) return;
    const box = $('log');
    const atBottom = !lastLog || box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    lastLog = sig;
    box.replaceChildren(...s.logs.map((l) =>
      h('div', { class: 'log-line', 'data-level': l.level }, h('time', {}, ui.time(l.t)), h('span', {}, ...ui.ansi(l.text)))));
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  // Log Panel (aksi panel sendiri) — tampil terpisah, default collapsed
  // via <details>. Di-render hanya bila bagiannya dibuka/dilihat.
  let lastPanelLog = '';
  function renderPanelLog(s) {
    const box = $('panel-log');
    if (!box) return;
    const list = s.panelLogs || [];
    const tail = list[list.length - 1];
    const sig = list.length + ':' + (tail ? tail.t + tail.text : '');
    if (sig === lastPanelLog) return;
    const atBottom = !lastPanelLog || box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    lastPanelLog = sig;
    if (!list.length) {
      box.replaceChildren(h('div', { class: 'log-empty' }, 'Belum ada aksi panel.'));
      return;
    }
    box.replaceChildren(...list.map((l) =>
      h('div', { class: 'log-line', 'data-level': l.level }, h('time', {}, ui.time(l.t)), h('span', {}, ...ui.ansi(l.text)))));
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  // Kartu info ala Pterodactyl (modulnya saja, bukan gayanya) — Uptime,
  // CPU Load, Memory, Disk, Network Inbound/Outbound. Di-render dari
  // status yang sudah di-poll tiap 3 detik. TIDAK ada kartu Address/IP.
  function fmtBps(v) {
    if (v == null) return '—';
    if (v < 1024) return Math.round(v) + ' B/s';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1).replace('.', ',') + ' KB/s';
    return (v / (1024 * 1024)).toFixed(2).replace('.', ',') + ' MB/s';
  }
  function infoCard(label, value, sub) {
    return h('div', { class: 'info-card' },
      h('span', { class: 'small muted' }, label),
      h('strong', { class: 'num' }, value),
      sub ? h('span', { class: 'small muted' }, sub) : null);
  }
  function renderInfo(s) {
    const host = api.host();
    const off = s.status === 'offline';
    $('info').replaceChildren(
      h('h2', {}, 'Info'),
      h('div', { class: 'info-grid' },
        infoCard('Uptime', ui.uptime(s.since), 'bot'),
        infoCard('CPU Load', off ? '—' : (s.cpu || 0) + '%', 'bot'),
        infoCard('Memory', off ? '—' : ui.mb(s.ram), 'dari ' + ui.mb(host.ramTotal) + ' (VPS)'),
        infoCard('Disk', off ? '—' : ui.dec(s.disk) + ' GB', 'dari ' + host.diskTotal + ' GB (VPS)'),
        infoCard('Inbound', fmtBps(s.netRxBps), 'network VPS · unduh'),
        infoCard('Outbound', fmtBps(s.netTxBps), 'network VPS · unggah')));
  }

  /* Satu seri per grafik. Sentuh atau arahkan kursor untuk membaca nilainya. */
  function chart(target, title, points, key, max, fmt, limit) {
    const W = 300, H = 90, P = 6;
    const x = (i) => P + (i / (points.length - 1)) * (W - 2 * P);
    const y = (v) => H - P - (Math.min(v, max) / max) * (H - 2 * P);
    const path = points.map((p, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(p[key]).toFixed(1)).join('');
    const last = points[points.length - 1];
    const readout = h('strong', { class: 'num' }, fmt(last[key]));

    const NS = 'http://www.w3.org/2000/svg';
    const node = (tag, attrs) => {
      const el = document.createElementNS(NS, tag);
      Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
      return el;
    };
    const svg = node('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': `${title}, sekarang ${fmt(last[key])}` });
    const stroke = { 'vector-effect': 'non-scaling-stroke', fill: 'none' };
    [0, 0.5, 1].forEach((f) => svg.append(node('line', { x1: 0, x2: W, y1: y(max * f), y2: y(max * f), stroke: 'var(--line)', ...stroke })));
    if (limit && limit < max) svg.append(node('line', { x1: 0, x2: W, y1: y(limit), y2: y(limit), stroke: 'var(--text)', 'stroke-dasharray': '4 4', ...stroke }));
    svg.append(
      node('path', { d: `${path}L${x(points.length - 1)} ${H - P}L${P} ${H - P}Z`, fill: 'var(--accent)', opacity: 0.16 }),
      node('path', { d: path, stroke: 'var(--accent)', 'stroke-width': 2, ...stroke }),
      node('line', { x1: x(points.length - 1), x2: x(points.length - 1), y1: y(last[key]), y2: y(last[key]), stroke: 'var(--accent-strong)', 'stroke-width': 8, 'stroke-linecap': 'round', ...stroke }));
    const cross = node('line', { y1: 0, y2: H, x1: -9, x2: -9, stroke: 'var(--muted)', ...stroke });
    svg.append(cross);

    const point = (e) => {
      const r = svg.getBoundingClientRect();
      const i = Math.max(0, Math.min(points.length - 1, Math.round(((e.clientX - r.left) / r.width) * (points.length - 1))));
      cross.setAttribute('x1', x(i));
      cross.setAttribute('x2', x(i));
      readout.textContent = fmt(points[i][key]) + ' · ' + ui.time(points[i].t);
    };
    svg.addEventListener('pointermove', point);
    svg.addEventListener('pointerdown', point);
    svg.addEventListener('pointerleave', (e) => {
      if (e.pointerType !== 'mouse') return;
      cross.setAttribute('x1', -9);
      cross.setAttribute('x2', -9);
      readout.textContent = fmt(last[key]);
    });

    const wasHover = $(target).matches(':hover');
    if (wasHover) return; // biarkan pembacaan tetap diam selama dilihat
    $(target).replaceChildren(h('div', { class: 'chart' },
      h('div', { class: 'chart-head' }, h('span', { class: 'small muted' }, title), readout),
      svg,
      h('div', { class: 'chart-axis num' }, h('span', {}, ui.time(points[0].t)), h('span', {}, 'skala 0–' + fmt(max)))));
  }

  function renderUpdate(s) {
    return h('div', { class: 'stack' }, h('h2', {}, 'Update dari GitHub'),
      h('p', { class: 'small muted' }, 'Update belum tersedia. Fitur dibuka pada Tahap 6.'));
  }

  function render() {
    if (!api.selectedBotId() || api.selectedBotId() !== id || !api.server(id)) { document.getElementById('app').replaceChildren(); return; }
    const s = api.server(id);
    const now = ui.latest(s);
    const { ramLimit } = api.prefs();
    $('title').textContent = s.name;
    $('sub').textContent = s.type + ' · ' + ui.uptime(s.since);
    if (s.status !== lastState) { lastState = s.status; renderPower(s.status); }
    $('ram').replaceChildren(ui.gauge('RAM', now.ram, s.ramMax, ramLimit),
      h('p', { class: 'small muted num' }, 'CPU ' + now.cpu + '% · Disk ' + ui.dec(s.disk) + ' GB'));
    renderInfo(s);
    renderLog(s);
    renderPanelLog(s);
    if (s.history.length >= 2) {
      chart('chart-ram', 'RAM', s.history, 'ram', s.ramMax, ui.mb, ramLimit);
      chart('chart-cpu', 'CPU', s.history, 'cpu', 100, (v) => v + '%');
    }
  }

  const history = [];
  let cursor = 0;
  $('cmd').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('command').value.trim();
    if (!text) return;
    history.push(text);
    cursor = history.length;
    $('command').value = '';
    api.command(id, text).catch((e) => ui.toast(e.message));
    $('log').scrollTop = $('log').scrollHeight;
  });
  $('command').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    cursor = Math.max(0, Math.min(history.length, cursor + (e.key === 'ArrowUp' ? -1 : 1)));
    $('command').value = history[cursor] || '';
  });
})();
