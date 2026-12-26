/** Restrict credentials and device frames to a single origin. Plain HTTP is local development only. */
export function chamberOrigin(input: string): URL {
  const url = new URL(input);
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Use the Chamber HTTPS origin without credentials, path or parameters.');
  }
  return url;
}
