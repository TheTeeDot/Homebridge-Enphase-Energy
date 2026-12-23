import { join } from 'node:path';

import { type CounterState, isCounterState } from './counter.js';
import { readJson, writeJson } from './files.js';

export type Totals = Record<string, CounterState | undefined>;

/** Undefined unless every total in it makes sense. */
function parse(value: unknown): Totals | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isCounterState)
    ? value as Totals
    : undefined;
}

/** Keeps the energy totals on disk, in two copies in case one is damaged. */
export class TotalsFile {
  private readonly files: string[];
  private writing: Promise<void> = Promise.resolve();

  constructor(directory: string) {
    this.files = ['energy.json', 'energy.backup.json'].map((name) => join(directory, name));
  }

  /** `damaged` is true when a copy could not be used, even if the other one could. */
  async load(): Promise<{ totals?: Totals; damaged: boolean }> {
    let damaged = false;
    for (const file of this.files) {
      try {
        const value = await readJson(file);
        const totals = parse(value);
        if (totals) {
          return { totals, damaged };
        }
        damaged ||= value !== undefined;
      } catch {
        damaged = true;
      }
    }
    return { damaged };
  }

  /** One save at a time, because they share a temporary file. */
  save(totals: Totals): Promise<void> {
    const write = async () => {
      for (const file of this.files) {
        await writeJson(file, totals);
      }
    };
    const result = this.writing.then(write);
    this.writing = result.catch(() => undefined);
    return result;
  }
}
