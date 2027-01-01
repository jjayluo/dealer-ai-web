'use strict';
(function initDealerCustomerChat(globalObj) {
  const TOKEN_KEY = 'dealer-inquiry-token';
  const VEHICLE_TOKENS_KEY = 'dealer-inquiry-tokens';
  const HISTORY_KEY = 'dealer-inquiry-history';
  const MAX_HISTORY = 20;
  const POLL_MS = 3000;

  const $ = selector => document.querySelector(selector);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const money = value => Number.isFinite(Number(value)) ? Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' }) : '';
  const mileageLabel = value => Number.isFinite(value) ? `${value.toLocaleString()} mi` : '';
  const vehicleName = row => row ? [row.year, row.make, row.model, row.trim].filter(Boolean).join(' ') : '';
  const formatDateTime = value => value ? new Date(value).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';

  const state = {
    token: null,
    pollTimer: null,
    requestSeq: 0,
    lastKey: '',
    thread: null,
    sending: false,
    bound: false,
  };

  function getStorage() {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch { /* ignore private-mode errors */ }
    if (typeof sessionStorage !== 'undefined') return sessionStorage;
    return globalObj.localStorage || globalObj.sessionStorage;
  }

  function readStorage(key) {
    try { return getStorage()?.getItem?.(key) ?? null; }
    catch { return null; }
  }

  function writeStorage(key, value) {
    try { getStorage()?.setItem?.(key, value); }
    catch { /* ignore storage errors */ }
  }

  function readVehicleMap() {
    const raw = readStorage(VEHICLE_TOKENS_KEY);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function listSavedConversations() {
    const raw = readStorage(HISTORY_KEY);
    let list = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) list = parsed.filter(item => item && typeof item.token === 'string' && item.token);
      } catch { list = []; }
    }
    if (!list.length) {
      const map = readVehicleMap();
      list = Object.entries(map)
        .filter(([, entry]) => entry?.token)
        .map(([vehicleId, entry]) => ({
          token: entry.token,
          vehicle_id: vehicleId,
          vehicle_name: entry.vehicle_name || '',
          reference: entry.reference || '',
          last_message: entry.last_message || '',
          status: entry.status || 'open',
          updated_at: entry.updated_at || '',
        }));
    }
    return list.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  }

  function saveToken(token, vehicleId, reference = '', meta = {}) {
    if (!token) return;
    const now = new Date().toISOString();
    writeStorage(TOKEN_KEY, token);
    const existing = listSavedConversations();
    const prev = existing.find(item => item.token === token) || {};
    const entry = {
      token,
      vehicle_id: vehicleId || prev.vehicle_id || '',
      vehicle_name: meta.vehicle_name || prev.vehicle_name || '',
      reference: reference || prev.reference || '',
      last_message: meta.last_message ?? prev.last_message ?? '',
      status: meta.status || prev.status || 'open',
      updated_at: now,
    };
    const nextList = [entry, ...existing.filter(item => item.token !== token)].slice(0, MAX_HISTORY);
    writeStorage(HISTORY_KEY, JSON.stringify(nextList));
    if (entry.vehicle_id) {
      const map = readVehicleMap();
      map[entry.vehicle_id] = { token, reference: entry.reference, vehicle_name: entry.vehicle_name, updated_at: now };
      writeStorage(VEHICLE_TOKENS_KEY, JSON.stringify(map));
    }
  }

  function removeToken(token) {
    if (!token) return;
    const nextList = listSavedConversations().filter(item => item.token !== token);
    writeStorage(HISTORY_KEY, JSON.stringify(nextList));
    const map = readVehicleMap();
    let changed = false;
    for (const [vid, entry] of Object.entries(map)) {
      if (entry?.token === token) { delete map[vid]; changed = true; }
    }
    if (changed) writeStorage(VEHICLE_TOKENS_KEY, JSON.stringify(map));
  }

  function getTokenForVehicle(vehicleId) {
    if (!vehicleId) return null;
    const entry = readVehicleMap()[vehicleId];
    return entry?.token ? entry : null;
  }

  function getLastToken() {
    return readStorage(TOKEN_KEY);
  }

  async function publicApi(path, { method = 'GET', data } = {}) {
    const headers = {};
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetch(`/api/v1${path}`, {
        method,
        headers,
        body: data === undefined ? undefined : JSON.stringify(data),
      });
    } catch {
      throw new Error('Cannot reach the server. Check your connection and try again.');
    }
    const result = await response.json();
    if (!response.ok) {
      const msg = result?.error?.message || 'Unable to complete request.';
      const err = new Error(msg);
      err.status = response.status;
      err.code = result?.error?.code;
      throw err;
    }
    return result;
  }

  function isChatVisible() {
    const section = $('#inquiry');
    const chat = $('#inquiry-chat');
    return Boolean(section && !section.hidden && chat && !chat.hidden);
  }

  function stop() {
    if (state.pollTimer && typeof clearInterval === 'function') {
      clearInterval(state.pollTimer);
    }
    state.pollTimer = null;
    state.token = null;
    state.thread = null;
    state.lastKey = '';
    state.sending = false;
    state.requestSeq += 1;
  }

  function messageKey(messages) {
    if (!Array.isArray(messages) || !messages.length) return '0';
    const last = messages[messages.length - 1];
    return `${messages.length}:${last.id || ''}:${last.created_at || ''}`;
  }

  function isCustomerMessage(msg) {
    return msg.sender_type === 'customer' || msg.direction === 'inbound';
  }

  function renderHeader(thread) {
    const titleEl = $('#customer-chat-title');
    const metaEl = $('#customer-chat-vehicle-meta');
    const refEl = $('#customer-chat-ref');
    const statusEl = $('#customer-chat-status');
    const newBtn = $('#customer-chat-new');

    const vehicle = thread?.vehicle || null;
    const name = vehicleName(vehicle) || 'Vehicle inquiry';
    if (titleEl) titleEl.textContent = name;
    if (metaEl) {
      const parts = vehicle ? [money(vehicle.list_price), mileageLabel(vehicle.mileage)].filter(Boolean) : [];
      metaEl.textContent = parts.join(' · ');
    }
    if (refEl) refEl.textContent = thread?.reference ? `Ref: ${thread.reference}` : '';

    const messages = Array.isArray(thread?.messages) ? thread.messages : [];
    const hasReply = messages.some(msg => !isCustomerMessage(msg));
    const closed = thread?.status === 'closed' || Boolean(thread?.do_not_contact);
    if (statusEl) {
      if (closed) {
        statusEl.textContent = 'Closed';
        statusEl.className = 'badge gray';
      } else if (hasReply) {
        statusEl.textContent = 'Salesperson replied';
        statusEl.className = 'badge green';
      } else {
        statusEl.textContent = 'Waiting for salesperson reply';
        statusEl.className = 'badge blue';
      }
    }
    if (newBtn) newBtn.dataset.vehicleId = vehicle?.id || '';
  }

  function renderMessages(thread, { forceScroll = false } = {}) {
    const listEl = $('#customer-chat-messages');
    if (!listEl) return;
    const messages = Array.isArray(thread?.messages) ? thread.messages : [];
    const hasReply = messages.some(msg => !isCustomerMessage(msg));
    const closed = thread?.status === 'closed' || Boolean(thread?.do_not_contact);
    const nextKey = `${messageKey(messages)}|${closed ? '1' : '0'}`;
    const changed = nextKey !== state.lastKey;

    if (!messages.length) {
      listEl.innerHTML = '<p class="empty">No messages yet.</p>';
      state.lastKey = nextKey;
      return;
    }

    const html = messages.map(msg => {
      const self = isCustomerMessage(msg);
      const who = self ? 'You' : 'Salesperson';
      const time = formatDateTime(msg.created_at);
      return `<div class="customer-msg ${self ? 'customer-msg-self' : 'customer-msg-staff'}" data-message-id="${esc(msg.id || '')}">
        <div class="customer-msg-bubble">${esc(msg.body)}</div>
        <div class="customer-msg-meta">${esc(who)}${time ? ` · ${esc(time)}` : ''}</div>
      </div>`;
    }).join('');

    const waitingNote = !hasReply && !closed
      ? '<p class="customer-chat-waiting">Your question was sent. Stay on this page — replies from the salesperson will appear here automatically.</p>'
      : '';

    listEl.innerHTML = html + waitingNote;
    if (changed || forceScroll) {
      listEl.scrollTop = listEl.scrollHeight;
    }
    state.lastKey = nextKey;
  }

  function renderComposerState(thread) {
    const input = $('#customer-chat-input');
    const sendBtn = $('#customer-chat-send');
    const noticeEl = $('#customer-chat-notice');
    const closed = thread?.status === 'closed' || Boolean(thread?.do_not_contact);
    const disabled = closed || state.sending || !state.token;

    if (input) input.disabled = disabled;
    if (sendBtn) {
      sendBtn.disabled = disabled;
      sendBtn.textContent = state.sending ? 'Sending…' : 'Send';
    }
    if (noticeEl) {
      if (thread?.do_not_contact) {
        noticeEl.textContent = 'Messaging is disabled because this inquiry is marked do not contact.';
        noticeEl.hidden = false;
      } else if (thread?.status === 'closed') {
        noticeEl.textContent = 'This conversation is closed. Start a new question if you need additional help.';
        noticeEl.hidden = false;
      } else {
        noticeEl.textContent = '';
        noticeEl.hidden = true;
      }
    }
  }

  function renderThread(thread, options = {}) {
    state.thread = thread;
    if (state.token) {
      const msgs = Array.isArray(thread?.messages) ? thread.messages : [];
      const lastMsg = msgs.length ? msgs[msgs.length - 1].body : '';
      saveToken(state.token, thread?.vehicle?.id || '', thread?.reference || '', {
        vehicle_name: vehicleName(thread?.vehicle) || 'Vehicle inquiry',
        last_message: String(lastMsg || '').slice(0, 100),
        status: thread?.status === 'closed' || thread?.do_not_contact ? 'closed' : (msgs.some(m => !isCustomerMessage(m)) ? 'replied' : 'open'),
      });
    }
    renderHeader(thread);
    renderMessages(thread, options);
    renderComposerState(thread);
  }

  async function pollNow({ manual = false, forceScroll = false } = {}) {
    const token = state.token;
    if (!token) return null;
    const seq = ++state.requestSeq;
    const refreshBtn = $('#customer-chat-refresh');
    if (manual && refreshBtn) refreshBtn.disabled = true;
    try {
      const result = await publicApi(`/public/inquiries/${encodeURIComponent(token)}`);
      if (seq !== state.requestSeq || state.token !== token) return null;
      const errEl = $('#customer-chat-error');
      if (manual && errEl) errEl.textContent = '';
      renderThread(result.data, { forceScroll });
      return result.data;
    } catch (error) {
      if (seq !== state.requestSeq || state.token !== token) return null;
      if (error.status === 404 || error.status === 400) {
        removeToken(token);
        if (state.pollTimer && typeof clearInterval === 'function') {
          clearInterval(state.pollTimer);
          state.pollTimer = null;
        }
        const listEl = $('#customer-chat-messages');
        if (listEl) listEl.innerHTML = '<p class="empty">This conversation link is invalid or no longer available.</p>';
        const input = $('#customer-chat-input');
        const sendBtn = $('#customer-chat-send');
        if (input) input.disabled = true;
        if (sendBtn) sendBtn.disabled = true;
      } else if (manual || !state.thread) {
        const errEl = $('#customer-chat-error');
        if (errEl) errEl.textContent = error.message;
      }
      return null;
    } finally {
      if (manual && refreshBtn) refreshBtn.disabled = false;
    }
  }

  async function sendFollowUp(event) {
    event.preventDefault();
    if (!state.token || state.sending) return;
    const input = $('#customer-chat-input');
    const errEl = $('#customer-chat-error');
    const body = (input?.value || '').trim();
    if (errEl) errEl.textContent = '';
    if (!body) {
      if (errEl) errEl.textContent = 'Please enter a message before sending.';
      return;
    }
    const token = state.token;
    state.sending = true;
    renderComposerState(state.thread);
    try {
      const result = await publicApi(`/public/inquiries/${encodeURIComponent(token)}/messages`, {
        method: 'POST',
        data: { body },
      });
      if (state.token !== token) return;
      state.requestSeq += 1;
      if (input) input.value = '';
      const payload = result.data || {};
      if (state.thread && payload.message) {
        const messages = Array.isArray(state.thread.messages) ? [...state.thread.messages] : [];
        if (!messages.some(m => m.id && m.id === payload.message.id)) {
          messages.push(payload.message);
        }
        renderThread({
          ...state.thread,
          status: payload.status || state.thread.status,
          do_not_contact: payload.do_not_contact ?? state.thread.do_not_contact,
          messages,
        }, { forceScroll: true });
      } else {
        await pollNow({ forceScroll: true });
      }
    } catch (error) {
      if (state.token === token && errEl) errEl.textContent = error.message;
    } finally {
      if (state.token === token) {
        state.sending = false;
        renderComposerState(state.thread);
        input?.focus?.();
      }
    }
  }

  async function copyConversationLink() {
    const btn = $('#customer-chat-copy');
    if (!state.token) return;
    const loc = typeof location !== 'undefined' ? location : globalObj.location;
    const url = loc ? `${loc.origin || ''}${loc.pathname || '/app/'}#inquiry?token=${encodeURIComponent(state.token)}` : `#inquiry?token=${encodeURIComponent(state.token)}`;
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        copied = true;
      }
    } catch { /* fallback below */ }
    if (!copied && typeof document !== 'undefined' && document.body) {
      const area = document.createElement('textarea');
      area.value = url;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try { copied = document.execCommand('copy'); } catch { copied = false; }
      area.remove();
    }
    if (btn) {
      btn.textContent = copied ? 'Link copied!' : 'Copy link';
      setTimeout(() => { if (btn.textContent === 'Link copied!') btn.textContent = 'Copy link'; }, 2000);
    }
  }

  function bindEvents() {
    if (state.bound) return;
    state.bound = true;
    $('#customer-chat-form')?.addEventListener('submit', sendFollowUp);
    $('#customer-chat-refresh')?.addEventListener('click', () => { pollNow({ manual: true }); });
    $('#customer-chat-copy')?.addEventListener('click', copyConversationLink);
    $('#customer-chat-new')?.addEventListener('click', () => {
      const vehicleId = $('#customer-chat-new')?.dataset?.vehicleId || state.thread?.vehicle?.id || '';
      stop();
      const loc = typeof location !== 'undefined' ? location : globalObj.location;
      if (loc) {
        loc.hash = vehicleId ? `#inquiry?vehicle_id=${encodeURIComponent(vehicleId)}&fresh=1` : '#browse';
      }
    });
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && state.token && isChatVisible()) {
          pollNow();
        }
      });
    }
  }

  function startPolling() {
    if (state.pollTimer && typeof clearInterval === 'function') {
      clearInterval(state.pollTimer);
    }
    if (typeof setInterval !== 'function') return;
    state.pollTimer = setInterval(() => {
      if (!state.token || !isChatVisible()) {
        stop();
        return;
      }
      if (document.visibilityState === 'hidden') return;
      pollNow();
    }, POLL_MS);
  }

  async function open(token, { initialData = null, initialQuestion = '' } = {}) {
    bindEvents();
    stop();
    if (!token) return null;

    state.token = token;
    const composeView = $('#inquiry-compose-view');
    const chatView = $('#inquiry-chat');
    if (composeView) composeView.hidden = true;
    if (chatView) chatView.hidden = false;

    const errEl = $('#customer-chat-error');
    const input = $('#customer-chat-input');
    if (errEl) errEl.textContent = '';
    if (input) input.value = '';

    if (initialData) {
      renderThread({
        reference: initialData.reference || '',
        status: 'open',
        do_not_contact: false,
        vehicle: initialData.vehicle || null,
        messages: initialQuestion ? [{
          id: 'initial',
          sender_type: 'customer',
          direction: 'inbound',
          body: initialQuestion,
          created_at: initialData.received_at || new Date().toISOString(),
        }] : [],
      }, { forceScroll: true });
    } else {
      const listEl = $('#customer-chat-messages');
      if (listEl) listEl.innerHTML = '<p class="muted">Loading conversation…</p>';
    }

    const thread = await pollNow({ forceScroll: true });
    if (state.token === token) startPolling();
    return thread;
  }

  globalObj.DealerCustomerChat = {
    open,
    stop,
    pollNow,
    saveToken,
    removeToken,
    listSavedConversations,
    getTokenForVehicle,
    getLastToken,
    renderThread,
  };
})(typeof window !== 'undefined' ? window : globalThis);
