(function () {
  const { api, ui } = SX;
  const { h } = ui;
  const busy = new Set();

  // Tunggu login (me) selesai dulu — daftar server + nama user baru
  // diketahui setelah itu. 401 sudah diarahkan ke login oleh api.js.
  api.me().then(() => {
    ui.shell('dashboard');
    if (api.isAdmin()) document.getElementById('users-link').hidden = false;
    if (api.isAdmin()) document.getElementById('create-link').hidden = false;
    api.onChange(render);
    render();
  }).catch(() => { /* abaikan */ });

  function restart(s) {
    busy.add(s.id);
    api.power(s.id, 'restart')
      .then(() => { ui.toast(s.name + ' sudah direstart'); })
      .catch((e) => { ui.toast(e.message); })
      .finally(() => { busy.delete(s.id); render(); });
    render();
  }

  async function kill(s) {
    const yes = await ui.confirm({
      title: 'Kill ' + s.name + '?',
      message: 'Proses dimatikan paksa. Data yang belum tersimpan bisa hilang. PM2 dapat menyalakan bot kembali.',
      ok: 'Kill', danger: true,
    });
    if (!yes) return;
    try { await api.power(s.id, 'kill', true); ui.toast('Sinyal Kill dikirim untuk ' + s.name); }
    catch (e) { ui.toast(e.message); }
  }

  function renderAlert() {
    const { ramLimit, swapLimit } = api.prefs();
    const host = api.host();
    const heavy = api.servers().filter((s) => ui.latest(s).ram > ramLimit);
    const swap = host.swapUsed > swapLimit;
    const box = document.getElementById('alert');
    if (!heavy.length && !swap) return box.replaceChildren();

    const lines = heavy.map((s) => h('div', { class: 'stack' },
      h('p', {}, h('strong', {}, s.name), ' memakai ' + ui.mb(ui.latest(s).ram) + ' RAM, di atas batas ' + ui.mb(ramLimit) + '.'),
      h('div', { class: 'alert-actions' },
        h('a', { class: 'btn', href: 'console.html#' + s.id }, 'Buka console'),
        ui.button('Kill', { class: 'danger', onclick: () => kill(s) }))));
    if (swap) lines.push(h('p', {}, 'Swap terisi ' + ui.mb(host.swapUsed) + ' dari ' + ui.mb(host.swapTotal) + '. VPS mulai kekurangan RAM.'));

    box.replaceChildren(h('div', { class: 'alert' }, ui.icon('warn'), h('div', { class: 'alert-body' }, lines)));
  }

  function row(s) {
    const now = ui.latest(s);
    const off = s.status !== 'running';
    return h('article', { class: 'server' },
      h('div', { class: 'server-top' },
        h('div', {},
          h('a', { class: 'server-name', href: 'console.html#' + s.id }, s.name),
          h('p', { class: 'small muted' }, s.type + ' · ' + ui.uptime(s.since))),
        ui.status(s.status)),
      h('div', { class: 'stack' },
        ui.gauge('RAM', now.ram, s.ramMax, api.prefs().ramLimit),
        h('p', { class: 'server-meta small muted num' },
          h('span', {}, 'CPU ' + now.cpu + '%'),
          h('span', {}, 'Disk ' + ui.dec(s.disk) + ' GB'))),
      h('div', { class: 'server-actions' },
        api.isAdmin() ? h('a', { class: 'btn', href: 'config.html#' + s.id }, 'Konfigurasi awal') : null,
        h('a', { class: 'btn', href: 'console.html#' + s.id }, ui.icon('terminal'), 'Log'),
        s.status === 'offline'
          ? ui.button('Start', { icon: 'play', class: 'primary', onclick: () => api.power(s.id, 'start').catch((e) => ui.toast(e.message)) })
          : ui.button('Restart', { icon: 'restart', disabled: off || busy.has(s.id), onclick: () => restart(s) })));
  }

  function render() {
    // Jangan ganti tombol yang sedang difokuskan lewat keyboard.
    const focused = document.activeElement;
    const keep = focused && focused.closest && focused.closest('#servers, #alert') && focused.matches(':focus-visible');
    const list = api.servers();
    const on = list.filter((s) => s.status === 'running').length;
    document.getElementById('summary').textContent = on + ' dari ' + list.length + ' berjalan';
    if (!keep) {
      renderAlert();
      if (!list.length) {
        // User biasa yang belum diberi akses ke bot mana pun.
        document.getElementById('servers').replaceChildren(
          h('div', { class: 'panel stack' },
            h('h2', {}, 'Belum ada bot yang ditetapkan'),
            h('p', { class: 'muted' }, 'Akun ini belum diberi akses ke bot mana pun. Minta admin menetapkan bot ke akun kamu, lalu muat ulang halaman ini.'),
            h('button', { class: 'btn', onclick: () => location.reload() }, 'Muat ulang')));
      } else {
        document.getElementById('servers').replaceChildren(...list.map(row));
      }
    }

    const host = api.host();
    const { swapLimit } = api.prefs();
    const pct = (v, max) => (max ? Math.min(100, (v / max) * 100) : 0);
    const meter = (v, max, warnAt) => h('div', { class: 'bar' + (pct(v, max) >= warnAt ? ' warn' : ''), 'aria-hidden': 'true' },
      h('i', { style: 'width:' + pct(v, max) + '%' }));
    document.getElementById('host').replaceChildren(
      h('div', { class: 'stat' }, ui.gauge('RAM', host.ramUsed, host.ramTotal, host.ramTotal)),
      h('div', { class: 'stat' }, ui.gauge('Swap', host.swapUsed, host.swapTotal, swapLimit)),
      h('div', { class: 'stat num' }, h('span', { class: 'small muted' }, 'CPU'), h('strong', {}, host.cpu + '%'), meter(host.cpu, 100, 85)),
      h('div', { class: 'stat num' }, h('span', { class: 'small muted' }, 'Disk'),
        h('strong', {}, ui.dec(host.diskUsed) + ' / ' + host.diskTotal + ' GB'), meter(host.diskUsed, host.diskTotal, 90)));
  }
})();
