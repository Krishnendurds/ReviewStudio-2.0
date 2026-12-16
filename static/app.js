'use strict';
const $ = (s, e = document) => e.querySelector(s);
const $$ = (s, e = document) => [...e.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const app = $('#app');
const STATUS = { pending: 'Needs review', changes: 'Changes requested', approved: 'Approved' };
const COLORS = ['#f5a524', '#f0616d', '#35c27a', '#6ea8ff', '#ffffff', '#000000'];
const FPS = 25;
let user = localStorage.getItem('rv_user') || '';
let R = null; // review view state
let SHARE = null; // { token, perm } when the page was opened from a client share link
const IAPI = () => SHARE ? '/api/s/' + SHARE.token : '/api';
const can = perm => !SHARE || ['view', 'comment', 'approve'].indexOf(SHARE.perm) >= ['view', 'comment', 'approve'].indexOf(perm);
const PERM_LABEL = { view: 'View only', comment: 'View and comment', approve: 'Comment and approve' };

// ---------- helpers ----------
async function api(method, url, body) {
  const o = { method, headers: {} };
  if (body) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
  const r = await fetch(url, o);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
function toast(msg, sticky, err) {
  const t = document.createElement('div');
  t.className = 'toast' + (err ? ' err' : '');
  t.textContent = msg;
  $('#toasts').append(t);
  if (!sticky) setTimeout(() => t.remove(), 4000);
  return t;
}
const fail = e => toast(e.message || String(e), false, true);
function upload(url, files) {
  return new Promise((res, rej) => {
    const fd = new FormData();
    for (const f of files) fd.append('files', f);
    fd.append('by', user);
    const x = new XMLHttpRequest();
    const t = toast('Uploading… 0%', true);
    x.open('POST', url);
    x.upload.onprogress = e => { if (e.lengthComputable) t.textContent = `Uploading… ${Math.round(e.loaded / e.total * 100)}%`; };
    x.onload = () => {
      t.remove();
      let j = {};
      try { j = JSON.parse(x.responseText); } catch { /* not JSON */ }
      x.status < 300 ? res(j) : rej(new Error(j.error || 'Upload failed'));
    };
    x.onerror = () => { t.remove(); rej(new Error('Upload failed')); };
    x.send(fd);
  });
}
function ago(ts) {
  const s = Date.now() / 1000 - ts;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' h ago';
  if (s < 86400 * 14) return Math.floor(s / 86400) + ' d ago';
  return new Date(ts * 1000).toLocaleDateString();
}
function fmt(t) {
  t = Math.max(0, t || 0);
  const m = Math.floor(t / 60), s = t - m * 60;
  return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
}
function dialog(title, fields, ok) {
  const d = $('#dlg');
  d.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2>${fields}
    <div class="row"><button type="button" class="btn ghost" data-x>Cancel</button><button class="btn primary">${esc(ok)}</button></div></form>`;
  d.showModal();
  return new Promise(res => {
    $('[data-x]', d).onclick = () => { d.close(); res(null); };
    d.oncancel = () => res(null);
    $('form', d).onsubmit = e => {
      e.preventDefault();
      const o = Object.fromEntries(new FormData(e.target));
      d.close();
      res(o);
    };
  });
}
async function askName() {
  const o = await dialog('Your name', `<label>Shown on your comments and approvals
    <input type="text" name="name" maxlength="60" required value="${esc(user)}" autofocus></label>`, 'Save');
  if (o && o.name.trim()) { user = o.name.trim(); localStorage.setItem('rv_user', user); }
  if (o && !R) route();
}
let bell = 0;
const initials = n => { const w = String(n || '?').trim().split(/\s+/); return (w[0][0] || '?').toUpperCase() + (w[1] ? w[1][0] : w[0][1] || '').toLowerCase(); };
const topbar = () => `<header class="top"><a class="brand" href="${SHARE ? '#/s/' + SHARE.token : '#/'}"><i></i>RDS Review Hub</a><span class="sp"></span>
  ${SHARE ? '' : `<button class="bell" id="bellBtn" title="Comments in the last 7 days">${SVG.bell}${bell ? `<b>${bell > 99 ? '99+' : bell}</b>` : ''}</button>`}
  <button class="av" id="userBtn" title="${esc(user || 'Set your name')}">${esc(initials(user))}</button></header>`;
const stBadge = s => `<span class="st st-${s}">${STATUS[s]}</span>`;
function thumb(kind, url) {
  if (kind === 'image') return `<img src="${esc(url)}" loading="lazy" alt="">`;
  if (kind === 'video') return `<video src="${esc(url)}#t=0.5" preload="metadata" muted></video>`;
  return 'PDF';
}

// ---------- dashboard ----------
const STATE = { active: 'Active', onhold: 'On hold', archived: 'Archived' };
const D = { tab: 'my', quick: '', client: '', folder: '', q: '', view: localStorage.getItem('rv_view') || 'list', max: 10, state: '', sort: 'new', tree: true, open: {} };
const QUICK = [
  ['new', 'New comments', p => p.recent > 0],
  ['due', 'Deadlines pending', p => p.due && p.state === 'active' && (!p.total || p.counts.approved < p.total)],
  ['tasks', 'My tasks pending', p => p.open > 0],
  ['appr', 'My approvals pending', p => p.counts.pending > 0],
];
const ic = d => `<svg class="ic" viewBox="0 0 24 24">${d}</svg>`;
const SVG = {
  search: ic('<circle cx="11" cy="11" r="7"/><path d="M16.5 16.5L21 21"/>'),
  bell: ic('<path d="M6 17V11a6 6 0 0112 0v6l2 2H4zM10 21h4"/>'),
  info: ic('<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>'),
  pin: ic('<path d="M8 4h8M9 4v7l-2 3h10l-2-3V4M12 14v7"/>'),
  comment: ic('<path d="M4 5h16v11H10l-4 4v-4H4z"/>'),
  list: ic('<path d="M3 6h18M3 12h18M3 18h18"/>'),
  grid: ic('<rect x="3" y="4" width="7" height="7"/><rect x="14" y="4" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/>'),
  table: ic('<rect x="3" y="4" width="18" height="16"/><path d="M3 10h18M3 15h18M9 4v16"/>'),
  dots: ic('<circle cx="8" cy="8" r="1.4"/><circle cx="16" cy="8" r="1.4"/><circle cx="8" cy="16" r="1.4"/><circle cx="16" cy="16" r="1.4"/>'),
  link: ic('<path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1"/>'),
};
function closeMenu() { $$('.menu').forEach(m => m.remove()); }
function popMenu(anchor, opts, title) {
  closeMenu();
  const m = document.createElement('div'), r = anchor.getBoundingClientRect();
  m.className = 'menu';
  m.innerHTML = (title ? `<div class="mh"><b>${esc(title)}</b><button class="mx" title="Close">✕</button></div>` : '')
    + opts.map((o, i) => `<button data-i="${i}" class="${o[2] || ''}">${esc(o[0])}</button>`).join('');
  m.style.top = r.bottom + 4 + 'px';
  m.style.right = innerWidth - r.right + 'px';
  document.body.append(m);
  const mr = m.getBoundingClientRect();
  if (mr.bottom > innerHeight - 8) m.style.top = Math.max(8, r.top - mr.height - 4) + 'px';
  m.onclick = e => { const b = e.target.closest('[data-i]'); if (b) opts[b.dataset.i][1](); };
  setTimeout(() => document.addEventListener('click', closeMenu, { once: true }));
}

async function viewDashboard() {
  document.body.className = 'light';
  const reviews = await api('GET', '/api/projects');
  bell = reviews.reduce((n, p) => n + p.recent, 0);
  const mine = p => p.owner === user || p.members.includes(user);
  const base = () => D.tab === 'all' ? reviews : reviews.filter(mine);
  const scope = () => base().filter(p => !!p.trashed === (D.quick === 'trash'));
  const byId = id => reviews.find(p => p.id === id);
  app.innerHTML = topbar() + '<div class="shell"><aside class="side" id="side"></aside><main class="main" id="dmain"></main></div>';

  const rows = () => {
    let l = scope();
    const qf = QUICK.find(x => x[0] === D.quick), q = D.q.trim().toLowerCase();
    if (qf) l = l.filter(qf[2]);
    if (D.client) l = l.filter(p => p.client === D.client && (!D.folder || p.folder === D.folder));
    if (D.state) l = l.filter(p => p.state === D.state);
    if (q) l = l.filter(p => [p.name, p.client, p.folder, p.description, p.owner, ...p.members, ...p.labels, ...p.files].join(' ').toLowerCase().includes(q));
    const cmp = {
      new: (a, b) => b.created - a.created, old: (a, b) => a.created - b.created,
      name: (a, b) => a.name.localeCompare(b.name),
      due: (a, b) => (a.due || '9999').localeCompare(b.due || '9999'),
    }[D.sort];
    return [...l].sort(cmp);
  };

  const paintSide = () => {
    const sc = scope(), live = base().filter(p => !p.trashed), clients = {};
    for (const p of sc) (clients[p.client] ??= new Set()).add(p.folder);
    $('#side').innerHTML = `<div class="stabs">${[['my', 'My Reviews'], ['all', 'All Reviews'], ['settings', 'Settings']]
      .map(([k, l]) => `<button data-tab="${k}" class="${D.tab === k ? 'on' : ''}">${l}</button>`).join('')}</div>
      <nav class="qf">${QUICK.map(([k, l, f]) => `<button data-quick="${k}" class="${D.quick === k ? 'on' : ''}">${l}<span>${live.filter(f).length || ''}</span></button>`).join('')}
        <button data-quick="trash" class="${D.quick === 'trash' ? 'on' : ''}">Trash<span>${base().length - live.length || ''}</span></button></nav>
      <button class="thead" data-tree><i>${D.tree ? '▾' : '▸'}</i>Clients &amp; Projects</button>
      ${D.tree ? Object.keys(clients).sort().map(c => `<button class="tnode${D.client === c && !D.folder ? ' on' : ''}" data-client="${esc(c)}"><i>${D.open[c] ? '▾' : '▸'}</i>${esc(c)}</button>`
        + (D.open[c] ? [...clients[c]].sort().map(f => `<button class="tleaf${D.client === c && D.folder === f ? ' on' : ''}" data-client="${esc(c)}" data-folder="${esc(f)}">${esc(f)}</button>`).join('') : '')).join('') : ''}`;
  };

  const stats = p => `<div class="stats"><span title="${esc([p.description, p.due && 'Due ' + p.due, p.total + ' file(s)', 'Owner: ' + (p.owner || 'n/a')].filter(Boolean).join('\n'))}">${SVG.info}</span>
    <span title="Open markups (all markups)">${SVG.pin}<b>${p.openMarkups} (${p.markups})</b></span><span title="Comments">${SVG.comment}<b>${p.comments}</b></span>
    ${p.shares ? `<span title="Active client links">${SVG.link}<b>${p.shares}</b></span>` : ''}</div>`;
  const labels = p => p.labels.length ? `<div class="lbls">${p.labels.map(l => `<span>${esc(l)}</span>`).join('')}</div>` : '';
  const pill = p => `<label class="pill s-${p.state}"><i></i><select data-state>${Object.keys(STATE).map(k => `<option value="${k}"${k === p.state ? ' selected' : ''}>${STATE[k]}</option>`).join('')}</select></label>`;
  const acts = '<button class="obtn" data-act="edit">Edit</button><button class="dots" data-act="menu" title="More actions">' + SVG.dots + '</button>';
  const avs = p => [...new Set([p.owner, ...p.members].filter(Boolean))].map(n => `<span class="av sm" title="${esc(n)}">${esc(initials(n))}</span>`).join('');
  const cover = p => p.cover ? thumb(p.cover.kind, p.cover.url) : 'NO FILES';
  const path = p => `<div class="path">${esc(p.client)} › ${esc(p.folder)}</div>${labels(p)}`;

  const paintList = () => {
    const all = rows(), l = all.slice(0, D.max);
    let html;
    if (!l.length) {
      html = D.quick === 'trash' ? '<div class="empty"><h2>Trash is empty</h2><p>Reviews you move to the trash appear here until you restore them or delete them for good.</p></div>'
        : `<div class="empty"><h2>${reviews.length ? 'No reviews match' : 'No reviews yet'}</h2><p>${reviews.length
        ? (D.tab === 'my' ? 'Nothing here for you with these filters. Try All Reviews or clear the filters.' : 'Clear the search or filters to see more.')
        : 'Use New Review to create one, then upload 4D sequence videos, renders or drawings.'}</p></div>`;
    } else if (D.view === 'grid') {
      html = `<div class="grid">${l.map(p => `<article class="card" data-id="${p.id}"><a class="thumb" href="#/p/${p.id}">${cover(p)}</a>
        <div class="cbody"><a href="#/p/${p.id}"><h3>${esc(p.name)}</h3></a>${path(p)}${stats(p)}<div class="rtop">${pill(p)}<span class="sp"></span>${acts}</div></div></article>`).join('')}</div>`;
    } else if (D.view === 'table') {
      html = `<table class="rtable"><thead><tr><th>Review</th><th>Client › Project</th><th>Status</th><th>Files</th><th>Markups</th><th>Comments</th><th>Due</th><th></th></tr></thead><tbody>
        ${l.map(p => `<tr data-id="${p.id}"><td><a href="#/p/${p.id}"><b>${esc(p.name)}</b></a>${labels(p)}</td><td>${esc(p.client)} › ${esc(p.folder)}</td><td>${pill(p)}</td>
        <td>${p.total}</td><td>${p.openMarkups} (${p.markups})</td><td>${p.comments}</td><td>${esc(p.due || '-')}</td><td class="rtop">${acts}</td></tr>`).join('')}</tbody></table>`;
    } else {
      html = l.map(p => `<article class="rrow" data-id="${p.id}"><a class="rthumb" href="#/p/${p.id}">${cover(p)}</a>
        <div class="rinfo"><a href="#/p/${p.id}"><h3>${esc(p.name)}</h3></a>${path(p)}${stats(p)}</div>
        <div class="ract"><div class="rtop">${pill(p)}${acts}</div>
          <div class="rbot"><button class="addm" data-act="add" title="Add a reviewer">+</button>${avs(p)}</div></div></article>`).join('');
    }
    $('#list').innerHTML = html;
    $('#cnt').textContent = `Displaying ${l.length} review${l.length === 1 ? '' : 's'}` + (all.length > l.length ? ` of ${all.length}` : '');
    $$('.views button').forEach(b => b.classList.toggle('on', b.dataset.view === D.view));
  };

  const opt = (list, cur) => list.map(([k, l]) => `<option value="${k}"${String(k) === String(cur) ? ' selected' : ''}>${l}</option>`).join('');
  const paintMain = () => {
    const m = $('#dmain');
    if (D.tab === 'settings') {
      m.innerHTML = `<div class="settings"><h2>Settings</h2>
        <label>Display name (shown on your comments, approvals and reviews)<input type="text" id="setName" maxlength="60" value="${esc(user)}"></label>
        <button class="btn primary" id="saveName">Save</button>
        <p>"My Reviews" lists the reviews you created or were added to under this exact name.</p></div>`;
      $('#saveName').onclick = () => {
        const v = $('#setName').value.trim();
        if (!v) return toast('Enter a name first.');
        user = v; localStorage.setItem('rv_user', v); toast('Name saved'); route();
      };
      return;
    }
    m.innerHTML = `<div class="bar2"><label class="search">${SVG.search}<input type="search" id="q" placeholder="Search reviews by name, client, project, user or file" value="${esc(D.q)}"></label>
        <details class="fs"><summary>Filter &amp; Sort ▾</summary><div class="fsp">
          <label>Status<select id="fState">${opt([['', 'Any status'], ...Object.entries(STATE)], D.state)}</select></label>
          <label>Sort by<select id="fSort">${opt([['new', 'Newest first'], ['old', 'Oldest first'], ['name', 'Name A to Z'], ['due', 'Due date']], D.sort)}</select></label></div></details>
        <span class="sp"></span>
        <div class="views"><button data-view="list" title="List view">${SVG.list}</button><button data-view="grid" title="Grid view">${SVG.grid}</button><button data-view="table" title="Table view">${SVG.table}</button></div>
        <button class="newr" id="newR">New Review<i>+</i></button></div>
      <div id="list"></div>
      <div class="foot"><span id="cnt"></span><span class="sp"></span><label>Max results: <select id="max">${opt([10, 25, 50, 100].map(n => [n, n]), D.max)}</select></label></div>`;
    $('#q').oninput = e => { D.q = e.target.value; paintList(); };
    $('#fState').onchange = e => { D.state = e.target.value; paintList(); };
    $('#fSort').onchange = e => { D.sort = e.target.value; paintList(); };
    $('#max').onchange = e => { D.max = +e.target.value; paintList(); };
    $('.views').onclick = e => {
      const b = e.target.closest('[data-view]');
      if (b) { D.view = b.dataset.view; localStorage.setItem('rv_view', D.view); paintList(); }
    };
    $('#newR').onclick = async () => {
      const o = await dialog('New review', reviewForm({ client: D.client, folder: D.folder }), 'Create review');
      if (!o) return;
      try { const p = await api('POST', '/api/projects', { ...o, owner: user }); location.hash = '#/p/' + p.id; }
      catch (e) { fail(e); }
    };
    paintList();
  };

  const uniq = k => [...new Set(reviews.map(p => p[k]))].map(v => `<option value="${esc(v)}">`).join('');
  const reviewForm = (p, edit) => `
    <label>Review name<input type="text" name="name" maxlength="120" required autofocus value="${esc(p.name || '')}"></label>
    <label>Client<input type="text" name="client" maxlength="80" list="dlC" placeholder="RDS" value="${esc(p.client || '')}"></label><datalist id="dlC">${uniq('client')}</datalist>
    <label>Project<input type="text" name="folder" maxlength="80" list="dlF" placeholder="Unspecified" value="${esc(p.folder || '')}"></label><datalist id="dlF">${uniq('folder')}</datalist>
    <label>Description (optional)<textarea name="description" maxlength="500" rows="2">${esc(p.description || '')}</textarea></label>
    <label>Deadline (optional)<input type="date" name="due" value="${esc(p.due || '')}"></label>
    ${edit ? `<label>Reviewers (names separated by commas)<input type="text" name="members" value="${esc(p.members.join(', '))}"></label>` : ''}`;
  const patch = async (p, body) => {
    try { await api('PATCH', '/api/projects/' + p.id, body); } catch (e) { fail(e); }
    route();
  };

  $('#side').onclick = e => {
    const b = e.target.closest('button');
    if (!b) return;
    const d = b.dataset, was = D.tab;
    if (d.tab) D.tab = d.tab;
    else if (d.quick) D.quick = D.quick === d.quick ? '' : d.quick;
    else if ('tree' in d) D.tree = !D.tree;
    else if (d.folder) {
      const same = D.client === d.client && D.folder === d.folder;
      D.client = same ? '' : d.client; D.folder = same ? '' : d.folder;
    } else if (d.client) {
      const on = !(D.open[d.client] && D.client === d.client && !D.folder);
      D.open[d.client] = on; D.client = on ? d.client : ''; D.folder = '';
    }
    if (D.tab === 'settings' && !d.tab) D.tab = 'my';
    paintSide();
    (was === 'settings' || D.tab === 'settings') ? paintMain() : paintList();
  };
  $('#dmain').onchange = e => {
    const row = e.target.closest('[data-id]');
    if (row && e.target.matches('[data-state]')) patch(byId(row.dataset.id), { state: e.target.value });
  };
  $('#dmain').onclick = async e => {
    const b = e.target.closest('[data-act]'), row = e.target.closest('[data-id]');
    if (!b || !row) return;
    const p = byId(row.dataset.id), act = b.dataset.act;
    const edit = async () => {
      const o = await dialog('Edit review', reviewForm(p, true), 'Save changes');
      if (o) patch(p, { ...o, members: o.members.split(',') });
    };
    if (act === 'edit') edit();
    else if (act === 'add') {
      const o = await dialog('Add a reviewer', '<label>Reviewer name (as they enter it in Settings)<input type="text" name="name" maxlength="60" required autofocus></label>', 'Add');
      if (o) patch(p, { members: [...p.members, o.name] });
    } else if (act === 'menu' && p.trashed) {
      popMenu(b, [
        ['Restore', () => patch(p, { trashed: false })],
        ['Delete forever', async () => {
          if (!confirm(`Delete review "${p.name}" and all its files and comments for good? This cannot be undone.`)) return;
          await api('DELETE', '/api/projects/' + p.id).catch(fail);
          route();
        }, 'danger'],
      ], 'Options');
    } else if (act === 'menu') {
      popMenu(b, [
        ['Review', () => { location.hash = '#/p/' + p.id; }],
        ['Edit', edit],
        ['Edit Labels', async () => {
          const o = await dialog('Edit labels', `<label>Labels, separated by commas (for example: 4D, Level 3, Urgent)
            <input type="text" name="labels" maxlength="600" autofocus value="${esc(p.labels.join(', '))}"></label>`, 'Save labels');
          if (o) patch(p, { labels: o.labels.split(',') });
        }],
        ['Copy', async () => {
          if (!confirm(`Make a copy of "${p.name}"? The copy gets the same details and the latest version of each file, without comments or client links.`)) return;
          try { const c = await api('POST', `/api/projects/${p.id}/copy`, { owner: user }); toast(`Created "${c.name}"`); } catch (e) { fail(e); }
          route();
        }],
        ['Share', () => shareDialog(p)],
        [p.state === 'archived' ? 'Restore to active' : 'Archive', () => patch(p, { state: p.state === 'archived' ? 'active' : 'archived' })],
        ['Export Report', () => { location.href = `/api/projects/${p.id}/report.csv`; }],
        ['Move to Trash', async () => {
          if (!confirm(`Move "${p.name}" to the trash? Its client links stop working until you restore it.`)) return;
          patch(p, { trashed: true });
        }, 'danger'],
      ], 'Options');
    }
  };
  paintSide();
  paintMain();
}

// ---------- client share links ----------
const shareUrl = s => `${location.origin}${location.pathname}#/s/${s.token}`;
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch { // clipboard API needs https or localhost; fall back for plain http on the office network
    const t = document.createElement('textarea');
    t.value = text; document.body.append(t); t.select(); document.execCommand('copy'); t.remove();
  }
  toast('Link copied. Paste it into your email to the client.');
}
async function shareDialog(p) {
  const d = $('#dlg');
  let links = [];
  const paint = () => {
    const now = Date.now() / 1000;
    d.innerHTML = `<div class="share"><h2>Share "${esc(p.name)}"</h2>
      <p class="hint2">Anyone with a link can open this review in their browser without an account. They only see this review.</p>
      <div class="slinks">${links.length ? links.map(s => {
        const dead = s.expires && s.expires < now;
        return `<div class="slink${dead ? ' dead' : ''}" data-s="${s.id}">
          <div class="sl1"><b>${esc(s.label || 'Client link')}</b><span class="tag">${PERM_LABEL[s.perm]}</span></div>
          <input type="text" readonly value="${esc(shareUrl(s))}">
          <div class="sl2"><span>${dead ? 'Expired' : s.expires ? 'Expires ' + new Date(s.expires * 1000).toLocaleDateString() : 'Never expires'}
            · ${s.opened ? 'Last opened ' + ago(s.opened) : 'Not opened yet'}</span><span class="sp"></span>
            ${dead ? '' : '<button class="btn" data-copy>Copy link</button>'}<button class="btn danger" data-rm>Remove</button></div></div>`;
      }).join('') : '<p class="none">No client links yet.</p>'}</div>
      <form id="newShare"><h3>New link</h3>
        <label>Who is it for? (optional)<input type="text" name="label" maxlength="80" placeholder="e.g. DHRE - John"></label>
        <div class="two"><label>They can<select name="perm">${Object.entries(PERM_LABEL).map(([k, l]) => `<option value="${k}"${k === 'comment' ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Link expires<select name="days"><option value="0">Never</option><option value="7">In 7 days</option><option value="30" selected>In 30 days</option><option value="90">In 90 days</option></select></label></div>
        <div class="row"><button type="button" class="btn ghost" data-x>Close</button><button class="btn primary">Create link</button></div></form></div>`;
  };
  try { links = await api('GET', `/api/projects/${p.id}/shares`); } catch (e) { return fail(e); }
  paint();
  d.showModal();
  d.onclose = () => { d.onclose = d.onclick = d.onsubmit = null; route(); };
  d.onclick = async e => {
    if (e.target.closest('[data-x]')) return d.close();
    const row = e.target.closest('[data-s]');
    if (!row) return;
    const s = links.find(x => x.id === row.dataset.s);
    if (e.target.closest('[data-copy]')) copyText(shareUrl(s));
    if (e.target.closest('[data-rm]')) {
      if (!confirm('Remove this link? Anyone using it loses access straight away.')) return;
      try { await api('DELETE', `/api/projects/${p.id}/shares/${s.id}`); links = links.filter(x => x !== s); paint(); } catch (err) { fail(err); }
    }
    if (e.target.matches('input[readonly]')) e.target.select();
  };
  d.onsubmit = async e => {
    e.preventDefault();
    const o = Object.fromEntries(new FormData(e.target));
    try {
      const s = await api('POST', `/api/projects/${p.id}/shares`, { ...o, days: +o.days, by: user });
      links.push(s); paint(); copyText(shareUrl(s));
    } catch (err) { fail(err); }
  };
}

// ---------- project ----------
async function viewProject(pid) {
  document.body.className = 'light';
  const res = await api('GET', SHARE ? IAPI() : '/api/projects/' + pid), { project: p, items } = res;
  if (SHARE) SHARE.perm = res.perm;
  const open = i => SHARE ? `#/s/${SHARE.token}/r/${i.id}` : `#/r/${i.id}`;
  let filter = 'all';
  app.innerHTML = topbar() + `<main class="page" id="pg">
    <div class="head">${SHARE ? `<span class="crumb">${esc(p.client || 'RDS')} /</span>` : '<a class="crumb" href="#/">Reviews /</a>'}<h1>${esc(p.name)}</h1><span class="sp"></span>
      ${SHARE ? `<span class="tag">${PERM_LABEL[SHARE.perm]}</span>` : `<button class="btn primary" id="up">Upload files</button>
      <input type="file" id="file" multiple hidden accept="image/*,video/mp4,video/webm,video/quicktime,.m4v,.ogv,application/pdf">`}</div>
    ${p.description ? `<p class="sub">${esc(p.description)}</p>` : ''}${SHARE && p.due ? `<p class="sub">Deadline: ${esc(p.due)}</p>` : ''}
    <div class="chips" id="chips"></div><div id="list"></div></main>`;
  const paint = () => {
    const n = s => items.filter(i => i.status === s).length;
    $('#chips').innerHTML = [['all', `All (${items.length})`], ...Object.keys(STATUS).map(s => [s, `${STATUS[s]} (${n(s)})`])]
      .map(([k, l]) => `<button class="chip${filter === k ? ' on' : ''}" data-f="${k}">${l}</button>`).join('');
    const rows = items.filter(i => filter === 'all' || i.status === filter);
    $('#list').innerHTML = rows.length ? `<div class="grid">${rows.map(i => `
      <a class="card" href="${open(i)}">
        <div class="thumb">${thumb(i.kind, i.url)}</div><span class="kind">${i.kind}</span>
        <div class="cbody"><h3 title="${esc(i.name)}">${esc(i.name)}</h3>
          <div class="meta">${stBadge(i.status)}<span>v${i.versions}</span><span>${i.open} open</span></div>
          <div class="meta">Added ${ago(i.created)}</div></div>
        ${SHARE ? '' : `<button class="del" data-del="${i.id}" title="Delete file">✕</button>`}
      </a>`).join('')}</div>`
      : SHARE ? `<div class="empty"><h2>${items.length ? 'Nothing with this status' : 'No files yet'}</h2><p>${items.length ? 'Pick another filter above.' : 'RDS has not added any files to this review yet.'}</p></div>`
      : `<div class="empty"><h2>${items.length ? 'Nothing with this status' : 'Drop files here to start a review'}</h2>
         <p>${items.length ? 'Pick another filter above.' : 'Images, MP4/WebM video and PDF. You can also use the Upload files button.'}</p></div>`;
  };
  paint();
  $('#chips').onclick = e => { const b = e.target.closest('[data-f]'); if (b) { filter = b.dataset.f; paint(); } };
  if (SHARE) return;
  $('#list').onclick = async e => {
    const b = e.target.closest('[data-del]');
    if (!b) return;
    e.preventDefault();
    const it = items.find(x => x.id === b.dataset.del);
    if (!confirm(`Delete "${it.name}" with all its versions and comments? This cannot be undone.`)) return;
    await api('DELETE', '/api/items/' + it.id).catch(fail);
    route();
  };
  const send = async files => {
    if (!files.length) return;
    try {
      const r = await upload(`/api/projects/${pid}/items`, files);
      if (r.skipped.length) toast('Skipped unsupported files: ' + r.skipped.join(', '), false, true);
      route();
    } catch (e) { fail(e); }
  };
  $('#up').onclick = () => $('#file').click();
  $('#file').onchange = e => send([...e.target.files]);
  const pg = $('#pg');
  pg.ondragover = e => { e.preventDefault(); pg.classList.add('drop'); };
  pg.ondragleave = () => pg.classList.remove('drop');
  pg.ondrop = e => { e.preventDefault(); pg.classList.remove('drop'); send([...e.dataTransfer.files]); };
}

// ---------- review ----------
const ICON = {
  select: '<path d="M5 3l14 8-6 2-2 6z"/>',
  pin: '<path d="M12 21s-6-5.5-6-10a6 6 0 0112 0c0 4.500-6 10-6 10z"/><circle cx="12" cy="11" r="2"/>',
  rect: '<rect x="4" y="6" width="16" height="12" rx="1"/>',
  arrow: '<path d="M5 19L19 5M10 5h9v9"/>',
  pen: '<path d="M4 20l4-1L19 8l-3-3L5 16z"/>',
};
const TOOLS = [['select', 'Select / play (V)'], ['pin', 'Pin (P)'], ['rect', 'Box (R)'], ['arrow', 'Arrow (A)'], ['pen', 'Freehand (D)']];
const curVer = () => R.item.versions[R.ver - 1];
const verComments = () => R.item.comments.filter(c => c.version === R.ver);
const numOf = c => verComments().indexOf(c) + 1;
function filtered() {
  const l = verComments().filter(c => R.filter === 'all' || (R.filter === 'open') === !c.resolved);
  return R.item.kind === 'video' ? l.sort((a, b) => (a.t ?? 0) - (b.t ?? 0) || a.created - b.created) : l;
}
function shown() {
  const l = filtered().filter(c => c.shape);
  return R.video ? l.filter(c => c.id === R.sel || Math.abs((c.t ?? 0) - R.video.currentTime) < 0.3) : l;
}

async function viewReview(id) {
  const item = await api('GET', IAPI() + '/items/' + id);
  if (SHARE) SHARE.perm = item.perm;
  document.body.className = '';
  R = { item, ver: item.versions.length, tool: item.kind === 'pdf' || !can('comment') ? 'select' : 'pin', color: COLORS[0], draft: null, parts: [], sel: null, filter: 'open', nw: 16, nh: 9 };
  const canDraw = item.kind !== 'pdf' && can('comment');
  app.innerHTML = `<header class="rbar">
      <a class="btn ghost" href="${SHARE ? '#/s/' + SHARE.token : '#/p/' + item.projectId}">← Back</a><h1 title="${esc(item.name)}">${esc(item.name)}</h1>
      <select id="ver" title="Version"></select>
      ${SHARE ? '' : '<button class="btn" id="newVer">Upload new version</button><input type="file" id="vfile" hidden>'}
      <span class="sp"></span><select id="status" class="status"${can('approve') ? '' : ' disabled title="Your link does not allow changing the status"'}></select></header>
    <div class="rmain">
      <aside class="tools">${canDraw ? TOOLS.map(([k, l]) => `<button class="tool" data-tool="${k}" title="${l}"><svg viewBox="0 0 24 24">${ICON[k]}</svg></button>`).join('')
        + '<hr>' + COLORS.map(c => `<button class="sw" data-color="${c}" style="background:${c}" title="Markup colour"></button>`).join('') : ''}</aside>
      <section class="center"><div class="viewport" id="vp"><div class="stage" id="stage"></div>
        <div class="cpop" id="cpop" hidden>
          <div class="cph"><b>Add your comment</b><span class="tag" id="ptime"></span><span class="sp"></span><button id="px" title="Discard markup (Esc)">✕</button></div>
          <textarea id="ptxt" maxlength="5000"></textarea>
          <div class="cpf"><button class="pbtn" id="pmore" title="Hide this box and add more shapes to the same comment">Draw More</button><span class="sp"></span><button class="pbtn post" id="ppost" title="Post (Ctrl+Enter)">Post</button></div>
        </div></div><div class="vctl" id="vctl" hidden></div></section>
      <aside class="panel"><div class="ptabs" id="ptabs"></div><div class="clist" id="clist"></div>
        <div class="composer"${can('comment') ? '' : ' hidden'}><div class="crow" id="tags"></div>
          <textarea id="txt" maxlength="5000" placeholder="${canDraw ? 'Add a general comment. Draw on the media to comment on a spot.' : 'Add a comment'}"></textarea>
          <div class="crow"><span class="hint">Ctrl+Enter to post</span><span class="sp"></span><button class="btn primary" id="post">Post comment</button></div>
        </div></aside></div>`;

  $('.tools').onclick = e => {
    const t = e.target.closest('[data-tool]'), c = e.target.closest('[data-color]');
    if (t) setTool(t.dataset.tool);
    if (c) { R.color = c.dataset.color; paintTools(); draw(); }
  };
  $('#ver').onchange = e => { R.ver = +e.target.value; R.sel = null; discardDraft(); loadMedia(); renderComments(); };
  $('#status').onchange = async e => {
    try { R.item = await api('PATCH', IAPI() + '/items/' + id, { status: e.target.value, by: user }); toast('Status set to ' + STATUS[R.item.status]); }
    catch (err) { fail(err); }
    paintHeader();
  };
  if (!SHARE) $('#newVer').onclick = () => $('#vfile').click();
  if (!SHARE) $('#vfile').onchange = async e => {
    if (!e.target.files.length) return;
    try {
      R.item = await upload(`/api/items/${id}/versions`, [e.target.files[0]]);
      R.ver = R.item.versions.length; R.sel = null; discardDraft();
      paintHeader(); loadMedia(); renderComments();
    } catch (err) { fail(err); }
    e.target.value = '';
  };
  $('#ptabs').onclick = e => { const b = e.target.closest('[data-f]'); if (b) { R.filter = b.dataset.f; renderComments(); } };
  $('#clist').onclick = onCommentClick;
  $('#post').onclick = postComment;
  $('#txt').onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) postComment(); };
  $('#px').onclick = () => cancelDraft();
  $('#pmore').onclick = () => { $('#cpop').hidden = true; toast('Draw more shapes. They are added to the same comment.'); };
  $('#ppost').onclick = postPop;
  $('#ptxt').onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); postPop(); } };
  R.ro = new ResizeObserver(() => { fit(); draw(); });
  R.ro.observe($('#vp'));
  document.addEventListener('keydown', onKey);
  paintHeader(); paintTools(); loadMedia(); renderComments();
}
function leaveReview() {
  if (!R) return;
  R.ro && R.ro.disconnect();
  cancelAnimationFrame(R.raf);
  document.removeEventListener('keydown', onKey);
  R = null;
}
function paintHeader() {
  $('#ver').innerHTML = R.item.versions.map(v => `<option value="${v.n}"${v.n === R.ver ? ' selected' : ''}>Version ${v.n}${v.n === R.item.versions.length ? ' (latest)' : ''}</option>`).join('');
  const s = $('#status');
  s.innerHTML = Object.keys(STATUS).map(k => `<option value="${k}"${k === R.item.status ? ' selected' : ''}>${STATUS[k]}</option>`).join('');
  s.className = 'status s-' + R.item.status;
}
function paintTools() {
  $$('.tool').forEach(b => b.classList.toggle('on', b.dataset.tool === R.tool));
  $$('.sw').forEach(b => b.classList.toggle('on', b.dataset.color === R.color));
  $('#stage').classList.toggle('sel', R.tool === 'select');
}
function setTool(t) { if (R.item.kind === 'pdf' || !can('comment')) return; R.tool = t; paintTools(); }

function loadMedia() {
  const st = $('#stage'), v = curVer(), k = R.item.kind;
  cancelAnimationFrame(R.raf);
  R.video = null;
  st.innerHTML = (k === 'image' ? `<img id="media" src="${esc(v.url)}" draggable="false" alt="">`
    : k === 'video' ? `<video id="media" src="${esc(v.url)}" preload="auto" playsinline></video>`
    : `<iframe id="media" src="${esc(v.url)}" title="PDF"></iframe>`) + (k === 'pdf' ? '' : '<svg id="ov"></svg><div id="pins"></div>');
  const m = $('#media');
  $('#vctl').hidden = k !== 'video';
  if (k === 'image') m.onload = () => { R.nw = m.naturalWidth; R.nh = m.naturalHeight; fit(); draw(); };
  if (k === 'video') {
    R.video = m;
    buildVctl();
    m.onloadedmetadata = () => { R.nw = m.videoWidth || 16; R.nh = m.videoHeight || 9; fit(); tick(); renderMarks(); draw(); };
    m.onerror = () => toast('This video cannot be played by the browser. Export it as MP4 (H.264).', false, true);
    m.onplay = () => { R.sel = null; markSel(); loop(); };
    m.onpause = m.onseeked = m.ontimeupdate = m.onended = tick;
    m.onclick = togglePlay;
  }
  if (k !== 'pdf') bindOverlay();
  paintTools(); fit(); paintTags();
}
function fit() {
  if (!R) return;
  const vp = $('#vp'), st = $('#stage');
  const aw = Math.max(50, vp.clientWidth - 32), ah = Math.max(50, vp.clientHeight - 32);
  const k = R.item.kind === 'pdf' ? null : Math.min(aw / R.nw, ah / R.nh);
  st.style.width = (k ? R.nw * k : aw) + 'px';
  st.style.height = (k ? R.nh * k : ah) + 'px';
}

// ----- markup -----
function anchor(s) {
  if (s.type === 'group') return anchor(s.items[0]);
  if (s.type === 'arrow') return [s.x1, s.y1];
  if (s.type === 'pen') return s.pts[0];
  return [s.x, s.y];
}
function bbox(s) {
  if (s.type === 'group') {
    const b = s.items.map(bbox);
    return [Math.min(...b.map(v => v[0])), Math.min(...b.map(v => v[1])), Math.max(...b.map(v => v[2])), Math.max(...b.map(v => v[3]))];
  }
  if (s.type === 'rect') return [s.x, s.y, s.x + s.w, s.y + s.h];
  if (s.type === 'arrow') return [Math.min(s.x1, s.x2), Math.min(s.y1, s.y2), Math.max(s.x1, s.x2), Math.max(s.y1, s.y2)];
  if (s.type === 'pen') {
    const xs = s.pts.map(p => p[0]), ys = s.pts.map(p => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  return [s.x, s.y, s.x, s.y];
}
// Several shapes of one comment: the numbered pin sits on the first; later pins are drawn as dots.
function partsSvg(list, col, sel, W, H) {
  return list.map((s, i) => i && s.type === 'pin'
    ? `<circle cx="${s.x * W}" cy="${s.y * H}" r="7" fill="${esc(col)}" stroke="#fff" stroke-width="2"/>`
    : shapeSvg(s, col, sel, W, H)).join('');
}
function shapeSvg(s, col, sel, W, H) {
  if (s.type === 'group') return partsSvg(s.items, col, sel, W, H);
  const a = `stroke="${esc(col)}" stroke-width="${sel ? 4 : 2.5}" stroke-linecap="round" stroke-linejoin="round"`;
  if (s.type === 'rect') return `<rect x="${s.x * W}" y="${s.y * H}" width="${s.w * W}" height="${s.h * H}" fill="${esc(col)}22" ${a}/>`;
  if (s.type === 'pen') return `<polyline points="${s.pts.map(p => (p[0] * W).toFixed(1) + ',' + (p[1] * H).toFixed(1)).join(' ')}" fill="none" ${a}/>`;
  if (s.type === 'arrow') {
    const x1 = s.x1 * W, y1 = s.y1 * H, x2 = s.x2 * W, y2 = s.y2 * H, g = Math.atan2(y2 - y1, x2 - x1), L = 14;
    const p = d => `${x2 - L * Math.cos(g + d)},${y2 - L * Math.sin(g + d)}`;
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" ${a}/><polyline points="${p(0.45)} ${x2},${y2} ${p(-0.45)}" fill="none" ${a}/>`;
  }
  return '';
}
function draw() {
  const st = $('#stage'), ov = $('#ov');
  if (!R || !ov) return;
  const W = st.clientWidth, H = st.clientHeight;
  let svg = '', pins = '';
  const pos = s => { const a = anchor(s); return `left:${a[0] * 100}%;top:${a[1] * 100}%`; };
  const list = shown();
  R.key = list.map(c => c.id).join();
  for (const c of list) {
    svg += shapeSvg(c.shape, c.color, c.id === R.sel, W, H);
    pins += `<button class="pin${c.id === R.sel ? ' sel' : ''}${c.resolved ? ' res' : ''}" style="${pos(c.shape)};background:${esc(c.color)}${c.color === '#000000' ? ';color:#fff' : ''}" data-c="${c.id}">${numOf(c)}</button>`;
  }
  const parts = R.draft ? [...R.parts, R.draft] : R.parts;
  if (parts.length) {
    svg += partsSvg(parts, R.color, true, W, H);
    pins += `<span class="pin draft" style="${pos(parts[0])};background:${R.color}${R.color === '#000000' ? ';color:#fff' : ''}">+</span>`;
  }
  ov.innerHTML = svg;
  $('#pins').innerHTML = pins;
  placePop();
}

// ----- comment box next to the markup -----
function openPop() {
  const p = $('#cpop');
  $('#ptime').textContent = R.video ? 'at ' + fmt(R.video.currentTime) : '';
  p.hidden = false;
  placePop();
  $('#ptxt').focus();
}
function placePop() {
  const p = $('#cpop'), st = $('#stage'), vp = $('#vp');
  if (!p || p.hidden || !R.parts.length) return;
  const [x0, y0, x1] = bbox({ type: 'group', items: R.parts });
  const W = st.clientWidth, H = st.clientHeight, pw = p.offsetWidth, ph = p.offsetHeight, gap = 18, m = 8;
  const left = st.offsetLeft + x1 * W + gap, alt = st.offsetLeft + x0 * W - pw - gap;
  const x = left + pw <= vp.clientWidth - m ? left : alt >= m ? alt : vp.clientWidth - pw - m;
  const y = st.offsetTop + y0 * H - 10;
  p.style.left = Math.max(m, x) + 'px';
  p.style.top = Math.max(m, Math.min(vp.clientHeight - ph - m, y)) + 'px';
}
function discardDraft() {
  R.draft = null; R.parts = [];
  const p = $('#cpop');
  if (p) { p.hidden = true; $('#ptxt').value = ''; }
  draw();
}
function cancelDraft() {
  if ($('#ptxt').value.trim() && !confirm('Discard this markup and its comment?')) return;
  discardDraft();
}
function bindOverlay() {
  const ov = $('#ov');
  const norm = e => {
    const r = ov.getBoundingClientRect(), c = v => Math.min(1, Math.max(0, v));
    return [c((e.clientX - r.left) / r.width), c((e.clientY - r.top) / r.height)];
  };
  const done = () => { draw(); if (R.parts.length) openPop(); };
  ov.onpointerdown = e => {
    if (R.tool === 'select' || e.button) return;
    e.preventDefault();
    if (R.video) R.video.pause();
    R.sel = null; markSel();
    $('#cpop').hidden = true; // typed text is kept; the box comes back when this shape is done
    const [x, y] = norm(e);
    if (R.tool === 'pin') { R.parts.push({ type: 'pin', x, y }); return done(); }
    ov.setPointerCapture(e.pointerId);
    R.drag = { x, y };
    R.draft = R.tool === 'rect' ? { type: 'rect', x, y, w: 0, h: 0 }
      : R.tool === 'arrow' ? { type: 'arrow', x1: x, y1: y, x2: x, y2: y } : { type: 'pen', pts: [[x, y]] };
    draw();
  };
  ov.onpointermove = e => {
    if (!R.drag) return;
    const [x, y] = norm(e), d = R.draft, s = R.drag;
    if (d.type === 'rect') { d.x = Math.min(s.x, x); d.y = Math.min(s.y, y); d.w = Math.abs(x - s.x); d.h = Math.abs(y - s.y); }
    else if (d.type === 'arrow') { d.x2 = x; d.y2 = y; }
    else d.pts.push([x, y]);
    draw();
  };
  ov.onpointerup = ov.onpointercancel = () => {
    if (!R.drag) return;
    R.drag = null;
    const d = R.draft;
    const tiny = d.type === 'rect' ? d.w < 0.01 && d.h < 0.01
      : d.type === 'arrow' ? Math.hypot(d.x2 - d.x1, d.y2 - d.y1) < 0.015 : d.pts.length < 3;
    if (!tiny) R.parts.push(d);
    R.draft = null;
    done();
  };
  $('#pins').onclick = e => { const b = e.target.closest('[data-c]'); if (b) selectComment(b.dataset.c); };
}

// ----- video -----
function buildVctl() {
  $('#vctl').innerHTML = `<button id="pp" title="Play / pause (Space)">▶</button>
    <button id="fb" title="Back one frame (←)">◂</button><button id="ff" title="Forward one frame (→)">▸</button>
    <span id="tm">0:00.0 / 0:00.0</span>
    <div class="track" id="track"><div id="fill"></div><div id="marks"></div><div id="knob"></div></div>
    <select id="rate" title="Playback speed">${[0.25, 0.5, 1, 1.5, 2].map(r => `<option value="${r}"${r === 1 ? ' selected' : ''}>${r}×</option>`).join('')}</select>
    <button id="mute" title="Mute">♪</button>`;
  const v = R.video, tr = $('#track');
  $('#pp').onclick = togglePlay;
  $('#fb').onclick = () => step(-1);
  $('#ff').onclick = () => step(1);
  $('#rate').onchange = e => { v.playbackRate = +e.target.value; };
  $('#mute').onclick = e => { v.muted = !v.muted; e.target.style.opacity = v.muted ? 0.35 : 1; };
  const seek = e => {
    const r = tr.getBoundingClientRect();
    if (v.duration) v.currentTime = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * v.duration;
  };
  tr.onpointerdown = e => { tr.setPointerCapture(e.pointerId); R.sel = null; markSel(); seek(e); };
  tr.onpointermove = e => { if (e.buttons) seek(e); };
}
function togglePlay() { const v = R && R.video; if (v) v.paused ? v.play() : v.pause(); }
function step(n) {
  const v = R.video;
  if (!v) return;
  v.pause();
  v.currentTime = Math.min(v.duration || 0, Math.max(0, v.currentTime + n / FPS));
}
function tick() {
  const v = R && R.video;
  if (!v || !$('#tm')) return;
  const d = v.duration || 0, p = d ? v.currentTime / d * 100 : 0;
  $('#tm').textContent = fmt(v.currentTime) + ' / ' + fmt(d);
  $('#fill').style.width = p + '%';
  $('#knob').style.left = p + '%';
  $('#pp').textContent = v.paused ? '▶' : '❚❚';
  const tg = $('#tnow');
  if (tg) tg.textContent = 'at ' + fmt(v.currentTime);
  if (shown().map(c => c.id).join() !== R.key) draw();
}
function loop() {
  tick();
  if (R && R.video && !R.video.paused) R.raf = requestAnimationFrame(loop);
}
function renderMarks() {
  const v = R.video, el = $('#marks');
  if (!v || !el) return;
  el.innerHTML = v.duration ? filtered().filter(c => c.t != null)
    .map(c => `<i style="left:${Math.min(100, c.t / v.duration * 100)}%;background:${esc(c.color)}"></i>`).join('') : '';
}

// ----- comments -----
function paintTags() {
  $('#tags').innerHTML = R.video ? `<span class="tag" id="tnow">at ${fmt(R.video.currentTime)}</span>` : '';
}
function renderComments() {
  const all = verComments(), open = all.filter(c => !c.resolved).length;
  $('#ptabs').innerHTML = [['open', `Open (${open})`], ['resolved', `Resolved (${all.length - open})`], ['all', `All (${all.length})`]]
    .map(([k, l]) => `<button data-f="${k}" class="${R.filter === k ? 'on' : ''}">${l}</button>`).join('');
  const list = filtered();
  $('#clist').innerHTML = list.length ? list.map(c => `
    <article class="cm${c.id === R.sel ? ' sel' : ''}${c.resolved ? ' res' : ''}" data-c="${c.id}">
      <div class="cmh"><span class="cn" style="background:${esc(c.color)}">${numOf(c)}</span><b>${esc(c.author)}</b>${c.client ? '<span class="ctag">Client</span>' : ''}<span class="ago">${ago(c.created)}</span>
        ${c.t != null ? `<button class="tc" title="Jump to this time">${fmt(c.t)}</button>` : ''}</div>
      <p>${esc(c.text)}</p>
      ${c.replies.map(r => `<div class="rp"><b>${esc(r.author)}</b>${r.client ? ' <span class="ctag">Client</span>' : ''} <span class="ago">${ago(r.created)}</span><p>${esc(r.text)}</p></div>`).join('')}
      <div class="cma">${can('comment') ? '<button data-act="reply">Reply</button>' : ''}${SHARE ? '' : `<button data-act="resolve">${c.resolved ? 'Reopen' : 'Resolve'}</button><button data-act="del">Delete</button>`}</div>
    </article>`).join('')
    : `<div class="none">${all.length ? 'No comments in this tab.' : 'No comments on this version yet.'}</div>`;
  renderMarks();
  draw();
}
function markSel() {
  $$('.cm').forEach(a => a.classList.toggle('sel', a.dataset.c === R.sel));
}
function selectComment(cid) {
  const c = R.item.comments.find(x => x.id === cid);
  if (!c) return;
  R.sel = cid;
  if (R.video && c.t != null) { R.video.pause(); R.video.currentTime = c.t; }
  markSel();
  const el = $(`.cm[data-c="${cid}"]`);
  if (el) el.scrollIntoView({ block: 'nearest' });
  draw();
}
async function onCommentClick(e) {
  const art = e.target.closest('.cm');
  if (!art) return;
  const cid = art.dataset.c, act = e.target.closest('[data-act]')?.dataset.act;
  const base = `${IAPI()}/items/${R.item.id}/comments/${cid}`;
  const c = R.item.comments.find(x => x.id === cid);
  try {
    if (e.target.closest('.rin')) return;
    if (!act) return selectComment(cid);
    if (act === 'resolve') R.item = await api('PATCH', base, { resolved: !c.resolved });
    else if (act === 'del') {
      if (!confirm('Delete this comment and its replies?')) return;
      R.item = await api('DELETE', base);
      if (R.sel === cid) R.sel = null;
    } else if (act === 'reply') {
      if ($('.rin', art)) return $('.rin input', art).focus();
      art.insertAdjacentHTML('beforeend', '<div class="rin"><input type="text" maxlength="5000" placeholder="Write a reply"><button class="btn">Send</button></div>');
      const inp = $('.rin input', art);
      const sendReply = async () => {
        if (!inp.value.trim()) return;
        try { R.item = await api('POST', base + '/replies', { author: user, text: inp.value }); renderComments(); }
        catch (err) { fail(err); }
      };
      $('.rin button', art).onclick = sendReply;
      inp.onkeydown = ev => { if (ev.key === 'Enter') sendReply(); };
      return inp.focus();
    }
    renderComments();
  } catch (err) { fail(err); }
}
async function sendComment(txt, shape) {
  if (!txt.value.trim()) { txt.focus(); return toast(shape ? 'Type a comment for your markup first.' : 'Type a comment first.'); }
  R.item = await api('POST', `${IAPI()}/items/${R.item.id}/comments`, {
    author: user, text: txt.value, version: R.ver, color: R.color, shape,
    t: R.video ? R.video.currentTime : null,
  });
  txt.value = '';
  R.sel = R.item.comments[R.item.comments.length - 1].id;
  if (R.filter === 'resolved') R.filter = 'open';
  return true;
}
async function postComment() {
  try {
    if (!await sendComment($('#txt'), null)) return;
    renderComments();
    $(`.cm[data-c="${R.sel}"]`)?.scrollIntoView({ block: 'nearest' });
  } catch (e) { fail(e); }
}
async function postPop() {
  if (!R.parts.length) return;
  const shape = R.parts.length === 1 ? R.parts[0] : { type: 'group', items: R.parts };
  try {
    if (!await sendComment($('#ptxt'), shape)) return;
    discardDraft(); renderComments();
    $(`.cm[data-c="${R.sel}"]`)?.scrollIntoView({ block: 'nearest' });
  } catch (e) { fail(e); }
}
function onKey(e) {
  if (!R || e.ctrlKey || e.metaKey || e.altKey || $('#dlg').open) return;
  if (e.key === 'Escape' && R.parts.length) { cancelDraft(); return; }
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  const tool = { v: 'select', p: 'pin', r: 'rect', a: 'arrow', d: 'pen' }[e.key.toLowerCase()];
  if (tool) return setTool(tool);
  if (!R.video) return;
  if (e.key === ' ') { e.preventDefault(); togglePlay(); }
  if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
  if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
}

// ---------- router ----------
async function route() {
  leaveReview();
  const m = (location.hash.slice(1) || '/').split('/');
  if (m[1] === 's' && m[2]) {
    // Client link: the server only answers for this one review, using the link's permission.
    if (!SHARE || SHARE.token !== m[2]) SHARE = { token: m[2], perm: 'view' };
  } else SHARE = null;
  try {
    if (SHARE) await (m[3] === 'r' && m[4] ? viewReview(m[4]) : viewProject());
    else if (m[1] === 'p' && m[2]) await viewProject(m[2]);
    else if (m[1] === 'r' && m[2]) await viewReview(m[2]);
    else await viewDashboard();
  } catch (e) {
    app.innerHTML = topbar() + `<main class="page"><div class="empty"><h2>Could not open this page</h2><p>${esc(e.message)}</p>${SHARE ? '' : '<p><a class="crumb" href="#/">Back to reviews</a></p>'}</div></main>`;
  }
}
document.addEventListener('click', e => {
  if (e.target.closest('#userBtn')) askName();
  if (e.target.closest('#bellBtn')) { D.quick = 'new'; D.tab = 'all'; location.hash === '#/' || !location.hash ? route() : (location.hash = '#/'); }
});
window.addEventListener('hashchange', route);
route().then(() => { if (!user) askName(); });
