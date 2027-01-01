// Local UI fixture. No calls to provider sign-ins or external services.
import providers from '../src/providers/index.mjs';

const meter = (window, usedPct, minutes, group) => ({
  window, usedPct, group, label: window,
  resetsAt: minutes ? Date.now() + minutes * 60_000 : null,
});

export function sampleProviders() {
  const samples = {
    claude: () => ['Pro', [meter('5h', 100, 193), meter('weekly', 37, 5820)]],
    codex: () => ['ChatGPT Plus', [meter('5h', 29, 232), meter('weekly', 20, 9660)]],
    opencode: () => ['Go', [meter('rolling', 0, 96), meter('weekly', 0, 7500), meter('monthly', 70, 31620)]],
    antigravity: () => [null, [
      meter('5h', 4, 296, 'Gemini'), meter('weekly', 26, 6600, 'Gemini'),
      meter('5h', 0, null, 'Claude & GPT'), meter('weekly', 9, 6720, 'Claude & GPT'),
    ]],
  };
  return providers.filter(p => samples[p.id]).map(({ id, name, icon }) => ({
    id, name, icon, minIntervalMs: 0,
    async load() {
      const [plan, meters] = samples[id]();
      return { plan, meters, source: { fetchedAt: new Date().setHours(0, 7, 0, 0) } };
    },
  }));
}
