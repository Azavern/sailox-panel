(function () {
  const { api, ui } = SX;
  const { h } = ui;
  let id = null; // server id, diisi setelah me() (login) selesai
  const $ = (x) => document.getElementById(x);
  let dir = '/';

  // Tunggu login (me) selesai dulu — shell + server id baru benar
  // setelah itu. 401 sudah diarahkan ke login oleh api.js.
  api.me().then(() => {
    ui.shell('files');
    const s = ui.currentServer();
    if (!s) return; // tidak ada bot yang bisa diakses — shell() sudah menampilkan pesannya
    id = s.id;
    render();
    api.refreshFiles(dir).then(render);
  }).catch(() => { /* abaikan */ });

  const size = (f) => {
    const bytes = f.size !== undefined ? f.size : new Blob([f.content || '']).size;
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1048576) return ui.dec((bytes / 1024).toFixed(1)) + ' KB';
    return ui.dec((bytes / 1048576).toFixed(1)) + ' MB';
  };
  const join = (name) => (dir === '/' ? '/' : dir + '/') + name;

  function go(path) {
    dir = path;
    render();
    api.refreshFiles(dir).then(render);
  }

  function render() {
    if (api.selectedBotId() !== id || !api.server(id)) return;
    const parts = dir.split('/').filter(Boolean);
    const crumbs = [h('button', { type: 'button', onclick: () => go('/') }, 'server')];
    parts.forEach((p, i) => {
      crumbs.push(h('span', { class: 'muted' }, '/'));
      crumbs.push(h('button', { type: 'button', onclick: () => go('/' + parts.slice(0, i + 1).join('/')) }, p));
    });
    $('crumbs').replaceChildren(...crumbs);

    const rows = api.listFiles(id, dir).map((f) =>
      h('div', { class: 'file-row' },
        h('button', { type: 'button', class: 'file-open' + (f.dir ? ' dir' : ''), onclick: () => (f.dir ? go(f.path) : edit(f.path)) },
          ui.icon(f.dir ? 'folder' : 'file'),
          h('span', { class: 'file-text' },
            h('span', { class: 'file-name' }, f.name),
            h('span', { class: 'file-meta small muted num' },
              h('span', { class: 'file-size' }, f.dir ? 'Folder' : size(f)),
              h('span', { class: 'sep', 'aria-hidden': 'true' }, '·'),
              h('span', { class: 'file-date' }, ui.date(f.mtime))))),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Aksi untuk ' + f.name, onclick: () => actions(f) }, ui.icon('more'))));
    $('list').replaceChildren(...(rows.length ? rows : [h('p', { class: 'empty' }, 'Folder ini kosong. Tekan Upload untuk menambah file.')]));
  }

  function actions(f) {
    ui.sheet(f.name, (box, close) => {
      const act = (fn) => () => { close(); fn(); };
      box.append(
        f.dir || f.binary ? '' : ui.button('Edit', { class: 'block', icon: 'file', onclick: act(() => edit(f.path)) }),
        ui.button('Ganti nama', { class: 'block', onclick: act(() => rename(f)) }),
        ui.button('Hapus', { class: 'block danger', icon: 'trash', onclick: act(() => remove(f)) }),
        ui.button('Tutup', { class: 'block', onclick: close }));
    });
  }

  function rename(f) {
    ui.sheet('Ganti nama', (box, close) => {
      const input = h('input', { class: 'input mono', id: 'newname', value: f.name, autocapitalize: 'none' });
      const error = h('p', { class: 'small', role: 'alert', style: 'color:var(--danger)' });
      box.append(h('form', {
        class: 'stack',
        onsubmit: async (e) => {
          e.preventDefault();
          try {
            await api.renameFile(id, f.path, input.value.trim());
            close(); render(); ui.toast('Nama diganti');
          } catch (err) { error.textContent = err.message; }
        },
      }, h('label', { class: 'field', for: 'newname' }, 'Nama baru', input), error,
      h('div', { class: 'sheet-actions' }, ui.button('Batal', { onclick: close }), ui.button('Simpan', { type: 'submit', class: 'primary' }))));
    });
  }

  async function remove(f) {
    const yes = await ui.confirm({
      title: 'Hapus ' + f.name + '?',
      message: (f.dir ? 'Folder beserta isinya akan dihapus.' : 'File akan dihapus.') + ' Tidak bisa dibatalkan.',
      ok: 'Hapus', danger: true,
    });
    if (!yes) return;
    try {
      await api.deleteFile(id, f.path);
      render();
      ui.toast(f.name + ' dihapus');
    } catch (e) { ui.toast(e.message); }
  }

  async function edit(path) {
    let content;
    try {
      content = await api.fileContent(id, path);
    } catch (e) { return ui.toast(e.message); }
    let saved = content;
    const area = h('textarea', { id: 'code', 'aria-label': 'Isi file', spellcheck: 'false', autocapitalize: 'none', value: content });
    const close = async () => {
      if (area.value !== saved) {
        const yes = await ui.confirm({ title: 'Buang perubahan?', message: 'Perubahan di file ini belum disimpan.', ok: 'Buang', danger: true });
        if (!yes) return;
      }
      box.remove();
      render();
    };
    const box = h('div', { class: 'editor', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Editor' },
      h('div', { class: 'editor-bar' },
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Tutup editor', onclick: close }, ui.icon('back')),
        h('span', { class: 'editor-name mono' }, path),
        ui.button('Simpan', {
          class: 'primary',
          onclick: async () => {
            try {
              await api.writeFile(id, path, { content: area.value });
              saved = area.value;
              ui.toast('File disimpan');
            } catch (e) { ui.toast(e.message); }
          },
        })),
      area);
    document.body.append(box);
    area.focus();
    area.setSelectionRange(0, 0);
  }

  $('tools').append(ui.button('Upload', { icon: 'upload', class: 'primary', onclick: () => $('upload').click() }));
  $('upload').addEventListener('change', async (e) => {
    let count = 0;
    for (const file of e.target.files) {
      const path = join(file.name);
      const existing = api.listFiles(id, dir).find((x) => x.name === file.name);
      if (existing) {
        if (existing.dir) { ui.toast(file.name + ' sama dengan nama folder'); continue; }
        const yes = await ui.confirm({ title: 'Timpa ' + file.name + '?', message: 'File dengan nama itu sudah ada.', ok: 'Timpa', danger: true });
        if (!yes) continue;
      }
      try {
        // File teks kecil disimpan sebagai teks; sisanya sebagai biner (base64).
        const isText = file.size < 200000 && /\.(js|json|md|txt|yml|yaml|ts|css|html)$/i.test(file.name);
        if (isText) await api.writeFile(id, path, { content: await file.text() });
        else {
          const buf = new Uint8Array(await file.arrayBuffer());
          let bin = '';
          for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 8192));
          await api.uploadFile(id, path, btoa(bin));
        }
        count++;
      } catch (err) { ui.toast(file.name + ': ' + err.message); }
    }
    e.target.value = '';
    render();
    if (count) ui.toast(count + ' file diunggah');
  });
})();
