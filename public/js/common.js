/* Shared helpers for all pages */
const SANTA = {
  async api(path, options = {}) {
    const res = await fetch(path, {
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      ...options,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    let data = {};
    try { data = await res.json(); } catch { /* ignore */ }
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  },

  fmt(n) {
    return Number(n || 0).toLocaleString('en-US');
  },

  toast(message, type = 'success', ms = 4200) {
    let wrap = document.querySelector('.toast-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'toast-wrap';
      document.body.appendChild(wrap);
    }
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    wrap.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateX(40px)'; el.style.transition = '.3s'; }, ms - 300);
    setTimeout(() => el.remove(), ms);
  },

  copy(text) {
    navigator.clipboard?.writeText(text).then(
      () => SANTA.toast('Copied to clipboard'),
      () => SANTA.toast('Copy failed', 'error'),
    );
  },

  /* Snowfall */
  snow() {
    const wrap = document.createElement('div');
    wrap.className = 'snow';
    const flakes = ['❄', '❅', '❆', '•'];
    for (let i = 0; i < 26; i++) {
      const s = document.createElement('span');
      s.textContent = flakes[Math.floor(Math.random() * flakes.length)];
      s.style.left = Math.random() * 100 + 'vw';
      s.style.fontSize = (8 + Math.random() * 16) + 'px';
      s.style.animationDuration = (7 + Math.random() * 10) + 's';
      s.style.animationDelay = (-Math.random() * 12) + 's';
      s.style.opacity = (0.3 + Math.random() * 0.5).toFixed(2);
      wrap.appendChild(s);
    }
    document.body.appendChild(wrap);
  },

  /* Reveal on scroll */
  reveal() {
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } });
    }, { threshold: 0.12 });
    document.querySelectorAll('.reveal').forEach((el) => io.observe(el));
  },

  nav() {
    const toggle = document.querySelector('.nav-toggle');
    const links = document.querySelector('.nav-links');
    toggle?.addEventListener('click', () => links.classList.toggle('open'));
    document.querySelectorAll('.nav-links a').forEach((a) => a.addEventListener('click', () => links.classList.remove('open')));
  },

  /* Countdown to a target timestamp — uses absolute time so it keeps running across tab switches */
  countdown(targetMs, els, onDone) {
    const tick = () => {
      const diff = targetMs - Date.now();
      if (diff <= 0) {
        els.days.textContent = '00'; els.hours.textContent = '00'; els.mins.textContent = '00'; els.secs.textContent = '00';
        onDone?.();
        return false;
      }
      const d = Math.floor(diff / 86400000);
      const h = Math.floor((diff % 86400000) / 3600000);
      const m = Math.floor((diff % 3600000) / 60000);
      const s = Math.floor((diff % 60000) / 1000);
      els.days.textContent = String(d).padStart(2, '0');
      els.hours.textContent = String(h).padStart(2, '0');
      els.mins.textContent = String(m).padStart(2, '0');
      els.secs.textContent = String(s).padStart(2, '0');
      return true;
    };
    tick();
    const id = setInterval(() => { if (!tick()) clearInterval(id); }, 1000);
    return id;
  },

  taskIcon(type) {
    return { FOLLOW: '➕', LIKE: '❤️', COMMENT: '💬', RETWEET: '🔁' }[type] || '🎁';
  },
};
window.SANTA = SANTA;

/* Global logout helper */
window.santaLogout = async function () {
  try { await SANTA.api('/api/logout', { method: 'POST' }); } catch { /* noop */ }
  location.href = '/';
};
