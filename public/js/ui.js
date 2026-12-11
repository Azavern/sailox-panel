/* Komponen bersama. Teks dari server selalu lewat textContent, bukan innerHTML. */
window.SX = window.SX || {};

SX.ui = (function () {
  const ICONS = {
    terminal: '<path d="M4 7l5 5-5 5M12 18h8"/>',
    folder: '<path d="M3 6a1 1 0 011-1h5l2 3h9a1 1 0 011 1v9a1 1 0 01-1 1H4a1 1 0 01-1-1z"/>',
    file: '<path d="M6 3h8l4 4v14H6zM14 3v4h4"/>',
    archive: '<path d="M4 8h16v12H4zM3 4h18v4H3zM10 12h4"/>',
    sliders: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    play: '<path d="M7 5l12 7-12 7z"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="1"/>',
    restart: '<path d="M20 12a8 8 0 11-2.5-5.8M18 3v4h-4"/>',
    kill: '<path d="M6 6l12 12M18 6L6 18"/>',
    warn: '<path d="M12 4l9 16H3zM12 10v4M12 17v.5"/>',
    more: '<path d="M5 12h.5M12 12h.5M19 12h.5"/>',
    upload: '<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>',
    download: '<path d="M12 4v12M7 11l5 5 5-5M4 20h16"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
    branch: '<circle cx="6" cy="6" r="2"/><circle cx="6" cy="18" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 8v8M18 10c0 5-8 3-11 6"/>',
    copy: '<path d="M9 9h11v11H9zM5 15H4V4h11v1"/>',
    logout: '<path d="M10 4H4v16h6M15 8l4 4-4 4M19 12H9"/>',
  };

  function icon(name) {
    const t = document.createElement('template');
    t.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICONS[name] + '</svg>';
    return t.content.firstChild;
  }
  function logo() {
    const t = document.createElement('template');
    t.innerHTML = '<svg viewBox="0 0 32 32" fill="currentColor" aria-hidden="true"><path d="M17 3v20H5z"/><path d="M20 9l8 14h-8z" opacity=".55"/><path d="M3 26h26l-3 3H6z"/></svg>';
    return t.content.firstChild;
  }

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v === false || v === null || v === undefined) return;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    });
    children.flat().forEach((c) => {
      if (c !== null && c !== undefined && c !== false) el.append(c);
    });
    return el;
  }
  const button = (label, opts = {}) =>
    h('button', { type: opts.type || 'button', class: 'btn ' + (opts.class || ''), onclick: opts.onclick, disabled: opts.disabled },
      opts.icon ? icon(opts.icon) : null, label);

  /* ---------- Warna ANSI (SGR) di log ----------
     Bot menulis log dengan kode warna ANSI (terminal) — mis. banner
     cfonts warna cyan (ESC[36m … ESC[39m). File log pm2 menyimpan
     escape itu mentah; panel menafsirkannya di sini supaya tampil
     sebagai warna, bukan sebagai teks "[36m".
     Teks log TIDAK pernah jadi innerHTML: tiap potongan jadi text node
     (otomatis ter-escape oleh DOM), hanya <span style="color:…">
     buatan parser ini yang jadi elemen. Baris log bisa berisi teks
     bebas dari pesan WhatsApp, jadi ini penting. */
  const ANSI_FG = {
    30: '#64748b', 31: '#f8716f', 32: '#3ecf8e', 33: '#f5b83d',
    34: '#60a0ff', 35: '#d08cff', 36: '#38bdf8', 37: '#e8eefa',
    90: '#95a7c6', 91: '#fca5a5', 92: '#86efac', 93: '#fde68a',
    94: '#93c5fd', 95: '#e9d5ff', 96: '#67e8f9', 97: '#ffffff',
  };
  const ANSI_BG = {
    40: '#1f2937', 41: '#7f1d1d', 42: '#14532d', 43: '#713f12',
    44: '#1e3a5f', 45: '#581c87', 46: '#155e75', 47: '#334155',
    100: '#475569', 101: '#991b1b', 102: '#166534', 103: '#854d0e',
    104: '#1d4ed8', 105: '#86198f', 106: '#0e7490', 107: '#64748b',
  };
  // Palet xterm 256 warna (untuk 38;5;n / 48;5;n).
  function ansi256(n) {
    if (n < 8) return ['#000000', '#800000', '#008000', '#808000', '#000080', '#800080', '#008080', '#c0c0c0'][n];
    if (n < 16) return ['#808080', '#ff0000', '#00ff00', '#ffff00', '#0000ff', '#ff00ff', '#00ffff', '#ffffff'][n - 8];
    if (n < 232) {
      const v = n - 16, r = Math.floor(v / 36), g = Math.floor((v % 36) / 6), b = v % 6;
      const lv = (x) => (x === 0 ? 0 : 55 + 40 * x);
      return 'rgb(' + lv(r) + ',' + lv(g) + ',' + lv(b) + ')';
    }
    const g = 8 + 10 * (n - 232);
    return 'rgb(' + g + ',' + g + ',' + g + ')';
  }
  // Ubah teks berisi escape ANSI menjadi node DOM (text node + <span>
  // berwarna). Urutan non-SGR (gerakan kursor, clear, dsb.) di-strip.
  // Warna ANSI di dalam teks didahulukan atas warna level baris
  // (CSS .log-line[data-level]): potongan tanpa kode ANSI tetap jadi
  // text node polos, jadi warna level baris tetap berlaku untuknya.
  function ansi(text) {
    const nodes = [];
    const re = /\u001b\[([0-9;]*)m|\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b./g;
    let fg = null, bg = null, bold = false, last = 0, m;
    const push = (chunk) => {
      if (!chunk) return;
      if (!fg && !bg && !bold) { nodes.push(document.createTextNode(chunk)); return; }
      const span = document.createElement('span');
      const style = [];
      if (fg) style.push('color:' + fg);
      if (bg) style.push('background:' + bg);
      if (bold) style.push('font-weight:600');
      span.setAttribute('style', style.join(';'));
      span.append(document.createTextNode(chunk));
      nodes.push(span);
    };
    const applySgr = (params) => {
      const codes = params === '' ? [0] : params.split(';').map((x) => (x === '' ? 0 : parseInt(x, 10)));
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i];
        if (Number.isNaN(c)) continue;
        if (c === 0) { fg = null; bg = null; bold = false; }
        else if (c === 1) bold = true;
        else if (c === 22) bold = false;
        else if (c === 39) fg = null;
        else if (c === 49) bg = null;
        else if (ANSI_FG[c]) fg = ANSI_FG[c];
        else if (ANSI_BG[c]) bg = ANSI_BG[c];
        else if (c === 38 || c === 48) {
          const toFg = c === 38;
          if (codes[i + 1] === 5 && codes[i + 2] != null) {
            const col = ansi256(codes[i + 2]);
            if (toFg) fg = col; else bg = col;
            i += 2;
          } else if (codes[i + 1] === 2 && codes[i + 4] != null) {
            const col = 'rgb(' + codes[i + 2] + ',' + codes[i + 3] + ',' + codes[i + 4] + ')';
            if (toFg) fg = col; else bg = col;
            i += 4;
          }
        }
        // Kode lain (miring, garis bawah, dsb.) diabaikan.
      }
    };
    const src = String(text == null ? '' : text);
    while ((m = re.exec(src)) !== null) {
      push(src.slice(last, m.index));
      if (m[1] !== undefined) applySgr(m[1]);
      last = m.index + m[0].length;
    }
    push(src.slice(last));
    return nodes;
  }

  /* ---------- Format ---------- */
  const mb = (v) => (v >= 1024 ? (v / 1024).toFixed(2).replace('.', ',') + ' GB' : Math.round(v) + ' MB');
  const dec = (v) => String(v).replace('.', ',');
  const time = (t) => new Date(t).toLocaleTimeString('id-ID', { hour12: false }).replace(/\./g, ':');
  const date = (t) => new Date(t).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  function uptime(since) {
    if (!since) return 'Mati';
    const m = Math.floor((Date.now() - since) / 60000);
    if (m < 1) return 'Baru menyala';
    if (m < 60) return 'Hidup ' + m + ' menit';
    const hr = Math.floor(m / 60);
    return hr < 24 ? 'Hidup ' + hr + ' jam' : 'Hidup ' + Math.floor(hr / 24) + ' hari ' + (hr % 24) + ' jam';
  }

  const LABEL = { running: 'Berjalan', offline: 'Mati', starting: 'Menyala…', stopping: 'Berhenti…' };
  const status = (state) => h('span', { class: 'status', 'data-state': state, title: LABEL[state] }, LABEL[state]);
  const latest = (s) => s.history[s.history.length - 1];

  /* RAM dengan garis batas muat: garis putih = ambang peringatan. */
  function gauge(label, used, max, limit) {
    const pct = (v) => Math.min(100, (v / max) * 100) + '%';
    const over = limit < max && used > limit;
    return h('div', { class: 'gauge' + (over ? ' over' : '') },
      h('div', { class: 'gauge-head' },
        h('span', { class: 'small muted' }, label + (over ? ' · melewati batas' : '')),
        h('span', { class: 'gauge-value num' }, mb(used), h('small', {}, ' / ' + mb(max)))),
      h('div', { class: 'gauge-track', role: 'meter', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': max, 'aria-valuenow': Math.round(used) },
        h('div', { class: 'gauge-fill', style: 'width:' + pct(used) }),
        h('div', { class: 'gauge-ticks' }),
        limit < max ? h('div', { class: 'gauge-line', style: 'left:' + pct(limit) }) : null),
      limit < max
        ? h('div', { class: 'gauge-foot num' }, h('span', { class: 'limit', style: 'left:' + pct(limit) }, 'batas ' + mb(limit)))
        : null);
  }

  /* ---------- Toast, sheet, dialog (pengganti alert/confirm/prompt) ---------- */
  function toast(message) {
    let box = document.querySelector('.toasts');
    if (!box) { box = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' }); document.body.append(box); }
    const t = h('div', { class: 'toast' }, message);
    box.append(t);
    setTimeout(() => t.remove(), 3200);
  }

  function sheet(title, build, opts = {}) {
    const opener = document.activeElement;
    const box = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title }, h('h2', {}, title));
    const overlay = h('div', { class: 'overlay' }, box);
    let locked = !!opts.locked;
    const onKey = (e) => {
      if (e.key === 'Escape' && !locked) close();
      if (e.key !== 'Tab') return;
      const f = [...box.querySelectorAll('button, input, select, textarea')].filter((x) => !x.disabled);
      if (!f.length) return;
      const edge = e.shiftKey ? f[0] : f[f.length - 1];
      if (document.activeElement === edge || !box.contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? f[f.length - 1] : f[0]).focus();
      }
    };
    function close() {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      if (opener && opener.isConnected) opener.focus();
    }
    overlay.addEventListener('click', (e) => { if (e.target === overlay && !locked) close(); });
    document.addEventListener('keydown', onKey);
    build(box, close, (v) => { locked = v; });
    document.body.append(overlay);
    const first = box.querySelector('input, button');
    if (first) first.focus();
    return close;
  }

  function confirm({ title, message, ok, danger }) {
    return new Promise((resolve) => {
      sheet(title, (box, close) => {
        const done = (v) => { close(); resolve(v); };
        box.append(h('p', { class: 'muted' }, message),
          h('div', { class: 'sheet-actions' },
            button('Batal', { onclick: () => done(false) }),
            button(ok, { class: danger ? 'danger solid' : 'primary', onclick: () => done(true) })));
      }, { locked: true });
    });
  }

  /* Sheet progres untuk operasi bertahap. */
  function progress(title, labels, run) {
    sheet(title, async (box, close, lock) => {
      const items = labels.map((l) => h('li', {}, l));
      const done = button('Memproses…', { class: 'block', disabled: true, onclick: close });
      box.append(h('ol', { class: 'steps' }, items), done);
      const result = await run((i, state) => items[i].setAttribute('data-s', state));
      if (!result.ok) {
        box.insertBefore(h('div', { class: 'stack' },
          h('p', {}, 'Proses dihentikan. Bot masih memakai versi sebelumnya, dan backup sudah dibuat.'),
          h('pre', { class: 'logbox' }, result.error)), done);
      }
      done.textContent = result.ok ? 'Selesai' : 'Tutup';
      done.disabled = false;
      done.focus();
      lock(false);
    }, { locked: true });
  }

  /* ---------- Kerangka ---------- */
  function currentServer() {
    const id = location.hash.slice(1);
    const s = SX.api.selectBot(id || SX.api.selectedBotId());
    if (!s) return null;
    try { localStorage.setItem('sailox-last:' + s.id, s.id); } catch (e) { /* abaikan */ }
    return s;
  }

  // Hash adalah pemilih bot, bukan cache key. Muat ulang shell saat bot
  // diganti agar log/file dari bot sebelumnya tidak pernah dipasang ulang.
  window.addEventListener('hashchange', () => { if (!location.pathname.endsWith('login.html')) location.reload(); });

  // Nama user yang login + tombol keluar (di topbar semua halaman).
  function logoutBtn() {
    const name = SX.api.user() || '';
    return h('span', { class: 'user-chip' },
      name ? h('span', { class: 'user-name' }, name) : null,
      h('a', { class: 'icon-btn', href: 'login.html', 'aria-label': 'Keluar', title: 'Keluar' + (name ? ' (' + name + ')' : ''), onclick: (e) => { e.preventDefault(); SX.api.logout(); } }, icon('logout')));
  }

  // Pesan bila user ini belum punya bot (admin belum menetapkan bot ke
  // mereka). Tampil sebagai isi halaman, bukan halaman kosong.
  function noBotsNotice() {
    const app = document.getElementById('app');
    app.append(h('div', { class: 'page' },
      h('div', { class: 'panel stack' },
        h('h2', {}, 'Belum ada bot yang ditetapkan'),
        h('p', { class: 'muted' }, 'Akun ini belum diberi akses ke bot mana pun. Minta admin menetapkan bot ke akun kamu, lalu muat ulang halaman ini.'),
        h('button', { class: 'btn', onclick: () => location.reload() }, 'Muat ulang'))));
  }

  function shell(page) {
    const app = document.getElementById('app');
    if (page === 'dashboard') {
      app.prepend(h('header', { class: 'topbar' },
        h('a', { class: 'brand', href: 'index.html' }, logo(), 'Sailox Panel'),
        h('span', { class: 'spacer' }),
        logoutBtn()));
      return;
    }
    if (page === 'users') {
      // Halaman admin global (bukan per-bot): tanpa pilih server / nav.
      app.prepend(h('header', { class: 'topbar' },
        h('a', { class: 'icon-btn', href: 'index.html', 'aria-label': 'Kembali ke beranda' }, icon('back')),
        h('a', { class: 'brand', href: 'index.html' }, logo(), 'Sailox Panel'),
        h('span', { class: 'spacer' }),
        logoutBtn()));
      return;
    }
    const s = currentServer();
    if (!s) { // belum ada bot yang bisa diakses user ini
      app.prepend(h('header', { class: 'topbar' },
        h('a', { class: 'brand', href: 'index.html' }, logo(), 'Sailox Panel'),
        h('span', { class: 'spacer' }),
        logoutBtn()));
      noBotsNotice();
      return;
    }
    app.classList.add('has-nav');
    document.body.classList.add('with-sidebar');
    const select = h('select', {
      class: 'server-switch', id: 'server-switch', 'aria-label': 'Pilih server',
      onchange: (e) => { location.hash = e.target.value; },
    }, SX.api.servers().map((x) => h('option', { value: x.id, selected: x.id === s.id }, x.name)));
    const state = h('span', {});
    const paint = () => { const current = SX.api.server(s.id); state.replaceChildren(...(current ? [status(current.status)] : [])); };
    paint();
    SX.api.onChange(paint);

    app.prepend(
      h('header', { class: 'topbar' },
        h('a', { class: 'icon-btn', href: 'index.html', 'aria-label': 'Kembali ke daftar server' }, icon('back')),
        select, h('span', { class: 'spacer' }), state, logoutBtn()),
      h('nav', { class: 'nav', 'aria-label': 'Menu server' },
        h('a', { class: 'nav-brand', href: 'index.html', 'aria-label': 'Sailox Panel, kembali ke daftar server' }, logo(), 'Sailox Panel'),
        h('span', { class: 'nav-label', 'aria-hidden': 'true' }, 'Menu'),
        [['console', 'terminal', 'Console'], ['files', 'folder', 'Files'], ['backups', 'archive', 'Backups'], ['settings', 'sliders', 'Settings']]
          .map(([p, i, l]) => h('a', { href: p + '.html#' + s.id, 'aria-current': p === page ? 'page' : false }, icon(i), l))));

  }

  return { h, icon, logo, button, ansi, mb, dec, time, date, uptime, status, latest, gauge, toast, sheet, confirm, progress, shell, currentServer };
})();
