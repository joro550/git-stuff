const CHECKS = ['Git', 'Repository', 'Commit name', 'Commit email', 'Git LFS (optional)', 'Code hosting'];

export function diagnosticBundle(checks, platform = '') {
  if (!Array.isArray(checks)) throw new Error('Run health checks before exporting diagnostics');
  const platforms = { Win32: 'Windows', Windows: 'Windows', MacIntel: 'macOS', macOS: 'macOS', Linux: 'Linux', 'Linux x86_64': 'Linux', Android: 'Android', iPhone: 'iOS', iPad: 'iOS' };
  const statuses = {};
  for (const name of CHECKS) {
    const check = checks.find((item) => item.name === name);
    statuses[name] = typeof check?.ok === 'boolean' ? (check.ok ? 'ok' : 'needs-attention') : 'unknown';
  }
  return { format: 1, environment: { browserPlatform: Object.hasOwn(platforms, platform) ? platforms[platform] : 'unknown' }, checks: statuses };
}
