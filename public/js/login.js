(function () {
  const { api, ui } = SX;
  document.getElementById('brand').append(
    ui.logo(),
    ui.h('h1', {}, 'Sailox Panel'),
    ui.h('p', { class: 'muted' }, 'Masuk untuk memantau bot kamu.'));

  // Token sudah tersimpan dari kunjungan sebelumnya: verifikasi, lalu
  // langsung masuk tanpa mengisi ulang.
  (async () => {
    let saved = '';
    try { saved = localStorage.getItem('panelToken') || ''; } catch (e) { /* abaikan */ }
    if (!saved) return;
    try {
      const res = await fetch('/api/status', { headers: { 'x-panel-token': saved } });
      if (res.ok) location.href = 'index.html';
    } catch (e) { /* token tidak valid / server mati: tetap di halaman login */ }
  })();

  document.getElementById('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const error = document.getElementById('error');
    error.hidden = true;
    try {
      await api.login(null, document.getElementById('password').value);
      location.href = 'index.html';
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    }
  });
})();
