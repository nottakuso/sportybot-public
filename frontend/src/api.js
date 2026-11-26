export const API_BASE = import.meta.env.VITE_API_BASE || '/api';
const desktopCapability = window.sportyDesktop?.capabilityToken;
const socket = new URL(API_BASE, window.location.origin);
socket.protocol = socket.protocol === 'https:' ? 'wss:' : 'ws:';
socket.pathname = socket.pathname.replace(/\/api\/?$/, '/ws');
if (desktopCapability) socket.searchParams.set('cap', desktopCapability);
export const WS_URL = socket.href;

export async function dashboardFetch(url, options = {}) {
  const headers = new Headers(options.headers);
  if (desktopCapability) headers.set('X-Sporty-Desktop', desktopCapability);
  const response = await fetch(url, { ...options, headers, credentials: 'include' });
  if (response.status === 401) window.dispatchEvent(new Event('sporty-session-expired'));
  return response;
}

export async function dashboardJson(path, options) {
  const response = await dashboardFetch(`${API_BASE}${path}`, options);
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error ?? 'The request failed. Try again.');
  return data;
}
