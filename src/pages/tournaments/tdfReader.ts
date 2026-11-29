/**
 * The TOM file reader alone, for the home page to load on the first .tdf
 * picked. Imported whole, the file's module would bring its writer's exports
 * along with it. A copy of the site's own download comes back as the site
 * had it: what tomReadable (src/lib/tournament/exportTdf.ts) gave TOM for its
 * own IDs and a missing birth year goes back to them, which no Player ID TOM
 * issues or birth year the site takes can be mistaken for.
 */
import { parseTdf as parse } from '../../../shared/tournament/tdf';

export const parseTdf = (source: string) =>
  parse(
    source
      .replace(/\b(user)?id="1(\d{9})"/g, '$1id="9$2"')
      .replaceAll('<birthdate>02/27/1899</birthdate>', '<birthdate></birthdate>')
  );
