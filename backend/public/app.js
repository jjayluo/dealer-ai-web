'use strict';
function showConversationView() {
  kind = 'conversations';
  $('#page-title').textContent = 'Conversations';
  $('#description').textContent = 'Review inquiries and record replies.';
  $('#add').hidden = true;
  $('#standard-view').hidden = true;
  $('#conversation-view').hidden = false;
  document.querySelectorAll('nav a').forEach(link => link.classList.toggle('active', link.hash === '#conversations'));
  if (location.hash.split('?')[0] !== '#conversations') history.replaceState(null, '', `${location.pathname}#conversations`);
  startInboxPolling();
}
async function route() {
  if (!actor) return;
  generation++; threadRequest++; listRequest++; clearThumbnails();
  window.DealerCustomerChat?.stop?.();
  closeDialog();
  const [module, query] = location.hash.slice(1).split('?');
  if (module !== 'conversations') stopInboxPolling();
  const params = new URLSearchParams(query || '');
  $('#list-search').value = params.get('q') || '';
  $('#list-search').placeholder = `Search ${(moduleNames[module] || 'Inventory').toLowerCase()}`;
  $('#standard-view').hidden = false;
  $('#conversation-view').hidden = true;
  if (module === 'users') {
    if (!manager()) { location.hash = '#vehicles'; return; }
    kind = 'users';
    page = Math.max(1, Number(params.get('page')) || 1); params.delete('page'); filters = Object.fromEntries(params);
    $('#page-title').textContent = 'Users'; $('#add').textContent = '+ Invite user'; $('#add').hidden = false;
    $('#description').textContent = 'Manage staff roles, invitations and account status.';
    document.querySelectorAll('nav a').forEach(link => link.classList.toggle('active', link.hash === '#users'));
    $('#filters').innerHTML = `<div class="filter-grid">${filterField('role', 'Role', userRoles.map(role => [role, roleLabel(role)])) + filterField('status', 'Status', userStatuses)}<button class="filter-btn" type="submit">Apply filters</button><button class="filter-btn" type="button" id="reset">Reset</button></div>`;
    await loadUsers();
    return;
  }
  if (module === 'conversations') {
    conversationState.search = params.get('q') || '';
    conversationState.channel = params.get('channel') || '';
    conversationState.assignee = params.get('assignee') || '';
    conversationState.filter = params.get('filter') || 'all';
    conversationState.page = Math.max(1, Number(params.get('page')) || 1);
    $('#conversation-search').value = conversationState.search;
    $('#channel-filter').value = conversationState.channel;
    showConversationView();
    await loadConversations();
    return;
  }
  kind = Object.hasOwn(moduleNames, module) ? module : 'vehicles';
  page = Math.max(1, Number(params.get('page')) || 1); params.delete('page'); filters = Object.fromEntries(params);
  $('#page-title').textContent = moduleNames[kind]; $('#add').textContent = `+ Add ${singular[kind]}`;
  $('#add').hidden = kind === 'vehicles' ? !manager() : !canWriteRecords();
  $('#description').textContent = { vehicles: 'Manage vehicles, pricing and availability.', customers: 'Keep customer identity, interests and notes together.', leads: 'Track purchase opportunities and their next stage.' }[kind];
  document.querySelectorAll('nav a').forEach(link => link.classList.toggle('active', link.hash === `#${kind}`));
  const moreFilters = kind === 'vehicles'
    ? filterField('model', 'Model') + filterField('year', 'Year') + filterField('body_type', 'Body type', bodyTypes) + filterField('price_min', 'Min price') + filterField('price_max', 'Max price')
    : '';
  const advancedActive = ['model', 'year', 'body_type', 'price_min', 'price_max'].some(key => filters[key]);
  const commonFilters = filterField('status', 'Status', statuses[kind])
    + (kind === 'vehicles' ? filterField('make', 'Make', vehicleMakes) : filterField('source', 'Source'))
    + (kind === 'leads' ? filterField('priority', 'Priority', ['low', 'normal', 'high']) : '');
  $('#filters').innerHTML = `<div class="filter-grid">${commonFilters}<button class="filter-btn" type="submit">Apply</button><button class="filter-btn" type="button" id="reset">Reset</button></div>
    ${moreFilters ? `<details class="extra-filters" ${advancedActive ? 'open' : ''}><summary>More filters</summary><div class="filter-grid">${moreFilters}</div></details>` : ''}`;
  await load();
}
function navigate(nextFilters = filters, nextPage = 1) {
  const params = new URLSearchParams(nextFilters); params.set('page', nextPage);
  const hash = `#${kind}?${params}`;
  if (location.hash === hash) (kind === 'users' ? loadUsers() : load()); else location.hash = hash;
}
function renderLocation() {
  const [path, query] = location.hash.slice(1).split('?');
  if (path === 'browse' || (!path && !token)) { showCatalog(new URLSearchParams(query)); return; }
  $('#catalog').hidden = true;
  const accept = acceptParams();
  if (accept !== null) { showAccept(accept); return; }
  const inquiry = inquiryParams();
  if (inquiry !== null) { showInquiry(inquiry); return; }
  $('#accept').hidden = true; $('#inquiry').hidden = true;
  window.DealerCustomerChat?.stop?.();
  if (actor) {
    $('#login').hidden = true; $('#workspace').hidden = false;
    route().catch(error => notify(error.message, true));
  } else if (token) start().catch(error => { signOut(); notify(error.message, true); });
  else { stopInboxPolling(); $('#workspace').hidden = true; $('#login').hidden = false; }
}
let conversationSearchTimer;
function navigateInbox(page = 1) {
  const params = new URLSearchParams();
  if ($('#conversation-search').value.trim()) params.set('q', $('#conversation-search').value.trim());
  if ($('#channel-filter').value) params.set('channel', $('#channel-filter').value);
  if ($('#assignee-filter').value) params.set('assignee', $('#assignee-filter').value);
  if (conversationState.filter !== 'all') params.set('filter', conversationState.filter);
  if (page > 1) params.set('page', page);
  location.hash = params.size ? `conversations?${params}` : 'conversations';
}
function boot() {
  $('#filters').addEventListener('submit', event => { event.preventDefault(); navigate(Object.fromEntries([...new FormData(event.target)].filter(([, value]) => value.trim()))); });
  $('#filters').addEventListener('click', event => { if (event.target.id === 'reset') navigate({}); });
  $('#previous').addEventListener('click', () => navigate(filters, page - 1));
  $('#next').addEventListener('click', () => navigate(filters, page + 1));
  window.addEventListener('hashchange', renderLocation);
  $('#add').addEventListener('click', () => {
    if (kind === 'users') { inviteUser(); return; }
    edit().catch(error => notify(error.message, true));
  });
  $('#results').addEventListener('click', async event => {
    const button = event.target.closest('button[data-action]'); if (!button) return;
    button.disabled = true;
    try {
      if (kind === 'users') {
        if (button.dataset.action === 'retry') await loadUsers();
        else if (button.dataset.action === 'edit-user') await editUser(button.dataset.id);
        else if (button.dataset.action === 'revoke-invite') {
          if (confirm('Revoke this invitation? The invited account will be disabled.')) {
            await api(`/users/invitations/${button.dataset.id}`, { method: 'DELETE' });
            notify('Invitation revoked.'); await loadUsers();
          }
        }
        return;
      }
      if (button.dataset.action === 'retry') await load();
      else if (button.dataset.action === 'view') await detail(button.dataset.id);
      else if (button.dataset.action === 'edit') await edit(button.dataset.id);
      else if (button.dataset.action === 'archive') {
        const row = rows.find(r => r.id === button.dataset.id);
        if (confirm(`Archive this ${singular[kind]}? It will leave active lists; its history will be retained.`)) { await api(`/${kind}/${row.id}`, { method: 'DELETE', version: row.version }); notify('Record archived.'); await load(); }
      }
    } catch (error) { notify(error.message, true); } finally { button.disabled = false; }
  });
  $('#new-conversation').addEventListener('click', () => { newConversationForm().catch(error => notify(error.message, true)); });
  $('#conversation-search').addEventListener('input', () => {
    clearTimeout(conversationSearchTimer);
    conversationSearchTimer = setTimeout(() => { if (kind === 'conversations') navigateInbox(); }, 250);
  });
  for (const selector of ['#channel-filter', '#assignee-filter']) $(selector).addEventListener('change', () => navigateInbox());
  $('#conversation-tabs').addEventListener('click', event => {
    const tab = event.target.closest('[data-filter]');
    if (!tab) return;
    conversationState.filter = tab.dataset.filter;
    navigateInbox();
  });
  $('#conversation-list').addEventListener('click', event => {
    const item = event.target.closest('[data-conversation-id]');
    if (item) openConversation(item.dataset.conversationId);
  });
  $('#conversation-pagination').addEventListener('click', event => {
    const button = event.target.closest('[data-conv-page]');
    if (!button || button.disabled) return;
    navigateInbox(Number(button.dataset.convPage));
  });
  $('#conversation-actions').addEventListener('click', event => {
    if (event.target.closest('#refresh-conversation')) refreshOpenConversation({ manual: true });
    else if (event.target.closest('#toggle-conversation')) toggleConversation();
  });
  $('#ai-suggestion-panel').addEventListener('click', event => {
    const button = event.target.closest('[data-ai]');
    if (!button) return;
    if (button.dataset.ai === 'regenerate') { requestAiSuggestion(); return; }
    const draft = conversationState.detail && draftFor(conversationState.detail.id);
    if (button.dataset.ai === 'dismiss') {
      if (draft) draft.aiHidden = true;
      $('#ai-suggestion-panel').hidden = true;
      return;
    }
    const ai = draft?.ai;
    if (!ai || $('#message-input').disabled) return;
    const input = $('#message-input');
    input.value = ai.draft;
    input.focus?.();
    draft.body = ai.draft; draft.aiUsed = true; draft.sendKey = null;
    const hasTranslation = typeof ai.sales_translation === 'string' && ai.sales_translation.trim().length > 0;
    if (!hasTranslation) {
      draft.aiHidden = true;
      $('#ai-suggestion-panel').hidden = true;
    }
    $('#composer-status').textContent = 'AI-assisted draft loaded. Review and edit before sending.';
  });
  $('#sales-language-select')?.addEventListener('change', async event => {
    if (!actor) return;
    const select = event.target;
    const nextLang = select.value === 'zh' ? 'zh' : 'en';
    const prevLang = actor.preferred_language === 'zh' ? 'zh' : 'en';
    select.disabled = true;
    try {
      const result = await api('/me', { method: 'PATCH', data: { preferred_language: nextLang } });
      const updated = result.data?.user || result.data;
      actor = { ...actor, ...(updated && typeof updated === 'object' ? updated : {}), preferred_language: updated?.preferred_language || nextLang };
      syncSalesLanguageSelect();
      for (const draft of replyDrafts.values()) { draft.ai = null; draft.aiHidden = false; }
      if (kind === 'conversations' && conversationState.selectedId) await openConversation(conversationState.selectedId);
      notify(nextLang === 'zh' ? '语言已切换为中文。' : 'Language set to English.');
    } catch (error) {
      select.value = prevLang;
      notify(error.message, true);
    } finally {
      select.disabled = false;
    }
  });
  $('#ai-reply-btn').addEventListener('click', () => requestAiSuggestion());
  $('#send-reply-btn').addEventListener('click', () => sendReply());
  $('#message-input').addEventListener('input', event => {
    if (!conversationState.detail) return;
    const draft = draftFor(conversationState.detail.id);
    draft.body = event.target.value;
    draft.sendKey = null;
  });
  $('#conversation-context').addEventListener('change', event => {
    if (event.target.id === 'conversation-assignee') changeConversationAssignee(event.target.value);
  });
  $('#dialog-content').addEventListener('click', async event => {
    const existing = event.target.closest('[data-existing-customer]');
    if (existing) {
      try { await detail(existing.dataset.existingCustomer); } catch (error) { notify(error.message, true); }
      return;
    }
    const copy = event.target.closest('[data-action="copy-inquiry-link"]');
    if (copy) {
      const url = `${location.origin}${location.pathname}#inquiry?vehicle_id=${encodeURIComponent(copy.dataset.id)}`;
      try {
        await navigator.clipboard.writeText(url);
        notify('Customer inquiry link copied.');
      } catch {
        showDialog('Customer inquiry link', `<p class="muted">Share this link with the customer. They do not need an account.</p><label>Inquiry link<textarea readonly rows="3">${esc(url)}</textarea></label><div class="dialog-actions"><button class="blue-btn" type="button" data-close>Done</button></div>`);
      }
      return;
    }
    const button = event.target.closest('[data-action="start-conversation"]');
    if (!button) return;
    const vehicle = dialogContext.record;
    if (vehicle?.id === button.dataset.id) newConversationForm({ vehicle }).catch(error => notify(error.message, true));
  });
  renderLocation();
}
boot();
