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
      await Promise.all([loadTasks(), loadSpin(), loadReferral(), loadContentPosts(), loadWithdraw()]);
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

  function formatUtc(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return 'soon';
    return d.toLocaleString('en-GB', {
      day: 'numeric', month: 'long', year: 'numeric',
      hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
    }) + ' UTC';
  }

  function applyUser(u) { ME = u; renderHeader(u); }

  function renderHistory(history) {
    const box = document.getElementById('history-list');
    if (!history || !history.length) { box.innerHTML = '<div class="muted">No rewards yet. Complete a task or spin the wheel to get started!</div>'; return; }
    const labels = { TASK: '✅ Task reward', REFERRAL: '👥 Referral bonus', REFERRAL_JACKPOT: '🎰 Referral jackpot', SPIN: '🎡 Spin prize', CONTENT: '✍️ Content creation', ADMIN: '🎁 Santa bonus' };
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
          ${t.type ? `<span class="type-pill">${t.type}</span>` : ''}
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
    set('d-ref', r.count);
    set('d-ref-goal', r.goal);
    set('ref-progress', `${r.count} / ${r.goal} referrals`);
    set('ref-left', r.count >= r.goal ? 'Goal reached!' : `${r.goal - r.count} to go`);
    const pct = Math.min(100, Math.round((r.count / r.goal) * 100));
    const fill = document.getElementById('ref-fill');
    if (fill) fill.style.width = `${pct}%`;
    const claimed = document.getElementById('ref-claimed');
    if (claimed) claimed.hidden = !r.claimed;
    const list = document.getElementById('ref-list');
    list.innerHTML = r.referrals.length
      ? r.referrals.map((x) => `<div class="jackpot-row"><span>@${x.x_username}</span><span class="muted">${x.created_at}</span></div>`).join('')
      : '<div class="muted" style="font-size:.82rem">No referrals yet — share your link and start stacking them up! 🎁</div>';
  }

  document.getElementById('ref-copy').addEventListener('click', () => SANTA.copy(document.getElementById('ref-code').value));
  document.getElementById('ref-copy-link').addEventListener('click', () => SANTA.copy(document.getElementById('ref-link').value));

  /* ----------------------- Content creation -------------------- */
  const contentTimers = {};
  let resetTimer = null;
  const claimingContent = new Set();

  function clockText(milliseconds) {
    const total = Math.max(0, Math.ceil(milliseconds / 1000));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    return `${days}d ${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  async function loadContentPosts() {
    const data = await SANTA.api('/api/content-posts');
    const quota = document.getElementById('content-post-quota');
    const reset = document.getElementById('content-post-reset');
    const button = document.getElementById('content-post-submit');
    const list = document.getElementById('content-post-list');
    quota.textContent = `${data.remaining} of ${data.maxPerDay} posts remaining today`;
    button.disabled = data.remaining <= 0;
    if (resetTimer) clearInterval(resetTimer);
    resetTimer = null;
    if (data.remaining <= 0) {
      const tick = () => {
        const remainingMs = data.resetAt - Date.now();
        if (remainingMs <= 0) {
          clearInterval(resetTimer);
          resetTimer = null;
          loadContentPosts();
          return;
        }
        reset.textContent = `New posts available in ${clockText(remainingMs)} (UTC)`;
      };
      resetTimer = setInterval(tick, 1000);
      tick();
    } else {
      reset.textContent = 'Daily limit resets at midnight UTC.';
    }

    if (!data.posts.length) {
      list.innerHTML = '<div class="muted">No content posts submitted yet.</div>';
      return;
    }
    list.innerHTML = data.posts.map((post) => {
      const state = post.status === 'rewarded'
        ? '5,000 $SANTA credited'
        : 'Reward countdown starting…';
      const statusClass = post.status === 'rewarded' ? 'content-post-done' : 'content-post-waiting';
      return `<article class="content-post" data-content-post="${post.id}">
        <div class="content-post-row">
          <a href="${escapeHtml(post.post_url)}" target="_blank" rel="noopener noreferrer">View your X post</a>
          <strong class="content-post-state ${statusClass}">${state}</strong>
        </div>
        <div class="muted content-post-date">${escapeHtml(post.created_at)}</div>
      </article>`;
    }).join('');

    data.posts.filter((post) => post.status === 'waiting').forEach(startContentCountdown);
  }

  function startContentCountdown(post) {
    if (contentTimers[post.id]) clearInterval(contentTimers[post.id]);
    const tick = () => {
      const left = Number(post.ready_at) - Date.now();
      const card = document.querySelector(`[data-content-post="${post.id}"]`);
      const state = card?.querySelector('.content-post-state');
      if (left <= 0) {
        clearInterval(contentTimers[post.id]);
        delete contentTimers[post.id];
        claimContentPost(post.id);
        return;
      }
      if (state) state.textContent = `Reward in ${Math.ceil(left / 1000)}s`;
    };
    contentTimers[post.id] = setInterval(tick, 250);
    tick();
  }

  async function claimContentPost(postId) {
    if (claimingContent.has(postId)) return;
    claimingContent.add(postId);
    try {
      const result = await SANTA.api(`/api/content-posts/${postId}/claim`, { method: 'POST' });
      if (result.credited) {
        applyUser(result.user);
        SANTA.toast(`Content post rewarded: +${SANTA.fmt(result.credited)} $SANTA`, 'success');
        await refreshMe();
      }
      await loadContentPosts();
    } catch (err) {
      if (err.status === 425) {
        setTimeout(() => claimContentPost(postId), (err.data?.retry_after || 1) * 1000);
      } else {
        SANTA.toast(err.message, 'error');
      }
    } finally {
      claimingContent.delete(postId);
    }
  }

  document.getElementById('content-post-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = document.getElementById('content-post-submit');
    const input = document.getElementById('content-post-url');
    button.disabled = true;
    try {
      await SANTA.api('/api/content-posts', { method: 'POST', body: { post_url: input.value } });
      input.value = '';
      SANTA.toast('Post submitted. Your 10-second reward countdown has started.', 'success');
      await loadContentPosts();
    } catch (err) {
      SANTA.toast(err.message, 'error');
      if (err.status === 429) await loadContentPosts();
    } finally {
      button.disabled = false;
      const quota = await SANTA.api('/api/content-posts').catch(() => null);
      if (quota) button.disabled = quota.remaining <= 0;
    }
  });

  /* -------------------------- Withdraw ------------------------ */
  async function loadWithdraw() {
    const w = await SANTA.api('/api/withdraw');
    const btn = document.getElementById('withdraw-btn');

    if (!w.unlocked) {
      document.getElementById('wd-locked-note').hidden = false;
      document.getElementById('wd-unlock-countdown').hidden = false;
      document.getElementById('wd-session').hidden = true;
      btn.disabled = true;
      const when = formatUtc(w.unlockAt);
      document.getElementById('wd-unlock-when').textContent = when;
      btn.textContent = `Withdraw $SANTA — Locked until ${when}`;
      SANTA.countdown(Date.parse(w.unlockAt), {
        days: document.getElementById('cd-d'),
        hours: document.getElementById('cd-h'),
        mins: document.getElementById('cd-m'),
        secs: document.getElementById('cd-s'),
      }, () => loadWithdraw());
      return;
    }
    activateWithdrawSession(w);
  }

  let withdrawBound = false;
  function activateWithdrawSession(w) {
    document.getElementById('wd-locked-note').hidden = true;
    document.getElementById('wd-unlock-countdown').hidden = true;
    document.getElementById('wd-session').hidden = false;

    const mint = document.getElementById('wd-mint');
    mint.value = w.contractAddress || 'Not configured yet';
    document.getElementById('wd-wallet').textContent = w.wallet;
    set('wd-notice', w.notice);

    const balanceEl = document.getElementById('wd-santa-balance');
    balanceEl.textContent = w.verified ? SANTA.fmt(Math.floor(w.santaBalance)) : 'Unavailable';

    const holdsEnough = w.verified && w.santaBalance >= w.minTokens;
    document.getElementById('wd-requirement').textContent =
      'Buy & hold $5 worth of $SANTA in your wallet before the 24-hour window closes.'
      + (holdsEnough ? ' ✅ You qualify.' : '');

    SANTA.countdown(Date.parse(w.snapshotAt), {
      days: document.getElementById('snap-d'),
      hours: document.getElementById('snap-h'),
      mins: document.getElementById('snap-m'),
      secs: document.getElementById('snap-s'),
    }, () => loadWithdraw());

    const status = document.getElementById('wd-status');
    const btn = document.getElementById('withdraw-btn');
    if (w.status === 'pending') {
      status.hidden = false;
      status.textContent = '⏳ Withdrawal Pending – Check Your Wallet.';
      btn.disabled = true;
      btn.textContent = 'Withdrawal Pending';
    } else if (w.eligible) {
      status.hidden = true;
      btn.disabled = false;
      btn.textContent = `WITHDRAW ${SANTA.fmt(w.balance)} $SANTA`;
    } else {
      status.hidden = true;
      btn.disabled = true;
      btn.textContent = !w.claimOpen
        ? 'Withdrawal opens after the 24-hour window'
        : !w.contractAddress
          ? 'Contract address not configured'
          : !w.verified
            ? 'Wallet balance unavailable'
            : 'Buy & hold $5 worth of $SANTA to withdraw';
    }

    if (withdrawBound) return;
    withdrawBound = true;
    document.getElementById('withdraw-btn').addEventListener('click', submitWithdraw);
    document.getElementById('wd-refresh').addEventListener('click', loadWithdraw);
    document.getElementById('wd-copy-mint').addEventListener('click', () => {
      const v = document.getElementById('wd-mint').value;
      if (v && v !== 'Not configured yet') SANTA.copy(v);
    });
  }

  async function submitWithdraw() {
    const btn = document.getElementById('withdraw-btn');
    const status = document.getElementById('wd-status');
    btn.disabled = true;
    btn.textContent = 'Submitting…';
    try {
      const r = await SANTA.api('/api/withdraw', { method: 'POST' });
      status.hidden = false;
      status.textContent = '⏳ ' + (r.message || 'Withdrawal Pending – Check Your Wallet.');
      btn.textContent = 'Withdrawal Pending';
      SANTA.toast('Withdrawal Pending – Check Your Wallet.');
    } catch (err) {
      SANTA.toast(err.message, 'error');
      loadWithdraw();
    }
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
