/* ClientCast UI. Vanilla JS, hash routing. Pages mount once per route and
 * patch themselves on state updates so form edits and selected files survive
 * live background updates from the service. */
(function () {
  'use strict';

  const state = { data: null, serviceOk: true, progress: {} };
  const $ = (sel, root) => (root || document).querySelector(sel);
  const setChildren = (node, ...children) => node.replaceChildren(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  const el = (tag, attrs, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k === 'style') node.style.cssText = v; // CSSOM: allowed under style-src 'self', a style attribute is not
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (v === false || v === null || v === undefined) { /* skip */ }
      else if (v === true) node.setAttribute(k, '');
      else node.setAttribute(k, String(v));
    }
    for (const c of children.flat()) { if (c === null || c === undefined || c === false) continue; node.append(c.nodeType ? c : document.createTextNode(String(c))); }
    return node;
  };

  // ---------- API + clipboard + bridges --------------------------------------
  async function api(method, path, body) {
    const init = { method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(path, init);
    let json = null;
    try { json = await res.json(); } catch { /* no body */ }
    if (!res.ok) throw new Error((json && json.error) || ('Request failed (' + res.status + ')'));
    return json;
  }

  const bridge = () => (window.webkit && window.webkit.messageHandlers) || null;

  async function copyText(text) {
    const b = bridge();
    if (b && b.clipboard) {
      const reply = await b.clipboard.postMessage({ url: text });
      if (reply && reply.ok) return true;
      throw new Error((reply && reply.error) || 'Copy failed');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; }
    throw new Error('Clipboard is not available in this browser');
  }

  async function chooseFile(title) {
    const b = bridge();
    if (b && b.chooseFile) {
      const reply = await b.chooseFile.postMessage({ title: title || 'Choose the recording file' });
      if (reply && reply.path) return reply.path;
      return null;
    }
    return undefined; // no native chooser available
  }

  function readFileText(file) {
    if (typeof file.text === 'function') return file.text();
    return new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.onerror = () => reject(r.error || new Error('Could not read file')); r.readAsText(file); });
  }

  function toast(message, kind) {
    const node = el('div', { class: 'toast' + (kind === 'err' ? ' err' : ''), role: 'status', text: message });
    $('#toasts').append(node);
    setTimeout(() => node.remove(), kind === 'err' ? 6000 : 2500);
  }

  // ---------- formatting ------------------------------------------------------
  const STATUS_LABEL = { waiting_for_file: 'Waiting for file', unassigned: 'Needs client', queued: 'Queued', uploading: 'Uploading', verifying: 'Verifying', verified: 'Verified', failed: 'Failed', attention: 'Needs attention' };
  const fmtBytes = (n) => { if (n === null || n === undefined) return '—'; const u = ['B', 'KB', 'MB', 'GB']; let i = 0; let v = Number(n); while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; } return (i ? v.toFixed(1) : v) + ' ' + u[i]; };
  const fmtTime = (ms) => { if (!ms) return '—'; const d = new Date(ms); return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }); };
  const clientName = (job) => (job.clientSnapshot ? job.clientSnapshot.clientName : '—');
  const activeClients = (d) => d.clients.filter((c) => !c.archivedAt);
  const ACTIVE_STATUSES = ['waiting_for_file', 'queued', 'uploading', 'verifying'];
  const progressOf = (job) => { const p = state.progress[job.id]; const acked = p ? p.ackedBytes : job.ackedBytes; const size = (p && p.size) || job.size; return size ? Math.min(100, Math.round((acked / size) * 100)) : 0; };

  const ICON_COPY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11 4.93"/><path d="M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 0 0 7.07 7.07L13 19.07"/></svg>';
  const ICON_FOLDER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

  function copyLinkButton(url) {
    return el('button', {
      class: 'btn icon-btn copy-link', type: 'button', 'aria-label': 'Copy link', title: 'Copy link', 'data-url': url, html: ICON_COPY,
      onclick: async () => { try { await copyText(url); toast('Link copied'); } catch (err) { toast('Could not copy link: ' + err.message, 'err'); } },
    });
  }

  /** Reuse children keyed by data-key; create missing, update all, drop stale. */
  function syncList(container, items, keyFn, create, update) {
    const existing = new Map();
    for (const child of Array.from(container.children)) existing.set(child.dataset.key, child);
    let prev = null;
    for (const item of items) {
      const key = String(keyFn(item));
      let node = existing.get(key);
      if (!node) { node = create(item); node.dataset.key = key; }
      existing.delete(key);
      update(node, item);
      if (prev ? prev.nextSibling !== node : container.firstChild !== node) container.insertBefore(node, prev ? prev.nextSibling : container.firstChild);
      prev = node;
    }
    for (const stale of existing.values()) stale.remove();
  }

  // ---------- routing ---------------------------------------------------------
  let current = { route: null, page: null };
  const pages = {};

  function parseHash() {
    const h = (location.hash || '#/record').replace(/^#\/?/, '');
    const parts = h.split('/').filter(Boolean);
    return { name: parts[0] || 'record', parts };
  }

  function mountPage() {
    const r = parseHash();
    const key = r.parts.join('/') || 'record';
    if (current.route === key && current.page) return;
    const main = $('#page');
    main.replaceChildren();
    let page;
    if (r.name === 'clients' && r.parts[1]) page = pages.clientEditor(r.parts[1] === 'new' ? null : r.parts[1]);
    else page = (pages[r.name] || pages.record)();
    main.append(page.root);
    current = { route: key, page };
    for (const a of document.querySelectorAll('.sidebar a[data-nav]')) a.classList.toggle('active', a.dataset.nav === r.name);
    if (state.data) page.update(state.data);
    main.focus({ preventScroll: true });
  }
  const navigate = (hash) => { location.hash = hash; };

  // ---------- global status ---------------------------------------------------
  function updateGlobal(d) {
    const obs = $('#pill-obs'); const drive = $('#pill-drive');
    const rec = d.obs.record && d.obs.record.active;
    obs.dataset.state = d.obs.state === 'connected' ? (rec ? 'rec' : 'ok') : d.obs.state === 'connecting' || d.obs.state === 'reconnecting' ? 'warn' : d.obs.state === 'error' ? 'err' : 'unknown';
    $('.pill-text', obs).textContent = d.obs.state === 'connected' ? (rec ? 'OBS recording' : 'OBS connected') : d.obs.state === 'error' ? 'OBS error' : d.obs.state === 'connecting' || d.obs.state === 'reconnecting' ? 'OBS connecting…' : 'OBS off';
    drive.dataset.state = d.drive.connected ? 'ok' : 'unknown';
    $('.pill-text', drive).textContent = d.drive.connected ? (d.drive.email || 'Drive connected') : 'Drive not connected';
    const attention = d.jobs.filter((j) => ['failed', 'attention', 'unassigned'].includes(j.status)).length;
    const badge = $('#nav-uploads-badge'); badge.hidden = attention === 0; badge.textContent = String(attention);
  }

  // ---------- Record page -----------------------------------------------------
  pages.record = function () {
    const clientSelect = el('select', { id: 'client-select', 'aria-label': 'Client' });
    const folderInfo = el('div', { class: 'small muted' });
    const lockNote = el('div', { class: 'small muted', hidden: true, text: 'Client selection is locked while a recording is in progress.' });
    const nameInput = el('input', { type: 'text', id: 'video-name', maxlength: '120', autocomplete: 'off', placeholder: 'e.g. Website build Part 1', 'aria-describedby': 'video-name-help' });
    const nameHelp = el('div', { class: 'small muted', id: 'video-name-help' });
    const nameChips = el('div', { class: 'name-chips' });
    let nameTimer = null; let nameSaving = false;
    const saveName = async () => {
      clearTimeout(nameTimer); nameTimer = null; nameSaving = true;
      try { await api('POST', '/api/record/title', { title: nameInput.value }); }
      catch (err) { toast(err.message, 'err'); }
      finally { nameSaving = false; }
    };
    nameInput.addEventListener('input', () => { clearTimeout(nameTimer); nameTimer = setTimeout(saveName, 500); });
    nameInput.addEventListener('blur', () => { if (nameTimer) saveName(); });
    nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveName(); } });
    const startBtn = el('button', { class: 'btn rec lg', type: 'button', text: 'Start recording' });
    const stopBtn = el('button', { class: 'btn lg', type: 'button', text: 'Stop and upload' });
    const indicator = el('div', { class: 'rec-indicator', 'data-active': 'false' }, el('span', { class: 'dot' }), el('span', { class: 'label', text: 'Not recording' }));
    const sessionInfo = el('div', { class: 'small muted' });
    const obsLine = el('div', {}); const driveLine = el('div', {});
    const diskNote = el('p', { class: 'help' });
    const recoveryCard = el('div', { class: 'card', hidden: true }, el('h2', { text: 'Recordings that need recovery' }), el('div', { class: 'recovery-list' }));
    const recentBody = el('tbody');
    const emptyRecent = el('div', { class: 'empty', text: 'No recordings yet. Select a client and press Start recording.' });

    clientSelect.addEventListener('change', async () => {
      try { await api('POST', '/api/select-client', { clientId: clientSelect.value || null }); }
      catch (err) { toast(err.message, 'err'); if (state.data) page.update(state.data); }
    });
    startBtn.addEventListener('click', async () => { startBtn.disabled = true; try { if (nameTimer || nameSaving) await saveName(); await api('POST', '/api/record/start'); } catch (err) { toast(err.message, 'err'); startBtn.disabled = false; } });
    stopBtn.addEventListener('click', async () => { stopBtn.disabled = true; try { if (nameTimer) await saveName(); await api('POST', '/api/record/stop'); toast('Stopping. The upload starts once OBS finishes the file.'); } catch (err) { toast(err.message, 'err'); stopBtn.disabled = false; } });

    const root = el('div', {},
      el('div', { class: 'page-header' }, el('div', {}, el('h1', { text: 'Record' }))),
      el('div', { class: 'card' },
        el('h2', { text: 'Connections' }),
        el('div', { class: 'conn' }, obsLine, driveLine)),
      el('div', { class: 'card' },
        el('h2', { text: 'Client and destination' }),
        el('div', { class: 'form-grid' }, el('label', { class: 'field' }, el('span', { text: 'Client' }), clientSelect), el('div', { class: 'field' }, el('span', { style: 'font-weight:600', text: 'Destination' }), folderInfo)),
        lockNote,
        el('div', { class: 'field video-name' }, el('label', { for: 'video-name', style: 'font-weight:600', text: 'Video name' }), nameInput, nameChips, nameHelp),
        el('div', { class: 'rec-status' }, startBtn, stopBtn, indicator),
        sessionInfo,
        diskNote),
      recoveryCard,
      el('div', { class: 'card' },
        el('h2', { text: 'Recent recordings' }),
        el('div', { class: 'table-wrap' }, el('table', {}, el('thead', {}, el('tr', {}, el('th', { text: 'File' }), el('th', { text: 'Client' }), el('th', { text: 'When' }), el('th', { text: 'Status' }), el('th', { text: '' }))), recentBody)),
        emptyRecent));

    function update(d) {
      const rec = d.recording; const locked = rec.locked; const selected = d.settings.selectedClientId;
      const live = activeClients(d);
      const options = [{ id: '', name: live.length ? 'Choose a client…' : 'No clients yet (add one under Clients)' }].concat(live);
      syncList(clientSelect, options, (c) => c.id, () => el('option'), (node, c) => { node.value = c.id; node.textContent = c.name; });
      if (!locked && clientSelect.value !== (selected || '')) clientSelect.value = selected || '';
      if (locked && rec.active && rec.active.clientSnapshot) clientSelect.value = rec.active.clientSnapshot.clientId;
      clientSelect.disabled = locked;
      lockNote.hidden = !locked;
      const sel = d.clients.find((c) => c.id === (locked && rec.active && rec.active.clientSnapshot ? rec.active.clientSnapshot.clientId : selected));
      folderInfo.replaceChildren();
      if (sel) folderInfo.append('Uploads go to ', el('a', { href: sel.folderUrl, target: '_blank', rel: 'noopener noreferrer', text: sel.folderName || 'Drive folder' }));
      else folderInfo.textContent = 'Pick the client whose Drive folder should receive this recording.';
      const savedName = rec.active ? (rec.active.title || '') : (d.settings.draftTitle || '');
      if (document.activeElement !== nameInput && !nameTimer && !nameSaving && nameInput.value !== savedName) nameInput.value = savedName;
      const clientLabel = sel ? sel.name : 'the client name';
      nameHelp.textContent = (rec.active
        ? 'You can still change it. Files that have not started uploading are renamed. '
        : 'Optional. Leave it blank to use ' + clientLabel + '. ') + 'The date and time are added automatically.';
      const sugg = d.titleSuggestions || [];
      nameChips.hidden = sugg.length === 0;
      syncList(nameChips, [{ key: '__label' }].concat(sugg.map((x) => ({ key: x.base.toLowerCase(), x }))), (it) => it.key,
        (it) => it.x ? el('button', { class: 'btn sm chip', type: 'button' }) : el('span', { class: 'small muted', text: 'Recent names:' }),
        (node, it) => {
          if (!it.x) return;
          node.textContent = it.x.next;
          node.title = 'Last used: ' + it.x.last + (it.x.lastAt ? ' (' + fmtTime(it.x.lastAt) + ')' : '') + '. Click to fill the field; you can edit it before recording.';
          node.onclick = () => { nameInput.value = it.x.next; nameInput.focus(); nameInput.setSelectionRange(nameInput.value.length, nameInput.value.length); saveName(); };
        });
      const obsOk = d.obs.state === 'connected';
      startBtn.disabled = locked || !obsOk || !sel || rec.pendingStart;
      stopBtn.disabled = !locked;
      const active = rec.active;
      indicator.dataset.active = active ? 'true' : 'false';
      $('.label', indicator).textContent = active ? ('Recording' + (d.obs.record.timecode ? ' · ' + d.obs.record.timecode : '') + (active.clientSnapshot ? ' for ' + active.clientSnapshot.clientName : ' (no client; assign after stop)')) : rec.pendingStart ? 'Starting…' : 'Not recording';
      sessionInfo.textContent = active ? (active.note || 'Routing and cleanup were snapshotted when this recording started; later edits do not change them.') : '';
      setChildren(obsLine, el('span', { class: 'status-badge', 'data-status': obsOk ? 'verified' : 'failed', text: 'OBS: ' + (obsOk ? 'connected' + (d.obs.obsVersion ? ' (v' + d.obs.obsVersion + ')' : '') : d.obs.error || d.obs.state) }));
      setChildren(driveLine, el('span', { class: 'status-badge', 'data-status': d.drive.connected ? 'verified' : 'failed', text: 'Drive: ' + (d.drive.connected ? d.drive.email || 'connected' : 'not connected') }), !d.drive.connected ? el('a', { href: '#/settings', class: 'link', text: 'Connect in Settings' }) : null);
      diskNote.textContent = 'OBS records to your local disk first' + (d.obs.recordDirectory ? ' (' + d.obs.recordDirectory + ')' : '') + ', then ClientCast uploads the finished file. Keep enough free space for your recordings; local copies are kept unless cleanup is turned on in Settings.';
      renderRecovery(recoveryCard, d);
      const recent = d.recent;
      emptyRecent.hidden = recent.length > 0;
      syncList(recentBody, recent, (j) => j.id, () => el('tr', {}, el('td'), el('td'), el('td'), el('td'), el('td')), (tr, j) => {
        const tds = tr.children;
        setChildren(tds[0], el('div', { class: 'name', text: j.fileName }), el('div', { class: 'sub', text: fmtBytes(j.size) + (j.localRemoved ? ' · local copy removed' : '') }));
        tds[1].textContent = clientName(j);
        tds[2].textContent = fmtTime(j.recordedAt || j.createdAt);
        setChildren(tds[3], statusCell(j));
        setChildren(tds[4], jobActions(j, d, { compact: true }));
      });
    }
    const page = { root, update };
    return page;
  };

  function statusCell(j) {
    const wrap = el('div', {}, el('span', { class: 'status-badge', 'data-status': j.status, text: STATUS_LABEL[j.status] || j.status }));
    if (j.status === 'uploading' || (j.status === 'queued' && j.ackedBytes > 0)) wrap.append(el('div', { class: 'progress' }, el('div', { style: 'width:' + progressOf(j) + '%' })), el('div', { class: 'sub', text: progressOf(j) + '%' }));
    if (j.error && j.status !== 'verified') wrap.append(el('div', { class: 'err', text: j.error }));
    if (j.cleanupError) wrap.append(el('div', { class: 'err', text: 'Local copy kept: ' + j.cleanupError }));
    return wrap;
  }

  function jobActions(j, d, opts) {
    const box = el('div', { class: 'actions' });
    if (j.status === 'verified' && j.driveUrl) {
      box.append(el('a', { class: 'btn sm', href: j.driveUrl, target: '_blank', rel: 'noopener noreferrer', text: 'Open in Drive' }), copyLinkButton(j.driveUrl));
    }
    if (opts && opts.compact) return box;
    if (['failed', 'attention', 'waiting_for_file'].includes(j.status)) box.append(el('button', { class: 'btn sm', type: 'button', text: 'Retry upload', onclick: () => act('POST', '/api/jobs/' + j.id + '/retry') }));
    if (j.status === 'unassigned') {
      const sel = el('select', { 'aria-label': 'Assign client' }, el('option', { value: '', text: 'Assign to client…' }), ...activeClients(d).map((c) => el('option', { value: c.id, text: c.name })));
      box.append(sel, el('button', { class: 'btn sm primary', type: 'button', text: 'Assign', onclick: () => { if (!sel.value) return toast('Choose a client first', 'err'); act('POST', '/api/jobs/' + j.id + '/assign', { clientId: sel.value }); } }));
    }
    if (j.status === 'verified' && !j.localRemoved) box.append(el('button', { class: 'btn sm danger', type: 'button', text: 'Remove local copy', onclick: async () => { const r = await act('POST', '/api/jobs/' + j.id + '/remove-local'); if (r && r.ok) toast('Local copy removed'); else if (r) toast('Local copy kept: ' + r.error, 'err'); } }));
    if (!j.localRemoved) box.append(el('button', { class: 'btn icon-btn', type: 'button', title: 'Reveal in Finder', 'aria-label': 'Reveal in Finder', html: ICON_FOLDER, onclick: () => act('POST', '/api/jobs/' + j.id + '/reveal') }));
    if (!ACTIVE_STATUSES.includes(j.status)) {
      box.append(j.archivedAt
        ? el('button', { class: 'btn sm quiet', type: 'button', text: 'Unarchive', onclick: async () => { if (await act('POST', '/api/jobs/' + j.id + '/unarchive')) toast('Upload restored'); } })
        : el('button', { class: 'btn sm quiet', type: 'button', text: 'Archive', title: 'Hide from the list; the record and the Drive file are kept', onclick: async () => { if (await act('POST', '/api/jobs/' + j.id + '/archive')) toast('Archived. The record and the Drive file are kept.'); } }));
    }
    return box;
  }

  async function act(method, path, body) {
    try { return await api(method, path, body); } catch (err) { toast(err.message, 'err'); return null; }
  }

  function renderRecovery(card, d) {
    const list = d.recording.needsRecovery || [];
    card.hidden = list.length === 0;
    const box = $('.recovery-list', card);
    syncList(box, list, (s) => s.id, (s) => {
      const row = el('div', { class: 'recovery-row' });
      const info = el('div', { class: 'info' });
      const pathInput = el('input', { type: 'text', placeholder: '/path/to/recording.mkv', 'aria-label': 'Recording file path', hidden: true });
      const chooseBtn = el('button', { class: 'btn sm', type: 'button', text: 'Recover file…' });
      const submitBtn = el('button', { class: 'btn sm primary', type: 'button', text: 'Recover', hidden: true });
      const dismissBtn = el('button', { class: 'btn sm quiet', type: 'button', text: 'Dismiss', title: 'Hide this card; the session record is kept', onclick: async () => { if (await act('POST', '/api/sessions/' + row.dataset.key + '/dismiss')) toast('Dismissed'); } });
      row.append(info, chooseBtn, pathInput, submitBtn, dismissBtn);
      const recover = async (sessionId, path) => { const r = await act('POST', '/api/sessions/' + sessionId + '/recover', { path }); if (r) toast('Recording queued for ' + (r.clientSnapshot ? r.clientSnapshot.clientName : 'upload')); };
      chooseBtn.addEventListener('click', async () => {
        const sessionId = row.dataset.key; // capture identity before the chooser opens
        chooseBtn.disabled = true;
        try {
          const chosen = await chooseFile('Choose the finished OBS recording for ' + (s.clientSnapshot ? s.clientSnapshot.clientName : 'this session'));
          if (chosen === undefined) { pathInput.hidden = false; submitBtn.hidden = false; pathInput.focus(); return; }
          if (chosen === null) return; // cancelled
          await recover(sessionId, chosen);
        } finally { chooseBtn.disabled = false; }
      });
      submitBtn.addEventListener('click', () => recover(row.dataset.key, pathInput.value.trim()));
      return row;
    }, (row, s) => {
      setChildren($('.info', row), el('div', {}, el('strong', { text: s.clientSnapshot ? s.clientSnapshot.clientName : 'Unknown client' }), ' · started ' + fmtTime(s.startedAt)), el('div', { class: 'sub', text: s.note || 'This session was interrupted. Pick the finished file to upload it with its original routing.' }));
    });
  }

  // ---------- Clients ---------------------------------------------------------
  pages.clients = function () {
    const tbody = el('tbody');
    let showArchived = false;
    const empty = el('div', { class: 'empty', text: 'No clients yet. Add one with their Google Drive folder link.' });
    const toggle = el('button', { class: 'btn sm quiet', type: 'button', text: 'Show archived', onclick: () => { showArchived = !showArchived; toggle.textContent = showArchived ? 'Hide archived' : 'Show archived'; if (state.data) update(state.data); } });
    const root = el('div', {},
      el('div', { class: 'page-header' }, el('div', {}, el('h1', { text: 'Clients' })), el('div', { class: 'header-actions' }, toggle, el('a', { class: 'btn primary', href: '#/clients/new', text: 'Add client' }))),
      el('div', { class: 'card' }, el('div', { class: 'table-wrap' }, el('table', {}, el('thead', {}, el('tr', {}, el('th', { text: 'Name' }), el('th', { text: 'Drive folder' }), el('th', { text: 'Verified' }), el('th', { text: '' }))), tbody)), empty));
    function update(d) {
      const rows = d.clients.filter((c) => showArchived || !c.archivedAt);
      const archivedCount = d.clients.filter((c) => c.archivedAt).length;
      toggle.hidden = archivedCount === 0 && !showArchived;
      toggle.textContent = (showArchived ? 'Hide archived' : 'Show archived') + (archivedCount ? ' (' + archivedCount + ')' : '');
      empty.hidden = rows.length > 0;
      syncList(tbody, rows, (c) => c.id, () => el('tr', {}, el('td'), el('td'), el('td'), el('td')), (tr, c) => {
        tr.classList.toggle('archived', !!c.archivedAt);
        setChildren(tr.children[0], el('div', { class: 'name', text: c.name }), c.archivedAt ? el('div', { class: 'sub', text: 'Archived ' + fmtTime(Date.parse(c.archivedAt)) }) : null);
        setChildren(tr.children[1], el('a', { href: c.folderUrl, target: '_blank', rel: 'noopener noreferrer', text: c.folderName || c.folderId }));
        tr.children[2].textContent = c.verifiedAt ? fmtTime(Date.parse(c.verifiedAt)) : '—';
        setChildren(tr.children[3], el('div', { class: 'actions' },
          el('a', { class: 'btn sm', href: '#/clients/' + c.id, text: 'Edit' }),
          c.archivedAt
            ? el('button', { class: 'btn sm quiet', type: 'button', text: 'Unarchive', onclick: async () => { if (await act('POST', '/api/clients/' + c.id + '/unarchive')) toast(c.name + ' restored'); } })
            : el('button', { class: 'btn sm quiet', type: 'button', text: 'Archive', title: 'Hide from the client list; past uploads keep their records', onclick: async () => { if (await act('POST', '/api/clients/' + c.id + '/archive')) toast(c.name + ' archived'); } })));
      });
    }
    return { root, update };
  };

  pages.clientEditor = function (id) {
    const nameInput = el('input', { type: 'text', id: 'client-name', placeholder: 'Acme Co', autocomplete: 'off' });
    const urlInput = el('input', { type: 'url', id: 'client-folder', placeholder: 'https://drive.google.com/drive/folders/…', autocomplete: 'off', style: 'min-width:420px' });
    const verifyBtn = el('button', { class: 'btn', type: 'button', text: 'Verify folder' });
    const verifyResult = el('div', { class: 'small row' });
    const saveBtn = el('button', { class: 'btn primary', type: 'button', text: 'Save' });
    const cancelBtn = el('a', { class: 'btn', href: '#/clients', text: 'Cancel' });
    const archiveBtn = el('button', { class: 'btn quiet', type: 'button', text: 'Archive', hidden: !id, onclick: async () => { if (await act('POST', '/api/clients/' + id + '/archive')) { toast('Client archived'); navigate('#/clients'); } } });
    const title = el('h1', { text: id ? 'Edit client' : 'New client' });
    const crumbName = el('span', { text: id ? 'Client' : 'New client' });
    const dirty = new Set();
    let loaded = false; let verifiedFor = null;
    const mark = (e) => { dirty.add(e.target.id); if (e.target === urlInput) { verifiedFor = null; verifyResult.textContent = ''; saveBtn.disabled = !urlInput.value; } };
    nameInput.addEventListener('input', mark); urlInput.addEventListener('input', mark);

    async function verify() {
      verifyBtn.disabled = true; verifyResult.textContent = 'Checking folder access…';
      try {
        const r = await api('POST', '/api/clients/verify-folder', { url: urlInput.value.trim() });
        if (r.ok) { verifiedFor = urlInput.value.trim(); setChildren(verifyResult, el('span', { class: 'status-badge', 'data-status': 'verified', text: 'Can upload' }), ' ', el('span', { text: 'Folder “' + r.name + '”' + (r.driveId ? ' (shared drive)' : '') })); }
        else { verifiedFor = null; setChildren(verifyResult, el('span', { class: 'status-badge', 'data-status': 'failed', text: 'Cannot upload' }), ' ', el('span', { text: r.reason })); }
      } catch (err) { verifiedFor = null; setChildren(verifyResult, el('span', { class: 'status-badge', 'data-status': 'failed', text: 'Error' }), ' ', el('span', { text: err.message })); }
      finally { verifyBtn.disabled = false; }
    }
    verifyBtn.addEventListener('click', verify);
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      try {
        if (verifiedFor !== urlInput.value.trim()) await verify();
        if (verifiedFor !== urlInput.value.trim()) throw new Error('Verify the folder before saving');
        await api(id ? 'PUT' : 'POST', id ? '/api/clients/' + id : '/api/clients', { name: nameInput.value.trim(), folderUrl: urlInput.value.trim() });
        toast('Client saved'); navigate('#/clients');
      } catch (err) { toast(err.message, 'err'); saveBtn.disabled = false; }
    });

    const root = el('div', {},
      el('div', { class: 'page-header' },
        el('div', {}, el('div', { class: 'crumbs' }, el('a', { href: '#/clients', text: 'Clients' }), ' › ', crumbName), title),
        el('div', { class: 'header-actions' }, archiveBtn, cancelBtn, saveBtn)),
      el('div', { class: 'card' },
        el('div', { class: 'form-grid' },
          el('label', { class: 'field' }, el('span', { text: 'Client name' }), nameInput),
          el('label', { class: 'field', style: 'grid-column: 1 / -1' }, el('span', { text: 'Existing Google Drive folder link' }), urlInput)),
        el('div', { class: 'row spaced' }, verifyBtn, verifyResult),
        el('p', { class: 'help', text: 'Paste the link of a folder that already exists in Drive (yours or one shared with you). ClientCast checks that the connected Google account can add files there before you save. Saving does not change routing for recordings that already started.' })));

    function update(d) {
      if (id) {
        const c = d.clients.find((x) => x.id === id);
        if (c) {
          title.textContent = 'Edit ' + c.name; crumbName.textContent = c.name;
          archiveBtn.hidden = !!c.archivedAt;
          if (!loaded) { nameInput.value = c.name; urlInput.value = c.folderUrl; verifiedFor = c.folderUrl; setChildren(verifyResult, el('span', { class: 'status-badge', 'data-status': 'verified', text: 'Verified ' + fmtTime(Date.parse(c.verifiedAt)) })); loaded = true; }
        } else if (!loaded) { title.textContent = 'Client not found'; }
      }
      if (!d.drive.connected) setChildren(verifyResult, el('span', { class: 'note warn', text: 'Connect Google Drive in Settings before verifying folders.' }));
    }
    return { root, update };
  };

  // ---------- Uploads ---------------------------------------------------------
  pages.uploads = function () {
    const tbody = el('tbody');
    let showArchived = false;
    const empty = el('div', { class: 'empty', text: 'No uploads yet.' });
    const toggle = el('button', { class: 'btn sm quiet', type: 'button', text: 'Show archived', onclick: () => { showArchived = !showArchived; if (state.data) update(state.data); } });
    const recoveryCard = el('div', { class: 'card', hidden: true }, el('h2', { text: 'Recover a completed recording' }), el('p', { class: 'lede', text: 'These sessions were interrupted (for example by an OBS disconnect). Pick the finished file to upload it with its original client, or dismiss the card if the recording was handled another way.' }), el('div', { class: 'recovery-list' }));
    const root = el('div', {},
      el('div', { class: 'page-header' }, el('div', {}, el('h1', { text: 'Uploads' })), el('div', { class: 'header-actions' }, toggle)),
      recoveryCard,
      el('div', { class: 'card' },
        el('div', { class: 'table-wrap' }, el('table', {}, el('thead', {}, el('tr', {}, el('th', { text: 'File' }), el('th', { text: 'Client' }), el('th', { text: 'Recorded' }), el('th', { text: 'Status' }), el('th', { text: 'Local copy' }), el('th', { text: 'Actions' }))), tbody)),
        empty));
    function update(d) {
      renderRecovery(recoveryCard, d);
      const rows = d.jobs.filter((j) => showArchived || !j.archivedAt);
      const archivedCount = d.jobs.filter((j) => j.archivedAt).length;
      toggle.hidden = archivedCount === 0 && !showArchived;
      toggle.textContent = (showArchived ? 'Hide archived' : 'Show archived') + (archivedCount ? ' (' + archivedCount + ')' : '');
      empty.hidden = rows.length > 0;
      syncList(tbody, rows, (j) => j.id, () => el('tr', {}, el('td'), el('td'), el('td'), el('td'), el('td'), el('td')), (tr, j) => {
        const t = tr.children;
        tr.classList.toggle('archived', !!j.archivedAt);
        setChildren(t[0], el('div', { class: 'name', title: j.sourcePath, text: j.fileName }), el('div', { class: 'sub', text: fmtBytes(j.size) + (j.pathInferred ? ' · path inferred from a split' : '') + (j.archivedAt ? ' · archived' : '') }));
        setChildren(t[1], el('div', { text: clientName(j) }), j.clientSnapshot ? el('div', { class: 'sub', text: j.clientSnapshot.folderName || j.clientSnapshot.folderId }) : el('div', { class: 'sub', text: 'Needs assignment' }));
        t[2].textContent = fmtTime(j.recordedAt || j.createdAt);
        setChildren(t[3], statusCell(j));
        setChildren(t[4], el('span', { text: j.localRemoved ? 'Removed' : 'Retained' }), j.cleanup && !j.localRemoved && j.status !== 'verified' ? el('div', { class: 'sub', text: 'Will be removed after verification' }) : null);
        // Keep the Assign select's current choice across live updates.
        const existingSel = $('select', t[5]); const chosen = existingSel ? existingSel.value : '';
        setChildren(t[5], jobActions(j, d));
        const newSel = $('select', t[5]); if (newSel && chosen) newSel.value = chosen;
      });
    }
    return { root, update };
  };

  // ---------- Settings --------------------------------------------------------
  pages.settings = function () {
    const dirty = new Set();
    const track = (input) => { input.addEventListener('input', () => dirty.add(input.id)); return input; };
    // OBS
    const obsDetected = el('div', { class: 'small' });
    const detectBtn = el('button', { class: 'btn', type: 'button', text: 'Use OBS’s saved settings' });
    const obsHost = track(el('input', { type: 'text', id: 'obs-host', autocomplete: 'off' }));
    const obsPort = track(el('input', { type: 'number', id: 'obs-port', min: 1, max: 65535 }));
    const obsPass = track(el('input', { type: 'password', id: 'obs-password', autocomplete: 'off', placeholder: 'Leave blank to keep the saved password' }));
    const obsSaveBtn = el('button', { class: 'btn primary', type: 'button', text: 'Save and connect' });
    const obsDisconnectBtn = el('button', { class: 'btn', type: 'button', text: 'Disconnect' });
    const obsStatus = el('div', { class: 'status-line' });
    // Google
    const credFile = el('input', { type: 'file', id: 'google-credentials-file', accept: 'application/json,.json', class: 'sr-only' });
    const credName = el('span', { class: 'small muted', text: 'No file chosen' });
    const credLabel = el('label', { class: 'btn', text: 'Choose client JSON…' }); credLabel.prepend(credFile);
    const importBtn = el('button', { class: 'btn', type: 'button', text: 'Import client JSON', disabled: true });
    const credStatus = el('div', { class: 'status-line' });
    const connectBtn = el('button', { class: 'btn primary', type: 'button', text: 'Connect Google Drive' });
    const disconnectBtn = el('button', { class: 'btn', type: 'button', text: 'Disconnect' });
    const driveStatus = el('div', { class: 'status-line' });
    // Cleanup
    const cleanupBox = el('input', { type: 'checkbox', id: 'cleanup-default' });
    // Misc
    const checklist = el('ul', { class: 'checklist' });
    const openChromeBtn = el('button', { class: 'btn', type: 'button', text: 'Open in Chrome' });
    const about = el('div', { class: 'small muted' });
    const transcriptNote = el('div', { class: 'note' });

    let selectedFile = null;
    credFile.addEventListener('change', () => { selectedFile = credFile.files && credFile.files[0] ? credFile.files[0] : null; credName.textContent = selectedFile ? selectedFile.name : 'No file chosen'; importBtn.disabled = !selectedFile; });
    importBtn.addEventListener('click', async () => {
      if (!selectedFile) return;
      importBtn.disabled = true;
      try { const text = await readFileText(selectedFile); const st = await api('POST', '/api/google/credentials', { json: text }); toast('Client JSON imported' + (st.projectId ? ' (' + st.projectId + ')' : '')); credFile.value = ''; selectedFile = null; credName.textContent = 'No file chosen'; }
      catch (err) { toast(err.message, 'err'); importBtn.disabled = false; }
    });
    connectBtn.addEventListener('click', async () => { connectBtn.disabled = true; try { await api('POST', '/api/google/connect'); toast('Finish signing in with Google in Chrome'); } catch (err) { toast(err.message, 'err'); } finally { connectBtn.disabled = false; } });
    disconnectBtn.addEventListener('click', async () => { if (await act('POST', '/api/google/disconnect')) toast('Google Drive disconnected'); });
    detectBtn.addEventListener('click', async () => { const r = await act('POST', '/api/obs/detect'); if (r) { toast('Using OBS’s saved WebSocket settings (port ' + r.port + ')'); dirty.clear(); } });
    obsSaveBtn.addEventListener('click', async () => {
      const body = { host: obsHost.value.trim(), port: Number(obsPort.value) };
      if (obsPass.value) body.password = obsPass.value;
      if (await act('POST', '/api/settings/obs', body)) { toast('OBS settings saved'); obsPass.value = ''; dirty.clear(); }
    });
    obsDisconnectBtn.addEventListener('click', () => act('POST', '/api/obs/disconnect'));
    cleanupBox.addEventListener('change', async () => { if (await act('POST', '/api/settings', { cleanupDefault: cleanupBox.checked })) toast(cleanupBox.checked ? 'Local copies will be removed after each verified upload' : 'Local copies will be kept'); });
    openChromeBtn.addEventListener('click', async () => { const r = await act('POST', '/api/bootstrap-link'); if (r) { try { await copyText(r.url); toast('One-time link copied. Paste it into Chrome within 60 seconds.'); } catch { toast('Link: ' + r.url); } } });

    const root = el('div', {},
      el('div', { class: 'page-header' }, el('div', {}, el('h1', { text: 'Settings' }))),
      el('div', { class: 'card' }, el('h2', { text: 'Setup checklist' }), checklist),
      el('div', { class: 'card' },
        el('h2', { text: 'OBS connection' }),
        el('p', { class: 'lede' }, obsDetected),
        el('div', { class: 'row' }, detectBtn),
        el('div', { class: 'section' },
          el('h3', { text: 'Manual connection' }),
          el('div', { class: 'form-grid' },
            el('label', { class: 'field' }, el('span', { text: 'Host' }), obsHost),
            el('label', { class: 'field' }, el('span', { text: 'Port' }), obsPort),
            el('label', { class: 'field' }, el('span', { text: 'Password' }), obsPass)),
          el('div', { class: 'row spaced' }, obsSaveBtn, obsDisconnectBtn),
          obsStatus),
        el('p', { class: 'help', text: 'ClientCast only starts and stops recording. Your scenes, output format and recording folder in OBS are never changed. Enable the server in OBS under Tools → WebSocket Server Settings.' })),
      el('div', { class: 'card' },
        el('h2', { text: 'Google Drive' }),
        el('p', { class: 'lede', text: 'ClientCast signs in with your own Google Cloud OAuth client (Desktop app). Create it once:' }),
        el('ol', { class: 'steps' },
          el('li', { html: 'In <a href="https://console.cloud.google.com/" target="_blank" rel="noopener noreferrer">Google Cloud Console</a>, create or pick a project and enable the <strong>Google Drive API</strong>.' }),
          el('li', { text: 'Configure the OAuth consent screen (External or Internal). Set publishing status to “In production”; apps left in “Testing” get refresh tokens that expire after 7 days.' }),
          el('li', { text: 'Create credentials → OAuth client ID → Application type “Desktop app”, then download its JSON.' }),
          el('li', { text: 'Import that JSON below, then press Connect Google Drive and finish the sign-in in Chrome.' })),
        el('div', { class: 'section' },
          el('h3', { text: 'OAuth client' }),
          el('div', { class: 'file-row' }, credLabel, credName, importBtn),
          credStatus),
        el('div', { class: 'section' },
          el('h3', { text: 'Account' }),
          el('div', { class: 'row' }, connectBtn, disconnectBtn),
          driveStatus),
        el('p', { class: 'help', text: 'Scope: ClientCast asks for the full Drive scope (https://www.googleapis.com/auth/drive) because it must upload into folders that already exist and were pasted in by you. The narrower drive.file scope only covers files the app itself created or that you picked through a Google Picker dialog, so it cannot authorize a pasted folder. This private app is unverified, so Google shows an “unverified app” warning during sign-in; that is expected for personal use.' })),
      el('div', { class: 'card' },
        el('h2', { text: 'Local copies' }),
        el('label', { class: 'checkbox' }, cleanupBox, el('span', { text: 'Remove the local recording automatically after its upload is verified (off by default)' })),
        el('p', { class: 'help', text: 'This choice is snapshotted when each recording starts. Before deleting, ClientCast re-checks the Drive file (size, checksum, folder, not trashed) and the local file’s identity and checksum. If anything differs the local file is kept and the reason is shown on the upload.' })),
      el('div', { class: 'card' }, el('h2', { text: 'Transcripts' }), transcriptNote),
      el('div', { class: 'card' },
        el('h2', { text: 'Use in Chrome' }),
        el('div', { class: 'row' }, openChromeBtn),
        el('p', { class: 'help', text: 'Creates a one-time link that signs this Chrome session into the local ClientCast service. The service only listens on 127.0.0.1.' })),
      el('div', { class: 'card' }, el('h2', { text: 'About' }), about));

    function update(d) {
      const s = d.settings; const det = d.obs.detected;
      obsDetected.textContent = det.found ? ('OBS’s saved WebSocket settings: ' + (det.enabled ? 'server enabled on port ' + det.port + (det.authRequired ? ', password required' : ', no password') : 'server is turned off in OBS')) : 'OBS WebSocket settings file not found. Open OBS once with the WebSocket server enabled, or enter the connection details manually.';
      if (!dirty.has('obs-host')) obsHost.value = s.obs.host;
      if (!dirty.has('obs-port')) obsPort.value = s.obs.port;
      obsPass.placeholder = s.obs.hasPassword ? 'Saved (' + (s.obs.source === 'detected' ? 'from OBS' : 'manual') + '). Leave blank to keep.' : 'OBS WebSocket password';
      setChildren(obsStatus, el('span', { class: 'status-badge', 'data-status': d.obs.state === 'connected' ? 'verified' : d.obs.state === 'error' ? 'failed' : 'queued', text: d.obs.state === 'connected' ? 'Connected to OBS ' + (d.obs.obsVersion || '') + ' (obs-websocket ' + (d.obs.wsVersion || '') + ')' : d.obs.state }), d.obs.error ? el('div', { class: 'err', text: d.obs.error }) : null);
      obsDisconnectBtn.disabled = d.obs.state === 'disconnected';
      setChildren(credStatus, d.drive.hasCredentials ? el('span', { text: 'Client JSON imported' + (d.drive.projectId ? ' for project ' + d.drive.projectId : '') + ' · client ID ' + d.drive.clientIdHint }) : el('span', { class: 'muted', text: 'No client JSON imported yet.' }));
      connectBtn.disabled = !d.drive.hasCredentials || d.drive.connected;
      connectBtn.textContent = d.drive.signInPending ? 'Waiting for Chrome…' : 'Connect Google Drive';
      disconnectBtn.disabled = !d.drive.connected;
      setChildren(driveStatus, d.drive.connected ? el('span', { class: 'status-badge', 'data-status': 'verified', text: 'Connected as ' + (d.drive.email || 'unknown account') }) : el('span', { class: 'status-badge', 'data-status': 'failed', text: 'Not connected' }));
      cleanupBox.checked = !!s.cleanupDefault;
      const items = [
        ['WebSocket server enabled in OBS (Tools → WebSocket Server Settings)', d.setup.obsEnabledInObs],
        ['ClientCast connected to OBS', d.setup.obsConnected],
        ['Google OAuth client JSON imported', d.setup.credentialsImported],
        ['Google Drive connected', d.setup.driveConnected],
        ['At least one client with a verified folder', d.setup.hasClients],
        ['Client selected on the Record page', d.setup.clientSelected],
      ];
      syncList(checklist, items, (i) => i[0], () => el('li', {}, el('span', { class: 'tick', text: '✓' }), el('span')), (li, i) => { li.dataset.done = i[1] ? 'true' : 'false'; li.children[1].textContent = i[0]; });
      transcriptNote.textContent = d.transcripts.supported ? 'Transcripts are fetched from Drive when ready.' : d.transcripts.reason + ' (Checked against the Drive API reference on ' + d.transcripts.checkedAt + '.)';
      about.textContent = 'ClientCast ' + d.version + ' · service pid ' + d.pid + ' · data is stored in ~/Library/Application Support/ClientCast (owner-only).' + (d.migration ? ' Imported from ' + d.migration.from + ' on ' + fmtTime(Date.parse(d.migration.at)) + ': ' + d.migration.clients + ' client(s), ' + d.migration.jobs + ' upload record(s)' + (d.migration.tokens ? ', Google connection' : '') + '. The previous version\u2019s files were left in place.' + (d.migration.notes.length ? ' ' + d.migration.notes.join(' ') : '') : '');
    }
    return { root, update, _internals: { credFile, obsHost, dirty } };
  };

  // ---------- state plumbing --------------------------------------------------
  function applyState(d) {
    state.data = d;
    for (const id of Object.keys(state.progress)) { const j = d.jobs.find((x) => x.id === id); if (!j || j.status !== 'uploading') delete state.progress[id]; }
    updateGlobal(d);
    if (current.page) current.page.update(d);
  }
  function applyProgress(p) {
    state.progress[p.id] = p;
    if (current.page && state.data) current.page.update(state.data);
  }

  function connectEvents() {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/events');
    es.addEventListener('state', (e) => { state.serviceOk = true; clearTimeout(errorTimer); errorTimer = null; $('#pill-service').hidden = true; applyState(JSON.parse(e.data)); });
    es.addEventListener('progress', (e) => applyProgress(JSON.parse(e.data)));
    let errorTimer = null;
    es.addEventListener('open', () => { clearTimeout(errorTimer); errorTimer = null; });
    es.onerror = () => { if (errorTimer) return; errorTimer = setTimeout(() => { if (es.readyState !== 1) { state.serviceOk = false; $('#pill-service').hidden = false; } }, 3000); };
  }

  window.addEventListener('hashchange', mountPage);
  window.addEventListener('DOMContentLoaded', () => {
    mountPage();
    connectEvents();
    if (typeof EventSource === 'undefined') api('GET', '/api/state').then(applyState).catch(() => {});
  });

  window.ClientCast = { applyState, applyProgress, copyText, chooseFile, navigate, mountPage, get current() { return current; }, get state() { return state; } };
})();
