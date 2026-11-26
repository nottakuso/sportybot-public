import { phoneState } from './phoneState';

const qualityLevels = {
  'very-fast': ['Very fast', 5],
  fast: ['Fast', 4],
  average: ['Average', 3],
  slow: ['Slow', 2],
  'very-bad': ['Very bad', 1],
  measuring: ['Measuring…', 0]
};

export function ConnectionSignal({ phone, net }) {
  if (phoneState(phone) !== 'ready') return null;
  const [label, level] = qualityLevels[net?.quality] ?? qualityLevels.measuring;
  const latency = net?.pingMs == null ? '' : `, ${net.pingMs} ms`;
  return (
    <span className={`phone-signal level-${level}`} title={`Connection to ${phone.site ?? 'SportyBet'}${latency}`}>
      <span className="phone-signal-bars" aria-hidden="true">
        {[1, 2, 3, 4, 5].map(bar => <i key={bar} className={bar <= level ? 'filled' : ''} />)}
      </span>
      <span>{label}</span>
    </span>
  );
}
