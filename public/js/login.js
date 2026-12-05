(function () {
  const { api, ui } = SX;
  document.getElementById('brand').append(
    ui.logo(),
    ui.h('h1', {}, 'Sailox Panel'),
    ui.h('p', { class: 'muted' }, 'Masuk untuk memantau bot kamu.'));

  // Session masih hidup dari kunjungan sebelumnya: langsung masuk tanpa
  // mengisi ulang (landing tergantung peran: admin -> dashboard,
  // user 1 bot -> console bot-nya).
  (async () => {
    try {
      const data = await api.me();
      if (data.user && data.user.role !== 'admin' && Array.isArray(data.bots) && data.bots.length === 1) {
        location.href = 'console.html#' + data.bots[0].id;
        return;
      }
      location.href = 'index.html';
    } catch (e) { /* belum login: tetap di halaman login */ }
  })();

  // Bila belum ada user sama sekali, tampilkan alur setup admin pertama
  // (bukan form login biasa). Setup memakai token panel lama sekali saja.
  (async () => {
    let st;
    try { st = await api.authStatus(); } catch (e) { return; }
    if (st.setupNeeded) {
      document.getElementById('form').hidden = true;
      document.getElementById('setup-form').hidden = false;
    }
  })();

  document.getElementById('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const error = document.getElementById('error');
    error.hidden = true;
    try {
      const data = await api.login(
        document.getElementById('username').value,
        document.getElementById('password').value);
      location.href = data.redirect || 'index.html';
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    }
  });

  document.getElementById('setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const error = document.getElementById('setup-error');
    error.hidden = true;
    const pw = document.getElementById('setup-password').value;
    const conf = document.getElementById('setup-confirm').value;
    if (pw !== conf) {
      error.textContent = 'Password dan ulangannya tidak sama.';
      error.hidden = false;
      return;
    }
    try {
      const data = await api.setup(
        document.getElementById('setup-token').value,
        document.getElementById('setup-username').value,
        pw, conf);
      location.href = data.redirect || 'index.html';
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    }
  });
})();
