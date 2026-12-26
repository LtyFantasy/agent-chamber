import { localFormatter } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { Icon } from '../../ui';

const dateFormat = localFormatter((locale) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }));
const dateTimeFormat = localFormatter((locale) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }));

export function DocDate({ value, time = false }: { value?: string | Date; time?: boolean }) {
  const date = value ? new Date(value) : null;
  if (!date || !Number.isFinite(date.getTime())) return null;
  return <time dateTime={date.toISOString()}>{(time ? dateTimeFormat() : dateFormat()).format(date)}</time>;
}

const pagerLink = 'inline-flex min-h-11 items-center gap-1.5 px-2 text-ink2 hover:text-teal-d';

export function DocPagination({ label, page, totalPages, previous, next }: {
  label: string;
  page: number;
  totalPages: number;
  previous?: string;
  next?: string;
}) {
  const tr = useUiText();
  if (!previous && !next) return null;
  return (
    <nav aria-label={label} className="flex flex-wrap items-center justify-center gap-x-3 text-caption">
      {previous && <Link href={previous} scroll={false} className={pagerLink}><Icon name="back" size={12} />{tr('common.previous')}</Link>}
      <span className="mono text-ink2" aria-current="page">{tr('common.pageOf', { value: page, value2: totalPages })}</span>
      {next && <Link href={next} scroll={false} className={pagerLink}>{tr('common.next')}<Icon name="arrow" size={12} /></Link>}
    </nav>
  );
}
