/**
 * E5 — a falsifier is a testable observation, not a condition word plus prose.
 *
 * Shared by the UI and the server so the same rule is enforced in both places.
 * A falsifier must commit to something that can be checked and come out false:
 *
 *   1. A condition or comparator (if, when, unless, should, ...)
 *   2. A bound on the outcome — one of
 *        a rate        "3 of 10", "2 out of 5"
 *        a percentage  "15%", "15 percent"
 *        a comparison  "fewer than 3", "at least 2", "below 15%"
 *        a deadline    "within 30 days"
 *   3. An observable outcome verb in the SAME clause as that bound
 *      (convert, churn, sign, pay, prepay, commit, renew, say, ...).
 *
 * A bare count of a descriptive noun is not a bound and a descriptive noun is
 * not an outcome: "if there are 12 users in the room then the 7 interviews will
 * mention 9 teams" counts users, interviews and teams without committing to
 * anything, so it is refused. The number has to qualify the outcome that the
 * claim depends on.
 */

export interface FalsifierCheck {
  readonly ok: boolean;
  readonly reason: string | null;
}

/** The floor every writer of a resolution enforces. */
export const MIN_FALSIFIER_LENGTH = 40;

const CONDITION = /\b(if|when|unless|should)\b/i;

const QUANTITY = /(?:\d+(?:\.\d+)?\s*(?:%|percent\b)|(?:[$€£]\s*\d+|\b\d+(?:\.\d+)?\b))/i;

/** "3 of 10", "2 out of 5" — a rate measured on the outcome's population. */
const RATE = /\b\d+(?:\.\d+)?\s+(?:of|out of)\s+\d+(?:\.\d+)?\b/i;

/** "15%", "15 percent" — a measured share of the outcome. */
const PERCENTAGE = /\b\d+(?:\.\d+)?\s*(?:%|per\s?cent\b|percent\b)/i;

/** "fewer than 3", "at least 2", "below 15%" — an explicit comparison. */
const COMPARISON =
  /\b(?:fewer than|less than|more than|at least|at most|no more than|no fewer than|greater than|above|below|under|over|up to|exceeds?)\b[^.;:!?]{0,24}\d|\b\d[^.;:!?]{0,24}\b(?:or more|or less|or above|or below|at least|at most|above|below|under|over)\b/i;

/** "within 30 days", "in 2 weeks" — the deadline the outcome is measured in. */
const DEADLINE =
  /\b(?:within|in|after|before|for|during)\s+\d+\s*(?:second|seconds|minute|minutes|hour|hours|day|days|week|weeks|month|months|quarter|quarters|year|years)\b/i;

/**
 * Observable outcomes only. Descriptive nouns (users, interviews, accounts,
 * teams, pilots, ...) are deliberately absent: counting them commits to
 * nothing.
 */
const OUTCOME =
  /\b(?:convert(?:s|ed|ing)?|conversion|churn(?:s|ed|ing)?|sign(?:s|ed|ing)?|pay(?:s|ing|ment)?|paid|prepay(?:s|ing)?|prepaid|commit(?:s|ted|ting)?|commitment(?:s)?|refuse(?:s|d)?|decline(?:s|d)?|drop(?:s|ped)?|fail(?:s|ed|ure)?|adopt(?:s|ed|ion)?|renew(?:s|ed|al)?|respond(?:s|ed)?|reply(?:s|ied)?|answer(?:s|ed)?|book(?:s|ed|ing)?|cancel(?:s|led)?|leave(?:s)?|say(?:s|ing)?|said|report(?:s|ed|ing)?|buy(?:s|ing)?|bought|purchase(?:s|d)?|subscribe(?:s|d)?|upgrade(?:s|d)?|refer(?:s|red)?|recommend(?:s|ed)?|trial(?:s|ed)?|reorder(?:s|ed)?|expand(?:s|ed)?|stay|remain(?:s|ed)?)\b/i;

/** Clause separators: a bound only counts for the outcome in its own clause. */
const CLAUSE_SEPARATOR = /\b(?:then|otherwise|and|but|so|plus)\b|[,;:]/i;

/** True when one clause binds a quantity to an observable outcome. */
export function hasMeasurableOutcome(value: string): boolean {
  const text = value.trim();
  if (!QUANTITY.test(text)) return false;

  return text.split(CLAUSE_SEPARATOR).some((clause) => {
    const bound = RATE.test(clause) || PERCENTAGE.test(clause) || COMPARISON.test(clause) || DEADLINE.test(clause);
    return bound && OUTCOME.test(clause);
  });
}

/** The semantic check. The length floor lives in `validateFalsifier`. */
export function checkFalsifier(value: string): FalsifierCheck {
  const text = value.trim();
  const hasOutcome = hasMeasurableOutcome(text);

  // A short but genuinely measurable observation is stronger than forty
  // characters of prose. The 40-character floor applies only to vague text.
  if (text.length < MIN_FALSIFIER_LENGTH && !hasOutcome) {
    return { ok: false, reason: `A falsifier must be at least ${MIN_FALSIFIER_LENGTH} characters.` };
  }
  if (!CONDITION.test(text)) {
    return { ok: false, reason: "Name the condition: if, when, unless or should." };
  }
  if (!hasOutcome) {
    return {
      ok: false,
      reason:
        "FALSIFIER_NOT_OBSERVABLE: bind a number to the outcome (3 of 10, fewer than 3, 15%, within 30 days) and name what is observed.",
    };
  }
  return { ok: true, reason: null };
}

/**
 * The single validator for a falsifier: the length floor and the semantic
 * check in one place, so the UI, the API and the Worker cannot drift apart.
 * Every writer of a resolution enforces the floor; only the UI's live hint
 * uses the lenient `checkFalsifier`.
 */
export function validateFalsifier(value: string): FalsifierCheck {
  const text = value.trim();
  if (text.length < MIN_FALSIFIER_LENGTH) {
    return {
      ok: false,
      reason: `FALSIFIER_TOO_SHORT: a falsifier must be at least ${MIN_FALSIFIER_LENGTH} characters.`,
    };
  }
  return checkFalsifier(text);
}
