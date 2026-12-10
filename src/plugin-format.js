export const pluginFileLimit = 600 * 1024;
const identifier = /^[a-z0-9-]{1,60}$/;
const controls = /\p{Cc}/u;
const label = (value, max) => typeof value === 'string' && value.trim() && [...value].length <= max && !controls.test(value);

function validOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value
      && url.hostname.includes('.') && !url.hostname.endsWith('.localhost')
      && !/^[0-9.]+$/.test(url.hostname);
  } catch { return false; }
}

export function parsePlugin(text) {
  let packageData;
  try { packageData = JSON.parse(text); }
  catch { throw new Error('This file does not contain valid plugin JSON.'); }
  const { manifest, html } = packageData || {};
  if (!manifest || manifest.api !== 1 || typeof manifest.id !== 'string'
      || !identifier.test(manifest.id) || manifest.id === 'calendar'
      || !label(manifest.name, 60) || typeof html !== 'string' || !html.trim()
      || new TextEncoder().encode(html).length > 512 * 1024) {
    throw new Error('Choose a valid Sumi v1 plugin package under 512 KB.');
  }
  const { description = '', commands = [], permissions = [], network = [] } = manifest;
  if (typeof description !== 'string' || [...description].length > 260 || controls.test(description)
      || !Array.isArray(commands) || commands.length > 12
      || commands.some(item => !item || typeof item.id !== 'string' || !identifier.test(item.id) || !label(item.title, 80))
      || new Set(commands.map(item => item.id)).size !== commands.length
      || !Array.isArray(permissions) || permissions.length > 1 || permissions.some(value => value !== 'calendar.read')
      || !Array.isArray(network) || network.length > 8 || network.some(value => typeof value !== 'string' || !validOrigin(value))) {
    throw new Error('The plugin has invalid commands, permissions, or HTTPS origins.');
  }
  return { manifest: { id: manifest.id, name: manifest.name, api: 1, description,
    commands: commands.map(({ id, title }) => ({ id, title })), permissions, network }, html };
}

export function validCalendarRange(start, end) {
  function timestamp(value) {
    if (typeof value !== 'string' || !/^\d{8}T\d{6}Z$/.test(value)) return NaN;
    const iso = value.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z');
    const date = new Date(iso);
    return Number.isFinite(+date) && date.toISOString() === iso.replace('Z', '.000Z') ? +date : NaN;
  }
  const range = timestamp(end) - timestamp(start);
  return range > 0 && range <= 45 * 86_400_000;
}
