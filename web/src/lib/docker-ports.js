export function parseDockerPorts(ports) {
  if (!ports.trim()) return [];
  const entries = ports.split(',');
  if (entries.length > 20) throw new Error('Provide at most 20 port mappings');
  const seen = new Set();
  return entries.map((entry) => {
    const match = /^\s*(auto|\d{1,5}):(\d{1,5})\s*$/i.exec(entry);
    if (!match) throw new Error('Use host:container pairs separated by commas, e.g. auto:3000');
    const host = match[1].toLowerCase() === 'auto' ? 0 : Number(match[1]);
    const container = Number(match[2]);
    if (host < 0 || host > 65535 || container < 1 || container > 65535) throw new Error('Ports must be between 1 and 65535, or use auto for a host port');
    if (host && seen.has(host)) throw new Error('Host ports must be unique');
    if (host) seen.add(host);
    return { host, container };
  });
}
