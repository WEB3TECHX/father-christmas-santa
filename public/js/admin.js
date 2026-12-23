(function () {
  const $ = (id) => document.getElementById(id);

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function showLogin() { $('login-view').classList.remove('hidden'); $('admin-view').classList.add('hidden'); }
  function showAdmin() { $('login-view').classList.add('hidden'); $('admin-view').classList.remove('hidden'); loadAll(); }

  /* ---------------------------- Auth --------------------------- */
  $('admin-login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('a-submit'); btn.disabled = true; btn.textContent = 'SIGNING IN…';
    try {
      await SANTA.api('/api/admin/login', { method: 'POST', body: { username: $('a-user').value, password: $('a-pass').value } });
      SANTA.toast('Welcome, admin 🎅');
      showAdmin();
    } catch (err) {
      SANTA.toast(err.message, 'error');
    } finally { btn.disabled = false; btn.textContent = 'SIGN IN'; }
  });

  $('a-logout').addEventListener('click', async (e) => {
    e.preventDefault();
    try { await SANTA.api('/api/admin/logout', { method: 'POST' }); } catch {}
    location.reload();
  });
  $('a-refresh').addEventListener('click', (e) => { e.preventDefault(); loadAll(); SANTA.toast('Refreshed', 'info'); });

  /* --------------------------- Data ---------------------------- */
  async function loadAll() {
    try { await Promise.all([loadOverview(), loadTasks(), loadUsers()]); }
    catch (err) { if (err.status === 401) showLogin(); else SANTA.toast(err.message, 'error'); }
  }

  async function loadOverview() {
    const o = await SANTA.api('/api/admin/overview');
    $('kpi').innerHTML = `
      <div class="card"><div class="num">${SANTA.fmt(o.members)}</div><div class="lbl">Registered members</div></div>
      <div class="card"><div class="num">${SANTA.fmt(o.completed)}</div><div class="lbl">Tasks completed</div></div>
      <div class="card"><div class="num">${SANTA.fmt(o.rewards)}</div><div class="lbl">$SANTA rewards earned</div></div>
      <div class="card"><div class="num">${SANTA.fmt(o.spins)}</div><div class="lbl">Spins played</div></div>
      <div class="card"><div class="num">${o.activeTasks}</div><div class="lbl">Active tasks</div></div>
      <div class="card"><div class="num">${o.totalTasks}</div><div class="lbl">Total tasks</div></div>`;
  }

  async function loadTasks() {
    const { tasks } = await SANTA.api('/api/admin/tasks');
    const box = $('task-admin-list');
    if (!tasks.length) { box.innerHTML = '<div class="muted">No tasks yet. Create your first task above.</div>'; return; }
    box.innerHTML = tasks.map((t) => `
      <div class="admin-task">
        <div class="row">
          <div style="min-width:0">
            ${t.type ? `<span class="type-pill">${t.type}</span>` : ''}
            <span class="task-status ${t.active ? 'badge-on status-done' : 'badge-off status-open'}">${t.active ? 'Active' : 'Inactive'}</span>
            <h4 style="margin:.35rem 0 .2rem">${escapeHtml(t.title)}</h4>
            <div class="muted" style="font-size:.82rem">${escapeHtml(t.description || '')}</div>
            <a href="${escapeHtml(t.link)}" target="_blank" rel="noopener" class="muted" style="font-size:.78rem;word-break:break-all">${escapeHtml(t.link)}</a>
            <div style="font-weight:800;color:var(--gold-700);margin-top:.3rem">${SANTA.fmt(t.reward)} $SANTA · ${t.completions} completions</div>
          </div>
          <div class="admin-actions">
            <button class="btn btn-ghost btn-sm" data-edit="${t.id}">Edit</button>
            <button class="btn ${t.active ? 'btn-ghost' : 'btn-gold'} btn-sm" data-toggle="${t.id}">${t.active ? 'Deactivate' : 'Activate'}</button>
            <button class="btn btn-sm" style="background:var(--red-100);color:var(--red-600)" data-del="${t.id}">Delete</button>
          </div>
        </div>
      </div>`).join('');

    box.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => startEdit(tasks.find((t) => t.id == b.dataset.edit))));
    box.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
      try { await SANTA.api(`/api/admin/tasks/${b.dataset.toggle}/toggle`, { method: 'POST' }); SANTA.toast('Task updated'); loadTasks(); }
      catch (err) { SANTA.toast(err.message, 'error'); }
    }));
    box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Delete this task permanently? This also removes its completions.')) return;
      try { await SANTA.api(`/api/admin/tasks/${b.dataset.del}`, { method: 'DELETE' }); SANTA.toast('Task deleted'); loadTasks(); }
      catch (err) { SANTA.toast(err.message, 'error'); }
    }));
  }

  async function loadUsers() {
    const { users } = await SANTA.api('/api/admin/users');
    $('users-count').textContent = `(${users.length})`;
    $('users-body').innerHTML = users.length ? users.map((u, i) => `
      <tr>
        <td class="lb-rank">${i + 1}</td>
        <td class="lb-name">@${escapeHtml(u.x_username)}</td>
        <td class="muted" style="font-size:.78rem">${escapeHtml(u.wallet_address.slice(0,4))}…${escapeHtml(u.wallet_address.slice(-4))}</td>
        <td style="text-align:center">${u.tasks}</td>
        <td style="text-align:center">${u.referrals}</td>
        <td style="text-align:right" class="lb-bal">${SANTA.fmt(u.balance)}</td>
        <td style="text-align:right"><button class="btn btn-gold btn-sm" data-credit="${u.id}" data-name="${escapeHtml(u.x_username)}">+ $SANTA</button></td>
      </tr>`).join('') : '<tr><td colspan="7" class="muted">No members yet.</td></tr>';

    $('users-body').querySelectorAll('[data-credit]').forEach((btn) => {
      btn.addEventListener('click', () => creditUser(btn.dataset.credit, btn.dataset.name));
    });
  }

  async function creditUser(id, username) {
    const raw = window.prompt(`How much $SANTA do you want to add to @${username}?`, '5000');
    if (raw === null) return;
    const amount = Math.floor(Number(String(raw).replace(/[,\s]/g, '')));
    if (!Number.isFinite(amount) || amount <= 0) { SANTA.toast('Enter a valid amount.', 'error'); return; }
    try {
      const r = await SANTA.api(`/api/admin/users/${id}/credit`, {
        method: 'POST',
        body: { amount },
      });
      SANTA.toast(`Added ${SANTA.fmt(r.added)} $SANTA to @${r.x_username}. New balance: ${SANTA.fmt(r.balance)}`);
      await Promise.all([loadUsers(), loadOverview()]);
    } catch (err) { SANTA.toast(err.message, 'error'); }
  }

  /* -------------------------- Form ----------------------------- */
  function startEdit(t) {
    $('form-title').textContent = `✏️ Edit Task #${t.id}`;
    $('t-id').value = t.id;
    $('t-type').value = t.type;
    $('t-reward').value = t.reward;
    $('t-title').value = t.title;
    $('t-desc').value = t.description || '';
    $('t-link').value = t.link;
    $('t-active').checked = !!t.active;
    $('t-save').textContent = 'UPDATE TASK';
    $('t-cancel').style.display = 'inline-flex';
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function resetForm() {
    $('form-title').textContent = '➕ Create New Task';
    $('task-form').reset();
    $('t-id').value = '';
    $('t-reward').value = 5000;
    $('t-active').checked = true;
    $('t-save').textContent = 'SAVE TASK';
    $('t-cancel').style.display = 'none';
  }

  $('t-cancel').addEventListener('click', resetForm);

  $('task-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('t-id').value;
    const body = {
      type: $('t-type').value,
      reward: parseInt($('t-reward').value, 10),
      title: $('t-title').value,
      description: $('t-desc').value,
      link: $('t-link').value,
      active: $('t-active').checked,
    };
    try {
      if (id) await SANTA.api(`/api/admin/tasks/${id}`, { method: 'PUT', body });
      else await SANTA.api('/api/admin/tasks', { method: 'POST', body });
      SANTA.toast(id ? 'Task updated ✅' : 'Task created ✅');
      resetForm();
      loadTasks(); loadOverview();
    } catch (err) { SANTA.toast(err.message, 'error'); }
  });

  /* --------------------------- Boot ---------------------------- */
  (async () => {
    try { await SANTA.api('/api/admin/session'); showAdmin(); }
    catch { showLogin(); }
  })();
})();
