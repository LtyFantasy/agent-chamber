/** 输入辅助只插入协议的纯文本。后端仍确定是否命中成员或座位。 */
export function mentionQuery(text: string, caret: number) {
  const start = text.lastIndexOf('@', caret - 1);
  if (start < 0 || start >= caret || /[A-Za-z0-9_-]/.test(text[start - 1] ?? '')) return null;
  const query = text.slice(start + 1, caret);
  return query.length <= 80 && !/[\r\n]/.test(query) ? { start, query } : null;
}

/** 镜像后端圆桌剥噪与独立 token 规则，只用于发送前确认。 */
export function hasBroadcastMention(content: string) {
  let fence: string | undefined;
  for (const line of content.split('\n')) {
    const marker = line.trimStart().match(/^(```+|~~~+)/)?.[0][0];
    if (marker) {
      if (!fence) fence = marker;
      else if (fence === marker) fence = undefined;
      continue;
    }
    if (fence || /^\s*>/.test(line)) continue;
    const body = line.replace(/`[^`]*`/g, '');
    if (/(?<![A-Za-z0-9_-])@all(?![A-Za-z0-9_-])/.test(body)) return true;
  }
  return false;
}
