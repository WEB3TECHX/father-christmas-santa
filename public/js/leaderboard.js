(function () {
  SANTA.nav();
  SANTA.snow();
  SANTA.reveal();

  const medals = ['🥇', '🥈', '🥉'];

  async function load() {
    const { leaderboard, me } = await SANTA.api('/api/leaderboard?limit=100');
    const body = document.getElementById('lb-body');

    if (!leaderboard.length) {
      body.innerHTML = '<tr><td colspan="3" class="muted">No members yet — be the first to join! 🎅</td></tr>';
      document.getElementById('podium').innerHTML = '';
      return;
    }

    body.innerHTML = leaderboard.map((r) => {
      const isMe = me && me.id === r.id;
      const rankClass = r.rank <= 3 ? ` top${r.rank}` : '';
      return `<tr class="${isMe ? 'lb-me' : ''}">
        <td class="lb-rank${rankClass}">${r.rank <= 3 ? medals[r.rank - 1] : '#' + r.rank}</td>
        <td class="lb-name">@${escapeHtml(r.x_username)}${isMe ? ' <span class="task-status status-open">You</span>' : ''}</td>
        <td style="text-align:right" class="lb-bal">${SANTA.fmt(r.balance)}</td>
      </tr>`;
    }).join('');

    const top = leaderboard.slice(0, 3);
    document.getElementById('podium').innerHTML = top.map((r, i) => `
      <div class="card hover center reveal in">
        <div style="font-size:2.4rem">${medals[i]}</div>
        <h3>@${escapeHtml(r.x_username)}</h3>
        <div style="font-size:1.5rem;font-weight:900;color:var(--gold-700)">${SANTA.fmt(r.balance)}</div>
        <p class="muted" style="margin:0">$SANTA · ${r.tasks} tasks</p>
      </div>`).join('');

    if (me) {
      const cta = document.getElementById('cta-join');
      cta.textContent = 'My Dashboard';
      cta.setAttribute('href', '/dashboard');
      cta.removeAttribute('onclick');
    }
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  load();
  setInterval(load, 15000); // live refresh
})();
