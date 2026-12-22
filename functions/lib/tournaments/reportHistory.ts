import type { PlayerReport } from '../../../shared/tournament/reports.js';
import { type Guard, keyHeldTo, rows } from '../d1.js';
import type { D1Like, D1Statement } from '../types.js';

/** When a page's tap was made, by its device's own clock, and that device, hashed: a device's last word is its latest. */
export interface Tap {
  at: number;
  from: string;
}

/** What a tap left: the report it filed, or with no outcome that the player took theirs back. */
export type Filed = Omit<PlayerReport, 'outcome'> & Partial<Pick<PlayerReport, 'outcome'>> & { tap?: Tap };

export interface ReportEvidence {
  version: number;
  report: PlayerReport;
  account: string | null;
  claimedAt: number | null;
}

/** What a tap adds to the history, with the event's own write. */
export type FiledEvidence = Pick<ReportEvidence, 'account' | 'claimedAt'> & { report: Filed };

/** Append filed reports in the event transaction; edits and staff acceptance never erase evidence. */
export function reportEvidenceWrites(
  db: D1Like,
  row: { code: string; version: number },
  evidence: FiledEvidence
): D1Statement[] {
  return [
    db
      .prepare(
        'INSERT INTO report_history (code, version, player_id, report, account_id, claimed_at) ' +
          'SELECT ?1, ?2, ?3, ?4, (SELECT id FROM users WHERE id = ?5), ?6 FROM tournaments WHERE code = ?1 AND version = ?7'
      )
      .bind(
        row.code,
        row.version + 1,
        evidence.report.by,
        JSON.stringify(evidence.report),
        evidence.account,
        evidence.claimedAt,
        row.version
      )
  ];
}

/** What players filed and took back after the event stood at `version`: a few rows, by the table's own key. */
export const filedSinceQuery = (db: D1Like, code: string, version: number): D1Statement =>
  db
    .prepare(
      "SELECT player_id, json_extract(report, '$.tap.at') AS tapped, json_extract(report, '$.tap.from') AS sender " +
        'FROM report_history WHERE code = ? AND version > ?'
    )
    .bind(code, version);

/** What was filed for a player since: the latest tap from the device asking, 0 for none, and whether another filed. */
export interface FiledSince {
  latest: number;
  elsewhere: boolean;
}

/** What `filedSinceQuery` read, for `player` as the device `from` asks. */
export function filedSince(read: { results?: unknown[] } | undefined, player: string, from: string): FiledSince {
  const filed = rows<{ player_id: string; tapped: number | null; sender: string | null }>(read).filter(
    row => row.player_id === player
  );
  return {
    latest: Math.max(0, ...filed.map(row => (row.sender === from ? (row.tapped ?? 0) : 0))),
    elsewhere: filed.some(row => row.sender !== from)
  };
}

/** Staff-only history, including each prior version of a player's report (see `reportEvidence`). */
export function reportEvidenceQuery(db: D1Like, code: string, guard?: Guard): D1Statement {
  const key = keyHeldTo(code, guard);
  return db
    .prepare(
      "SELECT version, json_remove(report, '$.tap') AS report, account_id, claimed_at FROM report_history " +
        `WHERE code = ${key.sql} AND json_extract(report, '$.outcome') IS NOT NULL ` +
        'ORDER BY version, player_id'
    )
    .bind(...key.values);
}

/** What `reportEvidenceQuery` read, as the event's report history: the reports, without the times one was taken back. */
export function reportEvidence(read: { results?: unknown[] } | undefined): ReportEvidence[] {
  return rows<{ version: number; report: string; account_id: string | null; claimed_at: number | null }>(read).map(
    row => ({
      version: row.version,
      report: JSON.parse(row.report) as PlayerReport,
      account: row.account_id,
      claimedAt: row.claimed_at
    })
  );
}
