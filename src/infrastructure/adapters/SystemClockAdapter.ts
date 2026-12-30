import type { Clock } from '../../domain/ports.js';

/** A test can move the clock by at most one day. */
const MAX_OFFSET_MS = 86_400_000;

/** The system time plus a fixed offset, so that a test can pass a deadline without a real wait. */
export class SystemClockAdapter implements Clock {
  constructor(readonly offsetMs = 0) {}

  /** Reads the offset one time. A value that is not valid gives one warning line and the offset 0. */
  static fromEnvironment({ SDD_CLOCK_OFFSET_MS: value }: Readonly<Record<string, string | undefined>>, warn: (line: string) => void): SystemClockAdapter {
    if (value === undefined) return new SystemClockAdapter();
    if (/^\d{1,8}$/.test(value) && Number(value) <= MAX_OFFSET_MS) return new SystemClockAdapter(Number(value));
    warn(`SDD_CLOCK_OFFSET_MS must be an integer from 0 to ${MAX_OFFSET_MS}. Correct the value; the offset is 0 now.`);
    return new SystemClockAdapter();
  }

  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
}
