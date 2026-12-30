/**
 * AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §12.43
 * Only visible, online device details mount this reader. Never poll the directory or open a session for metrics.
 */
import { useEffect, useState } from 'react';
import type { RemoteDeviceStatus } from '@agent-chamber/remote-protocol';
import { useUiText } from '../../i18n/client';
import { localFormatter } from '../../i18n/format';
import { HttpError } from '../../lib/http';
import type { RemoteApi } from '../../lib/remote-api';
import { Progress, Skeleton } from '../../ui';

const refreshMs = 3_000;
const numbers = localFormatter(
  (locale) => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }),
);

/** Wait for each read to settle before scheduling another. A hidden tab gives up its in-flight request. */
function useDeviceStatus(api: RemoteApi, id: string) {
  const [status, setStatus] = useState<RemoteDeviceStatus | null>();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let active: AbortController | undefined;
    let stopped = false;
    const read = async () => {
      if (document.hidden || stopped) return;
      active = new AbortController();
      const { signal } = active;
      try {
        const result = await api.deviceStatus(id, signal);
        if (signal.aborted) return;
        setStatus(result);
        if (result.status === 'unsupported' || result.status === 'offline') stopped = true;
      } catch (error) {
        if (signal.aborted) return;
        setStatus(null);
        // Older servers have no route. Do not repeat a rejected or unauthorized read.
        if (error instanceof HttpError && error.status && error.status < 500) stopped = true;
      }
      if (!stopped) timer = setTimeout(read, refreshMs);
    };
    const cancel = () => {
      clearTimeout(timer);
      active?.abort();
    };
    const onVisibility = () => {
      cancel();
      if (!document.hidden) void read();
    };
    document.addEventListener('visibilitychange', onVisibility);
    void read();
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      cancel();
    };
  }, [api, id]);
  return status;
}

function Metric({ label, percent, detail }: { label: string; percent?: number; detail: string }) {
  return (
    <div className="grid min-w-0 grid-cols-[auto_1fr_auto] items-baseline gap-x-2 gap-y-1 sm:grid-cols-[1fr_auto]">
      <span className="text-body-small font-medium text-ink">{label}</span>
      {percent !== undefined && (
        <>
          <span className="mono tabular-nums text-teal-d">{numbers().format(percent)}%</span>
          <Progress
            label={label}
            value={Math.round(percent * 10) / 10}
            className="col-span-full max-sm:row-start-2 motion-safe:[&>div]:transition-[width]"
          />
        </>
      )}
      <span className="tabular-nums text-right sm:text-left sm:col-span-full">{detail}</span>
    </div>
  );
}

/** Bytes use one shared binary unit for both quantities, so a nearly empty disk still reads correctly. */
function capacity({
  totalBytes,
  availableBytes,
  usage,
}: Extract<RemoteDeviceStatus, { status: 'online' }>['memory']) {
  const used = totalBytes - availableBytes;
  const gib = 1024 ** 3;
  const divisor = totalBytes >= gib * 1024 ? gib * 1024 : gib;
  const unit = divisor === gib ? 'GiB' : 'TiB';
  return {
    percent: usage,
    detail: `${numbers().format(used / divisor)} / ${numbers().format(totalBytes / divisor)} ${unit}`,
  };
}

export function DeviceRuntime({ api, id }: { api: RemoteApi; id: string }) {
  const tr = useUiText();
  const status = useDeviceStatus(api, id);
  if (status === undefined)
    return <Skeleton lines={4} label={tr('remote.deviceRuntime')} className="py-5" />;
  if (status?.status !== 'online') {
    return (
      <p className="py-3 text-code text-mute-strong">
        {status?.status === 'unsupported'
          ? tr('remote.deviceRuntimeUpgrade')
          : status?.status === 'offline'
            ? tr('common.offline')
            : tr('remote.deviceRuntimeUnavailable')}
      </p>
    );
  }
  const { os, arch, cpu, memory, disk, uptimeSeconds, latencyMs } = status;
  const hours = Math.floor(uptimeSeconds / 3600);
  const uptime =
    hours >= 24
      ? tr('remote.deviceDaysHours', { days: Math.floor(hours / 24), hours: hours % 24 })
      : tr('remote.deviceHoursMinutes', { hours, minutes: Math.floor(uptimeSeconds / 60) % 60 });
  const cores = tr('remote.deviceCores', { value: cpu.cores });
  return (
    <section
      aria-label={tr('remote.deviceRuntime')}
      className="space-y-3 border-t border-line py-4 text-code text-mute-strong"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <bdi className="text-ink2">{cpu.model}</bdi>
        <bdi>
          {os} · {arch}
        </bdi>
      </div>
      <div
        className={
          disk ? 'grid gap-3 sm:grid-cols-3 sm:gap-5' : 'grid gap-3 sm:grid-cols-2 sm:gap-5'
        }
      >
        <Metric
          label={tr('remote.deviceCpu')}
          percent={cpu.usage}
          detail={
            cpu.temperature === undefined
              ? cores
              : `${cores} · ${numbers().format(cpu.temperature)} °C`
          }
        />
        <Metric label={tr('remote.deviceMemory')} {...capacity(memory)} />
        {disk && <Metric label={tr('remote.deviceDisk')} {...capacity(disk)} />}
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 tabular-nums">
        <span>
          {tr('ops.uptime')} <span className="text-ink2">{uptime}</span>
        </span>
        <span>
          {tr('remote.deviceLatency')}{' '}
          <span className="text-ink2">{numbers().format(latencyMs)} ms</span>
        </span>
      </div>
    </section>
  );
}
