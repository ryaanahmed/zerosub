import { freshUsage, modelLimitUntil, quotaModel, relevantWindows, windowModel } from "../shared/quota";
import { peakUsage } from "../shared/format";
import type { Family, Usage, UsageWindow } from "../shared/model";
import {
  accountsOf,
  defaultAccount,
  findAccount,
  mainAccount,
  type Binding,
  type StoredAccount,
  type StoredState,
} from "./state";

export function isLimited(account: StoredAccount, now: number, model?: string | null): boolean {
  if (modelLimitUntil(account.modelLimits, model, now)) return true;
  if (!account.limitedUntil) return false;
  const until = Date.parse(account.limitedUntil);
  return Number.isFinite(until) && until > now;
}

export function isUsable(account: StoredAccount, now: number, model?: string | null): boolean {
  return account.signedIn && !account.disabled && !isLimited(account, now, model);
}

/** Fresh applicable windows also block routing before their persisted marks are reconciled. */
export function usageLimited(usage: Usage | null | undefined, now: number, model?: string | null): boolean {
  if (!freshUsage(usage, now)) return false;
  return relevantWindows(usage.windows, model).some((window) => {
    if (window.usedPercent < 100) return false;
    const reset = Date.parse(window.resetsAt ?? "");
    return !Number.isFinite(reset) || reset > now;
  });
}

/** Lower is better. Unknown usage ranks in the middle so a known-quiet account wins over a mystery. */
export function headroomScore(usage: Usage | null | undefined, model?: string | null): number {
  const peak = usage ? peakUsage(relevantWindows(usage.windows, model)) : null;
  return peak ? peak.usedPercent : 50;
}

/**
 * Whether the account's Fable quota is spent until a later reset, by a persisted mark or a fresh
 * reading. Shared quota left on such an account can only be spent by the other models.
 */
export function fableExhausted(account: StoredAccount, usage: Usage | null | undefined, now: number): boolean {
  if (modelLimitUntil(account.modelLimits, "fable", now)) return true;
  if (!freshUsage(usage, now)) return false;
  return usage.windows.some((window) => {
    if (windowModel(window) !== "fable" || window.usedPercent < 100) return false;
    const reset = Date.parse(window.resetsAt ?? "");
    return !Number.isFinite(reset) || reset > now;
  });
}

/**
 * Whether a usage window is a weekly one. Claude names them `seven_day`, `seven_day_<model>` and
 * `weekly_<model>`; Codex labels a window from its length, and a 7-day window reads "Weekly".
 */
export function isWeeklyWindow(window: UsageWindow): boolean {
  return /^(?:seven_day|weekly)(?:_|$)/.test(window.id) || /^weekly\b/i.test(window.label);
}

function futureTime(at: string | null | undefined, now: number): number | null {
  const time = Date.parse(at ?? "");
  return Number.isFinite(time) && time > now ? time : null;
}

/**
 * When the account's quota for this model next renews for free: the soonest future reset of a
 * relevant weekly window (for a named model, the shared weekly window and that model's own).
 * A reset time stays true while it is in the future, however old the reading.
 */
export function weeklyRollover(usage: Usage | null | undefined, now: number, model?: string | null): number | null {
  if (!usage) return null;
  const times = relevantWindows(usage.windows, model)
    .filter(isWeeklyWindow)
    .map((window) => futureTime(window.resetsAt, now))
    .filter((time): time is number => time !== null);
  return times.length > 0 ? Math.min(...times) : null;
}

/** When the account's next banked reset can no longer be used, if it has one and it expires. */
export function resetExpiry(usage: Usage | null | undefined, now: number): number | null {
  if (!usage?.resets || usage.resets.available <= 0) return null;
  return futureTime(usage.resets.expiresAt, now);
}

/**
 * The time by which this account's quota should be spent or be lost: the earlier of its next weekly
 * rollover and the expiry of a banked reset. The reading need not be fresh, since these times hold
 * while they are in the future. When a refresh fails the stored reading keeps the windows and resets
 * of the last reading that succeeded, so they are still used. Null when neither time is known.
 */
export function spendDeadline(usage: Usage | null | undefined, now: number, model?: string | null): number | null {
  const times = [weeklyRollover(usage, now, model), resetExpiry(usage, now)].filter((time): time is number => time !== null);
  return times.length > 0 ? Math.min(...times) : null;
}

/**
 * How long the pool's measured demand takes to fill one account from empty to its limit. An account
 * can reach its limit again at most once per this interval after its weekly rollover refills it.
 */
export const LIMIT_REFILL_MS = 48 * 60 * 60_000;

/**
 * Whether an account already at its limit should spend a banked reset now rather than hold it. A reset
 * buys the time until the account's own next weekly rollover, and that time only shrinks, so the only
 * reason to hold one is to spend it at a later limit. Between its weekly rollover R and the resets'
 * expiry L the account can reach its limit again floor((L - R) / LIMIT_REFILL_MS) times, and none
 * when R is at or after L, or unknown or past. Redeem now when it holds more resets than that. A reset
 * with no expiry is held.
 */
export function redeemBeforeLapse(usage: Usage | null | undefined, now: number, model?: string | null): boolean {
  const expiry = resetExpiry(usage, now);
  if (expiry === null || !usage?.resets) return false;
  const rollover = weeklyRollover(usage, now, model);
  const laterLimits = rollover === null || rollover >= expiry ? 0 : Math.floor((expiry - rollover) / LIMIT_REFILL_MS);
  return usage.resets.available > laterLimits;
}

/**
 * A fresh reading shows a relevant window shorter than a week at 90% or more that has not reset yet,
 * so new work would soon hit that limit.
 */
export function shortWindowPressure(usage: Usage | null | undefined, now: number, model?: string | null): boolean {
  if (!freshUsage(usage, now)) return false;
  return relevantWindows(usage.windows, model).some((window) => {
    if (isWeeklyWindow(window) || window.usedPercent < 90) return false;
    const reset = Date.parse(window.resetsAt ?? "");
    return !Number.isFinite(reset) || reset > now;
  });
}

/** Ascending order of rank tuples; `Infinity` is allowed, so compare rather than subtract. */
function compareRanks(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a < b) return -1;
    if (a > b) return 1;
  }
  return 0;
}

/** An agent on a named model other than Fable should spend Fable-exhausted accounts first. */
function prefersFableExhausted(model: string | null | undefined): boolean {
  const selected = quotaModel(model);
  return selected !== null && selected !== "fable";
}

/**
 * The usable account to spend next. For Opus, Sonnet and Haiku agents, accounts whose Fable quota is
 * spent rank ahead of every other account, so their remaining shared quota is used before a
 * Fable-capable account's. Then an account close to a limit shorter than a week ranks behind one that
 * is not. Then the account whose quota would be lost soonest goes first: the earlier of its weekly
 * rollover and its banked reset's expiry, with accounts of no known deadline last. Remaining ties go
 * to the most headroom, then the default, then the CLI login, then the oldest account.
 */
export function mostAvailable(
  state: StoredState,
  family: Family,
  usageOf: (accountId: string) => Usage | null | undefined,
  now: number,
  exclude: ReadonlySet<string> = new Set(),
  model?: string | null,
): StoredAccount | undefined {
  const preferred = defaultAccount(state, family)?.id;
  const candidates = accountsOf(state, family).filter(
    (account) => !exclude.has(account.id) && isUsable(account, now, model) &&
      !usageLimited(usageOf(account.id), now, model),
  );
  const spendExhaustedFirst = prefersFableExhausted(model);
  const rank = (account: StoredAccount) => {
    const usage = usageOf(account.id);
    return [
      spendExhaustedFirst && !fableExhausted(account, usage, now) ? 1 : 0,
      shortWindowPressure(usage, now, model) ? 1 : 0,
      spendDeadline(usage, now, model) ?? Number.POSITIVE_INFINITY,
      headroomScore(freshUsage(usage, now) ? usage : null, model),
      account.id === preferred ? 0 : 1,
      account.kind === "main" ? 0 : 1,
      Date.parse(account.createdAt) || 0,
    ];
  };
  candidates.sort((a, b) => compareRanks(rank(a), rank(b)));
  return candidates[0];
}

/** At a rolling-window limit now, by a persisted mark or a fresh reading. A spend cap does not count. */
export function windowLimited(account: StoredAccount, usage: Usage | null | undefined, now: number, model?: string | null): boolean {
  if (modelLimitUntil(account.modelLimits, model, now)) return true;
  if (account.limitKind !== "budget" && isLimited(account, now, model)) return true;
  return usageLimited(usage, now, model);
}

/** How far apart two weekly rollovers may be and still count as equally far away. */
const ROLLOVER_TOLERANCE_MS = 24 * 60 * 60_000;
const WEEK_MS = 7 * 24 * 60 * 60_000;

/**
 * Which account to spend a banked reset on when no account has room. A reset refills an account and
 * restarts its weekly window, so it buys the time until that account's own next weekly rollover: the
 * account whose rollover is farthest away gains the most (a missing or past rollover counts as a week
 * away). Between accounts whose rollovers are within a day of each other, the reset that expires sooner
 * is spent first, then the agent's own account. Only signed-in, enabled accounts at a window limit with
 * a banked reset count.
 */
export function redeemTarget(
  state: StoredState,
  family: Family,
  usageOf: (accountId: string) => Usage | null | undefined,
  now: number,
  model?: string | null,
  own?: string,
): StoredAccount | undefined {
  const candidates = accountsOf(state, family)
    .filter((account) => account.signedIn && !account.disabled)
    .map((account) => {
      const usage = usageOf(account.id);
      const offer = usage?.resets;
      const banked = !!offer && offer.available > 0 && (!offer.expiresAt || Date.parse(offer.expiresAt) > now);
      return {
        account,
        banked,
        limited: windowLimited(account, usage, now, model),
        rollover: weeklyRollover(usage, now, model) ?? now + WEEK_MS,
        expiry: resetExpiry(usage, now) ?? Number.POSITIVE_INFINITY,
      };
    })
    .filter((candidate) => candidate.banked && candidate.limited);
  if (candidates.length === 0) return undefined;

  const farthest = Math.max(...candidates.map((candidate) => candidate.rollover));
  const near = candidates.filter((candidate) => candidate.rollover >= farthest - ROLLOVER_TOLERANCE_MS);
  near.sort((a, b) =>
    compareRanks(
      [a.expiry, -a.rollover, a.account.id === own ? 0 : 1],
      [b.expiry, -b.rollover, b.account.id === own ? 0 : 1],
    ),
  );
  return near[0]?.account;
}

/**
 * Codex accounts at a window limit now that hold more banked resets than they could spend at later limits
 * before the resets expire (`redeemBeforeLapse`), so one is best spent at once.
 */
export function lapsingResets(
  state: StoredState,
  usageOf: (accountId: string) => Usage | null | undefined,
  now: number,
): StoredAccount[] {
  return state.accounts.filter((account) => {
    // Codex accounts only. A Claude account can be at one model's limit and have room for the others,
    // and with no agent to name a model here "at its limit" would count that as a limit.
    if (account.family !== "codex") return false;
    if (!account.signedIn || account.disabled) return false;
    const usage = usageOf(account.id);
    return redeemBeforeLapse(usage, now) && windowLimited(account, usage, now);
  });
}

export interface RouteInput {
  model?: string | null;
  agentId: string;
  family: Family;
  reason: "create" | "resume" | "refresh" | "import";
  now: number;
  autoSwitch: boolean;
  balanceNewAgents: boolean;
  /**
   * Whether an existing conversation can open on a different account. When it can't (Codex), a
   * thread stays on the account it started on, and only brand-new agents are balanced or rerouted.
   */
  portable: boolean;
  usageOf(accountId: string): Usage | null | undefined;
}

export interface RouteDecision {
  account: StoredAccount;
  /** A binding to persist so the agent stays where it was routed. */
  bind: Binding | null;
  /** Why the preferred account was skipped, if it was. */
  skipped: { account: StoredAccount; why: "limited" | "signed_out" | "disabled" } | null;
}

/**
 * Which account a session opens on: the agent's own binding, else (for balanced new agents) the
 * account to spend next by `mostAvailable`, else the default. An exhausted or signed-out choice is
 * swapped for the next usable account to spend when automatic switching is on — for new agents always, and for existing ones
 * only when their conversation can move between accounts. A disabled choice is always swapped,
 * and the agent keeps its own binding so it returns once the account is enabled again.
 */
export function chooseAccount(state: StoredState, input: RouteInput): RouteDecision | null {
  const accounts = accountsOf(state, input.family);
  if (accounts.length === 0) return null;
  const at = new Date(input.now).toISOString();
  const fresh = input.reason === "create";

  const binding = state.bindings[input.agentId];
  const bound = findAccount(state, binding?.accountId);
  let account = bound && bound.family === input.family ? bound : undefined;
  let bind: Binding | null = null;

  if (!account && fresh && input.balanceNewAgents && accounts.length > 1) {
    account = mostAvailable(state, input.family, input.usageOf, input.now, new Set(), input.model);
    if (account) bind = { accountId: account.id, source: "balance", at };
  }
  if (!account && fresh && prefersFableExhausted(input.model)) {
    // A new Opus, Sonnet or Haiku agent opens on a Fable-exhausted account when one has room.
    const first = mostAvailable(state, input.family, input.usageOf, input.now, new Set(), input.model);
    if (first && fableExhausted(first, input.usageOf(first.id), input.now)) {
      account = first;
      bind = { accountId: first.id, source: "balance", at };
    }
  }
  if (!account) {
    // An imported Codex thread most likely came from the user's own CLI, so it belongs to that login.
    const imported = !input.portable && input.reason === "import" ? mainAccount(state, input.family) : undefined;
    account = imported ?? defaultAccount(state, input.family);
    // A thread that can't move is pinned to the account it first opened on.
    if (account && !input.portable) bind = { accountId: account.id, source: "thread", at };
  }
  if (!account) return null;

  let skipped: RouteDecision["skipped"] = null;
  const why = !account.signedIn ? "signed_out" : account.disabled ? "disabled" : (isLimited(account, input.now, input.model) || usageLimited(input.usageOf(account.id), input.now, input.model)) ? "limited" : null;
  const mayMove = fresh || input.portable;
  if (why && mayMove && (input.autoSwitch || why !== "limited")) {
    const alternative = mostAvailable(state, input.family, input.usageOf, input.now, new Set([account.id]), input.model);
    if (alternative) {
      skipped = { account, why };
      account = alternative;
      // A thread that can't move lives where it starts. Otherwise a disabled account keeps its
      // agents' bindings, so they return when it's enabled again; a limit re-pins them.
      bind =
        !input.portable
          ? { accountId: alternative.id, source: "thread", at }
          : why === "disabled"
            ? null
            : { accountId: alternative.id, source: "auto", at };
    }
  }
  return { account, bind, skipped };
}

/** The account an agent is routed to right now, without side effects (for display). */
export function effectiveAccountId(state: StoredState, agentId: string, family: Family): string | undefined {
  const bound = findAccount(state, state.bindings[agentId]?.accountId);
  if (bound && bound.family === family) return bound.id;
  return defaultAccount(state, family)?.id;
}
