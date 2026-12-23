import type { API, Logging, MatterAccessory } from 'homebridge';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

export type Kind = 'house' | 'grid' | 'solar' | 'battery';

export interface Values {
  /** Null when there is no current reading. Positive is energy coming in, negative going out, as Matter defines it. */
  watts: number | null;
  importedWh?: number;
  exportedWh?: number;
  at: number;
}

const KINDS = {
  // Apple Home takes its All Home figure from the electrical meter, so there must be only one.
  house: { type: 'ElectricalMeter', name: 'House', model: 'House consumption' },
  grid: { type: 'ElectricalSensor', name: 'Grid', model: 'Grid meter' },
  // Apple Home shows Matter's own solar and battery types as "Not Supported", so these are plain sensors.
  solar: { type: 'ElectricalSensor', name: 'Solar', model: 'Solar production' },
  battery: { type: 'ElectricalSensor', name: 'Battery', model: 'Battery power' },
} as const;

/** Publishes the readings as Matter devices, which are what Apple Home's Energy view reads. */
export class Accessories {
  private readonly restored = new Map<string, MatterAccessory>();
  private readonly shown = new Map<Kind, { energy: string; power: number | null }>();

  constructor(private readonly api: API, private readonly log: Logging) {}

  restore(accessory: MatterAccessory): void {
    this.restored.set(accessory.UUID, accessory);
  }

  /** Remove devices from an earlier run that are now turned off in the settings. */
  async removeExcept(kinds: Kind[]): Promise<void> {
    const wanted = new Set(kinds.map((kind) => this.uuid(kind)));
    const unwanted = [...this.restored.values()].filter((accessory) => !wanted.has(accessory.UUID));
    if (unwanted.length > 0) {
      await this.api.matter?.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, unwanted);
      unwanted.forEach((accessory) => this.restored.delete(accessory.UUID));
    }
  }

  async show(kind: Kind, values: Values): Promise<void> {
    const matter = this.api.matter;
    if (!matter) {
      return;
    }
    // Matter counts in milliwatts, milliwatt-hours and whole seconds.
    const endTimestamp = Math.floor(values.at / 1000);
    const amount = (wh: number) => ({ energy: Math.round(wh * 1000), endTimestamp });
    const energy = {
      ...(values.importedWh === undefined ? {} : { cumulativeEnergyImported: amount(values.importedWh) }),
      ...(values.exportedWh === undefined ? {} : { cumulativeEnergyExported: amount(values.exportedWh) }),
    };
    // Whole watts, so that Apple Home isn't told about changes nobody can see. Adding 0 turns -0 into 0.
    const power = { activePower: values.watts === null ? null : Math.round(values.watts) * 1000 + 0 };
    const energyKey = `${values.importedWh}/${values.exportedWh}`;
    const uuid = this.uuid(kind);
    const before = this.shown.get(kind);

    if (!before) {
      const { type, name, model } = KINDS[kind];
      await matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [{
        UUID: uuid,
        displayName: name,
        deviceType: matter.deviceTypes[type],
        manufacturer: 'Enphase',
        model,
        // Matter needs a serial number. This one doesn't reveal the Envoy's.
        serialNumber: uuid.replaceAll('-', '').slice(0, 16),
        context: {},
        clusters: { electricalEnergyMeasurement: energy, electricalPowerMeasurement: power },
      }]);
      if (!this.restored.delete(uuid)) {
        this.log.info(`Added ${name} to Matter`);
      }
    }
    // A restored device comes back with its old readings, so update after registering too.
    // Each energy update is sent straight to Apple Home, so skip the ones that change nothing.
    if (before?.energy !== energyKey) {
      await matter.updateAccessoryState(uuid, 'electricalEnergyMeasurement', energy);
    }
    if (!before || before.power !== power.activePower) {
      await matter.updateAccessoryState(uuid, 'electricalPowerMeasurement', power);
    }
    this.shown.set(kind, { energy: energyKey, power: power.activePower });
  }

  private uuid(kind: Kind): string {
    // The type is part of the identity: Apple Home drops a device that changes type.
    return this.api.hap.uuid.generate(`${PLUGIN_NAME}:${kind}:${KINDS[kind].type}`);
  }
}
