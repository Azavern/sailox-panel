/*
 * Sailox Panel — satu-satunya pintu ke data (backend beneran).
 * Menyimpan cache dari /api/* dan memberi tahu halaman saat berubah
 * (emit/onChange), seperti prototype — tapi semua data dari backend,
 * bukan data contoh. Satu server: bot Sailox (dikelola pm2).
 */
window.SX = window.SX || {};

SX.api = (function () {
  const TOKEN_KEY = 'panelToken'; // sama seperti panel lama, supaya token yang sudah tersimpan terbawa
  const PREFS_KEY = 'sailox-prefs';
  const NAME_KEY = 'sailox-panel-name';
  const SERVER_ID = 'sailox-bot';
  const MB = 1048576;

  let token = '';
  try { token = localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { /* abaikan */ }

  const appEl = document.getElementById('app');
  const page = appEl ? appEl.dataset.page : '';
  const isLoginPage = page === 'login' || location.pathname.endsWith('login.html');

  function prefs() {
    try {
      const p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
      return { ramLimit: Number(p.ramLimit) || 1024, swapLimit: Number(p.swapLimit) || 100 };
    } catch (e) { return { ramLimit: 1024, swapLimit: 100 }; }
  }
  function displayName() {
    try { return localStorage.getItem(NAME_KEY) || 'Sailox Bot'; } catch (e) { return 'Sailox Bot'; }
  }

  // Cache. Server placeholder supaya halaman bisa render sebelum fetch pertama.
  const state = {
    server: {
      id: SERVER_ID, name: displayName(), type: 'Bot Node.js',
      startup: { file: 'index.js', node: '', args: '', autoRestart: true },
      status: 'offline', since: null, ram: 0, ramMax: 2048, cpu: 0, disk: 0,
      history: [{ t: Date.now() - 15000, ram: 0, cpu: 0 }, { t: Date.now(), ram: 0, cpu: 0 }],
      logs: [], backups: [],
    },
    host: { ramTotal: 0, ramUsed: 0, swapTotal: 0, swapUsed: 0, diskTotal: 0, diskUsed: 0, cpu: 0 },
    files: {}, // dir -> [entri]
    cmdLines: [], // baris perintah console + balasannya (di luar log bot)
  };

  const listeners = new Set();
  const emit = () => { listeners.forEach((fn) => { try { fn(); } catch (e) { /* abaikan */ } }); };

  function goLogin() {
    if (isLoginPage) return;
    try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* abaikan */ }
    token = '';
    location.href = 'login.html';
  }

  async function fetchJson(path, opts) {
    const res = await fetch(path, Object.assign({}, opts || {}, {
      headers: Object.assign({ 'x-panel-token': token }, (opts && opts.headers) || {}),
    }));
    if (res.status === 401) { goLogin(); throw new Error('Token salah atau belum diisi.'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }
  // fetch mentah (untuk unduhan blob) — tetap memakai token di header.
  async function fetchRaw(path) {
    const res = await fetch(path, { headers: { 'x-panel-token': token } });
    if (res.status === 401) { goLogin(); throw new Error('Token salah atau belum diisi.'); }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res;
  }

  function mapStatus(st) {
    const s = state.server;
    const sv = st.server || {};
    const mem = sv.memory || {};
    s.status = st.running ? 'running' : 'offline';
    s.since = st.running && st.uptimeSec ? Date.now() - st.uptimeSec * 1000 : null;
    s.ram = Math.round((sv.botRssTotalBytes || 0) / MB);
    s.cpu = Math.round(sv.cpuPct || 0);
    s.disk = Math.round(((sv.botDiskBytes || 0) / 1e9) * 10) / 10;
    s.startup.node = (st.node || '').replace(/^v/, '').split('.')[0];
    s.startup.args = st.pm2Args || '';
    // 2 menit terakhir (sampel 15 detik) untuk grafik console.
    let hist = (sv.history || []).slice(-8).map((h) => ({
      t: Date.parse(h.t) || Date.now(),
      ram: Math.round((h.botRssBytes || 0) / MB),
      cpu: Math.round(h.cpuPct || 0),
    }));
    if (hist.length < 2) {
      const now = Date.now();
      hist = [{ t: now - 15000, ram: s.ram, cpu: s.cpu }, { t: now, ram: s.ram, cpu: s.cpu }];
    }
    s.history = hist;
    state.host = {
      ramTotal: Math.round((mem.totalBytes || 0) / MB),
      ramUsed: Math.round((mem.usedBytes || 0) / MB),
      swapTotal: Math.round((mem.swapTotalBytes || 0) / MB),
      swapUsed: Math.round((mem.swapUsedBytes || 0) / MB),
      diskTotal: sv.disk ? Math.round((sv.disk.totalBytes || 0) / 1e9) : 0,
      diskUsed: sv.disk ? Math.round((sv.disk.usedBytes || 0) / 1e9) : 0,
      cpu: Math.round(sv.cpuPct || 0),
    };
  }

  async function refreshStatus() {
    try {
      const st = await fetchJson('/api/status');
      mapStatus(st);
      emit();
      return st;
    } catch (e) { /* 401 sudah diarahkan ke login; error lain dibiarkan untuk polling berikutnya */ return null; }
  }

  async function refreshLogs() {
    try {
      const data = await fetchJson('/api/bot-logs');
      const lines = (data.lines || []).map((l) => ({
        t: l.t || Date.now(), level: l.level || 'info', text: l.text || '',
      }));
      const all = lines.concat(state.cmdLines);
      state.server.logs = all.slice(-200);
      emit();
    } catch (e) { /* abaikan; polling berikutnya mencoba lagi */ }
  }

  async function refreshBackups() {
    try {
      const data = await fetchJson('/api/backups');
      state.server.backups = (data.backups || []).map((b) => ({
        id: b.id, name: b.name, t: b.t, size: Math.round((b.size || 0) / MB), auto: !!b.auto,
      }));
      emit();
      return state.server.backups;
    } catch (e) { return state.server.backups; }
  }

  async function refreshFiles(dir) {
    try {
      const data = await fetchJson('/api/files?path=' + encodeURIComponent(dir || '/'));
      state.files[dir || '/'] = data.files || [];
      emit();
      return state.files[dir || '/'];
    } catch (e) { return state.files[dir || '/'] || []; }
  }

  // Polling status + log, seperti panel lama (3 detik / 2 detik).
  // Tidak jalan di halaman login.
  if (!isLoginPage) {
    if (!token) { goLogin(); }
    else {
      refreshStatus();
      refreshLogs();
      refreshBackups();
      setInterval(refreshStatus, 3000);
      setInterval(refreshLogs, 2000);
      setInterval(refreshBackups, 15000);
    }
  }

  // Menjalankan satu job backend (update / reinstall / backup) dan
  // melaporkan progres tiap langkah lewat onStep(i, state).
  async function runJob(kind, body, onStep) {
    const started = await fetchJson('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ kind }, body || {})),
    });
    const jobId = started.jobId;
    if (!jobId) throw new Error(started.error || 'Job tidak dimulai.');
    const seen = [];
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      const job = await fetchJson('/api/jobs/' + encodeURIComponent(jobId));
      (job.steps || []).forEach((s, i) => {
        if (seen[i] !== s.state) { seen[i] = s.state; if (onStep) onStep(i, s.state); }
      });
      if (job.done) {
        if (!job.ok) throw new Error(job.error || 'Job gagal.');
        return job.result || { ok: true };
      }
    }
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'backup.tar.gz';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  return {
    onChange(fn) { listeners.add(fn); },

    // POST /api/auth/login — password di sini adalah token panel.
    async login(user, password) {
      const pw = String(password || '').trim();
      if (!pw) throw new Error('Isi token panel.');
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: pw }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || 'Token salah.');
      token = pw;
      try { localStorage.setItem(TOKEN_KEY, pw); } catch (e) { /* abaikan */ }
    },
    async logout() {
      try { await fetchJson('/api/auth/logout', { method: 'POST' }); } catch (e) { /* abaikan */ }
      token = '';
      try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* abaikan */ }
      location.href = 'login.html';
    },

    // GET /api/status — dari cache (diisi polling).
    servers: () => [state.server],
    server: () => state.server,
    host: () => state.host,
    user: () => 'veo',
    sftp: () => ({ host: '191.222.34.240', port: 22, user: 'dailox' }),
    prefs,

    // POST /api/stop | /api/start | /api/restart | /api/kill
    async power(id, action) {
      const map = { start: '/api/start', stop: '/api/stop', restart: '/api/restart', kill: '/api/kill' };
      const path = map[action];
      if (!path) throw new Error('Aksi tidak dikenal: ' + action);
      const res = await fetchJson(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!res.ok) throw new Error(res.error || 'Gagal.');
      await refreshStatus();
      return res;
    },

    // POST /api/command — perintah dijalankan bot sebagai owner lewat
    // jembatan lokal (bridge). Balasan ditampilkan di console; perintah
    // dan balasan juga terkirim ke DM WhatsApp owner (penanda [tes Ryn]).
    async command(id, text) {
      const cmd = String(text || '').trim();
      if (!cmd) return;
      state.cmdLines.push({ t: Date.now(), level: 'input', text: '> ' + cmd });
      if (state.cmdLines.length > 200) state.cmdLines.splice(0, state.cmdLines.length - 200);
      emit();
      let res;
      try {
        res = await fetchJson('/api/command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: cmd }),
        });
      } catch (e) {
        state.cmdLines.push({ t: Date.now(), level: 'error', text: 'Gagal: ' + e.message });
        emit();
        throw e;
      }
      if (!res.ok) {
        state.cmdLines.push({ t: Date.now(), level: 'error', text: 'Gagal: ' + (res.error || 'tidak diketahui') });
        emit();
        throw new Error(res.error || 'Perintah gagal.');
      }
      (res.replies || []).forEach((r) => {
        state.cmdLines.push({ t: Date.now(), level: 'reply', text: r });
      });
      if (!res.replies || !res.replies.length) {
        state.cmdLines.push({ t: Date.now(), level: 'info', text: '(tidak ada balasan yang tertangkap)' });
      }
      if (state.cmdLines.length > 200) state.cmdLines.splice(0, state.cmdLines.length - 200);
      emit();
      await refreshLogs();
      return res;
    },

    // Update dari GitHub — langkahnya mengikuti prototype.
    updateSteps: ['Buat backup', 'git pull', 'npm install (jika dependensi berubah)', 'Restart bot'],
    async update(id, onStep) {
      const res = await runJob('update', {}, onStep);
      await refreshStatus();
      return res;
    },

    // Reinstall — langkahnya mengikuti prototype.
    reinstallSteps: ['Buat backup', 'Hentikan bot', 'Hapus node_modules', 'npm install'],
    async reinstall(id, onStep) {
      const res = await runJob('reinstall', {}, onStep);
      await refreshStatus();
      return res;
    },

    // File Manager — GET /api/files (+ cache per folder).
    listFiles(id, dir) { return state.files[dir || '/'] || []; },
    refreshFiles,
    async fileContent(id, path) {
      const data = await fetchJson('/api/files/content?path=' + encodeURIComponent(path));
      return data.content || '';
    },
    async writeFile(id, path, data) {
      const res = await fetchJson('/api/files/write', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, content: data.content || '' }),
      });
      if (!res.ok) throw new Error(res.error || 'Gagal menyimpan.');
      const dir = path.slice(0, path.lastIndexOf('/')) || '/';
      await refreshFiles(dir);
    },
    async uploadFile(id, path, base64) {
      const res = await fetchJson('/api/files/upload', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, base64 }),
      });
      if (!res.ok) throw new Error(res.error || 'Gagal mengunggah.');
      const dir = path.slice(0, path.lastIndexOf('/')) || '/';
      await refreshFiles(dir);
    },
    async renameFile(id, path, newName) {
      const res = await fetchJson('/api/files/rename', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, newName }),
      });
      if (!res.ok) throw new Error(res.error || 'Gagal mengganti nama.');
      const dir = path.slice(0, path.lastIndexOf('/')) || '/';
      await refreshFiles(dir);
    },
    async deleteFile(id, path) {
      const res = await fetchJson('/api/files/delete', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      if (!res.ok) throw new Error(res.error || 'Gagal menghapus.');
      const dir = path.slice(0, path.lastIndexOf('/')) || '/';
      await refreshFiles(dir);
    },

    // Backups — GET/POST/DELETE /api/backups.
    async createBackup(id, name) {
      const res = await runJob('backup', { name: name || '' }, null);
      await refreshBackups();
      return res.backup || null;
    },
    async deleteBackup(id, backupId) {
      const res = await fetchJson('/api/backups/' + encodeURIComponent(backupId), { method: 'DELETE' });
      if (!res.ok) throw new Error(res.error || 'Gagal menghapus backup.');
      await refreshBackups();
    },
    async downloadBackup(id, backupId) {
      const res = await fetchRaw('/api/backups/' + encodeURIComponent(backupId) + '/download');
      const blob = await res.blob();
      let filename = backupId;
      const disp = res.headers.get('Content-Disposition') || '';
      const m = disp.match(/filename="?([^"]+)"?/);
      if (m) filename = m[1];
      downloadBlob(blob, filename);
    },

    // Pengaturan — nama tampil + batas peringatan disimpan di browser ini.
    async saveServer(id, patch) {
      if (patch.name !== undefined) {
        const name = String(patch.name).trim().slice(0, 40);
        if (name) {
          try { localStorage.setItem(NAME_KEY, name); } catch (e) { /* abaikan */ }
          state.server.name = name;
          emit();
        }
      }
    },
    async savePrefs(patch) {
      const cur = prefs();
      const next = {
        ramLimit: patch.ramLimit !== undefined ? Math.max(128, Number(patch.ramLimit) || cur.ramLimit) : cur.ramLimit,
        swapLimit: patch.swapLimit !== undefined ? Math.max(0, Number(patch.swapLimit) || 0) : cur.swapLimit,
      };
      try { localStorage.setItem(PREFS_KEY, JSON.stringify(next)); } catch (e) { /* abaikan */ }
      emit();
    },
  };
})();
