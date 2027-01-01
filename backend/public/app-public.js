'use strict';
const acceptParams = () => {
  const [path, query] = location.hash.slice(1).split('?');
  return path === 'accept' ? new URLSearchParams(query || '') : null;
};
const inquiryParams = () => {
  const [path, query] = location.hash.slice(1).split('?');
  return path === 'inquiry' ? new URLSearchParams(query || '') : null;
};
let catalogRequest = 0;
function renderCatalogInquiries() {
  const box = $('#catalog-inquiries');
  if (!box) return;
  const items = window.DealerCustomerChat?.listSavedConversations?.() || [];
  if (!items.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  const statusBadge = status => status === 'closed'
    ? '<span class="badge gray">Closed</span>'
    : status === 'replied'
      ? '<span class="badge green">Replied</span>'
      : '<span class="badge blue">Open</span>';
  box.hidden = false;
  box.innerHTML = `<div class="catalog-inquiries-head"><h2>My inquiries / 我的咨询</h2><span class="muted">${items.length} saved in this browser</span></div>
    <ul class="catalog-inquiries-list">${items.map(item => `<li>
      <div class="catalog-inquiry-copy"><strong>${esc(item.vehicle_name || 'Vehicle inquiry')}</strong> ${statusBadge(item.status)}${item.last_message ? `<p class="muted">${esc(item.last_message)}</p>` : ''}</div>
      <a class="secondary-btn compact" href="#inquiry?token=${encodeURIComponent(item.token)}">Continue chat</a>
    </li>`).join('')}</ul>`;
}
async function showCatalog(params) {
  stopInboxPolling(); window.DealerCustomerChat?.stop?.();
  const request = ++catalogRequest;
  if ($('#editor').open) closeDialog();
  $('#workspace').hidden = true; $('#accept').hidden = true; $('#inquiry').hidden = true; $('#login').hidden = true;
  $('#catalog').hidden = false;
  renderCatalogInquiries();
  const results = $('#catalog-results');
  const pages = $('#catalog-pages');
  pages.hidden = true;
  results.innerHTML = '<p class="muted">Loading vehicles…</p>';
  const page = Number(params.get('page') || 1);
  try {
    const { data, meta } = await api(`/public/vehicles?page=${Number.isInteger(page) && page > 0 ? page : 1}`);
    if (request !== catalogRequest || $('#catalog').hidden) return;
    if (meta.page > Math.max(1, meta.total_pages)) {
      location.replace(`#browse?page=${Math.max(1, meta.total_pages)}`);
      return;
    }
    results.innerHTML = data.length ? `<ul class="catalog-list">${data.map(vehicle => {
      const details = [mileageLabel(vehicle.mileage), vehicle.body_type, vehicle.fuel_type].filter(Boolean);
      return `<li><div><h2>${esc(vehicleName(vehicle))}</h2><p class="muted">${esc(details.join(' · '))}</p></div>
        <strong class="catalog-price">${esc(money(vehicle.list_price))}</strong>
        <a class="secondary-btn" href="#inquiry?vehicle_id=${encodeURIComponent(vehicle.id)}" aria-label="View ${esc(vehicleName(vehicle))} and ask a question">View &amp; inquire</a></li>`;
    }).join('')}</ul>` : '<p class="empty">There are no available vehicles at the moment.</p>';
    if (meta.total_pages > 1) {
      pages.innerHTML = `${meta.page > 1 ? `<a href="#browse?page=${meta.page - 1}">Previous</a>` : ''}
        <span>Page ${meta.page} of ${meta.total_pages}</span>
        ${meta.page < meta.total_pages ? `<a href="#browse?page=${meta.page + 1}">Next</a>` : ''}`;
      pages.hidden = false;
    }
  } catch (error) {
    if (request !== catalogRequest || $('#catalog').hidden) return;
    results.innerHTML = '<p class="empty">Unable to load available vehicles. <button type="button" class="secondary-btn">Try again</button></p>';
    results.querySelector('button').addEventListener('click', () => showCatalog(params));
  }
}
function showAccept(params) {
  stopInboxPolling(); window.DealerCustomerChat?.stop?.();
  closeDialog();
  $('#login').hidden = true; $('#workspace').hidden = true; $('#inquiry').hidden = true; $('#accept').hidden = false;
  $('#accept-form').elements.token.value = params.get('token') || '';
  $('#accept-form').elements.name.focus();
}
function currentInquiry(submissionId) {
  return inquiryParams() !== null && $('#inquiry-form').elements.submission_id.value === submissionId;
}
async function showInquiry(params) {
  stopInboxPolling(); window.DealerCustomerChat?.stop?.();
  closeDialog();
  $('#login').hidden = true; $('#accept').hidden = true; $('#workspace').hidden = true; $('#inquiry').hidden = false;
  const inquiryToken = params.get('token') || '';
  if (inquiryToken && window.DealerCustomerChat?.open) {
    await window.DealerCustomerChat.open(inquiryToken);
    return;
  }
  const composeView = $('#inquiry-compose-view');
  const chatView = $('#inquiry-chat');
  if (composeView) composeView.hidden = false;
  if (chatView) chatView.hidden = true;
  const vehicleId = params.get('vehicle_id') || '';
  const resumeBanner = $('#inquiry-resume-banner');
  if (resumeBanner) {
    const existing = !params.get('fresh') && window.DealerCustomerChat?.getTokenForVehicle?.(vehicleId);
    if (existing?.token) {
      resumeBanner.hidden = false;
      resumeBanner.innerHTML = `<span>You already have an active conversation for this vehicle${existing.reference ? ` (Ref: ${esc(existing.reference)})` : ''}.</span><a class="secondary-btn compact" href="#inquiry?token=${encodeURIComponent(existing.token)}">Continue your existing conversation / 继续之前的对话</a>`;
    } else {
      resumeBanner.hidden = true;
      resumeBanner.innerHTML = '';
    }
  }
  const form = $('#inquiry-form');
  const success = $('#inquiry-success');
  form.reset();
  form.elements.vehicle_id.value = vehicleId;
  const submissionId = uuid();
  form.elements.submission_id.value = submissionId;
  form.querySelector('[type="submit"]').disabled = false;
  form.hidden = false;
  success.hidden = true;
  form.querySelector('.form-error').textContent = '';
  const summary = $('#inquiry-vehicle');
  summary.innerHTML = '<p class="muted">Loading vehicle…</p>';
  if (!vehicleId) {
    summary.innerHTML = '<p class="empty">This inquiry link is missing a vehicle.</p>';
    form.hidden = true;
    return;
  }
  try {
    const result = await api(`/public/vehicles/${encodeURIComponent(vehicleId)}`);
    if (!currentInquiry(submissionId)) return;
    const vehicle = result.data;
    summary.innerHTML = `<span class="vehicle-title">${esc(vehicleName(vehicle))}</span><span class="sub">${esc([money(vehicle.list_price), mileageLabel(vehicle.mileage), title(vehicle.status)].filter(Boolean).join(' · '))}</span><p class="muted">${esc(vehicle.description || 'Ask our team about this vehicle.')}</p>`;
  } catch (error) {
    if (!currentInquiry(submissionId)) return;
    summary.innerHTML = '<p class="empty">This inquiry link is invalid or the vehicle is no longer available.</p>';
    form.hidden = true;
    notify(error.message, true);
  }
}
async function start() {
  const session = token;
  const result = await api('/me');
  if (session !== token) return;
  actor = result.data?.user || result.data;
  syncSalesLanguageSelect();
  if (['browse', 'inquiry', 'accept'].includes(location.hash.slice(1).split('?')[0])) return;
  if (location.hash === '#login') history.replaceState(null, '', `${location.pathname}#vehicles`);
  $('#login').hidden = true; $('#accept').hidden = true; $('#inquiry').hidden = true; $('#workspace').hidden = false;
  $('#user-label').innerHTML = `<strong>${esc(actor.name)}</strong><span class="user-role">${esc(roleLabel(actor.role))}</span><span class="user-email">${esc(actor.email)}</span>`;
  $('#users-nav').hidden = !manager();
  await route();
}
$('#login-form').addEventListener('submit', async event => {
  event.preventDefault(); const button = event.submitter; button.disabled = true;
  try { const result = await api('/auth/login', { method: 'POST', data: Object.fromEntries(new FormData(event.target)) }); token = result.data.access_token; sessionStorage.setItem('dealer-token', token); $('#notice').hidden = true; await start(); }
  catch (error) { notify(error.message, true); } finally { button.disabled = false; }
});
$('#accept-form').addEventListener('submit', async event => {
  event.preventDefault(); const button = event.submitter; button.disabled = true;
  try {
    const result = await api('/auth/accept-invitation', { method: 'POST', data: Object.fromEntries(new FormData(event.target)) });
    token = result.data.access_token; sessionStorage.setItem('dealer-token', token); $('#accept').hidden = true; $('#notice').hidden = true;
    history.replaceState(null, '', `${location.pathname}#vehicles`); await start();
  } catch (error) { notify(error.message, true); } finally { button.disabled = false; }
});
$('#inquiry-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target;
  const errorArea = form.querySelector('.form-error');
  errorArea.textContent = '';
  const data = Object.fromEntries(new FormData(form));
  data.consent = form.elements.consent.checked;
  if (!data.email && !data.phone) { errorArea.textContent = 'Enter an email or phone number.'; return; }
  if (data.preferred_contact === 'email' && !data.email) { errorArea.textContent = 'Enter an email for your preferred contact.'; return; }
  if (data.preferred_contact === 'phone' && !data.phone) { errorArea.textContent = 'Enter a phone number for your preferred contact.'; return; }
  const button = event.submitter;
  button.disabled = true;
  try {
    const result = await api('/public/inquiries', { method: 'POST', data });
    if (!currentInquiry(data.submission_id)) return;
    if (result.data?.inquiry_token && window.DealerCustomerChat?.open) {
      window.DealerCustomerChat.saveToken(result.data.inquiry_token, data.vehicle_id, result.data.reference, {
        vehicle_name: vehicleName(result.data.vehicle) || 'Vehicle inquiry',
        last_message: String(data.question || '').slice(0, 100),
        status: 'open',
      });
      if (typeof history !== 'undefined') {
        history.replaceState(null, '', `${location.pathname}#inquiry?token=${encodeURIComponent(result.data.inquiry_token)}`);
      }
      await window.DealerCustomerChat.open(result.data.inquiry_token, { initialData: result.data, initialQuestion: data.question });
      return;
    }
    form.hidden = true;
    const success = $('#inquiry-success');
    success.hidden = false;
    success.innerHTML = `<h2>Thank you, ${esc(data.name.trim())}</h2><p>We received your question. Reference: <strong>${esc(result.data.reference)}</strong>.</p><p class="muted">Our team will follow up using your preferred contact. This does not confirm availability or an appointment.</p>`;
  } catch (error) { if (currentInquiry(data.submission_id)) errorArea.textContent = error.message; }
  finally { if (currentInquiry(data.submission_id)) button.disabled = false; }
});
$('#logout').addEventListener('click', signOut);
