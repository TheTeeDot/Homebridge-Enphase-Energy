import type { TokenSource } from './auth.js';
import type { Send } from './http.js';

/** Totals are lifetime watt-hours. `source` changes when they come from somewhere else and can't be compared. */
export interface GridReading {
  source: string;
  /** Positive when importing, negative when exporting. */
  watts: number;
  importedWh: number;
  exportedWh: number;
}

export interface SolarReading {
  source: string;
  watts: number;
  producedWh: number;
}

export interface BatteryReading {
  /** Positive when charging, negative when discharging. */
  watts: number;
}

export interface Readings {
  grid?: GridReading;
  solar?: SolarReading;
  /** Null when there are no batteries. Undefined when they, or whether there are any, could not be read. */
  battery?: BatteryReading | null;
}

export interface Meter {
  eid: number;
  type: string;
  enabled: boolean;
  status: string;
}

export interface EnvoyInfo {
  firmware: string;
  meters: Meter[];
}

interface Connection extends EnvoyInfo {
  base: string;
  serial: string;
  needsToken: boolean;
  metersReadAt: number;
  noBatteries?: boolean;
}

/** Look for newly enabled meters this often. */
const METERS_REFRESH = 3_600_000;

function tag(xml: string, name: string): string | undefined {
  return new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(xml)?.[1];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function numbers<K extends string>(value: unknown, ...keys: K[]): Record<K, number> | undefined {
  const source = record(value);
  return keys.every((key) => Number.isFinite(source[key])) ? source as Record<K, number> : undefined;
}

export function parseMeters(value: unknown): Meter[] {
  return (Array.isArray(value) ? value : []).map(record)
    .filter((meter) => typeof meter.eid === 'number' && typeof meter.measurementType === 'string')
    .map((meter) => ({
      eid: meter.eid as number,
      type: meter.measurementType as string,
      enabled: meter.state === 'enabled',
      status: typeof meter.meteringStatus === 'string' ? meter.meteringStatus : 'normal',
    }));
}

/** Reads an Envoy over the local network. Every request to it is a GET, so nothing on it can change. */
export class EnvoyClient {
  private connection?: Connection;

  constructor(
    private readonly host: string,
    private readonly tokens: Pick<TokenSource, 'get' | 'reject'>,
    private readonly send: Send,
    private readonly wantBattery = true,
    private readonly onConnect: (info: EnvoyInfo) => void = () => undefined,
    private readonly now: () => number = Date.now,
  ) {}

  async read(): Promise<Readings> {
    const connection = await this.connect();
    const { meters, serial } = connection;
    const find = (type: string) => meters.find((meter) => meter.type === type && meter.enabled);
    const gridMeter = find('net-consumption');
    const solarMeter = find('production');
    const result: Readings = {};

    if (gridMeter || solarMeter) {
      const reply = await this.json(connection, '/ivp/meters/readings');
      const readings = (Array.isArray(reply) ? reply : []).map(record);
      const get = (meter: Meter | undefined) => meter && numbers(
        readings.find((reading) => reading.eid === meter.eid), 'activePower', 'actEnergyDlvd', 'actEnergyRcvd');
      const grid = get(gridMeter);
      if (grid) {
        result.grid = {
          source: `${serial}:meter`,
          watts: grid.activePower,
          importedWh: grid.actEnergyDlvd,
          exportedWh: grid.actEnergyRcvd,
        };
      }
      const solar = get(solarMeter);
      if (solar) {
        // The meter shows a few watts of the panels' own use at night. That is not production.
        result.solar = { source: `${serial}:meter`, watts: Math.max(0, solar.activePower), producedWh: solar.actEnergyDlvd };
      }
    }
    if (!solarMeter) {
      // Without a production meter, the Envoy adds up what the microinverters report.
      const total = numbers(await this.json(connection, '/api/v1/production'), 'wattsNow', 'wattHoursLifetime');
      if (total) {
        result.solar = { source: `${serial}:inverters`, watts: Math.max(0, total.wattsNow), producedWh: total.wattHoursLifetime };
      }
    }
    if (this.wantBattery) {
      result.battery = await this.battery(connection);
    }
    return result;
  }

  /** Envoys without batteries answer in different ways, so a failure here must not stop the other readings. */
  private async battery(connection: Connection): Promise<Readings['battery']> {
    if (connection.noBatteries) {
      return null;
    }
    let reply: unknown;
    try {
      reply = await this.json(connection, '/ivp/ensemble/power', true);
    } catch {
      return undefined;
    }
    // Some firmware spells the name with a colon in it.
    const list = record(reply)['devices:'] ?? record(reply).devices;
    if (reply === undefined || (Array.isArray(list) && list.length === 0)) {
      // Asked again when the meters are next checked.
      connection.noBatteries = true;
      return null;
    }
    const powers = (Array.isArray(list) ? list : []).map((device) => numbers(device, 'real_power_mw'));
    if (powers.length === 0 || powers.includes(undefined)) {
      return undefined;
    }
    // The Envoy counts discharging as positive.
    const discharging = powers.reduce((sum, power) => sum + power!.real_power_mw, 0) / 1000;
    return { watts: discharging === 0 ? 0 : -discharging };
  }

  private async connect(): Promise<Connection> {
    if (this.connection && this.now() - this.connection.metersReadAt < METERS_REFRESH) {
      return this.connection;
    }
    const { base, xml } = await this.info();
    const serial = tag(xml, 'sn');
    if (!serial) {
      throw new Error(`${this.host} replied, but not like an Envoy. Check the address in the settings.`);
    }
    const connection: Connection = {
      base,
      serial,
      firmware: tag(xml, 'software') ?? 'unknown',
      needsToken: tag(xml, 'web-tokens') === 'true',
      meters: [],
      metersReadAt: this.now(),
    };
    if (connection.needsToken && !base.startsWith('https:')) {
      throw new Error('The Envoy asks for a token but does not offer a secure connection, so none was sent.');
    }
    connection.meters = parseMeters(await this.json(connection, '/ivp/meters', true));
    const changed = JSON.stringify([this.connection?.firmware, this.connection?.meters])
      !== JSON.stringify([connection.firmware, connection.meters]);
    this.connection = connection;
    if (changed) {
      this.onConnect(connection);
    }
    return connection;
  }

  /** Firmware before 7 may only offer plain HTTP. */
  private async info(): Promise<{ base: string; xml: string }> {
    const get = async (base: string) => {
      const { status, body } = await this.send({ url: `${base}/info`, selfSigned: true });
      if (status !== 200) {
        throw new Error(`${this.host} replied to /info with status ${status}`);
      }
      return { base, xml: body };
    };
    try {
      return await get(`https://${this.host}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') {
        throw error;
      }
      return get(`http://${this.host}`);
    }
  }

  /** With `optional`, a missing page is undefined. Envoys without meter hardware don't have the meter pages. */
  private async json(connection: Connection, path: string, optional = false): Promise<unknown> {
    const request = async () => this.send({
      url: `${connection.base}${path}`,
      selfSigned: true,
      headers: {
        Accept: 'application/json',
        ...(connection.needsToken ? { Authorization: `Bearer ${await this.tokens.get(connection.serial)}` } : {}),
      },
    });
    let reply = await request();
    if (reply.status === 401 && connection.needsToken) {
      this.tokens.reject();
      reply = await request();
    }
    if (reply.status === 404 && optional) {
      return undefined;
    }
    if (reply.status !== 200) {
      throw new Error(`The Envoy replied to ${path} with status ${reply.status}`);
    }
    try {
      return JSON.parse(reply.body);
    } catch {
      throw new Error(`The Envoy's reply to ${path} was not readable`);
    }
  }
}
