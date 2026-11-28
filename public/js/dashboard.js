(function () {
  SANTA.nav();
  let ME = null;
  let spinRotation = 0;
  const timers = {}; // taskId -> interval
  const cooldownTimers = {};

  function set(id, v) { const el = document.getElementById(id); if (el) el.textContent = v; }

  /* --------------------------- Boot --------------------------- */
  async function boot() {
    try {
      const data = await SANTA.api('/api/me');
      ME = data.user;
      renderHeader(data.user);
      renderHistory(data.history);
      await Promise.all([loadTasks(), loadSpin(), loadReferral(), loadWithdraw()]);
    } catch (err) {
      if (err.status === 401) { location.href = '/'; return; }
      SANTA.toast(err.message, 'error');
    }
  }

  function renderHeader(u) {
    set('d-user', '@' + u.x_username);
    set('d-wallet', shortWallet(u.wallet_address));
    set('d-balance', SANTA.fmt(u.balance));
    set('d-rank', u.rank);
    set('d-tasks', u.tasks_completed);
    set('d-ref', u.referral_count);
    set('d-spins', u.spins_remaining);
  }

  function shortWallet(w) { return w.slice(0, 6) + '…' + w.slice(-6); }

  function applyUser(u) { ME = u; renderHeader(u); }

  function renderHistory(history) {
    const box = document.getElementById('history-list');
    if (!history || !history.length) { box.innerHTML = '<div class="muted">No rewards yet. Complete a task or spin the wheel to get started!</div>'; return; }
    const labels = { TASK: '✅ Task reward', REFERRAL: '👥 Referral bonus', SPIN: '🎡 Spin prize' };
    box.innerHTML = history.map((h) => `
      <div class="history-row">
        <div><strong>${labels[h.type] || h.type}</strong><div class="muted" style="font-size:.8rem">${h.description}</div>
          <div class="muted" style="font-size:.72rem">${h.created_at} UTC</div></div>
        <div class="amt">+${SANTA.fmt(h.amount)}</div>
      </div>`).join('');
  }

  /* --------------------------- Tasks -------------------------- */
  async function loadTasks() {
    const { tasks, countdownSeconds } = await SANTA.api('/api/tasks');
    const box = document.getElementById('task-list');
    if (!tasks.length) { box.innerHTML = '<div class="muted">No active tasks right now. Check back soon! 🎄</div>'; return; }
    box.innerHTML = tasks.map((t) => taskRow(t)).join('');

    tasks.forEach((t) => {
      const btn = document.getElementById(`task-btn-${t.id}`);
      if (t.completed) {
        if (t.cooldown_until) beginTaskCooldown(t.id, t.cooldown_until);
        return;
      }
      if (t.started_at) {
        // resume an in-progress countdown (e.g. after a page refresh)
        const remaining = Math.ceil((t.started_at + countdownSeconds * 1000 - Date.now()) / 1000);
        if (remaining > 0) beginCountdown(t.id, t.started_at, countdownSeconds);
        else claim(t.id);
      }
      btn?.addEventListener('click', () => startTask(t));
    });
  }

  function taskRow(t) {
    const icon = SANTA.taskIcon(t.type);
    const permanentCompletion = t.type === 'FOLLOW' && t.completed;
    const status = t.completed
      ? `<span class="task-status status-done">${permanentCompletion ? 'Completed once' : 'Completed'}</span>`
      : '<span class="task-status status-open">Available</span>';
    const btn = t.completed
      ? `<button class="btn btn-ghost btn-sm" id="task-btn-${t.id}" disabled>${permanentCompletion ? '✓ DONE' : `AVAILABLE IN ${formatCooldown((t.cooldown_until || Date.now()) - Date.now())}`}</button>`
      : `<button class="btn btn-primary btn-sm" id="task-btn-${t.id}">START TASK</button>`;
    return `
      <div class="task-item">
        <div class="task-icon">${icon}</div>
        <div class="task-main">
          <span class="type-pill">${t.type}</span>
          <h4>${escapeHtml(t.title)}</h4>
          <p class="muted">${escapeHtml(t.description)}</p>
          <div class="task-reward">${SANTA.fmt(t.reward)} $SANTA</div>
        </div>
        <div class="center" style="display:flex;flex-direction:column;gap:.5rem;align-items:flex-end">
          ${status}${btn}
        </div>
      </div>`;
  }

  function formatCooldown(milliseconds) {
    const totalMinutes = Math.max(0, Math.ceil(milliseconds / 60000));
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    return `${days}d ${hours}h ${minutes}m`;
  }

  function beginTaskCooldown(taskId, availableAt) {
    if (cooldownTimers[taskId]) clearInterval(cooldownTimers[taskId]);
    const tick = () => {
      const left = availableAt - Date.now();
      if (left <= 0) {
        clearInterval(cooldownTimers[taskId]);
        delete cooldownTimers[taskId];
        loadTasks();
        return;
      }
      const button = document.getElementById(`task-btn-${taskId}`);
      if (button) button.textContent = `AVAILABLE IN ${formatCooldown(left)}`;
    };
    tick();
    cooldownTimers[taskId] = setInterval(tick, 1000);
  }

  async function startTask(t) {
    // Open the X/Twitter link in a new tab synchronously (avoids popup blockers)
    window.open(t.link, '_blank', 'noopener,noreferrer');
    try {
      const r = await SANTA.api(`/api/tasks/${t.id}/start`, { method: 'POST' });
      beginCountdown(t.id, r.started_at, r.seconds);
    } catch (err) {
      SANTA.toast(err.message, 'error');
      if (err.status === 400 || err.status === 429) loadTasks();
    }
  }

  function beginCountdown(taskId, startedAt, seconds) {
    const btn = document.getElementById(`task-btn-${taskId}`);
    const total = seconds * 1000;
    if (timers[taskId]) clearInterval(timers[taskId]);

    const render = () => {
      const left = Math.max(0, Math.ceil((startedAt + total - Date.now()) / 1000));
      if (btn) { btn.disabled = true; btn.textContent = `VERIFYING… ${left}s`; }
      if (Date.now() - startedAt >= total) {
        clearInterval(timers[taskId]);
        delete timers[taskId];
        claim(taskId);
        return false;
      }
      return true;
    };
    // Absolute time based: continues correctly across tab switching / throttling
    render();
    timers[taskId] = setInterval(render, 500);

    // Also verify immediately when the user returns to this tab
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && timers[taskId] && Date.now() - startedAt >= total) {
        clearInterval(timers[taskId]); delete timers[taskId]; claim(taskId);
      }
    }, { once: true });
  }

  let claiming = {};
  async function claim(taskId) {
    if (claiming[taskId]) return;
    claiming[taskId] = true;
    try {
      const r = await SANTA.api(`/api/tasks/${taskId}/complete`, { method: 'POST' });
      if (r.user) applyUser(r.user);
      if (r.credited) SANTA.toast(`✅ Task complete! +${SANTA.fmt(r.credited)} $SANTA credited 🎁`, 'success');
      else if (r.already) SANTA.toast('Task was already rewarded.', 'info');
      await Promise.all([loadTasks(), refreshMe()]);
    } catch (err) {
      if (err.status === 425) {
        SANTA.toast(err.message, 'info');
        // retry shortly
        setTimeout(() => { claiming[taskId] = false; claim(taskId); }, (err.data?.retry_after || 2) * 1000);
        return;
      }
      SANTA.toast(err.message, 'error');
      if (err.status === 429) await loadTasks();
    } finally {
      claiming[taskId] = false;
    }
  }

  /* ---------------------------- Spin -------------------------- */
  async function loadSpin() {
    const s = await SANTA.api('/api/spin');
    updateSpinUI(s.remaining, s.used);
  }

  function updateSpinUI(remaining, used) {
    const btn = document.getElementById('spin-btn');
    set('spin-left', `${remaining} spin${remaining === 1 ? '' : 's'} left today`);
    set('d-spins', remaining);
    if (remaining <= 0) { btn.disabled = true; btn.textContent = 'COME BACK TOMORROW'; }
    else { btn.disabled = false; btn.textContent = 'SPIN NOW'; }
  }

  document.getElementById('spin-btn').addEventListener('click', async () => {
    const btn = document.getElementById('spin-btn');
    btn.disabled = true;
    const wheel = document.getElementById('wheel');
    spinRotation += 360 * 6 + Math.floor(Math.random() * 360);
    wheel.style.transform = `rotate(${spinRotation}deg)`;
    document.getElementById('spin-result').textContent = 'Spinning…';
    try {
      const r = await SANTA.api('/api/spin', { method: 'POST' });
      setTimeout(() => {
        document.getElementById('spin-result').textContent = `🎉 You won ${SANTA.fmt(r.prize)} $SANTA!`;
        SANTA.toast(`🎡 Spin prize: +${SANTA.fmt(r.prize)} $SANTA`, 'success');
        applyUser(r.user);
        updateSpinUI(r.remaining, r.used);
        refreshMe();
      }, 4000);
    } catch (err) {
      document.getElementById('spin-result').textContent = '';
      SANTA.toast(err.message, 'error');
      loadSpin();
    }
  });

  /* -------------------------- Referral ------------------------ */
  async function loadReferral() {
    const r = await SANTA.api('/api/referral');
    document.getElementById('ref-code').value = r.code;
    document.getElementById('ref-link').value = `${location.origin}/?ref=${r.code}#join`;
    set('ref-status', `${r.count} / ${r.max} referrals used · ${SANTA.fmt(r.reward)} $SANTA each`);
    set('d-ref', r.count);
    const list = document.getElementById('ref-list');
    list.innerHTML = r.referrals.length
      ? r.referrals.map((x) => `<div class="history-row"><div>@${x.x_username}</div><div class="muted" style="font-size:.78rem">${x.created_at}</div></div>`).join('')
      : '<div class="muted" style="font-size:.82rem">No referrals yet — share your link to earn 5,000 $SANTA per friend!</div>';
  }

  document.getElementById('ref-copy').addEventListener('click', () => SANTA.copy(document.getElementById('ref-code').value));
  document.getElementById('ref-copy-link').addEventListener('click', () => SANTA.copy(document.getElementById('ref-link').value));

  /* -------------------------- Withdraw ------------------------ */
  async function loadWithdraw() {
    const w = await SANTA.api('/api/withdraw');
    const els = {
      days: document.getElementById('cd-d'),
      hours: document.getElementById('cd-h'),
      mins: document.getElementById('cd-m'),
      secs: document.getElementById('cd-s'),
    };
    const unlockMs = Date.parse(w.unlockAt);
    const btn = document.getElementById('withdraw-btn');
    const enable = () => { btn.disabled = false; btn.textContent = `WITHDRAW ${SANTA.fmt(w.balance)} $SANTA`; };
    if (w.unlocked) enable();
    SANTA.countdown(unlockMs, els, enable);
  }

  async function refreshMe() {
    try { const d = await SANTA.api('/api/me'); applyUser(d.user); renderHistory(d.history); loadSpin(); }
    catch { /* ignore */ }
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  boot();
})();
