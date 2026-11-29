// ─── API client and shared state ─────────────────────────────────────────────

export const bus = new EventTarget();
export const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));
export const on = (type, fn) => bus.addEventListener(type, (e) => fn(e.detail));

export const state = {
  auth: { hasUsers: false, user: null, loopback: true, requireLogin: false, canRegister: true },
  projects: [],
  projectId: null,
  chatId: null,
  sessionId: null,
  models: [],
  chats: [],
  agent: 'auto',          // who answers the next message: 'auto', 'moa' or an agent id
  agentSessionId: null,   // the agent conversation on screen, if any
  claude: { installed: false, accounts: [], defaultAccount: null },
};

export class ApiError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body; }
}

/** JSON request. Same-origin cookies carry the session; 401 AUTH_REQUIRED raises the sign-in screen. */
export async function api(path, { method = 'GET', body, signal, headers = {} } = {}) {
  const res = await fetch(path, {
    method, signal, credentials: 'same-origin',
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = { error: text.slice(0, 300) }; }
  if (res.status === 401 && data && data.code === 'AUTH_REQUIRED') emit('auth-required', data);
  if (!res.ok || (data && data.success === false && data.error)) {
    throw new ApiError((data && data.error) || `HTTP ${res.status}`, res.status, data);
  }
  return data;
}

/** POST and read a text/event-stream response, one parsed event at a time. */
export async function stream(path, body, onEvent, { signal, headers = {} } = {}) {
  const res = await fetch(path, {
    method: 'POST', signal, credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let data = null;
    try { data = await res.json(); } catch (e) { /* not json */ }
    if (res.status === 401 && data && data.code === 'AUTH_REQUIRED') emit('auth-required', data);
    throw new ApiError((data && data.error) || `HTTP ${res.status}`, res.status, data);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let ev;
        try { ev = JSON.parse(data); } catch (e) { continue; }
        onEvent(ev);
      }
    }
  }
}

/** Headers that tie a chat request to the active project chat or global session. */
export function convoHeaders() {
  if (state.projectId && state.chatId) return { 'x-project-id': state.projectId, 'x-chat-id': state.chatId };
  if (state.sessionId) return { 'x-session-id': state.sessionId };
  return {};
}

export const activeProject = () => state.projects.find((p) => p.id === state.projectId) || null;
