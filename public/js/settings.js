(function () {
  const { api, ui } = SX;
  const { h } = ui;
  let id = null; // server id, diisi setelah me() (login) selesai
  const $ = (x) => document.getElementById(x);
  const s = api.server();

  // Tunggu login (me) selesai dulu — shell + server id baru benar
  // setelah itu. 401 sudah diarahkan ke login oleh api.js.
  api.me().then(() => {
    ui.shell('settings');
    const srv = ui.currentServer();
    if (!srv) return; // tidak ada bot yang bisa diakses — shell() sudah menampilkan pesannya
    id = srv.id;
    initPasswordForm();
    initBlocksSection();
  }).catch(() => { /* abaikan */ });

  $('name').value = s.name;
  // Info startup (file/node/argumen) diisi dari polling status, yang baru tiba
  // setelah halaman terbuka — jadi diisi ulang tiap data berubah, bukan sekali.
  // Dropdown Node.js menampilkan versi yang terdeteksi, atau "Otomatis" bila
  // bot sedang mati / versinya tidak ada di daftar.
  function renderStartup() {
    const st = api.server().startup;
    $('file').value = st.file;
    $('args').value = st.args;
    $('auto').checked = st.autoRestart;
    const sel = $('node');
    const known = ['20', '22', '24'];
    sel.querySelectorAll('option[data-extra]').forEach((o) => o.remove());
    if (!st.node) {
      const o = new Option('Otomatis (ikut pm2)', ''); o.setAttribute('data-extra', '1'); sel.append(o);
    } else if (!known.includes(st.node)) {
      const o = new Option(st.node + ' (terdeteksi)', st.node); o.setAttribute('data-extra', '1'); sel.append(o);
    }
    sel.value = st.node || '';
  }
  renderStartup();
  api.onChange(renderStartup);
  // Peringatan memori: pilihan siap pakai (bukan angka mentah), supaya tidak
  // ada lagi jebakan validasi "step" browser (mis. 100 MB ditolak karena
  // kelipatan 16). Nilai tetap disimpan dalam MB, sama seperti sebelumnya,
  // jadi banner di Dashboard tidak berubah cara kerjanya.
  const RAM_PRESETS = [
    { v: 1024, label: '1 GB (disarankan)' },
    { v: 2048, label: '2 GB' },
    { v: 4096, label: '4 GB' },
    { v: 8192, label: '8 GB (seluruh RAM VPS)' },
  ];
  const SWAP_PRESETS = [
    { v: 0, label: 'Begitu swap terisi (0 MB, disarankan)' },
    { v: 100, label: '100 MB' },
    { v: 500, label: '500 MB' },
    { v: 1024, label: '1 GB' },
  ];
  function fmtChoice(v) {
    return v >= 1024 && v % 1024 === 0 ? (v / 1024) + ' GB' : v + ' MB';
  }
  function fillSelect(el, presets, current) {
    el.replaceChildren();
    if (!presets.some((p) => p.v === current)) {
      // Pertahankan pilihan lama supaya tidak hilang diam-diam.
      el.append(new Option(fmtChoice(current) + ' (pilihanmu sekarang)', String(current)));
    }
    for (const p of presets) el.append(new Option(p.label, String(p.v)));
    el.value = String(current);
  }
  fillSelect($('ramLimit'), RAM_PRESETS, api.prefs().ramLimit);
  fillSelect($('swapLimit'), SWAP_PRESETS, api.prefs().swapLimit);

  function renderNow() {
    const host = api.host();
    if (!host.ramTotal) return; // data status belum masuk, biarkan "Memuat…"
    const bot = api.servers()[0];
    const ram = bot ? ui.latest(bot).ram : 0;
    $('alert-now').textContent = 'Sekarang: RAM bot ' + ui.mb(ram) + ' · ' + (host.swapTotal ? 'Swap ' + ui.mb(host.swapUsed) + ' dari ' + ui.mb(host.swapTotal) : 'VPS ini tidak memakai swap') + '.';
  }
  api.onChange(renderNow);
  renderNow();

  $('server-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('name').value.trim();
    if (!name) return ui.toast('Nama server wajib diisi');
    await api.saveServer(id, { name });
    $('server-switch').selectedOptions[0].textContent = name;
    ui.toast('Nama server disimpan (hanya di browser ini).');
  });

  $('alert-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!e.target.reportValidity()) return;
    await api.savePrefs({ ramLimit: Number($('ramLimit').value), swapLimit: Number($('swapLimit').value) });
    ui.toast('Batas peringatan disimpan');
  });

  async function copy(value, node) {
    try {
      await navigator.clipboard.writeText(value);
      ui.toast('Disalin');
    } catch (err) {
      const range = document.createRange();
      range.selectNodeContents(node);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      ui.toast('Teks sudah dipilih, salin manual');
    }
  }
  const sftp = api.sftp();
  $('sftp').append(...[['Host', sftp.host], ['Port', String(sftp.port)], ['Username', sftp.user]].map(([k, v]) => {
    const value = h('span', { class: 'mono' }, v);
    return h('div', { class: 'kv' },
      h('div', {}, h('span', { class: 'small muted' }, k), value),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Salin ' + k, onclick: () => copy(v, value) }, ui.icon('copy')));
  }));

  $('reinstall').addEventListener('click', () => {
    const name = api.server(id).name;
    ui.sheet('Reinstall ' + name + '?', (box, close) => {
      const input = h('input', { class: 'input', id: 'confirm-name', autocomplete: 'off' });
      const ok = ui.button('Reinstall', { type: 'submit', class: 'danger solid', disabled: true });
      input.addEventListener('input', () => { ok.disabled = input.value !== name; });
      box.append(h('form', {
        class: 'stack',
        onsubmit: (e) => {
          e.preventDefault();
          if (input.value !== name) return;
          close();
          ui.progress('Reinstall ' + name, api.reinstallSteps, (onStep) => api.reinstall(id, onStep).catch((e) => ({ ok: false, error: e.message })));
        },
      }, h('p', { class: 'muted' }, 'Bot berhenti selama proses ini. Backup dibuat dulu.'),
      h('label', { class: 'field', for: 'confirm-name' }, 'Ketik "' + name + '" untuk melanjutkan', input),
      h('div', { class: 'sheet-actions' }, ui.button('Batal', { onclick: close }), ok)));
    });
  });

  $('logout').addEventListener('click', (e) => {
    e.preventDefault();
    api.logout();
  });

  // --- Ganti password (semua user) ---
  function initPasswordForm() {
    $('password-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('password-error');
      err.hidden = true;
      const oldPw = $('oldPassword').value;
      const next = $('newPassword').value;
      const conf = $('confirmPassword').value;
      if (next !== conf) { err.textContent = 'Password baru dan ulangannya tidak sama.'; err.hidden = false; return; }
      try {
        await api.changePassword(oldPw, next);
        e.target.reset();
        ui.toast('Password diganti. Perangkat lain yang login dengan akun ini sudah keluar.');
      } catch (err2) { err.textContent = err2.message; err.hidden = false; }
    });

  }

  // --- IP yang diblokir (admin saja) ---
  function initBlocksSection() {
    if (!api.isAdmin()) return; // bagian blokir hanya untuk admin
    // Daftar (IP+UA) yang kena hard block + tombol buka blokir manual.
    $('blocks-section').hidden = false;
    function fmtTime(ts) {
      try { return new Date(ts).toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); }
      catch (e) { return String(ts); }
    }
    async function renderBlocks() {
      const err = $('blocks-error');
      err.hidden = true;
      let list = [];
      try { list = await api.listBlocks(); } catch (e) { err.textContent = e.message; err.hidden = false; return; }
      if (!list.length) {
        $('blocks').replaceChildren(h('p', { class: 'muted' }, 'Tidak ada IP yang diblokir.'));
        return;
      }
      $('blocks').replaceChildren(...list.map((b) => {
        const ua = String(b.ua || 'unknown');
        return h('div', { class: 'kv' },
          h('div', {},
            h('span', { class: 'mono' }, b.ip),
            h('div', { class: 'small muted' }, 'UA: ' + (ua.length > 60 ? ua.slice(0, 60) + '…' : ua)),
            h('div', { class: 'small muted' }, (b.reason || '') + ' · diblokir ' + fmtTime(b.blockedAt) + ' · berakhir ' + fmtTime(b.expiresAt))),
          h('div', { class: 'row' },
            ui.button('Buka blokir', { class: 'sm', onclick: () => unblock(b) })));
      }));
    }
    async function unblock(b) {
      const yes = await ui.confirm({ title: 'Buka blokir ' + b.ip + '?', message: 'IP + User-Agent ini bisa login lagi.', ok: 'Buka blokir' });
      if (!yes) return;
      try { await api.unblockBlock(b.key); ui.toast('Blokir ' + b.ip + ' dibuka'); renderBlocks(); }
      catch (err) { ui.toast(err.message); }
    }
    renderBlocks();
  }
})();
