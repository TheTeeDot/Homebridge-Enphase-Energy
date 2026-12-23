import { join } from 'node:path';

import type { API, DynamicPlatformPlugin, Logging, MatterAccessory, PlatformConfig } from 'homebridge';

import { Accessories, type Kind } from './accessories.js';
import { BatteryEnergy } from './battery.js';
import { type Config, parseConfig } from './config.js';
import { EnergyCounter, isCounterState } from './counter.js';
import { TokenSource } from './envoy/auth.js';
import { EnvoyClient, type EnvoyInfo, type Readings } from './envoy/client.js';
import { send } from './envoy/http.js';
import { readJson, writeJson } from './files.js';
import { PLUGIN_NAME } from './settings.js';

const KINDS = ['house', 'grid', 'solar', 'battery'] as const;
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

export class EnphaseEnergyPlatform implements DynamicPlatformPlugin {
  private readonly accessories: Accessories;
  private readonly directory: string;
  private readonly counters = Object.fromEntries(
    COUNTERS.map((name) => [name, new EnergyCounter()]),
  ) as Record<CounterName, EnergyCounter>;
  private readonly batteryEnergy = new BatteryEnergy(this.counters.batteryCharge, this.counters.batteryDischarge);

  private config?: Config;
  private client?: EnvoyClient;
  private savedState = '';
  private lastError?: string;
  private misses: Record<Kind, number> = { house: 0, grid: 0, solar: 0, battery: 0 };
  private batteryWarned = false;
  private failures = 0;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly log: Logging, rawConfig: PlatformConfig, private readonly api: API) {
    this.accessories = new Accessories(api, log);
    this.directory = join(api.user.storagePath(), PLUGIN_NAME);
    try {
      this.config = parseConfig(rawConfig);
    } catch (error) {
      log.error((error as Error).message);
      return;
    }
    const tokens = new TokenSource(this.config, join(this.directory, 'token.json'), send);
    this.client = new EnvoyClient(this.config.host, tokens, send,
      this.config.battery || this.config.house, (info) => this.describe(info));

    api.on('didFinishLaunching', () => {
      this.start().catch((error: Error) => log.error(`Could not start: ${error.message}`));
    });
    api.on('shutdown', () => {
      this.stopped = true;
      clearTimeout(this.timer);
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
    const saved = await readJson(join(this.directory, 'energy.json')) as Record<string, unknown> | undefined;
    for (const name of COUNTERS) {
      const state = saved?.[name];
      if (isCounterState(state)) {
        this.counters[name].state = state;
      }
    }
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
    try {
      await this.publish(await this.client!.read());
      if (this.lastError) {
        this.log.info('Reading the Envoy again');
      }
      this.lastError = undefined;
      this.failures = 0;
    } catch (error) {
      this.failures += 1;
      const message = (error as Error).message;
      // Say each problem once, not every 30 seconds.
      if (message !== this.lastError) {
        this.log.warn(`Could not update: ${message}`);
        this.lastError = message;
      }
      await this.publish({}).catch((failure: Error) => this.log.debug(failure.message));
    }
    if (!this.stopped) {
      const wait = Math.max(interval, Math.min(MAX_WAIT, interval * 2 ** Math.max(0, this.failures - 1)));
      this.timer = setTimeout(() => void this.poll(), wait);
    }
  }

  private async publish(readings: Readings): Promise<void> {
    const now = Date.now();
    const { grid, solar, battery } = readings;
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
      this.batteryWarned = false;
    } else if ((battery === undefined || this.counters.batteryCharge.state) && (grid || solar)
      && this.misses.battery >= STALE_AFTER && !this.batteryWarned && (this.config!.battery || this.config!.house)) {
      this.log.warn('The batteries aren\'t answering, so house and battery power can\'t be shown for now.');
      this.batteryWarned = true;
    }
    const house = this.house(readings, now);
    // Save first: after a crash, the totals must not be lower than what Apple Home has seen.
    await this.save();

    // Matter counts power going out as negative, so solar production is negative.
    const watts = { house, grid: grid?.watts, solar: solar && -solar.watts, battery: battery?.watts };
    for (const kind of this.kinds) {
      const value = watts[kind];
      this.misses[kind] = value === undefined ? this.misses[kind] + 1 : 0;
      if (value !== undefined) {
        await this.show(kind, value, now);
      } else if (this.misses[kind] >= STALE_AFTER) {
        await this.show(kind, null, now);
      }
    }
  }

  /**
   * What the house is using: everything that comes in from the grid, the panels and the batteries, less what goes out.
   * The Envoy's own consumption figure isn't used. It counts battery charging as house use, and some firmware gets it wrong.
   */
  private house({ grid, solar, battery }: Readings, now: number): number | undefined {
    // Leaving out batteries that didn't answer would be wrong by as much as they are moving.
    if (!grid || !solar || battery === undefined || (battery === null && this.counters.batteryCharge.state)) {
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

  private async save(): Promise<void> {
    const state = Object.fromEntries(COUNTERS.map((name) => [name, this.counters[name].state]));
    // The time alone isn't worth a write. Totals are what must survive a restart.
    const key = JSON.stringify(COUNTERS.map((name) => [state[name]?.source, state[name]?.raw, state[name]?.total]));
    if (key !== this.savedState) {
      await writeJson(join(this.directory, 'energy.json'), state);
      this.savedState = key;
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
