function unavailable() {
  throw new Error('Memory is unavailable in this distribution');
}
export { unavailable as MemoryBrowser, unavailable as projectGraph };
