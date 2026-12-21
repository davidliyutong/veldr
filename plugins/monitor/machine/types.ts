// What the monitor's actions answer: the protocol's results as they go on
// the wire (plugins/monitor/protocol.ts). Optional members are left out
// when the machine does not report them.
import type { z } from '../../../backend/shared/vendor/zod.ts';
import type { metrics, processes, removableVolume, volumeActResult, volumeAction, volumesList } from '../protocol.ts';

export type Metrics = z.input<typeof metrics>;
export type CPU = Metrics['cpu'];
export type Memory = Metrics['memory'];
export type GPU = NonNullable<Metrics['gpus']>[number];
export type Network = Metrics['network'];
export type DiskIO = Metrics['diskIO'];
export type Disk = NonNullable<Metrics['disks']>[number];
export type Sensors = NonNullable<Metrics['sensors']>;
export type Temp = NonNullable<Sensors['temps']>[number];
export type Fan = NonNullable<Sensors['fans']>[number];
export type Processes = z.input<typeof processes>;
export type Process = NonNullable<Processes['processes']>[number];
export type RemovableVolume = z.input<typeof removableVolume>;
export type VolumesList = z.input<typeof volumesList>;
export type VolumeAction = z.output<typeof volumeAction>;
export type VolumeActResult = z.input<typeof volumeActResult>;

/** Cumulative bytes of one network interface. */
export interface NetCounter {
  rx: number;
  tx: number;
}

export const emptyMemory = (): Memory => ({
  totalBytes: 0,
  usedBytes: 0,
  availableBytes: 0,
  usedPct: 0,
  swapTotalBytes: 0,
  swapUsedBytes: 0,
});
