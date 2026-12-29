'use strict';
async function load() {
  const sequence = ++generation;
  clearThumbnails();
  $('#results').innerHTML = '<p class="empty">Loading…</p>'; $('#previous').disabled = $('#next').disabled = true;
  try {
    const params = new URLSearchParams({ ...filters, page, page_size: 10 });
    const [result, summary] = await Promise.all([api(`/${kind}?${params}`), api('/summary')]);
    if (sequence !== generation) return;
    rows = result.data; totalPages = result.meta.total_pages;
    if (page > Math.max(1, totalPages)) { navigate(filters, Math.max(1, totalPages)); return; }
    const counts = summary.data[kind];
    const highlights = kind === 'vehicles'
      ? [['Available', counts.by_status.available || 0], ['Pending', counts.by_status.pending || 0], ['Sold', counts.by_status.sold || 0]]
      : kind === 'customers'
        ? [['New', counts.by_status.new || 0], ['Qualified', counts.by_status.qualified || 0], ['Won', counts.by_status.won || 0]]
        : [['Working', counts.by_status.working || 0], ['Qualified', counts.by_status.qualified || 0], ['Won', counts.by_status.won || 0]];
    $('#stats').innerHTML = [['Total', counts.total], ...highlights].map(([label, value]) => `<div class="stat"><h3>${label}</h3><strong>${value}</strong></div>`).join('');
    const headings = kind === 'vehicles' ? ['Photo', 'Vehicle', 'Stock #', 'Mileage', 'Price', 'Status'] : kind === 'customers' ? ['Customer', 'Contact', 'Interested Vehicle', 'Source', 'Last Updated', 'Status'] : ['Customer', 'Vehicle', 'Source', 'Priority', 'Stage'];
    $('#results').innerHTML = rows.length ? `<table class="data-table"><thead><tr>${[...headings, 'Actions'].map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(row => {
      const cells = kind === 'vehicles' ? [
        row.primary_photo ? `<img class="photo" data-photo="${esc(row.primary_photo)}" alt="${esc(vehicleName(row))} primary photo">` : '<span class="muted">No photo</span>',
        `<span class="vehicle-title">${esc(vehicleName(row))}</span><span class="sub">${esc([row.body_type, row.condition, row.fuel_type].filter(Boolean).join(' · ') || 'Vehicle')}</span>`,
        `<span>${esc(row.stock_number)}</span><span class="sub">${esc(row.vin || 'Draft — no VIN')}</span>`,
        mileageLabel(row.mileage),
        `<b>${money(row.list_price)}</b>`,
        badge(row.status)
      ] : kind === 'customers' ? [
        `<div class="customer-cell"><span class="avatar ${avatarTone(row.id || fullName(row))}">${esc(initials(row))}</span><div><span class="name">${esc(fullName(row) || 'Customer')}</span><span class="sub">${esc(row.email || '—')}</span></div></div>`,
        `<div class="contact"><div>${esc(row.phone || '—')}</div>${row.do_not_contact ? '<span class="badge red">Do not contact</span>' : `<span class="sub">${esc(title(row.preferred_language || 'en'))}</span>`}</div>`,
        `<span class="vehicle-title">${esc(vehicleName(row.interested_vehicle))}</span>`,
        esc(row.lead_source || '—'),
        `${esc(formatDate(row.updated_at || row.created_at))}<span class="sub">last updated</span>`,
        badge(row.status)
      ] : [
        `<div class="customer-cell"><span class="avatar ${avatarTone(row.customer?.id || fullName(row.customer) || row.id)}">${esc(initials(row.customer))}</span><div><span class="name">${esc(fullName(row.customer) || 'Customer')}</span><span class="sub">${esc(row.customer?.email || '—')}</span></div></div>`,
        `<span class="vehicle-title">${esc(vehicleName(row.vehicle))}</span><span class="sub">${esc(row.message ? row.message.slice(0, 72) : 'No customer message')}</span>`,
        esc(row.source),
        badge(row.priority),
        badge(row.status)
      ];
      const canEditRow = kind === 'vehicles' ? manager() : canWriteRecords();
      const actions = [
        `<button class="icon-btn" data-action="view" data-id="${row.id}" title="View details" aria-label="View details">View</button>`,
        canEditRow ? `<button class="icon-btn" data-action="edit" data-id="${row.id}" title="Edit" aria-label="Edit">Edit</button>` : '',
        manager() ? `<button class="icon-btn danger" data-action="archive" data-id="${row.id}" title="Archive" aria-label="Archive">Archive</button>` : ''
      ].join('');
      return `<tr>${cells.map((value, index) => `<td data-label="${headings[index]}">${value}</td>`).join('')}<td>${actions}</td></tr>`;
    }).join('')}</tbody></table>` : `<p class="empty">${Object.values(filters).some(Boolean) ? 'No matching records. Adjust your filters or select Reset.' : `No ${moduleNames[kind].toLowerCase()} records yet.${$('#add').hidden ? '' : ' Select Add ' + singular[kind] + ' to get started.'}`}</p>`;
    $('#page-info').textContent = `${result.meta.total} records · Page ${page} of ${Math.max(1, totalPages)}`;
    if (kind === 'vehicles') document.querySelectorAll('#results img[data-photo]').forEach(loadThumbnail);
    $('#previous').disabled = page <= 1; $('#next').disabled = page >= totalPages;
  } catch (error) {
    if (sequence !== generation) return;
    $('#stats').replaceChildren(); $('#page-info').textContent = '';
    $('#results').innerHTML = '<p class="empty">Unable to load records. <button class="secondary-btn" data-action="retry">Retry</button></p>'; notify(error.message, true);
  }
}
async function edit(id) {
  const editKind = kind;
  if (editKind === 'vehicles' && !manager()) throw new Error('Inventory changes require manager access.');
  const record = id ? (await api(`/${editKind}/${id}`)).data : {};
  let fields;
  if (editKind === 'vehicles') {
    fields = [field('vin', 'VIN (required unless draft)'), field('stock_number', 'Stock number', 'text', true), field('year', 'Year', 'number', true), field('make', 'Make', 'select', true, vehicleMakes), field('model', 'Model', 'text', true), field('trim', 'Trim'), field('status', 'Status', 'select', true, [...statuses.vehicles]), field('body_type', 'Body type', 'select', false, bodyTypes), field('mileage', 'Mileage (mi, required unless draft)', 'number'), field('list_price', 'List price ($)', 'money', true), field('condition', 'Condition', 'select', true, ['used', 'new', 'certified']), field('fuel_type', 'Fuel type', 'select', false, ['Gasoline', 'Hybrid', 'Electric', 'Diesel', 'Plug-in Hybrid']), field('transmission', 'Transmission', 'select', true, transmissions), field('drivetrain', 'Drivetrain', 'select', true, drivetrains), field('exterior_color', 'Exterior color'), field('interior_color', 'Interior color'), field('body_style', 'Body style'), field('acquired_at', 'Acquisition date', 'date'), field('acquisition_source', 'Acquisition source'), field('location', 'Location'), field('description', 'Description', 'textarea'), field('mileage_source', 'Mileage source', 'select', false, mileageSources), field('mileage_reported_at', 'Mileage reported on', 'date'), field('mileage_conflict', 'Mileage needs verification / conflict', 'checkbox'), field('title_status', 'Title status'), field('accident_count', 'Reported accident/damage events', 'number'), field('accident_summary', 'Accident / damage summary', 'textarea'), field('service_record_count', 'Service record count', 'number'), field('last_service_date', 'Last service date', 'date'), field('history_summary', 'History summary', 'textarea'), field('history_report_date', 'History report date', 'date'), field('history_report_url', 'History report URL'), field('hybrid_battery_status', 'Hybrid battery status', 'select', false, hybridBatteryStatuses), field('smog_status', 'Smog status', 'select', false, smogStatuses), field('ac_status', 'A/C status', 'select', false, acStatuses), field('inspection_notes', 'Inspection notes', 'textarea'), field('inspection_conflict', 'Inspection conflicts with report', 'checkbox')];
    if (manager()) fields.push(field('purchase_cost', 'Purchase cost ($)', 'money'), field('minimum_price', 'Minimum price ($)', 'money'), field('internal_notes', 'Internal notes', 'textarea'), field('test_current_mileage', 'Test-only current mileage (never sent to customers)', 'number'), field('test_mileage_note', 'Test-only mileage note', 'text'));
  } else {
    const [vehicles, users] = await Promise.all([choices('vehicles'), manager() ? choices('users', '&status=active') : []]);
    const vehicleOptions = vehicles.map(v => [v.id, `${vehicleName(v)} · ${title(v.status)}`]);
    const userOptions = users.map(u => [u.id, u.name]);
    const assignment = manager() ? [field('assigned_user_id', 'Assigned salesperson', 'select', false, userOptions)] : [];
    if (editKind === 'customers') fields = [field('first_name', 'First name', 'text', true), field('last_name', 'Last name'), field('email', 'Email', 'email'), field('phone', 'Phone', 'tel'), field('preferred_contact', 'Preferred contact', 'select', false, [['email', 'Email'], ['phone', 'Phone']]), field('preferred_language', 'Preferred language'), field('lead_source', 'Source'), field('status', 'Status', 'select', true, [...statuses.customers]), field('interested_vehicle_id', 'Interested vehicle', 'select', false, vehicleOptions), ...assignment, field('do_not_contact', 'Do not contact', 'checkbox')];
    else {
      const customers = await choices('customers');
      if (record.customer && !customers.some(customer => customer.id === record.customer.id)) customers.push(record.customer);
      const transitions = { new: ['new', 'working', 'lost'], working: ['working', 'qualified', 'lost'], qualified: ['qualified', 'working', 'lost'], won: ['won'], lost: ['lost', ...(['owner', 'manager'].includes(actor.role) ? ['working'] : [])] };
      fields = [field('customer_id', 'Customer', 'select', true, customers.map(c => [c.id, `${fullName(c)}${c.email ? ` · ${c.email}` : ''}`])), field('vehicle_id', 'Interested vehicle', 'select', false, vehicleOptions), field('source', 'Source', 'text', true), field('status', 'Stage', 'select', true, id ? transitions[record.status] : ['new']), field('priority', 'Priority', 'select', true, ['normal', 'high', 'low']), ...assignment, field('external_lead_id', 'External lead ID'), field('message', 'Customer message', 'textarea'), field('lost_reason', 'Lost reason (required when lost)', 'textarea'), field('reopen_reason', 'Reopen reason (required when reopening lost)', 'textarea')];
    }
  }
  const defaults = { status: editKind === 'vehicles' ? 'available' : 'new', preferred_language: 'en', condition: 'used', priority: 'normal', transmission: 'Unknown', drivetrain: 'Unknown', mileage_source: 'Unknown', hybrid_battery_status: 'unknown', smog_status: 'unknown', ac_status: 'unknown' };
  for (const f of fields) if (f.type === 'select' && record[f.name] && !f.options.some(o => (Array.isArray(o) ? o[0] : o) === record[f.name])) f.options.push([record[f.name], `${record[f.name]} (current / archived)`]);
  if (kind !== editKind || !actor) return;
  dialogContext = { kind: editKind, record, fields };
  function renderField(f) {
    const value = record[f.name] ?? defaults[f.name] ?? ''; const attrs = `name="${f.name}" ${f.required ? 'required' : ''}`;
    const control = f.type === 'select' ? `<select ${attrs}>${selectOptions(f.options, value, f.required ? 'Select…' : 'None')}</select>` : f.type === 'textarea' ? `<textarea ${attrs}>${esc(value)}</textarea>` : f.type === 'checkbox' ? `<input type="checkbox" ${attrs} ${value ? 'checked' : ''}>` : `<input ${attrs} type="${f.type === 'money' ? 'number' : f.type}" value="${esc(value)}" ${['number', 'money'].includes(f.type) ? `min="${f.name === 'year' ? 1900 : 0}" step="${f.type === 'money' ? '0.01' : '1'}"` : ''}>`;
    return `<label class="${f.type === 'textarea' ? 'wide' : ''}">${esc(f.label)}${f.required ? ' *' : ''}${control}</label>`;
  }
  let controls;
  if (editKind === 'vehicles') {
    const mainNames = ['stock_number', 'status', 'vin', 'year', 'make', 'model', 'trim', 'mileage', 'list_price'];
    const main = mainNames.map(name => fields.find(f => f.name === name));
    const inspectionNames = ['mileage_source', 'mileage_reported_at', 'mileage_conflict', 'title_status', 'accident_count', 'accident_summary', 'service_record_count', 'last_service_date', 'history_summary', 'history_report_date', 'history_report_url', 'hybrid_battery_status', 'smog_status', 'ac_status', 'inspection_notes', 'inspection_conflict', 'test_current_mileage', 'test_mileage_note'];
    const internalNames = ['purchase_cost', 'minimum_price', 'internal_notes', 'acquired_at', 'acquisition_source'];
    const groups = [
      ['Vehicle details', fields.filter(f => !mainNames.includes(f.name) && !inspectionNames.includes(f.name) && !internalNames.includes(f.name))],
      ['History and inspection', fields.filter(f => inspectionNames.includes(f.name))],
      ['Acquisition and internal notes', fields.filter(f => internalNames.includes(f.name))],
    ];
    controls = `<div class="editor-grid">${main.map(renderField).join('')}</div>` + groups.filter(([, items]) => items.length).map(([label, items]) =>
      `<details class="field-section"><summary>${label}</summary><div class="editor-grid">${items.map(renderField).join('')}</div></details>`).join('');
  } else controls = `<div class="editor-grid">${fields.map(renderField).join('')}</div>`;
  showDialog(`${id ? 'Edit' : 'Add'} ${singular[editKind]}`, `<form id="record-form">${controls}<p class="form-error" role="alert"></p><div class="dialog-actions"><button type="button" class="secondary-btn" data-close>Cancel</button><button class="blue-btn" type="submit">Save ${singular[editKind]}</button></div></form>`);
}
async function detail(id) {
  const detailKind = kind;
  const [result, history] = await Promise.all([api(`/${detailKind}/${id}`), api(`/${detailKind}/${id}/activity`)]);
  if (kind !== detailKind || !actor) return;
  const record = result.data; dialogContext = { kind: detailKind, record };
  for (const url of photoUrls) URL.revokeObjectURL(url); photoUrls = [];
  const writable = detailKind === 'vehicles' ? manager() : canWriteRecords();
  const fields = Object.entries(record).filter(([key, value]) => !['organization_id', 'id', 'version', 'notes', 'media', 'archived_at', 'customer_id', 'vehicle_id', 'interested_vehicle_id', 'assigned_user_id'].includes(key) && typeof value !== 'object');
  if (record.customer) fields.unshift(['Customer', fullName(record.customer)]);
  if (record.vehicle || record.interested_vehicle) fields.unshift(['Interested vehicle', vehicleName(record.vehicle || record.interested_vehicle)]);
  if (record.assigned_user) fields.push(['Assigned salesperson', record.assigned_user.name]);
  let actions = '';
  let extra = '';
  if (detailKind === 'customers') {
    const candidates = record.duplicate_candidates || [];
    extra = `${candidates.length ? `<h3>Possible matching customers</h3><p>Review the shared contact details before following up.</p><ul>${candidates.map(c => `<li>${esc(fullName(c))}</li>`).join('')}</ul>` : ''}<h3>Notes</h3>${record.notes.length ? record.notes.map(note => `<div class="note">${note.is_pinned ? '📌 ' : ''}${esc(note.note_text)}<small>${esc(note.author_name || 'Unknown author')} · ${esc(formatDateTime(note.created_at))}</small></div>`).join('') : '<p class="muted">No notes yet.</p>'}${writable ? '<form id="note-form"><label>Add a note<textarea name="note_text" required maxlength="10000"></textarea></label><label><input type="checkbox" name="is_pinned">Pin note</label><p class="form-error" role="alert"></p><button class="blue-btn">Add note</button></form>' : ''}<p><a href="#leads?customer_id=${record.id}">View all ${record.lead_count} linked leads</a></p>`;
  } else if (detailKind === 'vehicles') {
    extra = `<h3>Photos (${record.media.length}/10)</h3><div id="photos" class="photos"></div>${writable ? '<form id="photo-form"><label>JPEG or PNG · up to 10 MB<input name="file" type="file" accept="image/jpeg,image/png" required></label><p class="form-error" role="alert"></p><button class="blue-btn">Upload photo</button></form>' : ''}`;
    actions = `<div class="vehicle-actions">
      ${record.status !== 'available' ? '' : `<div class="action-group"><h3>Customer inquiry</h3><div class="action-buttons">
        <a class="secondary-btn" href="#inquiry?vehicle_id=${record.id}" target="_blank" rel="noopener">Preview customer inquiry</a>
        <button type="button" class="secondary-btn" data-action="copy-inquiry-link" data-id="${record.id}">Copy inquiry link</button>
      </div></div>`}
      <div class="action-group"><h3>Staff follow-up</h3><div class="action-buttons">
        <a class="secondary-btn" href="#leads?vehicle_id=${record.id}">View linked leads</a>
        <button class="blue-btn" type="button" data-action="start-conversation" data-id="${record.id}">Start conversation</button>
      </div></div></div>`;
  }
  const renderFields = pairs => `<dl class="record-fields">${pairs.map(([key, value]) => `<div><dt>${esc(title(key))}</dt><dd>${esc(activityValue(key, value))}</dd></div>`).join('')}</dl>`;
  let facts;
  if (detailKind === 'vehicles') {
    const main = ['stock_number', 'vin', 'status', 'list_price', 'mileage', 'location'];
    facts = renderFields(main.map(key => [key, record[key]]))
      + `<details class="vehicle-more"><summary>More vehicle details</summary>${renderFields(fields.filter(([key]) => !main.includes(key)))}</details>`;
  } else facts = renderFields(fields);
  showDialog(detailKind === 'vehicles' ? vehicleName(record) : detailKind === 'customers' ? fullName(record) : 'Lead details', `${actions}${facts}${extra}${activityTimeline(history.data, detailKind)}`);
  if (detailKind === 'vehicles') await loadVehiclePhotos(id, record, writable);
}
