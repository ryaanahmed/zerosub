import { describe, expect, it } from "vitest";
import type { Usage } from "../shared/model";
import { applyEnv } from "./adapter";
import { chooseAccount, isWeeklyWindow, lapsingResets, mostAvailable, redeemBeforeLapse, redeemTarget, spendDeadline } from "./routing";
import { emptyState, type StoredAccount, type StoredState } from "./state";

const NOW = Date.parse("2026-09-23T12:00:00Z");

function account(partial: Partial<StoredAccount> & Pick<StoredAccount, "id">): StoredAccount {
  return {
    family: "claude",
    label: partial.id,
    autoLabel: false,
    kind: "managed",
    home: `/homes/${partial.id}`,
    email: null,
    plan: null,
    organization: null,
    identity: null,
    signedIn: true,
    disabled: false,
    limitedUntil: null,
    limitKind: null,
    limitedAt: null,
    createdAt: "2026-09-01T00:00:00Z",
    ...partial,
  };
}

function stateWith(accounts: StoredAccount[], patch: Partial<StoredState> = {}): StoredState {
  return { ...emptyState(), accounts, ...patch };
}

function usage(percent: number): Usage {
  return {
    fetchedAt: "2026-09-23T11:59:00Z",
    windows: [{ id: "five_hour", label: "5-hour", usedPercent: percent, resetsAt: null }],
    error: null,
    cached: false,
    resets: null,
  };
}

const base = {
  agentId: "agent-1",
  family: "claude" as const,
  now: NOW,
  autoSwitch: true,
  balanceNewAgents: false,
  portable: true,
};

describe("chooseAccount", () => {
  const main = account({ id: "claude-main", kind: "main", home: null });
  const work = account({ id: "claude-work" });
  const personal = account({ id: "claude-personal" });

  it("uses the CLI login when nothing else is configured", () => {
    const decision = chooseAccount(stateWith([main, work]), { ...base, reason: "create", usageOf: () => null });
    expect(decision?.account.id).toBe("claude-main");
    expect(decision?.bind).toBeNull();
  });

  it("follows the chosen default", () => {
    const state = stateWith([main, work], { defaults: { claude: "claude-work", codex: null } });
    expect(chooseAccount(state, { ...base, reason: "resume", usageOf: () => null })?.account.id).toBe("claude-work");
  });

  it("prefers the agent's own binding over the default", () => {
    const state = stateWith([main, work, personal], {
      defaults: { claude: "claude-work", codex: null },
      bindings: { "agent-1": { accountId: "claude-personal", source: "user", at: "x" } },
    });
    expect(chooseAccount(state, { ...base, reason: "resume", usageOf: () => null })?.account.id).toBe("claude-personal");
  });

  it("ignores a binding to a removed account", () => {
    const state = stateWith([main, work], {
      bindings: { "agent-1": { accountId: "claude-gone", source: "user", at: "x" } },
    });
    expect(chooseAccount(state, { ...base, reason: "resume", usageOf: () => null })?.account.id).toBe("claude-main");
  });

  it("skips an exhausted account for the roomiest usable one", () => {
    const limited = account({ id: "claude-work", limitedUntil: "2026-09-23T14:00:00Z" });
    const state = stateWith([main, limited, personal], { defaults: { claude: "claude-work", codex: null } });
    const decision = chooseAccount(state, {
      ...base,
      reason: "resume",
      usageOf: (id) => (id === "claude-main" ? usage(80) : usage(10)),
    });
    expect(decision?.account.id).toBe("claude-personal");
    expect(decision?.bind?.source).toBe("auto");
    expect(decision?.skipped?.why).toBe("limited");
  });

  it("keeps an exhausted account when automatic switching is off", () => {
    const limited = account({ id: "claude-work", limitedUntil: "2026-09-23T14:00:00Z" });
    const state = stateWith([main, limited], { defaults: { claude: "claude-work", codex: null } });
    const decision = chooseAccount(state, { ...base, autoSwitch: false, reason: "resume", usageOf: () => null });
    expect(decision?.account.id).toBe("claude-work");
  });

  it("treats an expired limit as usable again", () => {
    const recovered = account({ id: "claude-work", limitedUntil: "2026-09-23T11:00:00Z" });
    const state = stateWith([main, recovered], { defaults: { claude: "claude-work", codex: null } });
    expect(chooseAccount(state, { ...base, reason: "resume", usageOf: () => null })?.account.id).toBe("claude-work");
  });

  it("spreads new agents by headroom when balancing", () => {
    const state = stateWith([main, work, personal]);
    const decision = chooseAccount(state, {
      ...base,
      balanceNewAgents: true,
      reason: "create",
      usageOf: (id) => ({ "claude-main": usage(60), "claude-work": usage(5), "claude-personal": usage(30) })[id],
    });
    expect(decision?.account.id).toBe("claude-work");
    expect(decision?.bind?.source).toBe("balance");
  });

  it("does not rebalance agents that already exist", () => {
    const state = stateWith([main, work]);
    const decision = chooseAccount(state, {
      ...base,
      balanceNewAgents: true,
      reason: "resume",
      usageOf: (id) => (id === "claude-work" ? usage(0) : usage(90)),
    });
    expect(decision?.account.id).toBe("claude-main");
  });

  it("returns null when the family has no accounts", () => {
    expect(chooseAccount(emptyState(), { ...base, reason: "create", usageOf: () => null })).toBeNull();
  });
});

describe("mostAvailable", () => {
  it("breaks ties toward the default account", () => {
    const main = account({ id: "claude-main", kind: "main", home: null });
    const work = account({ id: "claude-work" });
    const state = stateWith([main, work], { defaults: { claude: "claude-work", codex: null } });
    expect(mostAvailable(state, "claude", () => usage(20), NOW)?.id).toBe("claude-work");
  });

  it("never picks a signed-out account", () => {
    const main = account({ id: "claude-main", kind: "main", home: null, signedIn: false });
    const state = stateWith([main]);
    expect(mostAvailable(state, "claude", () => usage(0), NOW)).toBeUndefined();
  });
});

describe("non-portable conversations (Codex)", () => {
  const main = account({ id: "codex-main", family: "codex", kind: "main", home: null });
  const work = account({ id: "codex-work", family: "codex" });
  const codex = { ...base, family: "codex" as const, portable: false };

  it("pins a thread to the account it first opens on", () => {
    const decision = chooseAccount(stateWith([main, work]), { ...codex, reason: "resume", usageOf: () => null });
    expect(decision?.account.id).toBe("codex-main");
    expect(decision?.bind).toMatchObject({ accountId: "codex-main", source: "thread" });
  });

  it("keeps an existing thread on its exhausted account instead of breaking it", () => {
    const limited = account({ id: "codex-main", family: "codex", kind: "main", home: null, limitedUntil: "2026-09-23T14:00:00Z" });
    const state = stateWith([limited, work], {
      bindings: { "agent-1": { accountId: "codex-main", source: "thread", at: "x" } },
    });
    expect(chooseAccount(state, { ...codex, reason: "resume", usageOf: () => null })?.account.id).toBe("codex-main");
  });

  it("starts new agents on a usable account", () => {
    const limited = account({ id: "codex-main", family: "codex", kind: "main", home: null, limitedUntil: "2026-09-23T14:00:00Z" });
    const decision = chooseAccount(stateWith([limited, work]), { ...codex, reason: "create", usageOf: () => null });
    expect(decision?.account.id).toBe("codex-work");
    expect(decision?.bind).toMatchObject({ accountId: "codex-work", source: "thread" });
  });
});

describe("applyEnv", () => {
  it("sets values and drops inherited overrides", () => {
    expect(applyEnv({ CODEX_HOME: "/homes/work", CODEX_SQLITE_HOME: null }, { KEEP: "1", CODEX_SQLITE_HOME: "/x" })).toEqual({
      KEEP: "1",
      CODEX_HOME: "/homes/work",
    });
  });
});

describe("disabled accounts", () => {
  const main = account({ id: "claude-main", kind: "main", home: null });
  const work = account({ id: "claude-work" });
  const off = { disabled: true };

  it("routes around a disabled account but keeps the agent's own binding", () => {
    const pinned = stateWith([main, account({ id: "claude-work", ...off })], {
      bindings: { "agent-1": { accountId: "claude-work", source: "user", at: "2026-09-23T00:00:00Z" } },
    });
    const decision = chooseAccount(pinned, { ...base, reason: "refresh", usageOf: () => null });
    expect(decision?.account.id).toBe("claude-main");
    expect(decision?.skipped?.why).toBe("disabled");
    expect(decision?.bind).toBeNull(); // so the agent returns once the account is enabled again
  });

  it("skips a disabled default even with automatic switching off", () => {
    const state = stateWith([account({ id: "claude-main", kind: "main", home: null, ...off }), work]);
    const decision = chooseAccount(state, { ...base, autoSwitch: false, reason: "resume", usageOf: () => null });
    expect(decision?.account.id).toBe("claude-work");
    expect(decision?.bind).toBeNull();
  });

  it("pins a new ChatGPT thread where it actually starts", () => {
    const codexMain = account({ id: "codex-main", family: "codex", kind: "main", home: null, ...off });
    const codexWork = account({ id: "codex-work", family: "codex" });
    const decision = chooseAccount(stateWith([codexMain, codexWork]), {
      ...base,
      family: "codex",
      portable: false,
      reason: "create",
      usageOf: () => null,
    });
    expect(decision?.account.id).toBe("codex-work");
    expect(decision?.bind).toMatchObject({ accountId: "codex-work", source: "thread" });
  });

  it("leaves an existing ChatGPT thread on its disabled account, since it can't move", () => {
    const codexMain = account({ id: "codex-main", family: "codex", kind: "main", home: null });
    const codexWork = account({ id: "codex-work", family: "codex", ...off });
    const state = stateWith([codexMain, codexWork], {
      bindings: { "agent-1": { accountId: "codex-work", source: "thread", at: "2026-09-23T00:00:00Z" } },
    });
    const decision = chooseAccount(state, { ...base, family: "codex", portable: false, reason: "resume", usageOf: () => null });
    expect(decision?.account.id).toBe("codex-work");
  });

  it("is never the most available account", () => {
    const state = stateWith([main, account({ id: "claude-work", ...off })]);
    const usageOf = (id: string) => usage(id === "claude-main" ? 90 : 5);
    expect(mostAvailable(state, "claude", usageOf, NOW)?.id).toBe("claude-main");
  });
});

describe("Fable-exhausted accounts", () => {
  const fresh = account({ id: "claude-fresh" });
  const spent = account({ id: "claude-spent" });
  const state = stateWith([fresh, spent], { defaults: { claude: "claude-fresh", codex: null } });

  function weekly(shared: number, fable: number): Usage {
    return {
      fetchedAt: "2026-09-23T11:59:00Z",
      windows: [
        { id: "seven_day", label: "Weekly", usedPercent: shared, resetsAt: "2026-09-25T00:00:00Z" },
        { id: "weekly_fable", label: "Weekly · Fable", usedPercent: fable, resetsAt: "2026-09-25T00:00:00Z" },
      ],
      error: null,
      cached: false,
      resets: null,
    };
  }
  const usageOf = (id: string) => (id === "claude-spent" ? weekly(60, 100) : weekly(0, 0));

  it("opens a new Opus agent on the Fable-exhausted account despite its lower shared headroom", () => {
    const decision = chooseAccount(state, { ...base, reason: "create", model: "claude-opus-5-5", usageOf });
    expect(decision?.account.id).toBe("claude-spent");
    expect(decision?.bind?.accountId).toBe("claude-spent");
  });

  it("keeps a new Fable agent on the default account", () => {
    const decision = chooseAccount(state, { ...base, reason: "create", model: "claude-fable-5-2", usageOf });
    expect(decision?.account.id).toBe("claude-fresh");
  });

  it("keeps an agent of unknown model on the default account", () => {
    const decision = chooseAccount(state, { ...base, reason: "create", usageOf });
    expect(decision?.account.id).toBe("claude-fresh");
  });

  it("falls back to the default when the Fable-exhausted account has no shared quota left", () => {
    const full = (id: string) => (id === "claude-spent" ? weekly(100, 100) : weekly(0, 0));
    const decision = chooseAccount(state, { ...base, reason: "create", model: "claude-opus-5-5", usageOf: full });
    expect(decision?.account.id).toBe("claude-fresh");
  });

  it("ranks Fable-exhausted accounts first when an Opus agent fails over", () => {
    expect(mostAvailable(state, "claude", usageOf, NOW, new Set(), "claude-opus-5-5")?.id).toBe("claude-spent");
    expect(mostAvailable(state, "claude", usageOf, NOW, new Set(), "claude-fable-5-2")?.id).toBe("claude-fresh");
  });
});

describe("spending order", () => {
  const HOUR = 60 * 60_000;
  const at = (offset: number) => new Date(NOW + offset).toISOString();
  const early = account({ id: "claude-early" });
  const late = account({ id: "claude-late" });
  // The default would win every tie, so each test shows the deadline beating it.
  const state = stateWith([late, early], { defaults: { claude: "claude-late", codex: null } });

  function reading(options: {
    used?: number;
    shortUsed?: number;
    weekly?: string | null;
    expires?: string | null;
    banked?: number;
    fetchedAt?: string;
    error?: string | null;
  }): Usage {
    return {
      fetchedAt: options.fetchedAt ?? "2026-09-23T11:59:00Z",
      windows: [
        { id: "five_hour", label: "5-hour", usedPercent: options.shortUsed ?? 10, resetsAt: at(2 * HOUR) },
        { id: "seven_day", label: "Weekly", usedPercent: options.used ?? 10, resetsAt: options.weekly ?? null },
      ],
      error: options.error ?? null,
      cached: false,
      resets: options.banked
        ? { available: options.banked, usableNow: false, blockedReason: null, expiresAt: options.expires ?? null, refills: [], label: null }
        : null,
    };
  }

  it("spends an account whose reset lapses before another's weekly rollover", () => {
    const usageOf = (id: string) =>
      id === "claude-early" ? reading({ weekly: at(5 * 24 * HOUR), banked: 1, expires: at(10 * HOUR) }) : reading({ weekly: at(24 * HOUR) });
    expect(mostAvailable(state, "claude", usageOf, NOW)?.id).toBe("claude-early");
  });

  it("spends an account whose weekly rollover comes before another's reset lapses", () => {
    const usageOf = (id: string) =>
      id === "claude-early" ? reading({ weekly: at(20 * HOUR) }) : reading({ weekly: at(5 * 24 * HOUR), banked: 1, expires: at(30 * HOUR) });
    expect(mostAvailable(state, "claude", usageOf, NOW)?.id).toBe("claude-early");
  });

  it("ranks by deadline before headroom", () => {
    const usageOf = (id: string) =>
      id === "claude-early" ? reading({ used: 80, weekly: at(24 * HOUR) }) : reading({ used: 5, weekly: at(3 * 24 * HOUR) });
    expect(mostAvailable(state, "claude", usageOf, NOW)?.id).toBe("claude-early");
  });

  it("still counts the times of a stale reading, or of one kept after a failed refresh", () => {
    const stale = reading({ weekly: at(24 * HOUR), fetchedAt: at(-6 * HOUR) });
    const kept = { ...stale, error: "Usage request failed (HTTP 429)" };
    for (const old of [stale, kept]) {
      const usageOf = (id: string) => (id === "claude-early" ? old : reading({ weekly: at(3 * 24 * HOUR) }));
      expect(mostAvailable(state, "claude", usageOf, NOW)?.id).toBe("claude-early");
    }
  });

  it("ignores a time that has already passed", () => {
    const usageOf = (id: string) =>
      id === "claude-early"
        ? reading({ weekly: at(-HOUR), banked: 1, expires: at(-HOUR) })
        : reading({ weekly: at(3 * 24 * HOUR) });
    expect(spendDeadline(usageOf("claude-early"), NOW)).toBeNull();
    expect(mostAvailable(state, "claude", usageOf, NOW)?.id).toBe("claude-late");
  });

  it("ignores the expiry of an offer with no resets left", () => {
    expect(spendDeadline(reading({ banked: 0, expires: at(HOUR) }), NOW)).toBeNull();
  });

  it("keeps new work off an account close to its 5-hour limit", () => {
    const usageOf = (id: string) =>
      id === "claude-early" ? reading({ shortUsed: 92, weekly: at(24 * HOUR) }) : reading({ weekly: at(3 * 24 * HOUR) });
    expect(mostAvailable(state, "claude", usageOf, NOW)?.id).toBe("claude-late");
  });

  it("ignores short-window pressure from a stale reading", () => {
    const usageOf = (id: string) =>
      id === "claude-early"
        ? reading({ shortUsed: 92, weekly: at(24 * HOUR), fetchedAt: at(-HOUR) })
        : reading({ weekly: at(3 * 24 * HOUR) });
    expect(mostAvailable(state, "claude", usageOf, NOW)?.id).toBe("claude-early");
  });

  it("ranks an account with no known deadline after every account with one", () => {
    const usageOf = (id: string) => (id === "claude-early" ? reading({ used: 70, weekly: at(6 * 24 * HOUR) }) : reading({ used: 0 }));
    expect(mostAvailable(state, "claude", usageOf, NOW)?.id).toBe("claude-early");
  });

  it("uses the agent's model's weekly window and the shared one", () => {
    const usageOf = (id: string): Usage => {
      const shared = reading({ weekly: at(5 * 24 * HOUR) });
      if (id !== "claude-early") return { ...shared, windows: [...shared.windows] };
      return {
        ...shared,
        windows: [...shared.windows, { id: "seven_day_opus", label: "Weekly · Opus", usedPercent: 10, resetsAt: at(24 * HOUR) }],
      };
    };
    expect(mostAvailable(state, "claude", usageOf, NOW, new Set(), "claude-opus-5-5")?.id).toBe("claude-early");
    expect(mostAvailable(state, "claude", usageOf, NOW, new Set(), "claude-sonnet-5-5")?.id).toBe("claude-late");
  });

  it("still ranks Fable-exhausted accounts first for an Opus agent", () => {
    const usageOf = (id: string): Usage => {
      if (id === "claude-early") return reading({ weekly: at(HOUR), banked: 1, expires: at(HOUR) });
      const spent = reading({ weekly: at(6 * 24 * HOUR) });
      return { ...spent, windows: [...spent.windows, { id: "weekly_fable", label: "Weekly · Fable", usedPercent: 100, resetsAt: at(6 * 24 * HOUR) }] };
    };
    expect(mostAvailable(state, "claude", usageOf, NOW, new Set(), "claude-opus-5-5")?.id).toBe("claude-late");
    expect(mostAvailable(state, "claude", usageOf, NOW)?.id).toBe("claude-early");
  });

  it("tells weekly windows from shorter ones for both providers", () => {
    const window = (id: string, label: string) => ({ id, label, usedPercent: 0, resetsAt: null });
    expect(isWeeklyWindow(window("seven_day", "Weekly"))).toBe(true);
    expect(isWeeklyWindow(window("seven_day_opus", "Weekly · Opus"))).toBe(true);
    expect(isWeeklyWindow(window("weekly_fable", "Weekly · Fable"))).toBe(true);
    expect(isWeeklyWindow(window("five_hour", "5-hour"))).toBe(false);
    expect(isWeeklyWindow(window("secondary", "Weekly"))).toBe(true);
    expect(isWeeklyWindow(window("primary", "5-hour"))).toBe(false);
  });
});

describe("redeemTarget", () => {
  const HOUR = 60 * 60_000;
  const at = (offset: number) => new Date(NOW + offset).toISOString();
  const limit = { limitedUntil: at(3 * HOUR), limitKind: "window" as const };
  const own = account({ id: "claude-own", ...limit });
  const other = account({ id: "claude-other", ...limit });

  function banked(weekly: string | null, expires: string | null, available = 1): Usage {
    return {
      fetchedAt: at(-2 * HOUR),
      windows: [{ id: "seven_day", label: "Weekly", usedPercent: 100, resetsAt: weekly }],
      error: null,
      cached: false,
      resets: { available, usableNow: true, blockedReason: null, expiresAt: expires, refills: [], label: null },
    };
  }

  it("spends the reset where the weekly rollover is farthest away", () => {
    const usageOf = (id: string) => (id === "claude-own" ? banked(at(24 * HOUR), at(2 * HOUR)) : banked(at(5 * 24 * HOUR), null));
    expect(redeemTarget(stateWith([own, other]), "claude", usageOf, NOW, null, "claude-own")?.id).toBe("claude-other");
  });

  it("counts a missing or past rollover as a week away", () => {
    const usageOf = (id: string) => (id === "claude-own" ? banked(at(5 * 24 * HOUR), null) : banked(at(-HOUR), null));
    expect(redeemTarget(stateWith([own, other]), "claude", usageOf, NOW, null, "claude-own")?.id).toBe("claude-other");
  });

  it("spends the reset that expires sooner when rollovers are within a day", () => {
    const usageOf = (id: string) =>
      id === "claude-own" ? banked(at(5 * 24 * HOUR), at(3 * 24 * HOUR)) : banked(at(4.5 * 24 * HOUR), at(24 * HOUR));
    expect(redeemTarget(stateWith([own, other]), "claude", usageOf, NOW, null, "claude-own")?.id).toBe("claude-other");
  });

  it("keeps the agent's own account on a full tie", () => {
    const usageOf = () => banked(at(5 * 24 * HOUR), null);
    expect(redeemTarget(stateWith([other, own]), "claude", usageOf, NOW, null, "claude-own")?.id).toBe("claude-own");
  });

  it("skips accounts with room, without resets, on a spend cap, disabled or signed out", () => {
    const far = banked(at(6 * 24 * HOUR), null);
    const accounts = [
      own,
      account({ id: "claude-roomy" }),
      account({ id: "claude-empty", ...limit }),
      account({ id: "claude-capped", limitedUntil: at(3 * HOUR), limitKind: "budget" }),
      account({ id: "claude-off", ...limit, disabled: true }),
      account({ id: "claude-out", ...limit, signedIn: false }),
    ];
    const usageOf = (id: string) =>
      id === "claude-own" ? banked(at(HOUR), null) : id === "claude-empty" ? banked(at(6 * 24 * HOUR), null, 0) : far;
    expect(redeemTarget(stateWith(accounts), "claude", usageOf, NOW, null, "claude-own")?.id).toBe("claude-own");
  });

  it("finds nothing when no limited account holds a reset", () => {
    expect(redeemTarget(stateWith([own, other]), "claude", () => null, NOW, null, "claude-own")).toBeUndefined();
  });
});

describe("lapsingResets", () => {
  const HOUR = 60 * 60_000;
  const at = (offset: number) => new Date(NOW + offset).toISOString();
  const limit = { limitedUntil: at(3 * HOUR), limitKind: "window" as const };

  /** `available` resets expiring at `expires`, on an account whose weekly window rolls over at `weekly`. */
  function offer(expires: string | null, weekly: string | null = null, available = 1): Usage {
    return {
      fetchedAt: at(-3 * HOUR),
      windows: [{ id: "seven_day", label: "Weekly", usedPercent: 40, resetsAt: weekly }],
      error: null,
      cached: false,
      resets: { available, usableNow: true, blockedReason: null, expiresAt: expires, refills: [], label: null },
    };
  }

  it("redeems when the weekly rollover comes after the resets expire", () => {
    expect(redeemBeforeLapse(offer(at(3 * 24 * HOUR), at(5 * 24 * HOUR)), NOW)).toBe(true);
  });

  it("redeems one of two resets when only one later limit fits before they expire", () => {
    // 60 hours between the rollover and the expiry leave room for one more limit.
    expect(redeemBeforeLapse(offer(at(4 * 24 * HOUR + 60 * HOUR), at(4 * 24 * HOUR), 2), NOW)).toBe(true);
  });

  it("holds a single reset that a later limit can still use", () => {
    expect(redeemBeforeLapse(offer(at(4 * 24 * HOUR + 60 * HOUR), at(4 * 24 * HOUR), 1), NOW)).toBe(false);
  });

  it("holds a reset whose expiry is far away", () => {
    expect(redeemBeforeLapse(offer(at(60 * 24 * HOUR), at(3 * 24 * HOUR), 3), NOW)).toBe(false);
  });

  it("redeems when the rollover is unknown or past, and holds a reset that never expires", () => {
    expect(redeemBeforeLapse(offer(at(30 * 24 * HOUR), null), NOW)).toBe(true);
    expect(redeemBeforeLapse(offer(at(30 * 24 * HOUR), at(-HOUR)), NOW)).toBe(true);
    expect(redeemBeforeLapse(offer(null, at(24 * HOUR)), NOW)).toBe(false);
    expect(redeemBeforeLapse(offer(at(-HOUR), at(24 * HOUR)), NOW)).toBe(false);
  });

  it("lists only enabled, signed-in accounts at a window limit that should redeem now", () => {
    const state = stateWith([
      account({ id: "codex-lapsing", family: "codex", ...limit }),
      account({ id: "codex-roomy", family: "codex" }),
      account({ id: "codex-holding", family: "codex", ...limit }),
      account({ id: "codex-capped", family: "codex", limitedUntil: at(3 * HOUR), limitKind: "budget" }),
      account({ id: "codex-off", family: "codex", ...limit, disabled: true }),
      account({ id: "codex-out", family: "codex", ...limit, signedIn: false }),
    ]);
    const lapsing = offer(at(2 * 24 * HOUR), at(5 * 24 * HOUR));
    const usageOf = (id: string) => (id === "codex-holding" ? offer(at(60 * 24 * HOUR), at(3 * 24 * HOUR)) : lapsing);
    expect(lapsingResets(state, usageOf, NOW).map((a) => a.id)).toEqual(["codex-lapsing"]);
  });

  it("leaves a Claude account to the failover path, where the agent's model is known", () => {
    const state = stateWith([account({ id: "claude-lapsing", ...limit })]);
    expect(lapsingResets(state, () => offer(at(2 * 24 * HOUR), at(5 * 24 * HOUR)), NOW)).toEqual([]);
  });

  it("counts a full window on a fresh reading as a limit", () => {
    const state = stateWith([account({ id: "codex-full", family: "codex" })]);
    const lapsing = offer(at(20 * HOUR), at(5 * 24 * HOUR));
    const full: Usage = {
      ...lapsing,
      fetchedAt: at(-60_000),
      windows: [...lapsing.windows, { id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: at(HOUR) }],
    };
    expect(lapsingResets(state, () => full, NOW).map((a) => a.id)).toEqual(["codex-full"]);
  });
});
