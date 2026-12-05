(function () {
  const { api, ui } = SX;
  const { h } = ui;
  ui.shell('settings');
  const id = ui.currentServer().id;
  const $ = (x) => document.getElementById(x);
  const s = api.server(id);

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
})();
