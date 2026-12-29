'use strict';
async function loadConversations() {
  if (kind !== 'conversations') return;
  try {
    await loadConversationUsers();
    if (kind !== 'conversations' || !actor) return;
    const assignees = (conversationState.users || [actor]).map(user => [user.id, user.name]);
    if (actor.role !== 'sales') assignees.unshift(['unassigned', 'Unassigned']);
    $('#assignee-filter').innerHTML = selectOptions(assignees, conversationState.assignee, 'All assignees');
    const currentThread = threadRequest;
    if (!await refreshConversationList() || currentThread !== threadRequest) return;
    const selected = conversationState.items.find(item => item.id === conversationState.selectedId);
    if (selected) await openConversation(selected.id);
    else { threadRequest++; conversationState.selectedId = null; conversationState.detail = null; renderConversationEmpty(); }
  } catch (error) { notify(error.message, true); }
}
async function refreshConversationList() {
  const request = ++listRequest;
  const params = new URLSearchParams({ page: conversationState.page, page_size: 20 });
  if (conversationState.filter === 'open' || conversationState.filter === 'closed') params.set('status', conversationState.filter);
  if (conversationState.filter === 'unread') params.set('unread_only', '1');
  if (conversationState.search) params.set('q', conversationState.search);
  if (conversationState.channel) params.set('channel', conversationState.channel);
  if (conversationState.assignee) params.set('assigned_user_id', conversationState.assignee);
  const result = await api(`/conversations?${params}`);
  if (!actor || kind !== 'conversations' || request !== listRequest) return false;
  const lastPage = Math.max(1, result.meta.total_pages);
  if (conversationState.page > lastPage) { conversationState.page = lastPage; return refreshConversationList(); }
  conversationState.items = result.data;
  conversationState.counts = result.meta.counts || conversationState.counts;
  conversationState.total = result.meta.total;
  conversationState.totalPages = lastPage;
  if (kind !== 'conversations') return;
  renderConversationList();
  renderConversationCounts();
  renderConversationPagination();
  return true;
}
function renderConversationList() {
  const list = $('#conversation-list');
  if (!conversationState.items.length) {
    list.innerHTML = '<p class="empty">No conversations match these filters.</p>';
    return;
  }
  list.innerHTML = conversationState.items.map(item => {
    const customer = item.customer;
    const name = conversationName(item);
    const lastAt = item.last_message_at ? new Date(item.last_message_at) : null;
    const time = lastAt ? (lastAt.toDateString() === new Date().toDateString() ? formatTime(lastAt) : formatDate(lastAt)) : '';
    const preview = item.last_message_preview || 'No messages yet';
    return `<button class="conversation-person ${item.id === conversationState.selectedId ? 'active' : ''}" type="button" data-conversation-id="${item.id}">
      <span class="avatar ${avatarTone(customer?.id || name)}">${esc(nameInitials(name))}</span>
      <span class="conversation-person-copy"><strong>${esc(name)}</strong><small>${esc(vehicleName(item.vehicle))}</small><small>${esc(preview.slice(0, 90))}</small></span>
      <span class="conversation-person-meta"><small>${esc(time)}</small>${item.unread_count ? `<b>${item.unread_count}</b>` : ''}</span>
    </button>`;
  }).join('');
}
function renderConversationCounts() {
  $('#conv-count-all').textContent = conversationState.counts.total || 0;
  $('#conv-count-open').textContent = conversationState.counts.open || 0;
  $('#conv-count-unread').textContent = conversationState.counts.unread || 0;
  $('#conv-count-closed').textContent = conversationState.counts.closed || 0;
  document.querySelectorAll('#conversation-tabs [data-filter]').forEach(tab => tab.classList.toggle('active', tab.dataset.filter === conversationState.filter));
}
function renderConversationPagination() {
  const el = $('#conversation-pagination');
  const total = conversationState.total;
  if (conversationState.totalPages <= 1) {
    el.innerHTML = `<span>${total} conversation${total === 1 ? '' : 's'}</span>`;
    return;
  }
  el.innerHTML = `<button type="button" data-conv-page="${conversationState.page - 1}" ${conversationState.page <= 1 ? 'disabled' : ''}>Previous</button><span>Page ${conversationState.page} of ${conversationState.totalPages}</span><button type="button" data-conv-page="${conversationState.page + 1}" ${conversationState.page >= conversationState.totalPages ? 'disabled' : ''}>Next</button>`;
}
function renderConversationEmpty() {
  $('#conversation-title').textContent = 'Conversations';
  $('#conversation-subtitle').textContent = '';
  $('#conversation-actions').innerHTML = '';
  $('#conversation-messages').innerHTML = '<p class="empty">Select a conversation to view messages.</p>';
  $('#conversation-composer').hidden = true;
  $('#ai-suggestion-panel').hidden = true;
  $('#conversation-context').innerHTML = '<p class="empty">Customer and vehicle context appears here.</p>';
}
async function openConversation(id) {
  const request = ++threadRequest;
  conversationState.selectedId = id;
  conversationState.detail = null;
  renderConversationEmpty();
  try {
    const result = await api(`/conversations/${id}`);
    if (request !== threadRequest || kind !== 'conversations' || !actor) return;
    conversationState.detail = result.data;
    const item = conversationState.items.find(row => row.id === id);
    if (item?.unread_count) {
      item.unread_count = 0;
      conversationState.counts.unread = Math.max(0, conversationState.counts.unread - 1);
    }
    renderConversationList();
    renderConversationCounts();
    renderConversationChat();
  } catch (error) { notify(error.message, true); }
}
async function refreshOpenConversation({ manual = false } = {}) {
  const id = conversationState.selectedId;
  if (!id || kind !== 'conversations' || !actor) return;
  const request = threadRequest;
  const btn = $('#refresh-conversation');
  if (manual && btn) btn.disabled = true;
  try {
    const result = await api(`/conversations/${id}`);
    if (request !== threadRequest || kind !== 'conversations' || !actor || conversationState.selectedId !== id) return;
    const previous = conversationState.detail;
    const next = result.data;
    const prevMsgs = previous?.messages || [];
    const nextMsgs = next?.messages || [];
    const hasNewMessages = nextMsgs.length !== prevMsgs.length || nextMsgs[nextMsgs.length - 1]?.id !== prevMsgs[prevMsgs.length - 1]?.id;
    const changed = manual || hasNewMessages || previous?.version !== next?.version || previous?.status !== next?.status || previous?.sales_language !== next?.sales_language;
    if (changed) {
      conversationState.detail = next;
      renderConversationChat({ preserveInput: true, autoScroll: hasNewMessages });
    }
  } catch (error) {
    if (manual) notify(error.message, true);
  } finally {
    if (manual && btn) btn.disabled = false;
  }
}
function renderConversationChat({ preserveInput = false, autoScroll = true } = {}) {
  const c = conversationState.detail;
  if (!c) { renderConversationEmpty(); return; }
  const customer = c.customer;
  const vehicle = c.vehicle;
  const name = conversationName(c);
  $('#conversation-title').textContent = name;
  $('#conversation-subtitle').textContent = `${vehicleName(vehicle)} · ${title(c.status)} · ${title(c.channel)}`;
  $('#conversation-actions').innerHTML = `<button class="soft-button" type="button" id="refresh-conversation">Refresh</button><button class="${c.status === 'open' ? 'outline-danger' : 'soft-button'}" type="button" id="toggle-conversation">${c.status === 'open' ? 'Close conversation' : 'Reopen conversation'}</button>`;
  $('#conversation-messages').innerHTML = c.messages.length ? c.messages.map(renderMessage).join('') : '<p class="empty">No messages yet.</p>';
  const messages = $('#conversation-messages');
  if (autoScroll) messages.scrollTop = messages.scrollHeight;
  const draft = draftFor(c.id);
  const blocked = Boolean(customer?.do_not_contact);
  const open = c.status === 'open';
  $('#conversation-composer').hidden = false;
  if (!preserveInput) $('#message-input').value = draft.body;
  $('#message-input').disabled = !open || blocked || draft.sending;
  $('#send-reply-btn').disabled = !open || blocked || draft.sending;
  const hasQuestion = c.messages.some(message => message.direction === 'inbound');
  $('#ai-reply-btn').disabled = !hasQuestion || !open || blocked || !vehicle || draft.generating || draft.sending;
  $('#ai-reply-btn').textContent = draft.generating ? 'Generating…' : 'AI suggested reply';

  $('#composer-status').textContent = blocked
    ? 'This customer is marked do not contact. Sending and AI drafts are blocked.'
    : !open
      ? 'This conversation is closed. Reopen it to reply.'
      : !hasQuestion
        ? 'You can write the first message. AI replies become available after a customer inquiry.'
      : !vehicle
        ? 'Link a vehicle to use AI replies. Messages are recorded in the CRM; external delivery is not configured.'
        : 'AI suggestions require staff review. Messages are recorded in the CRM; external delivery is not configured.';
  renderConversationContext();
  renderAiPanel();
}
function renderMessage(message) {
  const c = conversationState.detail;
  const incoming = message.direction === 'inbound';
  const who = incoming ? conversationName(c) : (message.sender_name || 'Staff');
  const ai = message.ai_generated ? '<span class="message-ai">AI-assisted</span>' : '';
  const recorded = !incoming && message.delivery_status === 'recorded' ? ' · recorded' : '';
  const hasTranslation = incoming && Boolean(message.translated_body) && message.translated_body !== message.body;
  const targetLang = message.translated_language || c.sales_language || actor?.preferred_language || 'en';
  const origLang = message.original_language || c.customer_language || '';
  const origLabel = origLang === 'zh' ? '原文 (中文):' : origLang === 'en' ? 'Original (EN):' : 'Original:';
  const bubbleContent = hasTranslation
    ? `<div class="message-translation-badge">Translated · ${esc(langTag(targetLang))}</div><div class="message-text">${esc(message.translated_body)}</div>`
    : esc(message.body);
  const originalBlock = hasTranslation
    ? `<div class="message-original"><span class="message-original-label">${esc(origLabel)}</span> ${esc(message.body)}</div>`
    : incoming && message.translation_provider === 'unavailable'
      ? `<div class="message-translation-note">${esc(message.translation_warning || 'Auto-translation unavailable (AI provider not configured)')}</div>`
      : message.original_body && message.original_body !== message.body
        ? `<div class="message-original">Original: ${esc(message.original_body)}</div>`
        : '';
  return `<div class="message-group ${incoming ? 'incoming' : 'outgoing'}">
    <div class="message-row">
      ${incoming ? `<span class="mini-avatar ${avatarTone(c.customer?.id || who)}">${esc(nameInitials(who))}</span>` : ''}
      <div class="message-bubble ${incoming ? 'incoming' : 'outgoing'}">${bubbleContent}</div>
    </div>
    ${originalBlock}
    <div class="message-meta">${esc(who)} · ${esc(formatDateTime(message.created_at))}${ai}${recorded}</div>
  </div>`;
}
function renderAiPanel() {
  const panel = $('#ai-suggestion-panel');
  const draft = conversationState.detail && draftFor(conversationState.detail.id);
  const ai = draft && !draft.aiHidden ? draft.ai : null;
  if (!ai || conversationState.detail.status !== 'open' || conversationState.detail.customer?.do_not_contact) { panel.hidden = true; panel.innerHTML = ''; return; }
  const customerLang = ai.customer_language || ai.language || conversationState.detail.customer_language || 'en';
  const salesLang = ai.sales_language || actor?.preferred_language || 'en';
  const hasSalesTranslation = typeof ai.sales_translation === 'string' && ai.sales_translation.trim().length > 0;
  const translationLabel = salesLang === 'zh' ? '中文意思（供销售参考）' : 'English meaning (for salesperson)';
  const translationBlock = hasSalesTranslation
    ? `<div class="ai-sales-translation"><div class="ai-sales-translation-label">${esc(translationLabel)}</div><div class="ai-sales-translation-body">${esc(ai.sales_translation)}</div></div>`
    : (customerLang && salesLang && customerLang !== salesLang && ai.sales_translation_warning)
      ? `<p class="ai-translation-warning">${esc(ai.sales_translation_warning)}</p>`
      : '';
  const notes = Array.isArray(ai.verification_notes) && ai.verification_notes.length
    ? `<ul>${ai.verification_notes.map(note => `<li>${esc(note)}</li>`).join('')}</ul>`
    : '';
  const source = ai.provider && !['local', 'policy'].includes(ai.provider)
    ? `Generated with ${esc(ai.model || 'AI')}.`
    : ai.provider === 'policy'
      ? 'Generated from dealership policy and recorded vehicle facts; staff review required.'
      : 'Generated locally from recorded vehicle facts.';
  panel.hidden = false;
  panel.innerHTML = `<div class="ai-panel-head"><h3>✦ AI draft — review before sending</h3><span class="badge blue ai-lang-pill">Draft for customer · ${esc(langName(customerLang))}</span></div>${ai.warning ? `<p class="ai-warning" role="status">${esc(ai.warning)}</p>` : ''}<div class="ai-draft">${esc(ai.draft)}</div>${translationBlock}${notes}<div class="ai-note">${source}</div><div class="ai-actions"><button class="secondary-btn" type="button" data-ai="dismiss">Hide</button><button class="secondary-btn" type="button" data-ai="regenerate">Regenerate</button><button class="blue-btn" type="button" data-ai="use">Use draft</button></div>`;
}
async function requestAiSuggestion() {
  const c = conversationState.detail;
  if (!c) return;
  const draft = draftFor(c.id);
  if (draft.generating || draft.sending || c.status !== 'open' || c.customer?.do_not_contact || !c.messages.some(message => message.direction === 'inbound')) return;
  const convId = c.id;
  const reqSeq = threadRequest;
  const convVersion = c.version;
  draft.generating = true;
  renderConversationChat({ preserveInput: true, autoScroll: false });
  try {
    const result = await api(`/conversations/${convId}/ai-suggestion`, { method: 'POST', data: { language: 'auto', sales_language: actor?.preferred_language || 'en' } });
    const current = conversationState.detail;
    if (current?.id === convId && threadRequest === reqSeq && current?.version === convVersion) {
      draft.ai = result.data;
      draft.aiHidden = false;
    }
  } catch (error) {
    if (conversationState.detail?.id === convId && threadRequest === reqSeq) notify(error.message, true);
  }
  finally {
    draft.generating = false;
    if (conversationState.detail?.id === convId) renderConversationChat({ preserveInput: true, autoScroll: false });
  }
}
async function sendReply() {
  const c = conversationState.detail;
  if (!c) return;
  const draft = draftFor(c.id);
  if (draft.sending) return;
  const body = draft.body.trim();
  if (!body) { notify('Enter a reply before sending.', true); return; }
  draft.sending = true;
  draft.sendKey ||= uuid();
  renderConversationChat();
  try {
    await api(`/conversations/${c.id}/messages`, { method: 'POST', data: { body, direction: 'outbound', ai_generated: draft.aiUsed }, idempotencyKey: draft.sendKey });
    draft.body = ''; draft.ai = null; draft.aiHidden = false; draft.aiUsed = false; draft.sendKey = null;
    if (kind === 'conversations' && conversationState.detail?.id === c.id) {
      await openConversation(c.id);
      await refreshConversationList();
      notify('Reply recorded.');
    }
  } catch (error) { if (conversationState.detail?.id === c.id) notify(error.message, true); }
  finally {
    draft.sending = false;
    if (conversationState.detail?.id === c.id) renderConversationChat();
  }
}
async function toggleConversation() {
  const c = conversationState.detail;
  if (!c) return;
  const button = $('#toggle-conversation');
  if (button) button.disabled = true;
  try {
    const status = c.status === 'open' ? 'closed' : 'open';
    await api(`/conversations/${c.id}`, { method: 'PATCH', version: c.version, data: { status } });
    if (conversationState.detail?.id === c.id) await openConversation(c.id);
    await refreshConversationList();
    notify(status === 'closed' ? 'Conversation closed.' : 'Conversation reopened.');
  } catch (error) { notify(error.message, true); }
  finally { const current = $('#toggle-conversation'); if (current) current.disabled = false; }
}
