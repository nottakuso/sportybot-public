const plans = [
  { id: 'free', name: 'Free', priceKobo: 0, days: 1, screens: 4, mirror: false, betano: false, stream: false },
  { id: 'individual', name: 'Individual', priceKobo: 2_000_000, days: 30, screens: 3, mirror: true, betano: true, stream: true },
  { id: 'pro', name: 'Pro', priceKobo: 4_000_000, days: 30, screens: 5, mirror: true, betano: true, stream: true },
  { id: 'team', name: 'Team', priceKobo: 6_000_000, days: 30, screens: 10, mirror: true, betano: true, stream: true }
];

const plansById = new Map(plans.map(plan => [plan.id, plan]));
const DAY = 86_400_000;
const activePlan = (membership, now = Date.now()) => membership?.expiresAt > now ? plansById.get(membership.planId) : undefined;
const isUid = value => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);

module.exports = { plans, plansById, activePlan, isUid, DAY };
