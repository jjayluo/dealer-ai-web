'use strict';
async function loadUsers() {
  const sequence = ++generation;
  clearThumbnails();
  $('#results').innerHTML = '<p class="empty">Loading…</p>'; $('#previous').disabled = $('#next').disabled = true;
  try {
    const params = new URLSearchParams({ ...filters, page, page_size: 10 });
    const result = await api(`/users?${params}`);
    if (sequence !== generation) return;
    rows = result.data; totalPages = result.meta.total_pages;
    if (page > Math.max(1, totalPages)) { navigate(filters, Math.max(1, totalPages)); return; }
    const counts = result.meta.counts || { total: 0, by_status: {} };
    $('#stats').innerHTML = [['Total', counts.total], ['Active', counts.by_status.active || 0], ['Invited', counts.by_status.invited || 0], ['Disabled', counts.by_status.disabled || 0]].map(([label, value]) => `<div class="stat"><h3>${label}</h3><strong>${value}</strong></div>`).join('');
    $('#results').innerHTML = rows.length ? `<table class="data-table"><thead><tr>${['Name', 'Role', 'Status', 'Last sign-in', 'Actions'].map(heading => `<th>${heading}</th>`).join('')}</tr></thead><tbody>${rows.map(row => {
      const editable = actor.role === 'owner' || row.role !== 'owner';
      const actions = [];
      if (editable) actions.push(`<button class="icon-btn" data-action="edit-user" data-id="${row.id}" title="Edit user" aria-label="Edit user">Edit</button>`);
      if (editable && row.status === 'invited' && row.invitation) actions.push(`<button class="icon-btn danger" data-action="revoke-invite" data-id="${row.invitation.id}" title="Revoke invitation" aria-label="Revoke invitation">Revoke</button>`);
      return `<tr><td data-label="Name"><div class="customer-cell"><span class="avatar ${avatarTone(row.id || row.name)}">${esc(nameInitials(row.name))}</span><div><span class="name">${esc(row.name)}${row.is_self ? ' (you)' : ''}</span><span class="sub">${esc(row.email)}</span></div></div></td><td data-label="Role">${roleBadge(row.role)}</td><td data-label="Status">${badge(row.status)}</td><td data-label="Last sign-in">${row.last_login_at ? `${esc(formatDate(row.last_login_at))}<span class="sub">${esc(formatTime(row.last_login_at))}</span>` : '—'}</td><td>${actions.join('')}</td></tr>`;
    }).join('')}</tbody></table>` : '<p class="empty">No users match these filters.</p>';
    $('#page-info').textContent = `${result.meta.total} users · Page ${page} of ${Math.max(1, totalPages)}`;
    $('#previous').disabled = page <= 1; $('#next').disabled = page >= totalPages;
  } catch (error) {
    if (sequence !== generation) return;
    $('#stats').replaceChildren(); $('#page-info').textContent = '';
    $('#results').innerHTML = '<p class="empty">Unable to load users. <button class="secondary-btn" data-action="retry">Retry</button></p>'; notify(error.message, true);
  }
}
async function editUser(id) {
  const record = rows.find(row => row.id === id);
  if (!record) throw new Error('This user is no longer in the list. Reload and try again.');
  const roles = (actor.role === 'owner' ? [...userRoles] : userRoles.filter(role => role !== 'owner')).map(role => [role, roleLabel(role)]);
  const fields = [field('name', 'Name', 'text', true), field('role', 'Role', 'select', true, roles)];
  if (record.status !== 'invited') fields.push(field('status', 'Status', 'select', true, ['active', 'disabled']));
  dialogContext = { kind: 'users', record, fields };
  showDialog('Edit user', `<form id="record-form"><div class="editor-grid">${fields.map(f => {
    const value = record[f.name] ?? ''; const attrs = `name="${f.name}" ${f.required ? 'required' : ''}`;
    const control = f.type === 'select' ? `<select ${attrs}>${selectOptions(f.options, value, f.required ? 'Select…' : 'None')}</select>` : `<input ${attrs} type="${f.type}" value="${esc(value)}">`;
    return `<label>${esc(f.label)}${f.required ? ' *' : ''}${control}</label>`;
  }).join('')}</div><p class="form-error" role="alert"></p><div class="dialog-actions"><button type="button" class="secondary-btn" data-close>Cancel</button><button class="blue-btn" type="submit">Save user</button></div></form>`);
}
function inviteUser() {
  const roles = (actor.role === 'owner' ? [...userRoles] : userRoles.filter(role => role !== 'owner')).map(role => [role, roleLabel(role)]);
  dialogContext = {};
  showDialog('Invite user', `<form id="invite-form"><div class="editor-grid"><label>Email<input name="email" type="email" required></label><label>Name<input name="name"></label><label>Role<select name="role">${selectOptions(roles, 'sales')}</select></label></div><p class="form-error" role="alert"></p><div class="dialog-actions"><button type="button" class="secondary-btn" data-close>Cancel</button><button class="blue-btn" type="submit">Create invitation</button></div></form>`);
}
function showInvitation(invitation) {
  dialogContext = {};
  const url = `${location.origin}${location.pathname}#accept?token=${encodeURIComponent(invitation.token)}`;
  showDialog('Invitation created', `<p class="muted">Send this link to ${esc(invitation.email)}. It expires ${esc(formatDateTime(invitation.expires_at))} and can be used once.</p><label>Invitation link<textarea readonly rows="2">${esc(url)}</textarea></label><label>Acceptance token<textarea readonly rows="2">${esc(invitation.token)}</textarea></label><div class="dialog-actions"><button class="blue-btn" type="button" data-close>Done</button></div>`);
}
async function newConversationForm(prefill = {}) {
  const [customers, vehicles] = await Promise.all([choices('customers'), prefill.vehicle ? [prefill.vehicle] : choices('vehicles')]);
  if (!customers.length) throw new Error('Create a customer first.');
  const customerOptions = customers.map(customer => [customer.id, `${fullName(customer)}${customer.email ? ` · ${customer.email}` : ''}`]);
  const vehicleOptions = vehicles.map(vehicle => [vehicle.id, `${vehicleName(vehicle)} · ${vehicle.stock_number}`]);
  const selectedVehicle = prefill.vehicle?.id || '';
  const selectedCustomer = customers.some(customer => customer.id === prefill.customer_id) ? prefill.customer_id : '';
  dialogContext = {};
  showDialog('New conversation', `<form id="conversation-form"><div class="editor-grid">
    <label>Customer<select name="customer_id" required>${selectOptions(customerOptions, selectedCustomer, 'Choose a customer')}</select></label>
    ${prefill.vehicle
      ? `<div class="linked-vehicle"><span>Vehicle</span><strong>${esc(vehicleName(prefill.vehicle))}</strong><input type="hidden" name="vehicle_id" value="${esc(selectedVehicle)}"></div>`
      : `<label>Vehicle<select name="vehicle_id">${selectOptions(vehicleOptions, selectedVehicle, 'No vehicle linked')}</select></label>`}
    <label>Channel<select name="channel">${selectOptions([['web', 'Web'], ['email', 'Email'], ['phone', 'Phone'], ['sms', 'SMS'], ['facebook', 'Facebook'], ['whatsapp', 'WhatsApp']], 'web')}</select></label>
  </div><p class="form-error" role="alert"></p><div class="dialog-actions"><button type="button" class="secondary-btn" data-close>Cancel</button><button class="blue-btn" type="submit">Start conversation</button></div></form>`);
}
function activityValue(key, value) {
  if (value == null || value === '') return '—';
  if (['list_price', 'purchase_cost', 'minimum_price'].includes(key) && typeof value === 'number') return money(value);
  if (key === 'mileage') return mileageLabel(value);
  if (Array.isArray(value)) return value.join(', ');
  return displayValue(key, value);
}
function activityTimeline(events, recordKind) {
  const names = { created: `${title(singular[recordKind])} created`, updated: `${title(singular[recordKind])} updated`,
    photo_added: 'Photo uploaded', photos_reordered: 'Photos reordered', photo_deleted: 'Photo removed',
    note_added: 'Note added', public_inquiry_received: 'Website inquiry received', public_inquiry_customer_created: 'Customer created from website inquiry' };
  const items = events.map(event => {
    const changes = Object.entries(event.changes || {});
    const rows = changes.map(([key, change]) => {
      const pair = change && typeof change === 'object' && Object.hasOwn(change, 'after');
      const before = pair && change.before != null && change.before !== ''
        ? `<span class="previous-value">${esc(activityValue(key, change.before))}</span> <span aria-label="changed to">→</span> ` : '';
      return `<div><dt>${esc(title(key))}</dt><dd>${before}${esc(activityValue(key, pair ? change.after : change))}</dd></div>`;
    }).join('');
    const heading = event.action === 'updated' && changes.length === 1
      ? `${title(changes[0][0])} changed` : names[event.action] || title(event.action);
    return `<li><div class="event-heading"><strong>${esc(heading)}</strong>
      <time datetime="${esc(event.created_at)}">${esc(formatDateTime(event.created_at))}</time></div>
      ${rows ? `<details class="event-detail"><summary>Details (${changes.length})</summary><dl>${rows}</dl></details>` : ''}</li>`;
  });
  return `<section class="activity-panel"><h3>Activity</h3>${items.length ? `<ol class="activity-list">${items.join('')}</ol>` : '<p class="muted">No activity yet.</p>'}</section>`;
}
async function loadVehiclePhotos(id, record, writable) {
  for (const [index, media] of record.media.entries()) {
    try {
      const blob = await api(`/vehicles/${id}/media/${media.id}`, { raw: true });
      if (!$('#editor').open || dialogContext.record.id !== id) return;
      const url = URL.createObjectURL(blob); photoUrls.push(url);
      const figure = document.createElement('figure'); const img = document.createElement('img'); img.src = url; img.alt = `${vehicleName(record)} photo`; figure.append(img);
      if (media.is_primary) {
        const label = document.createElement('figcaption');
        label.textContent = 'Primary photo';
        figure.append(label);
      }
      if (writable) {
        const moves = [];
        if (index > 0) moves.push(['Make primary', 0]);
        if (index > 1) moves.push(['Move earlier', index - 1]);
        if (index < record.media.length - 1) moves.push(['Move later', index + 1]);
        for (const [label, position] of moves) {
          const move = document.createElement('button');
          move.type = 'button'; move.className = 'secondary-btn'; move.textContent = label;
          move.addEventListener('click', async () => {
            move.disabled = true;
            const ids = record.media.map(m => m.id);
            ids.splice(index, 1); ids.splice(position, 0, media.id);
            try {
              await api(`/vehicles/${id}/media`, { method: 'PATCH', version: record.version, data: { media_ids: ids } });
              await detail(id); await load();
            } catch (error) { notify(error.message, true); move.disabled = false; }
          });
          figure.append(move);
        }
      }
      if (writable) { const remove = document.createElement('button'); remove.className = 'secondary-btn danger'; remove.textContent = 'Remove photo'; remove.addEventListener('click', async () => { if (!confirm('Remove this photo?')) return; remove.disabled = true; try { await api(`/vehicles/${id}/media/${media.id}`, { method: 'DELETE' }); await detail(id); await load(); } catch (error) { notify(error.message, true); remove.disabled = false; } }); figure.append(remove); }
      $('#photos').append(figure);
    } catch (error) { notify(`Photo could not be loaded: ${error.message}`, true); }
  }
}
$('#editor').addEventListener('submit', async event => {
  event.preventDefault(); const button = event.submitter; if (button) button.disabled = true;
  const errorArea = event.target.querySelector('.form-error'); if (errorArea) errorArea.textContent = '';
  try {
    if (event.target.id === 'record-form') {
      const context = dialogContext; const formData = new FormData(event.target); const data = {};
      for (const f of context.fields) {
        const value = formData.get(f.name);
        if (f.type === 'checkbox') data[f.name] = formData.has(f.name);
        else if (['money', 'number'].includes(f.type)) { if (value !== '') data[f.name] = Number(value); else if (context.record.id && !f.required) data[f.name] = null; }
        else if ((f.name.endsWith('_id') || f.name === 'preferred_contact' || f.type === 'date') && value === '') data[f.name] = null;
        else if (value !== '' || !f.options || context.record[f.name]) data[f.name] = value;
      }
      if (event.submitter?.name === 'duplicate_review') data.duplicate_review = JSON.parse(event.submitter.value);
      const result = await api(`/${context.kind}${context.record.id ? `/${context.record.id}` : ''}`, { method: context.record.id ? 'PATCH' : 'POST', data, version: context.record.id ? context.record.version : undefined });
      closeDialog();
      if (context.kind === 'users') { notify('User updated.'); await loadUsers(); }
      else { notify(result.meta.duplicate_candidates?.length ? `Saved. Possible duplicate customers: ${result.meta.duplicate_candidates.map(fullName).join(', ')}. Review before contacting.` : 'Saved successfully.'); await load(); }
    } else if (event.target.id === 'invite-form') {
      const formData = new FormData(event.target);
      const name = String(formData.get('name') || '').trim();
      const result = await api('/users/invitations', { method: 'POST', data: { email: formData.get('email'), role: formData.get('role'), ...(name ? { name } : {}) } });
      closeDialog(); showInvitation(result.data); notify('Invitation created. Share the token securely.'); await loadUsers();
    } else if (event.target.id === 'conversation-form') {
      const data = Object.fromEntries(new FormData(event.target));
      const result = await api('/conversations', { method: 'POST', data });
      closeDialog();
      notify('Conversation started.');
      conversationState.filter = 'all';
      conversationState.search = ''; conversationState.channel = ''; conversationState.assignee = '';
      $('#channel-filter').value = ''; $('#assignee-filter').value = '';
      history.replaceState(null, '', `${location.pathname}#conversations`);
      conversationState.page = 1;
      $('#conversation-search').value = '';
      showConversationView();
      await refreshConversationList();
      await openConversation(result.data.id);
    } else if (event.target.id === 'note-form') {
      const id = dialogContext.record.id;
      await api(`/customers/${id}/notes`, { method: 'POST', data: { note_text: event.target.elements.note_text.value, is_pinned: event.target.elements.is_pinned.checked } }); notify('Note added.'); await detail(id);
    } else if (event.target.id === 'photo-form') {
      const file = event.target.elements.file.files[0];
      if (!file || file.size > 10 * 1024 * 1024) throw new Error('Choose a JPEG or PNG image of at most 10 MB.');
      const form = new FormData(); form.append('file', file);
      const id = dialogContext.record.id; await api(`/vehicles/${id}/media`, { method: 'POST', form }); notify('Photo uploaded.'); await detail(id); await load();
    }
  } catch (error) {
    if (error.code === 'DUPLICATE_REVIEW' && errorArea && error.candidates?.length) {
      const ids = error.candidates.map(c => c.id);
      errorArea.innerHTML = `<p>${esc(error.message)}</p>${error.candidates.map(c => `<button type="button" class="secondary-btn" data-existing-customer="${esc(c.id)}">Use ${esc(fullName(c))}</button>`).join(' ')}
        <button class="secondary-btn" type="submit" name="duplicate_review" value="${esc(JSON.stringify(ids))}">Create a separate profile</button>`;
    } else if (errorArea) errorArea.textContent = error.message;
    else notify(error.message, true);
  }
  finally { if (button) button.disabled = false; }
});
