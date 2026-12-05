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
    initUserSection();
  }).catch(() => { /* abaikan */ });

  $('name').value = s.name;
  $('file').value = s.startup.file;
  $('node').value = s.startup.node;
  $('args').value = s.startup.args;
  $('auto').checked = s.startup.autoRestart;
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
    if (!host.swapTotal) return; // data status belum masuk, biarkan "Memuat…"
    const bot = api.servers()[0];
    const ram = bot ? ui.latest(bot).ram : 0;
    $('alert-now').textContent = 'Sekarang: RAM bot ' + ui.mb(ram) + ' · Swap ' + ui.mb(host.swapUsed) + ' dari ' + ui.mb(host.swapTotal) + '.';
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

  // --- Ganti password (semua user) + manajemen pengguna (admin saja) ---
  async function initUserSection() {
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

    if (!api.isAdmin()) return; // bagian Pengguna hanya untuk admin
    $('users-section').hidden = false;
    let allBots = [];
    try { allBots = await api.listBots(); } catch (e) { /* abaikan */ }
    // Checkbox bot untuk form tambah pengguna (admin otomatis bisa semua bot).
    if (allBots.length) {
      $('newUserBots').append(
        h('p', { class: 'small muted' }, 'Bot yang bisa diakses akun ini:'),
        ...allBots.map((b) => h('label', { class: 'check' },
          h('input', { type: 'checkbox', value: b.id, class: 'new-user-bot', checked: true }), ' ' + b.name)));
    }
    const botName = (bid) => (allBots.find((b) => b.id === bid) || { name: bid }).name;

    async function renderUsers() {
      let users = [];
      try { users = await api.listUsers(); } catch (e) { ui.toast(e.message); return; }
      const me = api.meUser();
      $('users').replaceChildren(...users.map((u) => {
        const isMe = me && u.id === me.id;
        return h('div', { class: 'kv' },
          h('div', {},
            h('span', { class: 'mono' }, u.username),
            h('span', { class: 'small muted' }, ' · ' + (u.role === 'admin' ? 'Admin' : 'User') + (isMe ? ' · (kamu)' : '')),
            h('div', { class: 'small muted' }, 'Bot: ' + (u.bots && u.bots.length ? u.bots.map(botName).join(', ') : '—'))),
          h('div', { class: 'row' },
            ui.button('Bot', { onclick: () => editBots(u) }),
            ui.button('Reset pw', { onclick: () => resetPw(u) }),
            isMe ? null : ui.button('Hapus', { class: 'danger', onclick: () => deleteUser(u) })));
      }));
    }
    function editBots(u) {
      ui.sheet('Bot untuk ' + u.username, (box, close) => {
        const checks = allBots.map((b) => h('label', { class: 'check' },
          h('input', { type: 'checkbox', value: b.id, checked: (u.bots || []).includes(b.id) }), ' ' + b.name));
        box.append(h('form', {
          class: 'stack',
          onsubmit: async (e) => {
            e.preventDefault();
            close();
            const bots = checks.map((c) => c.querySelector('input')).filter((i) => i.checked).map((i) => i.value);
            try { await api.updateUser(u.id, { bots }); ui.toast('Bot untuk ' + u.username + ' diperbarui'); renderUsers(); }
            catch (err) { ui.toast(err.message); }
          },
        }, h('p', { class: 'muted' }, 'Pilih bot yang bisa dibuka akun ini.'),
        ...checks,
        h('div', { class: 'sheet-actions' }, ui.button('Batal', { onclick: close }), ui.button('Simpan', { type: 'submit', class: 'primary' }))));
      });
    }
    function resetPw(u) {
      ui.sheet('Reset password ' + u.username, (box, close) => {
        const input = h('input', { class: 'input', type: 'password', minlength: 8, autocomplete: 'new-password', placeholder: 'Password baru (minimal 8 karakter)' });
        box.append(h('form', {
          class: 'stack',
          onsubmit: async (e) => {
            e.preventDefault();
            if (input.value.length < 8) return ui.toast('Password minimal 8 karakter.');
            close();
            try { await api.resetPassword(u.id, input.value); ui.toast('Password ' + u.username + ' direset. Mereka harus login ulang.'); }
            catch (err) { ui.toast(err.message); }
          },
        }, h('p', { class: 'muted' }, 'Password lama langsung tidak berlaku. Semua session akun ini ikut dicabut.'),
        h('label', { class: 'field' }, 'Password baru', input),
        h('div', { class: 'sheet-actions' }, ui.button('Batal', { onclick: close }), ui.button('Reset', { type: 'submit', class: 'danger solid' }))));
      });
    }
    async function deleteUser(u) {
      const yes = await ui.confirm({ title: 'Hapus ' + u.username + '?', message: 'Akun ini langsung tidak bisa login lagi.', ok: 'Hapus', danger: true });
      if (!yes) return;
      try { await api.deleteUser(u.id); ui.toast(u.username + ' dihapus'); renderUsers(); }
      catch (err) { ui.toast(err.message); }
    }
    $('user-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('user-error');
      err.hidden = true;
      const username = $('newUsername').value.trim();
      const password = $('newUserPassword').value;
      const role = $('newUserRole').value;
      const bots = [...document.querySelectorAll('.new-user-bot:checked')].map((c) => c.value);
      try {
        await api.createUser({ username, password, role, bots });
        e.target.reset();
        ui.toast('Pengguna ' + username + ' dibuat');
        renderUsers();
      } catch (err2) { err.textContent = err2.message; err.hidden = false; }
    });
    renderUsers();
  }
})();
