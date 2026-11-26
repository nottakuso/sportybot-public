export const phoneState = phone => phone.status ?? (phone.launching ? 'starting' : phone.connected ? 'ready' : 'offline');

const labels = {
  queued: 'Queued', starting: 'Starting…', ready: 'Ready', blocked: 'Blocked by provider',
  timeout: 'Timed out', error: 'Could not start', closing: 'Closing…', offline: 'Offline'
};

export const phoneStateLabel = phone => labels[phoneState(phone)];

export const CASHOUT_ACCOUNTS = [1, 2, 3, 4, 6, 7, 8, 9, 10].map((number, index) => ({
  id: `acc_${number}`, name: `Account ${index + 1}`
}));
