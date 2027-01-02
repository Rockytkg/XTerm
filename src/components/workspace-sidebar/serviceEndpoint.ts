export function serviceEndpoint({
  bindIp = "",
  port,
}: {
  bindIp?: string;
  port?: number | string | null;
}): string {
  if (!port) return bindIp;
  return bindIp.includes(":") ? `[${bindIp}]:${port}` : `${bindIp}:${port}`;
}
