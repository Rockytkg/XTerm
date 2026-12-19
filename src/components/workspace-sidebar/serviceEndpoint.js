export function serviceEndpoint({ bindIp = "", port }) {
  if (!port) return bindIp;
  return bindIp.includes(":") ? `[${bindIp}]:${port}` : `${bindIp}:${port}`;
}
