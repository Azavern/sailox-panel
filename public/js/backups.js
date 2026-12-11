(function () {
  const { api, ui } = SX;
  const { h } = ui;
  let id = null; // server id, diisi setelah me() (login) selesai
  const $ = (x) => document.getElementById(x);
  let creating = false;

  // Tunggu login (me) selesai dulu — shell + server id baru benar
  // setelah itu. 401 sudah diarahkan ke login oleh api.js.
  api.me().then(() => {
    ui.shell('backups');
    const s = ui.currentServer();
    if (!s) return; // tidak ada bot yang bisa diakses — shell() sudah menampilkan pesannya
    id = s.id;
    $('tools').append(button);
    api.onChange(render);
    render();
  }).catch(() => { /* abaikan */ });

  function render() {
    if (!api.selectedBotId() || api.selectedBotId() !== id || !api.server(id)) { document.getElementById('app').replaceChildren(); return; }
    const focused = document.activeElement;
    const keep = focused && focused.closest && focused.closest('#list') && focused.matches(':focus-visible');
    if (keep) return;
    const list = api.server(id).backups;
    const total = list.reduce((a, b) => a + b.size, 0);
    $('total').textContent = list.length + ' backup · ' + ui.mb(total);

    const rows = list.map((b) =>
      h('div', { class: 'backup' },
        h('div', {},
          h('strong', {}, b.name),
          h('span', { class: 'small muted num' }, ui.date(b.t) + ' · ' + ui.mb(b.size) + (b.auto ? ' · otomatis' : ''))),
        h('button', {
          type: 'button', class: 'icon-btn', 'aria-label': 'Unduh ' + b.name,
          onclick: async () => {
            try { await api.downloadBackup(id, b.id); }
            catch (e) { ui.toast(e.message); }
          },
        }, ui.icon('download')),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Hapus ' + b.name, disabled: !!b.quarantined, onclick: () => remove(b) }, ui.icon('trash'))));

    if (creating) rows.unshift(h('p', { class: 'empty' }, 'Membuat backup…'));
    $('list').replaceChildren(...(rows.length ? rows : [h('p', { class: 'empty' }, 'Belum ada backup metadata.')]));
  }

  async function remove(b) {
    const yes = await ui.confirm({ title: 'Hapus backup?', message: '"' + b.name + '" akan dihapus permanen.', ok: 'Hapus', danger: true });
    if (!yes) return;
    try {
      await api.deleteBackup(id, b.id);
      render();
      ui.toast('Backup dihapus');
    } catch (e) { ui.toast(e.message); }
  }

  function create() {
    ui.sheet('Buat backup', (box, close) => {
      const input = h('input', { class: 'input', id: 'bname', maxlength: 60, placeholder: 'Contoh: sebelum ubah config' });
      box.append(h('form', {
        class: 'stack',
        onsubmit: async (e) => {
          e.preventDefault();
          close();
          creating = true; button.disabled = true; render();
          try {
            await api.createBackup(id, input.value.trim());
            ui.toast('Backup dibuat');
          } catch (err) { ui.toast(err.message); }
          creating = false; button.disabled = false; render();
        },
      }, h('label', { class: 'field', for: 'bname' }, 'Nama backup (boleh kosong)', input),
      h('div', { class: 'sheet-actions' }, ui.button('Batal', { onclick: close }), ui.button('Buat', { type: 'submit', class: 'primary' }))));
    });
  }

  const button = ui.button('Buat backup', { icon: 'archive', class: 'primary', onclick: create });
})();
