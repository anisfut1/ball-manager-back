import type { MatchListItemDto } from "../../contracts/matches.js";

/**
 * Calendrier iCalendar (RFC 5545) des matchs d'une équipe. Fonction pure :
 * ni base, ni horloge implicite. Seuls les champs de `CalendarMatch` sont lus,
 * jamais une donnée de personne.
 */
export type CalendarMatch = Pick<MatchListItemDto, "id" | "matchDatetime" | "isHome" | "opponentName" | "venueLabel" | "status">;

export interface TeamCalendarInput {
  clubName: string;
  teamName: string;
  matches: readonly CalendarMatch[];
  now: Date;
  /** Lien web vers la fiche d'un match ; absent : ni `URL` ni `DESCRIPTION`. */
  matchUrl?: ((matchId: string) => string) | undefined;
}

/** Aucune heure de fin en base. */
const MATCH_DURATION_MS = 2 * 3_600_000;
const MAX_LINE_OCTETS = 75;

const STATUS: Record<CalendarMatch["status"], { ics: string; prefix: string }> = {
  scheduled: { ics: "CONFIRMED", prefix: "" },
  played: { ics: "CONFIRMED", prefix: "" },
  cancelled: { ics: "CANCELLED", prefix: "[ANNULÉ] " },
  forfeit: { ics: "CANCELLED", prefix: "[FORFAIT] " },
  postponed: { ics: "TENTATIVE", prefix: "[REPORTÉ] " },
};

const escapeText = (value: string): string => value.replaceAll("\\", "\\\\").replaceAll(";", "\\;").replaceAll(",", "\\,").replace(/\r\n|\r|\n/g, "\\n");

/** `YYYYMMDDTHHMMSSZ`. */
const utcStamp = (date: Date): string => date.toISOString().replace(/\.\d{3}|[-:]/g, "");

/** Pliage à 75 octets UTF-8, caractère par caractère : jamais de coupure au milieu d'un caractère. */
function fold(line: string): string {
  let folded = "";
  let octets = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char, "utf8");
    if (octets + size > MAX_LINE_OCTETS) {
      folded += "\r\n ";
      octets = 1;
    }
    folded += char;
    octets += size;
  }
  return folded;
}

function summary(teamName: string, match: CalendarMatch): string {
  const side = match.isHome === null ? "" : match.isHome ? " (dom.)" : " (ext.)";
  const title = match.opponentName === null ? "Match" : `vs ${match.opponentName}${side}`;
  return `${STATUS[match.status].prefix}${teamName} — ${title}`;
}

function event(input: TeamCalendarInput, match: CalendarMatch, start: string): string[] {
  const startsAt = new Date(start);
  const url = input.matchUrl?.(match.id);
  return [
    "BEGIN:VEVENT",
    `UID:match-${match.id}@ball-manager.fr`,
    `DTSTAMP:${utcStamp(input.now)}`,
    `DTSTART:${utcStamp(startsAt)}`,
    `DTEND:${utcStamp(new Date(startsAt.getTime() + MATCH_DURATION_MS))}`,
    `SUMMARY:${escapeText(summary(input.teamName, match))}`,
    `STATUS:${STATUS[match.status].ics}`,
    ...(match.venueLabel === null ? [] : [`LOCATION:${escapeText(match.venueLabel)}`]),
    ...(url ? [`URL:${url}`, `DESCRIPTION:${escapeText(url)}`] : []),
    "END:VEVENT",
  ];
}

export function buildTeamCalendarIcs(input: TeamCalendarInput): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Ball manager//Agenda equipe//FR",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(`${input.clubName} — ${input.teamName}`)}`,
    "X-WR-TIMEZONE:Europe/Paris",
    "REFRESH-INTERVAL;VALUE=DURATION:PT6H",
    "X-PUBLISHED-TTL:PT6H",
    ...input.matches.flatMap((match) => (match.matchDatetime ? event(input, match, match.matchDatetime) : [])),
    "END:VCALENDAR",
  ];
  return lines.map((line) => `${fold(line)}\r\n`).join("");
}
