/*
 * Sailox Panel — satu-satunya pintu ke data (backend beneran).
 * Menyimpan cache dari /api/* dan memberi tahu halaman saat berubah
 * (emit/onChange), seperti prototype — tapi semua data dari backend,
 * bukan data contoh. Satu server: bot Sailox (dikelola pm2).
 *
 * AUTH (2026-12-05): login per-user, bukan 1 token. Session disimpan di
 * server (cookie HttpOnly + Secure + SameSite=Lax, 7 hari); frontend
 * TIDAK PERNAH menyimpan password/token di localStorage. CSRF token
 * didapat dari /api/auth/me dan dikirim sebagai header X-CSRF-Token di
 * setiap request yang mengubah state (POST/PUT/DELETE). Bila token CSRF
 * basi, fetchJson mengambil yang baru sekali lalu mengulang request-nya.
 */
window.SX = window.SX || {};

SX.api = (function () {
  const PREFS_KEY = 'sailox-prefs';
  const NAME_KEY = 'sailox-panel-name';
  const SERVER_ID = 'sailox-bot';
  const MB = 1048576;

  const appEl = document.getElementById('app');
  const page = appEl ? appEl.dataset.page : '';
  const isLoginPage = page === 'login' || location.pathname.endsWith('login.html');

  // User yang login + token CSRF + bot yang boleh diakses. Diisi oleh me().
  let currentUser = null;
  let csrfToken = '';
  let myBots = []; // [{id, name}]
  let mePromise = null;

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
      netRxBps: null, netTxBps: null, // laju network VPS (byte/detik), null bila belum ada sampel
      history: [{ t: Date.now() - 15000, ram: 0, cpu: 0 }, { t: Date.now(), ram: 0, cpu: 0 }],
      logs: [], backups: [], panelLogs: [], // panelLogs: log aksi panel sendiri (/api/logs), tampil terpisah (default hidden)
    },
    host: { ramTotal: 0, ramUsed: 0, swapTotal: 0, swapUsed: 0, diskTotal: 0, diskUsed: 0, cpu: 0 },
    files: {}, // dir -> [entri]
    cmdLines: [], // baris perintah console + balasannya (di luar log bot)
  };

  const listeners = new Set();
  const emit = () => { listeners.forEach((fn) => { try { fn(); } catch (e) { /* abaikan */ } }); };

  function goLogin() {
    if (isLoginPage) return;
    currentUser = null; csrfToken = ''; myBots = []; mePromise = null;
    location.href = 'login.html';
  }

  // GET /api/auth/me — user login + daftar bot + token CSRF. Dipakai saat
  // halaman dimuat (sebelum polling) dan untuk menyegarkan token CSRF.
  async function me(force) {
    if (force) mePromise = null;
    if (mePromise) return mePromise;
    mePromise = (async () => {
      const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
      if (res.status === 401) { goLogin(); throw new Error('Belum masuk.'); }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || 'HTTP ' + res.status);
      currentUser = data.user;
      csrfToken = data.csrf || '';
      myBots = Array.isArray(data.bots) ? data.bots : [];
      emit();
      return data;
    })();
    return mePromise;
  }

  async function fetchJson(path, opts) {
    const method = (opts && opts.method) || 'GET';
    const mutating = method !== 'GET' && method !== 'HEAD';
    const doFetch = async () => {
      const headers = Object.assign({}, (opts && opts.headers) || {});
      if (mutating && csrfToken) headers['X-CSRF-Token'] = csrfToken;
      return fetch(path, Object.assign({}, opts || {}, { headers, credentials: 'same-origin' }));
    };
    let res = await doFetch();
    if (res.status === 401) { goLogin(); throw new Error('Belum masuk. Silakan login dulu.'); }
    let data = await res.json().catch(() => ({}));
    if (res.status === 403 && mutating && String(data.error || '').includes('CSRF')) {
      // Token CSRF basi (mis. session dibuat ulang di tab lain): ambil
      // yang baru sekali, lalu ulangi request-nya.
      await me(true).catch(() => null);
      res = await doFetch();
      if (res.status === 401) { goLogin(); throw new Error('Belum masuk. Silakan login dulu.'); }
      data = await res.json().catch(() => ({}));
    }
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }
  // fetch mentah (untuk unduhan blob) — cookie session terkirim otomatis.
  async function fetchRaw(path) {
    const res = await fetch(path, { credentials: 'same-origin' });
    if (res.status === 401) { goLogin(); throw new Error('Belum masuk. Silakan login dulu.'); }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res;
  }

  function botParam(id) { return 'bot=' + encodeURIComponent(id || SERVER_ID); }

  function mapStatus(st) {
    const s = state.server;
    const sv = st.server || {};
    const mem = sv.memory || {};
    s.status = st.running ? 'running' : 'offline';
    s.since = st.running && st.uptimeSec ? Date.now() - st.uptimeSec * 1000 : null;
    s.ram = Math.round((sv.botRssTotalBytes || 0) / MB);
    s.cpu = Math.round(sv.cpuPct || 0);
    s.disk = Math.round(((sv.botDiskBytes || 0) / 1e9) * 10) / 10;
    // Laju network VPS (byte/detik). null = belum ada sampel (poll pertama)
    // atau /proc/net/dev tidak bisa dibaca — tampilkan "—", bukan angka palsu.
    s.netRxBps = sv.network && typeof sv.network.rxBps === 'number' ? sv.network.rxBps : null;
    s.netTxBps = sv.network && typeof sv.network.txBps === 'number' ? sv.network.txBps : null;
    s.startup.node = (st.node || '').replace(/^v/, '').split('.')[0];
    s.startup.args = st.pm2Args || '';
    // Daftar bot yang boleh diakses (dari /api/status, sama seperti /api/auth/me).
    if (Array.isArray(st.bots)) myBots = st.bots;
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
      const st = await fetchJson('/api/status?' + botParam());
      mapStatus(st);
      emit();
      return st;
    } catch (e) { /* 401 sudah diarahkan ke login; error lain dibiarkan untuk polling berikutnya */ return null; }
  }

  async function refreshLogs() {
    try {
      const data = await fetchJson('/api/bot-logs?' + botParam());
      const lines = (data.lines || []).map((l) => ({
        t: l.t || Date.now(), level: l.level || 'info', text: l.text || '',
      }));
      // cmdLines (perintah dari panel + balasannya) dibatasi 20 terakhir
      // supaya tidak mendesak habis baris log bot dari jendela 200 baris.
      // Sebelumnya cmdLines menumpuk sampai 200 dan log bot hilang total
      // dari tampilan — yang kelihatan cuma perintah dari panel.
      const all = lines.concat(state.cmdLines.slice(-20));
      state.server.logs = all.slice(-200);
      emit();
    } catch (e) { /* abaikan; polling berikutnya mencoba lagi */ }
  }

  // GET /api/logs — log aksi panel sendiri (Start/Stop/Restart/Update…).
  // Hanya dipakai di halaman console; tampil terpisah sebagai "Log Panel"
  // (default hidden). Di-poll jarang karena jarang berubah.
  async function refreshPanelLogs() {
    try {
      const data = await fetchJson('/api/logs');
      state.server.panelLogs = (data.logs || []).map((l) => ({
        t: Date.parse(l.t) || Date.now(), level: 'info', text: l.text || '',
      })).slice(-200);
      emit();
    } catch (e) { /* abaikan; polling berikutnya mencoba lagi */ }
  }

  async function refreshBackups() {
    try {
      const data = await fetchJson('/api/backups?' + botParam());
      state.server.backups = (data.backups || []).map((b) => ({
        id: b.id, name: b.name, t: b.t, size: Math.round((b.size || 0) / MB), auto: !!b.auto,
      }));
      emit();
      return state.server.backups;
    } catch (e) { return state.server.backups; }
  }

  async function refreshFiles(dir) {
    try {
      const data = await fetchJson('/api/files?path=' + encodeURIComponent(dir || '/') + '&' + botParam());
      state.files[dir || '/'] = data.files || [];
      emit();
      return state.files[dir || '/'];
    } catch (e) { return state.files[dir || '/'] || []; }
  }

  // Boot (bukan halaman login): muat dulu siapa yang login + bot apa
  // saja yang boleh diakses, baru mulai polling. User biasa dengan tepat
  // 1 bot yang membuka dashboard langsung diarahkan ke console bot-nya.
  if (!isLoginPage) {
    me().then((data) => {
      if (data.user && data.user.role !== 'admin' && Array.isArray(data.bots) && data.bots.length === 1 && page === 'dashboard') {
        location.href = 'console.html#' + data.bots[0].id;
        return;
      }
      refreshStatus();
      refreshLogs();
      refreshBackups();
      setInterval(refreshStatus, 3000);
      setInterval(refreshLogs, 2000);
      setInterval(refreshBackups, 15000);
      // Log Panel hanya dipakai di halaman console — di-poll jarang
      // (15 detik) karena hanya berubah bila ada aksi panel.
      if (page === 'console') {
        refreshPanelLogs();
        setInterval(refreshPanelLogs, 15000);
      }
    }).catch(() => { /* 401 sudah diarahkan ke login */ });
  }

  // PWA: daftarkan service worker (berlaku di semua halaman, termasuk
  // login) supaya panel bisa di-install ke home screen HP.
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => { /* abaikan */ });
    });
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
    me,

    // GET /api/auth/status — apakah panel masih butuh setup admin pertama.
    async authStatus() {
      const res = await fetch('/api/auth/status', { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
      return data;
    },

    // POST /api/auth/setup — setup satu kali: token lama (sekali saja)
    // + username admin + password. Mengembalikan redirect (dashboard).
    async setup(token, username, password, confirmPassword) {
      const res = await fetch('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ token, username, password, confirmPassword }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || 'Setup gagal.');
      currentUser = data.user;
      csrfToken = data.csrf || '';
      myBots = (data.user.bots || []).map((id) => ({ id, name: id }));
      mePromise = Promise.resolve({ user: data.user, bots: myBots.slice(), csrf: data.csrf });
      return data;
    },

    // POST /api/auth/login — username + password. Cookie session dibuat
    // server; frontend hanya menyimpan user + CSRF (di memori).
    async login(username, password) {
      const u = String(username || '').trim();
      const pw = String(password || '');
      if (!u) throw new Error('Isi username.');
      if (!pw) throw new Error('Isi password.');
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ username: u, password: pw }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || 'Username atau password salah.');
      currentUser = data.user;
      csrfToken = data.csrf || '';
      mePromise = null; // muat ulang me() supaya daftar bot lengkap
      return data;
    },
    async logout() {
      try { await fetchJson('/api/auth/logout', { method: 'POST' }); } catch (e) { /* abaikan */ }
      currentUser = null; csrfToken = ''; myBots = []; mePromise = null;
      location.href = 'login.html';
    },

    // GET /api/status — dari cache (diisi polling).
    // Bot yang boleh diakses user ini (dari /api/auth/me atau /api/status).
    servers: () => (myBots.some((b) => b.id === SERVER_ID) ? [state.server] : []),
    server: () => state.server,
    host: () => state.host,
    user: () => (currentUser ? currentUser.username : ''),
    meUser: () => currentUser,
    isAdmin: () => !!(currentUser && currentUser.role === 'admin'),
    myBots: () => myBots.slice(),
    sftp: () => ({ host: '191.222.34.240', port: 22, user: 'dailox' }),
    prefs,

    // --- manajemen user (admin saja) + ganti password ---
    async listUsers() {
      const data = await fetchJson('/api/users');
      return data.users || [];
    },
    async listBots() {
      const data = await fetchJson('/api/users');
      return data.bots || [];
    },
    async createUser(u) {
      const data = await fetchJson('/api/users', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: u.username, password: u.password, role: u.role, bots: u.bots || [] }),
      });
      if (!data.ok) throw new Error(data.error || 'Gagal membuat user.');
      return data.user;
    },
    async updateUser(id, patch) {
      const data = await fetchJson('/api/users/' + encodeURIComponent(id), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!data.ok) throw new Error(data.error || 'Gagal mengubah user.');
      return data.user;
    },
    async deleteUser(id) {
      const data = await fetchJson('/api/users/' + encodeURIComponent(id), { method: 'DELETE' });
      if (!data.ok) throw new Error(data.error || 'Gagal menghapus user.');
    },
    async resetPassword(userId, newPassword) {
      const data = await fetchJson('/api/auth/reset-password', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, newPassword }),
      });
      if (!data.ok) throw new Error(data.error || 'Gagal mereset password.');
    },
    async changePassword(oldPassword, newPassword) {
      const data = await fetchJson('/api/auth/change-password', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oldPassword, newPassword }),
      });
      if (!data.ok) throw new Error(data.error || 'Gagal mengganti password.');
    },

    // --- blokir login (admin saja): daftar + buka blokir manual ---
    async listBlocks() {
      const data = await fetchJson('/api/blocks');
      return data.blocked || [];
    },
    async unblockBlock(key) {
      const data = await fetchJson('/api/blocks/unblock', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key }),
      });
      if (!data.ok) throw new Error(data.error || 'Gagal membuka blokir.');
    },

    // POST /api/stop | /api/start | /api/restart | /api/kill
    async power(id, action) {
      const map = { start: '/api/start', stop: '/api/stop', restart: '/api/restart', kill: '/api/kill' };
      const path = map[action];
      if (!path) throw new Error('Aksi tidak dikenal: ' + action);
      const res = await fetchJson(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ botId: id || SERVER_ID }) });
      if (!res.ok) throw new Error(res.error || 'Gagal.');
      await refreshStatus();
      if (page === 'console') await refreshPanelLogs(); // aksi tercatat di Log Panel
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
          body: JSON.stringify({ text: cmd, botId: id || SERVER_ID }),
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
      const res = await runJob('update', { botId: id || SERVER_ID }, onStep);
      await refreshStatus();
      return res;
    },

    // Reinstall — langkahnya mengikuti prototype.
    reinstallSteps: ['Buat backup', 'Hentikan bot', 'Hapus node_modules', 'npm install'],
    async reinstall(id, onStep) {
      const res = await runJob('reinstall', { botId: id || SERVER_ID }, onStep);
      await refreshStatus();
      return res;
    },

    // File Manager — GET /api/files (+ cache per folder).
    listFiles(id, dir) { return state.files[dir || '/'] || []; },
    refreshFiles,
    async fileContent(id, path) {
      const data = await fetchJson('/api/files/content?path=' + encodeURIComponent(path) + '&' + botParam(id));
      return data.content || '';
    },
    async writeFile(id, path, data) {
      const res = await fetchJson('/api/files/write', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, content: data.content || '', botId: id || SERVER_ID }),
      });
      if (!res.ok) throw new Error(res.error || 'Gagal menyimpan.');
      const dir = path.slice(0, path.lastIndexOf('/')) || '/';
      await refreshFiles(dir);
    },
    async uploadFile(id, path, base64) {
      const res = await fetchJson('/api/files/upload', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, base64, botId: id || SERVER_ID }),
      });
      if (!res.ok) throw new Error(res.error || 'Gagal mengunggah.');
      const dir = path.slice(0, path.lastIndexOf('/')) || '/';
      await refreshFiles(dir);
    },
    async renameFile(id, path, newName) {
      const res = await fetchJson('/api/files/rename', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, newName, botId: id || SERVER_ID }),
      });
      if (!res.ok) throw new Error(res.error || 'Gagal mengganti nama.');
      const dir = path.slice(0, path.lastIndexOf('/')) || '/';
      await refreshFiles(dir);
    },
    async deleteFile(id, path) {
      const res = await fetchJson('/api/files/delete', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, botId: id || SERVER_ID }),
      });
      if (!res.ok) throw new Error(res.error || 'Gagal menghapus.');
      const dir = path.slice(0, path.lastIndexOf('/')) || '/';
      await refreshFiles(dir);
    },

    // Backups — GET/POST/DELETE /api/backups.
    async createBackup(id, name) {
      const res = await runJob('backup', { name: name || '', botId: id || SERVER_ID }, null);
      await refreshBackups();
      return res.backup || null;
    },
    async deleteBackup(id, backupId) {
      const res = await fetchJson('/api/backups/' + encodeURIComponent(backupId) + '?' + botParam(id), { method: 'DELETE' });
      if (!res.ok) throw new Error(res.error || 'Gagal menghapus backup.');
      await refreshBackups();
    },
    async downloadBackup(id, backupId) {
      const res = await fetchRaw('/api/backups/' + encodeURIComponent(backupId) + '/download?' + botParam(id));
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
