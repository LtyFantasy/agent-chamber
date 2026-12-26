/** A pairing locator stays in the fragment, including during login. Only carry it back to /remote. */
export function remoteLinkFragment(path: string, hash: string): string {
  return path === '/remote' &&
    /^#connect=[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(hash)
    ? hash
    : '';
}
