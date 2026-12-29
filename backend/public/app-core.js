'use strict';
const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const title = value => String(value ?? '').replaceAll('_', ' ').replace(/\b\w/g, ch => ch.toUpperCase());
const money = value => Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const formatDate = value => {
  if (!value) return '—';
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [year, month, day] = text.split('-').map(Number);
    return new Date(year, month - 1, day).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }
  return new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};
const formatTime = value => value ? new Date(value).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '';
const formatDateTime = value => value ? new Date(value).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
const displayValue = (key, value) => {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}T/.test(value)) return formatDateTime(value);
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return formatDate(value);
  }
  return value;
};
const mileageLabel = value => Number.isFinite(value) ? `${value.toLocaleString()} mi` : 'Mileage unknown';
const fullName = row => [row?.first_name, row?.last_name].filter(Boolean).join(' ');
const vehicleName = row => row ? [row.year, row.make, row.model, row.trim].filter(Boolean).join(' ') : '—';
const conversationName = conversation => conversation.inquiry_name || fullName(conversation.customer) || 'Unknown customer';
const initials = row => `${row?.first_name?.[0] || ''}${row?.last_name?.[0] || ''}`.toUpperCase() || '?';
const nameInitials = name => String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]).join('').toUpperCase() || '?';
const avatarTone = value => ['av-blue', 'av-pink', 'av-green', 'av-img'][Math.abs([...String(value || '')].reduce((sum, ch) => sum + ch.charCodeAt(0), 0)) % 4];
const statuses = { vehicles: ['draft', 'available', 'pending', 'reserved', 'in_transit', 'sold'], customers: ['new', 'contacted', 'qualified', 'appointment', 'won', 'lost'], leads: ['new', 'working', 'qualified', 'won', 'lost'] };
const moduleNames = { vehicles: 'Inventory', customers: 'Customers', leads: 'Leads', conversations: 'Conversations', users: 'Users' };
const singular = { vehicles: 'vehicle', customers: 'customer', leads: 'lead', users: 'user' };
const vehicleMakes = ['Acura','Audi','BMW','Buick','Cadillac','Chevrolet','Chrysler','Dodge','Ferrari','Fiat','Ford','Genesis','GMC','Honda','Hummer','Hyundai','Infiniti','Isuzu','Jaguar','Jeep','Kia','Land Rover','Lexus','Lincoln','Lotus','Lucid','Maserati','Mazda','McLaren','Mercedes-Benz','MG','MINI','Mitsubishi','Nissan','Other','Pagani','Porsche','Ram','Rivian','Rolls-Royce','Subaru','Suzuki','Tesla','Toyota','Volkswagen','Volvo'];
const transmissions = ['Automatic', 'Manual', 'CVT', 'eCVT', 'Other', 'Unknown'];
const drivetrains = ['FWD', 'RWD', 'AWD', '4WD', 'Unknown'];
const bodyTypes = ['Sedan', 'SUV', 'Truck', 'Coupe', 'Hatchback', 'Van / Minivan', 'Convertible'];
const mileageSources = ['CARFAX', 'Dealer', 'Other', 'Unknown'];
const hybridBatteryStatuses = [['unknown', 'Unknown'], ['inspected_good', 'Inspected — good condition'], ['needs_attention', 'Needs attention'], ['replaced', 'Replaced']];
const smogStatuses = [['unknown', 'Unknown'], ['passed', 'Passed'], ['not_passed', 'Not passed']];
const acStatuses = [['unknown', 'Unknown'], ['works', 'Works / blows cold'], ['not_working', 'Not working / needs attention']];
const userRoles = ['owner', 'manager', 'sales', 'bdc'];
const userStatuses = ['invited', 'active', 'disabled'];
const roleLabel = role => ({ owner: 'Owner', manager: 'Manager', sales: 'Sales Rep', bdc: 'BDC' })[role] || title(role);
const roleBadge = role => `<span class="badge ${({ owner: 'purple', manager: 'blue', sales: 'green', bdc: 'gray' })[role] || 'blue'}">${esc(roleLabel(role))}</span>`;
const badgeTone = { available: 'green', won: 'green', active: 'green', open: 'green', qualified: 'blue', invited: 'blue', contacted: 'blue', appointment: 'blue', new: 'blue', reserved: 'blue', pending: 'orange', working: 'orange', in_transit: 'orange', high: 'red', normal: 'blue', low: 'gray', lost: 'gray', sold: 'gray', disabled: 'gray', draft: 'gray', closed: 'gray' };
const badge = status => `<span class="badge ${badgeTone[status] || 'blue'}">${esc(title(status))}</span>`;
const manager = () => ['owner', 'manager'].includes(actor?.role);
const canWriteRecords = () => ['owner', 'manager', 'sales', 'bdc'].includes(actor?.role);
let token = sessionStorage.getItem('dealer-token');
let actor, kind = 'vehicles', page = 1, totalPages = 0, rows = [], filters = {}, generation = 0, photoUrls = [];
let dialogContext;
const thumbnailUrls = new Set();
function clearThumbnails() {
  for (const url of thumbnailUrls) URL.revokeObjectURL(url);
  thumbnailUrls.clear();
}
async function loadThumbnail(img) {
  try {
    const blob = await api(img.dataset.photo, { raw: true });
    if (!img.isConnected || !actor || kind !== 'vehicles') return;
    const url = URL.createObjectURL(blob);
    thumbnailUrls.add(url);
    img.src = url;
  } catch { if (img.isConnected) img.alt = 'Photo unavailable'; }
}
const conversationState = { items: [], selectedId: null, detail: null, page: 1, totalPages: 1, total: 0, filter: 'all', search: '', channel: '', assignee: '', counts: { total: 0, open: 0, closed: 0, unread: 0 }, users: null };
const replyDrafts = new Map();
let threadRequest = 0, listRequest = 0, inboxPollTimer = null;
const langTag = lang => lang === 'zh' ? '中文' : lang === 'en' ? 'EN' : String(lang || '').toUpperCase();
const langName = lang => lang === 'zh' ? '中文' : lang === 'en' ? 'English' : title(lang || 'en');
function draftFor(id) {
  if (!replyDrafts.has(id)) replyDrafts.set(id, { body: '', ai: null, aiHidden: false, aiUsed: false, sendKey: null, sending: false, generating: false });
  return replyDrafts.get(id);
}
function stopInboxPolling() {
  if (inboxPollTimer && typeof clearInterval === 'function') clearInterval(inboxPollTimer);
  inboxPollTimer = null;
}
function startInboxPolling() {
  stopInboxPolling();
  if (typeof setInterval !== 'function') return;
  inboxPollTimer = setInterval(() => {
    if (kind !== 'conversations' || !actor || document.visibilityState === 'hidden') return;
    if (conversationState.selectedId) refreshOpenConversation().catch(() => {});
    refreshConversationList().catch(() => {});
  }, 5000);
}
function syncSalesLanguageSelect() {
  const select = $('#sales-language-select');
  if (!select) return;
  select.value = actor?.preferred_language === 'zh' ? 'zh' : 'en';
}
const uuid = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;

let noticeTimer;
function notify(message, error = false) {
  const notice = $('#notice');
  notice.textContent = message;
  notice.classList.toggle('error', error);
  notice.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.hidden = true; }, error ? 8000 : 4000);
}
$('#notice').addEventListener('click', () => {
  clearTimeout(noticeTimer);
  $('#notice').hidden = true;
});
async function api(path, { method = 'GET', data, version, form, raw = false, idempotencyKey } = {}) {
  const headers = {};
  if (token && !path.startsWith('/public/')) headers.Authorization = `Bearer ${token}`;
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  if (version !== undefined) headers['If-Match'] = String(version);
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  let response;
  try { response = await fetch(`/api/v1${path}`, { method, headers, body: form || (data === undefined ? undefined : JSON.stringify(data)) }); }
  catch { throw new Error('Cannot reach the server. Check the connection and try again.'); }
  if (response.status === 204) return {};
  if (raw && response.ok) return response.blob();
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== '/auth/login' && headers.Authorization === `Bearer ${token}`) signOut();
    const error = new Error([result.error.message, ...Object.entries(result.error.field_errors || {}).map(([key, value]) => `${title(key)}: ${value}`)].join('\n'));
    error.code = result.error.code; error.candidates = result.error.duplicate_candidates; throw error;
  }
  return result;
}
function signOut() {
  clearThumbnails(); stopInboxPolling(); window.DealerCustomerChat?.stop?.();
  generation++; token = null; actor = null; sessionStorage?.removeItem?.('dealer-token');
  conversationState.items = []; conversationState.selectedId = null; conversationState.detail = null; replyDrafts.clear(); threadRequest++; listRequest++; $('#message-input').value = ''; conversationState.users = null; conversationState.filter = 'all'; conversationState.search = '';
  closeDialog(); $('#catalog').hidden = true; $('#workspace').hidden = true; $('#accept').hidden = true; $('#inquiry').hidden = true; $('#login').hidden = false; $('#login-form').elements.password.value = '';
}
function selectOptions(values, selected, blank = '') {
  return `${blank ? `<option value="">${esc(blank)}</option>` : ''}${values.map(value => { const [key, label] = Array.isArray(value) ? value : [value, title(value)]; return `<option value="${esc(key)}" ${key === selected ? 'selected' : ''}>${esc(label)}</option>`; }).join('')}`;
}
function filterField(name, label, values) {
  const control = values
    ? `<select id="${name}" name="${name}">${selectOptions(values, filters[name], 'All')}</select>`
    : `<input id="${name}" name="${name}" value="${esc(filters[name])}" ${name.startsWith('price_') ? 'type="number" min="0" step="0.01"' : ''}>`;
  return `<div class="filter-field"><label for="${name}">${label}</label>${control}</div>`;
}
function closeDialog() { $('#editor').close(); for (const url of photoUrls) URL.revokeObjectURL(url); photoUrls = []; }
$('#editor').addEventListener('close', () => { for (const url of photoUrls) URL.revokeObjectURL(url); photoUrls = []; });
function showDialog(heading, content) {
  $('#dialog-content').innerHTML = `<header class="dialog-header"><h2 id="dialog-title">${esc(heading)}</h2><button class="secondary-btn" data-close aria-label="Close dialog">Close</button></header>${content}`;
  if (!$('#editor').open) $('#editor').showModal();
}
$('#editor').addEventListener('click', event => { if (event.target.closest('[data-close]')) closeDialog(); });
$('#editor').addEventListener('invalid', event => {
  const section = event.target.closest('details');
  if (section) section.open = true;
}, true);
async function choices(type, filter = '') {
  const records = []; let number = 1;
  do { const result = await api(`/${type}?page_size=100&page=${number}${filter}`); records.push(...result.data); if (number >= result.meta.total_pages) break; number++; } while (true);
  return records;
}
const field = (name, label, type = 'text', required = false, options) => ({ name, label, type, required, options });
async function loadConversationUsers() {
  if (!manager() || conversationState.users) return;
  const user = actor;
  const users = await choices('users', '&status=active');
  if (actor === user) conversationState.users = users;
}
function renderConversationContext() {
  const c = conversationState.detail;
  if (!c) { $('#conversation-context').innerHTML = '<p class="empty">Customer and vehicle context appears here.</p>'; return; }
  const customer = c.customer;
  const vehicle = c.vehicle;
  const lead = c.lead;
  const name = fullName(customer) || 'Unknown customer';
  const users = [...(conversationState.users || [])];
  if (c.assigned_user && !users.some(user => user.id === c.assigned_user.id)) users.push(c.assigned_user);
  const assignee = manager()
    ? `<select id="conversation-assignee"><option value="">Unassigned</option>${users.map(user => `<option value="${user.id}" ${user.id === c.assigned_user_id ? 'selected' : ''}>${esc(user.name)} · ${esc(roleLabel(user.role))}</option>`).join('')}</select>`
    : `<strong>${esc(c.assigned_user?.name || 'Unassigned')}</strong>`;
  const vehicleBlock = vehicle
    ? `<div class="vehicle-summary"><div class="vehicle-placeholder">${esc(vehicle.make || 'Vehicle')}<br>${esc(vehicle.model || '')}</div><div><strong>${esc(vehicleName(vehicle))}</strong><b>${money(vehicle.list_price)}</b><small>${mileageLabel(vehicle.mileage)}</small><small>${badge(vehicle.status)}</small></div></div>`
    : '<p class="muted">No vehicle linked. Link a vehicle to use AI replies.</p>';
  const leadBlock = lead
    ? `<div><strong>${esc(title(lead.status))}</strong> · ${esc(title(lead.priority || 'normal'))}</div><div class="sub">${esc(lead.source || '—')} · ${lead.assigned_user_id ? 'Assigned' : 'Unassigned'}</div><p><a class="details-link" href="#leads?customer_id=${encodeURIComponent(customer?.id || '')}">Open customer leads</a></p>`
    : '<p class="muted">No linked lead.</p>';
  $('#conversation-context').innerHTML = `<h2>Customer Details</h2>
    <div class="customer-profile-row"><span class="large-avatar ${avatarTone(customer?.id || name)}">${esc(initials(customer))}</span><div><h3>${esc(name)}</h3><small>${esc(customer?.phone || '—')}</small><small>${esc(customer?.email || '—')}</small>${customer?.do_not_contact ? '<small class="do-not-contact">Do not contact</small>' : ''}</div></div>
    <div class="customer-info-block"><label>Preferred contact</label><strong>${esc(title(customer?.preferred_contact) || 'Unspecified')}</strong></div>
    <div class="customer-info-block"><label>Language</label><strong>${esc(title(customer?.preferred_language || 'en'))}</strong></div>
    <div class="customer-info-block"><label>Lead source</label><strong>${esc(customer?.lead_source || '—')}</strong></div>
    <div class="customer-info-block"><h3>Interested Vehicle</h3>${vehicleBlock}</div>
    <div class="customer-info-block"><h3>Lead</h3>${leadBlock}</div>
    <div class="customer-info-block"><label>Conversation</label><div>${badge(c.status)}</div><div class="sub">Channel: ${esc(title(c.channel))} · Customer: ${esc(langName(c.customer_language || 'en'))}${c.sales_language ? ` · Sales: ${esc(langName(c.sales_language))}` : ''}</div></div>
    <div class="customer-info-block"><label>Assigned to</label><div class="conversation-context-actions">${assignee}</div></div>
    <div class="customer-info-block"><h3>AI policy</h3><p class="muted">Assist mode only. Every AI draft requires staff review before sending.</p></div>`;
}
async function changeConversationAssignee(value) {
  const c = conversationState.detail;
  if (!c) return;
  try {
    await api(`/conversations/${c.id}`, { method: 'PATCH', version: c.version, data: { assigned_user_id: value || null } });
    if (conversationState.detail?.id === c.id) await openConversation(c.id);
    await refreshConversationList();
    notify('Assignment updated.');
  } catch (error) { notify(error.message, true); renderConversationContext(); }
}
