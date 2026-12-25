// ─── API client and shared state ─────────────────────────────────────────────

export const bus = new EventTarget();
export const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));
export const on = (type, fn) => bus.addEventListener(type, (e) => fn(e.detail));

export const state = {
  auth: { hasUsers: false, user: null, loopback: true, requireLogin: false, canRegister: true },
  projects: [],
  projectId: null,
  conversationId: null,   // the conversation on screen; null until its first message
  models: [],
  agent: 'auto',          // who answers the next message: 'auto', 'moa' or an agent id
  claude: { installed: false, accounts: [], defaultAccount: null },
};

export class ApiError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body; }
}

/** JSON request. Same-origin cookies carry the session; 401 AUTH_REQUIRED raises the sign-in screen. */
export async function api(path, { method = 'GET', body, signal, headers = {} } = {}) {
  let res;
  let text;
  try {
    res = await fetch(path, {
      method, signal, credentials: 'same-origin',
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    text = await res.text();
  } catch (e) { throw new Error('Swarm could not be reached.'); }   // the browser only says "Failed to fetch"
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = { error: text.slice(0, 300) }; }
  if (res.status === 401 && data && data.code === 'AUTH_REQUIRED') emit('auth-required', data);
  if (!res.ok || (data && data.success === false && data.error)) {
    throw new ApiError((data && data.error) || `HTTP ${res.status}`, res.status, data);
  }
  return data;
}

/** Read a text/event-stream response, one parsed event at a time. A POST, or a GET when `body` is null. */
export async function stream(path, body, onEvent, { signal } = {}) {
  const res = await fetch(path, {
    signal, credentials: 'same-origin',
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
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

export const activeProject = () => state.projects.find((p) => p.id === state.projectId) || null;
