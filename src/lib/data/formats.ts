/** Format metadata loaded on demand from R2. */

import { createSignal } from 'solid-js';
import { dataClient } from './client';
import type { ArchetypeIndexEntry } from '../../types';
import frozenRetroSnapshot from '../../data/frozen-retro-formats.json';

/** Whether a format is still being played, which decides how it is grouped. */
export type FormatGroup = 'current' | 'past';

export interface TierFormat {
  /** Stable id. Never rename one. */
  id: string;
  label: string;
  group: FormatGroup;
}

interface SnapshotArchetype {
  name: string;
  icons: string[];
  share: number;
}

interface SnapshotFormat {
  id: string;
  label: string;
  group: string;
  archetypes: SnapshotArchetype[];
}

/**
 * Retired formats have settled metagames. Keep their last complete scrape in
 * the application so the picker still works when the live metadata request is
 * unavailable; a successful R2 refresh replaces this catalogue wholesale.
 */
const FROZEN_RETRO_FORMATS = frozenRetroSnapshot.formats as SnapshotFormat[];

/**
 * Standard's id. It is the default and the only format not in the snapshot.
 */
export const STANDARD_FORMAT_ID = 'standard';

const STANDARD: TierFormat = {
  id: STANDARD_FORMAT_ID,
  label: 'Standard',
  group: 'current'
};

const [scraped, setScraped] = createSignal<SnapshotFormat[]>(FROZEN_RETRO_FORMATS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validStrings(value: unknown, pattern: RegExp): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 2 &&
    value.every(item => typeof item === 'string' && pattern.test(item))
  );
}

function isArchetype(value: unknown): value is SnapshotArchetype {
  if (!isRecord(value) || typeof value.name !== 'string' || !value.name.trim() || value.name === 'Other') {
    return false;
  }
  return (
    typeof value.share === 'number' &&
    value.share > 0 &&
    value.share <= 100 &&
    validStrings(value.icons, /^[a-z0-9-]+$/)
  );
}

function isFormat(value: unknown): value is SnapshotFormat {
  if (!isRecord(value) || typeof value.id !== 'string' || !/^[a-z0-9-]+$/.test(value.id)) {
    return false;
  }
  if (value.id === STANDARD_FORMAT_ID || typeof value.label !== 'string' || !value.label.trim()) {
    return false;
  }
  if (value.group !== 'past' && value.group !== 'current') {
    return false;
  }
  const entries = value.archetypes;
  return (
    Array.isArray(entries) &&
    entries.length > 0 &&
    entries.every(isArchetype) &&
    new Set(entries.map(entry => entry.name)).size === entries.length
  );
}

export async function loadTierFormats(
  fetchSnapshot: () => Promise<unknown> = () => dataClient.fetchJson('/assets/format-archetypes.json')
): Promise<void> {
  const value = await fetchSnapshot();
  if (!isRecord(value) || !Array.isArray(value.formats) || !value.formats.every(isFormat)) {
    throw new Error('Invalid format archetype snapshot');
  }
  if (new Set(value.formats.map(format => format.id)).size !== value.formats.length) {
    throw new Error('Duplicate format IDs');
  }
  setScraped(value.formats);
}

/**
 * Every format the picker offers, in display order: Standard leads, then the
 * snapshot's own order, which its producer keeps in catalog order.
 */
export const tierFormats = (): TierFormat[] => [
  STANDARD,
  ...scraped().map(format => ({
    id: format.id,
    label: format.label,
    group: format.group === 'past' ? ('past' as const) : ('current' as const)
  }))
];

/** A snapshot format's archetypes, in descending play order. */
export async function fetchFormatArchetypes(id: string): Promise<ArchetypeIndexEntry[]> {
  return (scraped().find(entry => entry.id === id)?.archetypes ?? []).map(archetype => ({
    label: archetype.name,
    percent: archetype.share,
    icons: archetype.icons
  }));
}
