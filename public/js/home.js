(function () {
  SANTA.nav();
  SANTA.snow();
  SANTA.reveal();

  const artPrompt = 'Website hero illustration for a Solana Christmas community rewards website: cinematic high-detail digital painting of a joyful classic Santa Claus wearing a rich crimson velvet suit with white fur trim, friendly expressive face, holding a glowing golden gift and pointing toward the viewer, snowy evergreen forest at night, deep midnight pine green and burgundy sky, warm golden lantern light, sparkling snow, subtle stars and elegant red-and-gold ornaments, premium editorial fantasy art, dramatic composition with Santa filling the right half and clean dark negative space on the left, no text, no letters, no logos, wide landscape composition';
  const art = document.getElementById('hero-art');
  if (art) {
    art.src = `https://core-normal.trae.ai/api/ide/v1/text_to_image?prompt=${encodeURIComponent(artPrompt)}&image_size=landscape_16_9`;
  }

  const q = new URLSearchParams(location.search);

  /* Pre-fill referral code from ?ref= or #join */
  const refInput = document.getElementById('reg-ref');
  if (q.get('ref')) refInput.value = q.get('ref').toUpperCase();

  /* Load live stats */
  async function loadStats() {
    try {
      const s = await SANTA.api('/api/stats');
      const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      const fmt = SANTA.fmt;
      set('h-members', fmt(s.members));
      set('h-completed', fmt(s.completed));
      set('h-rewards', fmt(s.rewards));
      set('s-members', fmt(s.members));
      set('s-completed', fmt(s.completed));
      set('s-rewards', fmt(s.rewards));
    } catch { /* ignore */ }
  }
  loadStats();

  /* Tabs */
  document.querySelectorAll('.tabs button').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tabs button').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const isReg = btn.dataset.tab === 'register';
      document.getElementById('register-form').classList.toggle('hidden', !isReg);
      document.getElementById('login-form').classList.toggle('hidden', isReg);
    });
  });

  /* Register */
  document.getElementById('register-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('reg-submit');
    btn.disabled = true; btn.textContent = 'CREATING ACCOUNT…';
    try {
      await SANTA.api('/api/register', {
        method: 'POST',
        body: {
          x_username: document.getElementById('reg-x').value,
          wallet_address: document.getElementById('reg-wallet').value,
          referral_code: document.getElementById('reg-ref').value,
        },
      });
      SANTA.toast('🎉 Account created! Taking you to your dashboard…');
      setTimeout(() => (location.href = '/dashboard'), 800);
    } catch (err) {
      SANTA.toast(err.message, 'error');
      btn.disabled = false; btn.textContent = 'REGISTER';
    }
  });

  /* Login */
  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('log-submit');
    btn.disabled = true; btn.textContent = 'SIGNING IN…';
    try {
      await SANTA.api('/api/login', {
        method: 'POST',
        body: {
          x_username: document.getElementById('log-x').value,
          wallet_address: document.getElementById('log-wallet').value,
        },
      });
      SANTA.toast('Welcome back! 🎅');
      setTimeout(() => (location.href = '/dashboard'), 700);
    } catch (err) {
      SANTA.toast(err.message, 'error');
      btn.disabled = false; btn.textContent = 'SIGN IN';
    }
  });

  /* If already signed in, offer a shortcut */
  SANTA.api('/api/me').then(({ user }) => {
    if (user) {
      const cta = document.querySelector('.nav-links .btn-gold');
      if (cta) { cta.textContent = 'My Dashboard'; cta.href = '/dashboard'; }
    }
  }).catch(() => { /* not signed in */ });
})();
