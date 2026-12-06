(function () {
  const { api, ui } = SX;
  const { h } = ui;
  const $ = (x) => document.getElementById(x);

  // Halaman admin global (bukan per-bot). User biasa diarahkan ke
  // beranda; API tetap menolak mereka (403) bila memanggil endpoint user.
  api.me().then(() => {
    if (!api.isAdmin()) { location.href = 'index.html'; return; }
    ui.shell('users');
    initUsers();
  }).catch(() => { /* abaikan; 401 sudah diarahkan ke login oleh api.js */ });

  async function initUsers() {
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
        return h('div', { class: 'user-row' },
          h('span', { class: 'avatar', 'aria-hidden': 'true' }, u.username.slice(0, 1)),
          h('div', { class: 'who' },
            h('span', { class: 'name' },
              h('span', { class: 'mono' }, u.username),
              h('span', { class: 'badge' + (u.role === 'admin' ? ' admin' : '') }, u.role === 'admin' ? 'Admin' : 'User'),
              isMe ? h('span', { class: 'small muted' }, '(kamu)') : null),
            h('span', { class: 'small muted' }, 'Bot: ' + (u.bots && u.bots.length ? u.bots.map(botName).join(', ') : '—'))),
          h('div', { class: 'actions' },
            ui.button('Bot', { class: 'sm', onclick: () => editBots(u) }),
            ui.button('Reset pw', { class: 'sm', onclick: () => resetPw(u) }),
            isMe ? null : ui.button('Hapus', { class: 'sm danger', onclick: () => deleteUser(u) })));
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
