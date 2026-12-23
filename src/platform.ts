import { join } from 'node:path';

import type { API, DynamicPlatformPlugin, Logging, MatterAccessory, PlatformConfig } from 'homebridge';

import { Accessories, type Kind } from './accessories.js';
import { BatteryEnergy } from './battery.js';
import { type Config, parseConfig } from './config.js';
import { EnergyCounter } from './counter.js';
import { TokenSource } from './envoy/auth.js';
import { CertificateCheck } from './envoy/certificate.js';
import { EnvoyClient, type EnvoyInfo, type Readings } from './envoy/client.js';
import { envoySend, send } from './envoy/http.js';
import { PLUGIN_NAME } from './settings.js';
import { TotalsFile } from './totals.js';

const KINDS = ['house', 'grid', 'solar', 'battery'] as const;
const SOURCES = ['grid', 'solar', 'battery'] as const;
const COUNTERS = ['house', 'gridImport', 'gridExport', 'solar', 'batteryCharge', 'batteryDischarge'] as const;
/** The totals each device shows. */
const TOTALS: Record<Kind, { imported?: CounterName; exported?: CounterName }> = {
  house: { imported: 'house' },
  grid: { imported: 'gridImport', exported: 'gridExport' },
  solar: { exported: 'solar' },
  battery: { imported: 'batteryCharge', exported: 'batteryDischarge' },
};
type CounterName = typeof COUNTERS[number];

const MAX_WAIT = 5 * 60_000;
/** Stop showing live power after this many failed readings in a row. */
const STALE_AFTER = 3;
/** Grid and solar totals catch up from their meters after a crash, so only battery energy depends on this. */
const SAVE_EVERY = 5 * 60_000;

export class EnphaseEnergyPlatform implements DynamicPlatformPlugin {
  private readonly accessories: Accessories;
  private readonly counters = Object.fromEntries(
    COUNTERS.map((name) => [name, new EnergyCounter()]),
  ) as Record<CounterName, EnergyCounter>;
  private readonly batteryEnergy = new BatteryEnergy(this.counters.batteryCharge, this.counters.batteryDischarge);

  private config?: Config;
  private client?: EnvoyClient;
  private readonly totals: TotalsFile;
  private loaded = false;
  private savedState = '';
  private savedAt = -Infinity;
  /** Problems that have been logged and not yet solved. */
  private readonly problems = new Map<string, string>();
  /** Readings in a row without a value, for each device and for each thing that is read. */
  private readonly misses: Record<Kind, number> = { house: 0, grid: 0, solar: 0, battery: 0 };
  private readonly unread: Record<typeof SOURCES[number], number> = { grid: 0, solar: 0, battery: 0 };
  private failures = 0;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly log: Logging, rawConfig: PlatformConfig, private readonly api: API) {
    this.accessories = new Accessories(api, log);
    const directory = join(api.user.storagePath(), PLUGIN_NAME);
    this.totals = new TotalsFile(directory);
    try {
      this.config = parseConfig(rawConfig);
    } catch (error) {
      log.error((error as Error).message);
      return;
    }
    const { host, certificateCode, house, battery } = this.config;
    const certificate = new CertificateCheck(join(directory, 'certificate.json'), host, certificateCode);
    const tokens = new TokenSource(this.config, join(directory, 'token.json'), send);
    this.client = new EnvoyClient(host, tokens, envoySend(certificate), {
      wantBattery: house || battery,
      hasBatteries: () => this.counters.batteryCharge.state !== undefined,
      onConnect: (info) => {
        this.describe(info);
        certificate.remember().catch((error: Error) => log.warn(`Could not save the Envoy's certificate code: ${error.message}`));
      },
    });

    api.on('didFinishLaunching', () => {
      this.start().catch((error: Error) => log.error(`Could not start: ${error.message}`));
    });
    api.on('shutdown', () => {
      this.stopped = true;
      clearTimeout(this.timer);
      // Homebridge waits a few seconds for this.
      void this.save();
    });
  }

  /** This plugin has no HomeKit accessories, but Homebridge requires the method. */
  configureAccessory(): void {}

  configureMatterAccessory(accessory: MatterAccessory): void {
    this.accessories.restore(accessory);
  }

  private get kinds(): Kind[] {
    return KINDS.filter((kind) => this.config?.[kind]);
  }

  private async start(): Promise<void> {
    if (!this.api.matter) {
      this.log.error('Matter is off for this bridge. Apple Home\'s Energy view only reads Matter, ' +
        'so turn on Matter in the bridge settings and restart.');
      return;
    }
    const { totals, damaged } = await this.totals.load();
    if (damaged) {
      this.log.warn(totals ? 'The saved energy totals were damaged, so the backup copy was used.'
        : 'The saved energy totals were damaged and there was no backup, so the totals start again from zero.');
    }
    for (const name of COUNTERS) {
      this.counters[name].state = totals?.[name];
    }
    this.loaded = true;
    try {
      await this.accessories.removeExcept(this.kinds);
      // Homebridge drops devices that aren't registered again, so bring known ones back even if the Envoy is offline.
      for (const kind of this.kinds) {
        await this.show(kind, null, Date.now());
      }
    } catch (error) {
      this.log.warn(`Could not bring back the devices yet: ${(error as Error).message}`);
    }
    await this.poll();
  }

  private async poll(): Promise<void> {
    const interval = this.config!.pollSeconds * 1000;
    let readings: Readings | undefined;
    try {
      readings = await this.client!.read();
      this.solved('envoy', 'Reading the Envoy again');
      this.failures = 0;
    } catch (error) {
      this.failures += 1;
      this.problem('envoy', `Could not read the Envoy: ${(error as Error).message}`);
    }
    if (this.stopped) {
      return;
    }
    await this.publish(readings);
    if (!this.stopped) {
      const wait = Math.max(interval, Math.min(MAX_WAIT, interval * 2 ** Math.max(0, this.failures - 1)));
      this.timer = setTimeout(() => void this.poll(), wait);
    }
  }

  /** Say each problem once, not every 30 seconds. */
  private problem(about: string, message: string): void {
    if (this.problems.get(about) !== message) {
      this.problems.set(about, message);
      this.log.warn(message);
    }
  }

  private solved(about: string, message: string): void {
    if (this.problems.delete(about)) {
      this.log.info(message);
    }
  }

  /** Without readings, live power goes blank after a few tries. */
  private async publish(readings?: Readings): Promise<void> {
    const now = Date.now();
    const { grid, solar, battery } = readings ?? {};
    // Every total is kept up to date, even for devices that are turned off, because the house needs them all.
    if (grid) {
      this.counters.gridImport.update(`${grid.source}:import`, grid.importedWh, now);
      this.counters.gridExport.update(`${grid.source}:export`, grid.exportedWh, now);
    }
    if (solar) {
      this.counters.solar.update(solar.source, solar.producedWh, now);
    }
    if (battery) {
      this.batteryEnergy.update(battery.watts, now);
    }
    const house = readings && this.house(readings, now);
    if (readings) {
      this.reportMissing(readings);
      if (now - this.savedAt >= SAVE_EVERY || now < this.savedAt) {
        await this.save();
      }
    }

    // Matter counts power going out as negative, so solar production is negative.
    const watts = { house, grid: grid?.watts, solar: solar && -solar.watts, battery: battery?.watts };
    for (const kind of this.kinds) {
      const value = watts[kind];
      this.misses[kind] = value === undefined ? this.misses[kind] + 1 : 0;
      if (value === undefined && this.misses[kind] < STALE_AFTER) {
        continue;
      }
      // One device that can't be updated must not hold up the others.
      try {
        await this.show(kind, value ?? null, now);
        this.solved(`show ${kind}`, `Updating ${kind} in Apple Home again`);
      } catch (error) {
        this.problem(`show ${kind}`, `Could not update ${kind} in Apple Home: ${(error as Error).message}`);
      }
    }
  }

  /** The Envoy can answer and still leave something out, which would otherwise blank a device without a word. */
  private reportMissing(readings: Readings): void {
    for (const source of SOURCES) {
      const affected = this.kinds.filter((kind) => kind === source || kind === 'house');
      if (affected.length === 0) {
        continue;
      }
      if (readings[source] !== undefined) {
        this.unread[source] = 0;
        this.solved(source, `The Envoy is giving ${source} readings again`);
        continue;
      }
      this.unread[source] += 1;
      if (this.unread[source] >= STALE_AFTER) {
        this.problem(source, `The Envoy is not giving any ${source} readings, so there is no live power for now for: ${affected.join(', ')}`);
      }
    }
  }

  /**
   * What the house is using: everything that comes in from the grid, the panels and the batteries, less what goes out.
   * The Envoy's own consumption figure isn't used. It counts battery charging as house use, and some firmware gets it wrong.
   */
  private house({ grid, solar, battery }: Readings, now: number): number | undefined {
    // Leaving out batteries that didn't answer would be wrong by as much as they are moving.
    if (!grid || !solar || battery === undefined) {
      return undefined;
    }
    const total = (name: CounterName) => this.counters[name].state?.total ?? 0;
    const used = total('gridImport') - total('gridExport') + total('solar') + total('batteryDischarge') - total('batteryCharge');
    this.counters.house.update('house', used, now);
    // The readings are taken moments apart, so a sudden change can briefly add up to less than nothing.
    return Math.max(0, grid.watts + solar.watts - (battery?.watts ?? 0));
  }

  /** Does nothing until there has been at least one reading, now or in an earlier run. */
  private async show(kind: Kind, watts: number | null, at: number): Promise<void> {
    const { imported, exported } = TOTALS[kind];
    const importedWh = imported && this.counters[imported].state?.total;
    const exportedWh = exported && this.counters[exported].state?.total;
    if ((imported && importedWh === undefined) || (exported && exportedWh === undefined)) {
      return;
    }
    await this.accessories.show(kind, { watts, importedWh, exportedWh, at });
  }

  /** Never fails, because live power must carry on when the disk is full. */
  private async save(): Promise<void> {
    if (!this.loaded) {
      return;
    }
    const state = Object.fromEntries(COUNTERS.flatMap((name) => this.counters[name].state ? [[name, this.counters[name].state]] : []));
    // The time alone isn't worth a write.
    const key = JSON.stringify(Object.entries(state).map(([name, counter]) => [name, counter?.source, counter?.raw, counter?.total]));
    if (key === this.savedState) {
      return;
    }
    try {
      await this.totals.save(state);
      this.savedState = key;
      this.savedAt = Date.now();
      this.solved('save', 'Saving the energy totals again');
    } catch (error) {
      this.problem('save', `Could not save the energy totals, so they may be lost at the next restart: ${(error as Error).message}`);
    }
  }

  private describe({ firmware, meters }: EnvoyInfo): void {
    this.log.info(`Connected to the Envoy, firmware ${firmware}`);
    this.log.info(`Meters: ${meters.map((meter) => `${meter.type} ${meter.enabled ? 'enabled' : 'disabled'}`).join(', ') || 'none'}`);
    for (const meter of meters) {
      if (meter.enabled && meter.status !== 'normal') {
        this.log.warn(`The Envoy reports a problem with its ${meter.type} meter: ${meter.status}`);
      }
    }
    if ((this.config!.grid || this.config!.house) && !meters.some((meter) => meter.type === 'net-consumption' && meter.enabled)) {
      this.log.warn('The Envoy has no grid meter (net-consumption) turned on, so house and grid power can\'t be shown.');
    }
    if (this.config!.solar && !meters.some((meter) => meter.type === 'production' && meter.enabled)) {
      this.log.info('No production meter is turned on, so solar uses the totals from the microinverters.');
    }
  }
}
