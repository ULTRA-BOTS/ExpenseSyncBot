// Spreadsheet fixtures register their current-year sheet alongside historical sheets.
// Keep Date-based lookups aligned with their fixed 2026 seed data, not the CI calendar.
import { afterEach, beforeEach, setSystemTime } from 'bun:test';

export function useSpreadsheetFixtureClock(): void {
  beforeEach(() => setSystemTime(new Date('2026-12-15T12:00:00Z')));
  afterEach(() => setSystemTime());
}
