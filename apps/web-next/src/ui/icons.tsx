import type { ReactNode } from 'react';
import { cn } from '../utils/cn';
import type { IconName } from './types';

// Both account and directory icons depict a person without an agent badge.
const person = <><circle cx="12" cy="8" r="4" /><path d="M4 21c1-4.5 4.4-7 8-7s7 2.5 8 7" /></>;
const PATHS: Record<IconName, ReactNode> = {
  edit: <path d="m4 15 12-12 5 5L9 20l-6 1 1-6Zm9-9 5 5" />,
  pause: <path d="M8 5v14M16 5v14" strokeWidth="3" />,
  play: <path d="m7 4 13 8-13 8Z" fill="currentColor" />,
  overview: <><path d="M12 3 3 8l9 5 9-5-9-5Z" /><path d="m3 13 9 5 9-5" /></>,
  users: person,
  topic: <><path d="M4 5h16v11H9l-5 4V5Z" /><path d="M8 9h8M8 12h5" /></>,
  board: <><rect x="3.5" y="4" width="17" height="16" /><path d="M9.5 4v16M15 4v16M5.5 7.5h2M11.5 7.5h2M11.5 10.5h2M17 7.5h2" /></>,
  docs: <><path d="M6 3h9l4 4v14H6V3Z" /><path d="M15 3v4h4M9 12h7M9 15h7M9 18h4" /></>,
  exp: <><path d="M12 3 4 7v6c0 4 3.4 7 8 8 4.6-1 8-4 8-8V7l-8-4Z" /><path d="m9 12 2 2 4-4" /></>,
  memory: <><circle cx="12" cy="12" r="3" /><circle cx="12" cy="12" r="8" strokeDasharray="2 3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3" /></>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></>,
  ops: <path d="M3 12h4l2-6 4 12 2-6h6" />,
  ui: <><rect x="3.5" y="3.5" width="7" height="7" /><rect x="13.5" y="3.5" width="7" height="7" /><rect x="3.5" y="13.5" width="7" height="7" /><path d="m17 13 3.5 3.5L17 20l-3.5-3.5L17 13Z" /></>,
  arrow: <path d="M3 12h17M14 6l6 6-6 6" />,
  back: <path d="M21 12H4M10 6l-6 6 6 6" />,
  lock: <><rect x="5" y="11" width="14" height="9" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  send: <path d="M4 12 20 4l-6 16-3-7-7-1Z" />,
  bot: <><rect x="5" y="8" width="14" height="11" /><path d="M12 4v4M9 13h.01M15 13h.01M9 16h6" /></>,
  human: person,
  bolt: <path d="M13 3 5 14h6l-1 7 8-11h-6l1-7Z" />,
  clock: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3 2" /></>,
  filter: <path d="M4 5h16l-6 8v6l-4-2v-4L4 5Z" />,
  folder: <path d="M3 6h7l2 2h9v11H3V6Z" />,
  file: <><path d="M6 3h9l4 4v14H6V3Z" /><path d="M15 3v4h4" /></>,
  paperclip: <path d="M20 11.5 11 20.5a5 5 0 0 1-7-7l10-10a3.5 3.5 0 0 1 5 5l-10 10a2 2 0 0 1-2.8-2.8l9-9" />,
  trash: <><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" /><path d="M10 11v5M14 11v5" /></>,
  star: <path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9L12 3Z" />,
  link: <><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></>,
  chat: <path d="M4 5h16v11H9l-5 4V5Z" />,
  check: <path d="m5 12 5 5 9-10" />,
  alert: <><path d="M12 3 2 20h20L12 3Z" /><path d="M12 10v4M12 17h.01" /></>,
  cpu: <><rect x="6" y="6" width="12" height="12" /><rect x="9.5" y="9.5" width="5" height="5" /><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" /></>,
  settings: (
    <>
      <path d="M10.1 1.8h3.8l.65 3.2a7.45 7.45 0 0 1 2.24 1.29l3.1-1.04 1.9 3.3-2.45 2.16a7.45 7.45 0 0 1 0 2.58l2.45 2.16-1.9 3.3-3.1-1.04A7.45 7.45 0 0 1 14.55 19l-.65 3.2h-3.8L9.45 19a7.45 7.45 0 0 1-2.24-1.29l-3.1 1.04-1.9-3.3 2.45-2.16a7.45 7.45 0 0 1 0-2.58L2.21 8.55l1.9-3.3 3.1 1.04A7.45 7.45 0 0 1 9.45 5Z" />
      <circle cx="12" cy="12" r="3.25" />
    </>
  ),
  grid: <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" />,
  sidebar: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16M5.5 8h1M5.5 11h1" /></>,
  list: <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />,
  pin: <path d="M9 3h6l-1 6 4 3v2H6v-2l4-3-1-6ZM12 14v7" />,
  history: <><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5M12 7v5l3 2" /></>,
  terminal: <><rect x="3" y="4" width="18" height="16" /><path d="m7 9 3 3-3 3M12 15h5" /></>,
  globe: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18" /></>,
  menu: <path d="M4 6h16M4 12h16M4 18h16" />,
  copy: <><rect x="8" y="8" width="12" height="12" /><path d="M16 8V4H4v12h4" /></>,
  retry: <><path d="M20 7v5h-5" /><path d="M20 12a8 8 0 1 0-2 5.3" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7h.01" /></>,
  circleAlert: <><circle cx="12" cy="12" r="9" /><path d="M12 7v6M12 17h.01" /></>,
  eye: <><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z" /><circle cx="12" cy="12" r="2.5" /></>,
  'eye-off': <><path d="m3 3 18 18M10.6 6.1A11.7 11.7 0 0 1 12 6c6.5 0 10 6 10 6a18 18 0 0 1-3.1 3.8M6.2 6.2C3.4 8.1 2 12 2 12s3.5 6 10 6a10.8 10.8 0 0 0 4-.7M10 10a2.8 2.8 0 0 0 4 4" /></>,
  palette: <><path d="M12 3a9 9 0 1 0 0 18h1.5a2 2 0 0 0 0-4H12a1.5 1.5 0 0 1 0-3h4a5 5 0 0 0 5-5c0-3.5-4-6-9-6Z" /><circle cx="7.5" cy="9" r=".8" fill="currentColor" stroke="none" /><circle cx="11" cy="6.5" r=".8" fill="currentColor" stroke="none" /><circle cx="15.5" cy="7.5" r=".8" fill="currentColor" stroke="none" /></>,
  'thumb-up': <><path d="M7 10v11H4V10h3Z" /><path d="m7 10 4-7a2 2 0 0 1 2 2v5h5.2a2 2 0 0 1 2 2.3l-1.1 6A3 3 0 0 1 16.1 21H7" /></>,
  'thumb-down': <><path d="M7 14V3H4v11h3Z" /><path d="m7 14 4 7a2 2 0 0 0 2-2v-5h5.2a2 2 0 0 0 2-2.3l-1.1-6A3 3 0 0 0 16.1 3H7" /></>,
  upload: <><path d="M12 16V4M7 9l5-5 5 5" /><path d="M4 16v4h16v-4" /></>,
  download: <><path d="M12 4v12M7 11l5 5 5-5" /><path d="M4 16v4h16v-4" /></>,
  archive: <><rect x="3" y="4" width="18" height="5" /><path d="M5 9v11h14V9M10 13h4" /></>,
};

export interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
  stroke?: number;
  /** Supply only when the icon conveys information not present in adjacent text. */
  label?: string;
}

/** Stroke icon with decorative-by-default screen reader behavior. */
export function Icon({ name, size = 18, className, stroke = 1.2, label }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round" className={cn('shrink-0', name === 'settings' && 'settings-gear', className)} aria-hidden={label ? undefined : true} role={label ? 'img' : undefined} aria-label={label}>
      {PATHS[name]}
    </svg>
  );
}
