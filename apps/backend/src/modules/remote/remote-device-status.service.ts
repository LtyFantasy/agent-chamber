/**
 * AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §12.43
 * Read one live device via the owner's Web session or a visible Agent directory entry.
 * Never hold a database transaction across sampling or persist hardware data.
 */
import { Injectable, NotFoundException } from '@nestjs/common';
import type { DeviceSnapshot, RemoteDeviceStatus } from '@agent-chamber/remote-protocol';
import { ownerDirectoryFrom } from './remote-collaboration.scope';
import { RemoteSignals } from './remote.signals';
import { RemoteStore } from './remote.store';

type Viewer = { ownerId: string } | { readerId: string };
type Device = { name: string; leaseId: string | null };

/** Expose the same percentage to Web and MCP while retaining exact byte counts. */
function capacityReading(value: DeviceSnapshot['memory']) {
  const used = value.totalBytes - value.availableBytes;
  return { ...value, usage: Math.round((used / value.totalBytes) * 1000) / 10 };
}

/** The human owner can still inspect their device when Agent collaboration is paused. */
const ownerFrom = `
  FROM remote_endpoints e JOIN actors h ON h.id=e.owner_user_id
  WHERE e.owner_user_id=$1 AND e.revoked_at IS NULL
    AND h.type='human' AND h.status='active' AND h.deleted_at IS NULL`;

@Injectable()
export class RemoteDeviceStatusService {
  constructor(
    private readonly store: RemoteStore,
    private readonly signals: RemoteSignals,
  ) {}

  private async visible(viewer: Viewer, endpointId: string): Promise<Device> {
    const agent = 'readerId' in viewer;
    const [device] = await this.store.transaction((tx) =>
      tx.rows<Device>(
        `SELECT e.name, CASE WHEN e.last_seen_at>clock_timestamp()-interval '60 seconds'
           AND EXISTS (SELECT FROM remote_endpoint_credentials c WHERE c.endpoint_id=e.id
             AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp())
           THEN e.lease_id END AS "leaseId"
         ${agent ? ownerDirectoryFrom : ownerFrom}
         AND e.id=$2 LIMIT 1`,
        [agent ? viewer.readerId : viewer.ownerId, endpointId],
      ),
    );
    if (!device) throw new NotFoundException('Device not found');
    return device;
  }

  async read(viewer: Viewer, endpointId: string): Promise<RemoteDeviceStatus> {
    const device = await this.visible(viewer, endpointId);
    const result = await this.signals.sampleDevice(endpointId, device.leaseId);
    if (!('sampledAt' in result)) return { endpointId, name: device.name, ...result };
    // Access may have changed during the CPU sampling window, including on a shared read.
    const current = await this.visible(viewer, endpointId);
    const identity = { endpointId, name: current.name };
    if (current.leaseId !== device.leaseId) return { ...identity, status: 'offline' };
    return {
      ...identity,
      ...result,
      memory: capacityReading(result.memory),
      disk: result.disk && capacityReading(result.disk),
    };
  }
}
