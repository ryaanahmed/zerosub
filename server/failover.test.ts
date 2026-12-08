import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTimelineItem, FamilyAdapter, LimitHit, UsageRead } from "./adapter";
import type { FamilyResolver } from "./families";
import { detectClaudeLimit, detectClaudeSignOut, detectCodexLimit, detectCodexSignOut } from "./limits";
import type { Family } from "../shared/model";
import type { Reopener } from "./reopen";
import { Service } from "./service";
import { MAIN_ACCOUNT_ID, StateStore, StoredAccountSchema, type StoredState } from "./state";
import { preferences } from "../shared/preferences";
import { getUsage } from "../shared/rpc";

const MAIN = MAIN_ACCOUNT_ID.claude;
const HELLO = "claude-hello";
const AGENT = "agent-1";

let root: string;
let previousHome: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-failover-"));
  previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root; // saved usage lands here, never in the real ~/.paseo
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true });
});

function account(id: string, label: string, kind: "main" | "managed", family: Family = "claude") {
  return { id, family, label, kind, home: kind === "main" ? null : join(tmpdir(), id), createdAt: "2026-09-23T00:00:00.000Z" };
}

/** A Claude adapter whose every failed turn is a session limit resetting at `resetsAt`. */
function claudeAdapter(hit: () => LimitHit): FamilyAdapter {
  const reading = (): UsageRead => ({ fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null });
  return {
    family: "claude",
    portable: true,
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    prepareHome: async () => undefined,
    env: async (home: string | null) => (home ? { CLAUDE_CONFIG_DIR: home } : {}),
    identity: async () => null,
    usage: async () => reading(),
    redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
    login: async () => {
      throw new Error("not in tests");
    },
    logout: async () => undefined,
    detectLimit: (event: { outcome: { kind: string } }) => (event.outcome.kind === "failed" ? hit() : null),
    detectSignOut: () => null,
  } as unknown as FamilyAdapter;
}

function fakePaseo(family: Family = "claude") {
  const history: AgentTimelineItem[] = [];
  const historyReads: Array<{ direction: "tail"; limit: number }> = [];
  const sent: string[] = [];
  const notes: Array<{ from: string | null; to: string; outcome: string; detail: string | null }> = [];
  const agent = { id: AGENT, model: "claude-opus-5-5", provider: family, status: "idle", archivedAt: null, lastUserMessageAt: "2026-09-23T07:00:00.000Z" };
  const peers: Array<typeof agent> = [];
  /** While positive, the daemon answers "Unknown agent" for AGENT, as it does mid-reload; each read uses one. */
  const missing = { reads: 0 };
  const unknownAgent = (id: string) => id === AGENT && missing.reads > 0;
  const paseo = {
    config: { get: async () => ({ config: { providers: {} } }) },
    agents: {
      list: async () => ({ entries: [agent, ...peers].map((entry) => ({ agent: entry })), pageInfo: { hasMore: false, nextCursor: null } }),
      ref: (id: string) => ({
        refresh: async () => {
          if (unknownAgent(id)) {
            missing.reads -= 1;
            throw new Error(`Unknown agent: ${id}`);
          }
          return { agent: [agent, ...peers].find((entry) => entry.id === id) ?? agent };
        },
        send: async (text: string) => void sent.push(text),
        timeline: {
          append: async (item: { data: { from: string | null; to: string; outcome: string; detail: string | null } }) => {
            if (unknownAgent(id)) throw new Error(`Unknown agent: ${id}`);
            notes.push(item.data);
          },
          refetch: async (request: { direction: "tail"; limit: number }) => {
            historyReads.push(request);
            return { entries: history.slice(-request.limit).map((item) => ({ item })) };
          },
        },
      }),
    },
  };
  return { paseo, agent, peers, sent, notes, history, historyReads, missing };
}

interface SetUpOptions {
  usage?: FamilyAdapter["usage"];
  login?: FamilyAdapter["login"];
  family?: Family;
  detectSignOut?: FamilyAdapter["detectSignOut"];
  identity?: FamilyAdapter["identity"];
  /** How `paseo agent reload` ends. */
  reload?: "works" | "fails" | "times out";
  /** Reads turns with a real detector instead of taking every failed turn for a limit. */
  detectLimit?: FamilyAdapter["detectLimit"];
  /** How many agent reads after the reload answer "Unknown agent" while the daemon is still loading. */
  missingAfterReload?: number;
  /** The reload command returns only once this settles. */
  reloadGate?: Promise<void>;
  redeemReset?: FamilyAdapter["redeemReset"];
}

async function setUp(state: Partial<StoredState>, hit: () => LimitHit, options: SetUpOptions = {}) {
  const store = new StateStore(join(root, "state.json"));
  await store.update((draft) => Object.assign(draft, state));
  const reopened: string[] = [];
  const family = options.family ?? "claude";
  const fake = fakePaseo(family);
  const context = { paseo: fake.paseo } as never;
  // Paseo asks for the new session's environment before it closes the old session, so the hook has
  // run by the time `paseo agent reload` returns, even when the reload then failed.
  const reopenedSession = (agentId = AGENT) =>
    service.onSessionOpen({ agentId, provider: family, reason: "refresh", purpose: "interactive", env: {} } as never, context);
  const reopener = {
    locate: async () => "/usr/local/bin/paseo",
    reopen: async (id: string) => {
      reopened.push(id);
      await reopenedSession(id);
      await options.reloadGate;
      fake.missing.reads = options.missingAfterReload ?? 0;
      if (options.reload === "fails") {
        return { ok: false as const, error: "Timed out closing previous session during refresh", timedOut: false };
      }
      if (options.reload === "times out") return { ok: false as const, error: "Command failed: paseo agent reload", timedOut: true };
      return { ok: true as const };
    },
  };
  const families = { resolve: async () => ({ claude: "claude" as const, codex: "codex" as const }) };
  const adapters: Record<Family, FamilyAdapter> = { claude: claudeAdapter(hit), codex: { ...claudeAdapter(hit), family: "codex", portable: false } };
  adapters[family] = {
    ...adapters[family],
    ...(options.detectLimit ? { detectLimit: options.detectLimit } : {}),
    ...(options.detectSignOut ? { detectSignOut: options.detectSignOut } : {}),
    ...(options.identity ? { identity: options.identity } : {}),
    ...(options.usage ? { usage: options.usage } : {}),
    ...(options.login ? { login: options.login } : {}),
    ...(options.redeemReset ? { redeemReset: options.redeemReset } : {}),
  };
  const service = new Service(
    adapters,
    store,
    families as unknown as FamilyResolver,
    reopener as unknown as Reopener,
    { attempts: 3, intervalMs: 0 },
  );
  const limitTurn = () =>
    service.onTurnEnded(
      { agent: { id: AGENT, provider: "claude" }, turnId: "t", outcome: { kind: "failed", error: { message: "limit" } }, timeline: [] } as never,
      context,
    );
  return { service, store, reopened, limitTurn, ...fake };
}

const inFuture = () => new Date(Date.now() + 30 * 60_000).toISOString();
const inPast = () => new Date(Date.now() - 60_000).toISOString();

describe("zerosub.usage", () => {
  it("projects display fields from cached usage and marks the account still running the session", async () => {
    const at = "2026-09-23T00:00:00.000Z";
    const resetsAt = inFuture();
    const reading: UsageRead = {
      fetchedAt: at,
      windows: [
        { id: "five_hour", label: "5-hour", usedPercent: 37.5, resetsAt },
        { id: "seven_day", label: "C:\\private\\weekly", usedPercent: 105, resetsAt: null },
      ],
      error: "Private provider error",
      cached: true,
      resets: null,
    };
    const readAt = new Date().toISOString();
    const offer = {
      available: 2, usableNow: true, blockedReason: "Private provider reason",
      expiresAt: resetsAt, refills: ["weekly"], label: "Private provider label",
    };
    const usage = vi.fn<FamilyAdapter["usage"]>()
      .mockResolvedValue({ ...reading, windows: reading.windows.slice(0, 1), fetchedAt: readAt, error: null, cached: false, resets: offer })
      .mockResolvedValueOnce(reading);
    const { service, store, paseo, agent, peers, missing } = await setUp(
      {
        accounts: [
          StoredAccountSchema.parse(account(MAIN, " Work ", "main")),
          StoredAccountSchema.parse({
            ...account(HELLO, "fixture@example.test", "managed"),
            email: "fixture@example.test",
            organization: "Private organization",
            home: join(root, "private-home"),
            limitedUntil: resetsAt,
            modelLimits: {
              fable: { until: resetsAt, at, source: "notice" },
              opus: { until: inPast(), at, source: "usage" },
              "private-scope": { until: resetsAt, at, source: "notice" },
            },
          }),
        ],
        bindings: { [AGENT]: { accountId: MAIN, source: "user", at } },
        sessions: {
          [AGENT]: { accountId: HELLO, family: "claude", openedAt: at },
          stale: { accountId: HELLO, family: "claude", openedAt: at },
        },
      },
      () => ({ kind: "window", resetsAt, message: "limit" }),
      {
        usage,
        login: async () => ({
          progress: {
            step: "waiting",
            url: "https://login.example.test/fixture",
            codeUrl: "https://login.example.test/code",
            userCode: "FIXTURE-CODE",
            message: null,
          },
          onProgress: () => undefined,
          submitCode: async () => undefined,
          cancel: () => undefined,
          finished: new Promise(() => undefined),
        }),
      },
    );
    try {
      const clock = vi.spyOn(Date, "now");
      expect(await service.startLogin("claude", "code", HELLO)).toMatchObject({
        step: "waiting",
        userCode: "FIXTURE-CODE",
      });
      await service.refreshUsage(HELLO, true);

      // A cached read looks up only the selected agent and leaves stale records alone.
      const update = vi.spyOn(store, "update");
      const list = vi.spyOn(paseo.agents, "list");
      const input = getUsage.input.parse({ agentId: AGENT });
      const result = await service.usageView(paseo as never, input.agentId, input.refreshUsage);
      expect(result).toStrictEqual({
        accounts: [
          { id: MAIN, family: "claude", label: "Work", status: "ready", usage: null },
          {
            id: HELLO,
            family: "claude",
            label: null,
            status: "limited",
            usage: {
              windows: [
                { id: "five_hour", label: "5-hour", usedPercent: 37.5, resetsAt },
                { id: "seven_day", label: null, usedPercent: 100, resetsAt: null },
              ],
            },
          },
        ],
        currentAccountId: HELLO,
      });
      expect(getUsage.output.parse(result)).toStrictEqual(result);
      expect(update).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(usage).toHaveBeenCalledTimes(1);

      peers.push({ ...agent, id: "active", status: "running" }, { ...agent, id: "closed", status: "closed" });
      const detailedInput = getUsage.input.parse({ agentId: AGENT, includeAdvice: true });
      const detailed = await service.usageView(paseo as never, detailedInput.agentId, detailedInput.refreshUsage, detailedInput.includeAdvice);
      expect(detailed).toStrictEqual({
        accounts: [
          { ...result.accounts[0], limitedUntil: null, modelLimits: {}, liveAgentCount: 1 },
          {
            ...result.accounts[1], limitedUntil: resetsAt, liveAgentCount: 1,
            modelLimits: { fable: { until: resetsAt } },
          },
        ],
        currentAccountId: HELLO,
        bankedResets: [],
      });
      expect(getUsage.output.parse(detailed)).toStrictEqual(detailed);
      expect(update).not.toHaveBeenCalled();
      expect(list).toHaveBeenCalledTimes(1);
      expect(usage).toHaveBeenCalledTimes(1);

      missing.reads = 1;
      expect((await service.usageView(paseo as never, AGENT)).currentAccountId).toBeNull();
      agent.status = "closed";
      expect((await service.usageView(paseo as never, AGENT)).currentAccountId).toBeNull();
      expect((await service.usageView(paseo as never)).currentAccountId).toBeNull();

      const refreshed = await service.usageView(paseo as never, AGENT, true);
      expect(refreshed.accounts[0]?.usage?.windows[0]?.usedPercent).toBe(37.5);
      expect(usage).toHaveBeenCalledTimes(3);
      expect(usage).toHaveBeenCalledWith(null, { renewLogin: true });
      expect(usage).toHaveBeenCalledWith(join(root, "private-home"), { renewLogin: true });

      clock.mockReturnValue(Date.now() + 4_000);
      const withOffers = await service.usageView(paseo as never, undefined, false, true);
      expect(withOffers).toStrictEqual({
        accounts: [
          {
            ...refreshed.accounts[0], limitedUntil: null, modelLimits: {}, liveAgentCount: 1,
            resetEligible: true, resetExpiresAt: resetsAt,
            usage: { ...refreshed.accounts[0]?.usage, readAt },
          },
          {
            ...refreshed.accounts[1], limitedUntil: resetsAt, liveAgentCount: 0,
            modelLimits: { fable: { until: resetsAt } },
            resetEligible: true, resetExpiresAt: resetsAt,
            usage: { ...refreshed.accounts[1]?.usage, readAt },
          },
        ],
        currentAccountId: null,
        bankedResets: [{ family: "claude", available: 4, expiresAt: resetsAt }],
      });
      expect(getUsage.output.parse(withOffers)).toStrictEqual(withOffers);
    } finally {
      vi.restoreAllMocks();
      await service.stop();
    }
  });

  it("omits a hidden reset balance from totals and reports it with advice", async () => {
    const { service, paseo } = await setUp(
      { accounts: [StoredAccountSchema.parse(account(MAIN, "Main", "main"))] },
      () => ({ kind: "window", resetsAt: inFuture(), message: "limit" }),
      { usage: async () => ({
        windows: [], fetchedAt: new Date().toISOString(), cached: false, error: null, resets: null, resetBalanceHidden: true,
      }) },
    );
    try {
      const detailed = await service.usageView(paseo as never, undefined, true, true);
      expect(getUsage.output.parse(detailed).accounts[0]).toMatchObject({ resetBalanceHidden: true, resetEligible: false });
      expect(detailed.bankedResets).toEqual([]);
      expect((await service.usageView(paseo as never)).accounts[0]).not.toHaveProperty("resetBalanceHidden");
    } finally {
      await service.stop();
    }
  });

  it("keeps Codex credits visible while an account has room and skips expired offers", async () => {
    const expiresAt = inFuture();
    const at = new Date().toISOString();
    const read = (usedPercent: number, expiry: string): UsageRead => ({
      fetchedAt: at,
      windows: [{ id: "secondary", label: "Weekly", usedPercent, resetsAt: expiresAt }],
      resets: {
        available: 1, usableNow: true, blockedReason: null, expiresAt: expiry, refills: ["weekly"], label: null,
      },
      cached: false,
      error: null,
    });
    const { service, paseo } = await setUp(
      { accounts: [
        StoredAccountSchema.parse(account(MAIN_ACCOUNT_ID.codex, "Main", "main", "codex")),
        StoredAccountSchema.parse(account("codex-expired", "Expired", "managed", "codex")),
      ] },
      () => ({ kind: "window", resetsAt: expiresAt, message: "limit" }),
      { family: "codex", usage: async (home) => home === null ? read(50, expiresAt) : read(100, inPast()) },
    );
    try {
      const result = await service.usageView(paseo as never, undefined, true, true);
      expect(result.bankedResets).toEqual([{ family: "codex", available: 1, expiresAt }]);
      expect(result.accounts.map(({ status, resetEligible, resetExpiresAt }) => ({ status, resetEligible, resetExpiresAt })))
        .toEqual([
          { status: "ready", resetEligible: false, resetExpiresAt: expiresAt },
          { status: "limited", resetEligible: false, resetExpiresAt: null },
        ]);
    } finally {
      await service.stop();
    }
  });
});

describe("failover", () => {
  it("blames the CLI login for a session ZeroSub never routed, even when the agent is bound elsewhere", async () => {
    // Today's incident: the agent's session predates zerosub, and a switch to "hello" was waiting.
    const { store, reopened, sent, notes, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null },
        bindings: { [AGENT]: { accountId: HELLO, source: "user", at: new Date().toISOString() } },
        sessions: {},
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" }),
    );
    await limitTurn();
    const state = await store.read();
    expect(state.accounts.find((a) => a.id === MAIN)?.limitedUntil).not.toBeNull();
    expect(state.accounts.find((a) => a.id === HELLO)?.limitedUntil).toBeNull();
    expect(state.bindings[AGENT]?.accountId).toBe(HELLO);
    expect(reopened).toEqual([AGENT]);
    expect(notes.at(-1)).toMatchObject({ from: "marketing", to: "hello", outcome: "switched" });
    expect(sent).toHaveLength(1);
  });

  it("moves on again when the next account runs out too", async () => {
    let resetsAt = inPast(); // marketing's window has already reset when hello runs out
    const { store, reopened, notes, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null },
        sessions: {},
      },
      () => ({ kind: "window", resetsAt, message: "You've hit your session limit" }),
    );
    await limitTurn(); // marketing → hello
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    resetsAt = inFuture();
    await limitTurn(); // hello runs out → back to marketing
    expect(reopened).toHaveLength(2);
    expect(notes.at(-1)).toMatchObject({ from: "hello", to: "marketing", outcome: "switched" });
  });

  it("explains in the timeline when it stops switching an agent that keeps bouncing", async () => {
    const { reopened, notes, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null },
        sessions: {},
      },
      () => ({ kind: "window", resetsAt: inPast(), message: "You've hit your session limit" }),
    );
    for (let turn = 0; turn < 5; turn += 1) await limitTurn();
    expect(reopened).toHaveLength(4);
    expect(notes.at(-1)).toMatchObject({ outcome: "stayed" });
    expect(notes.at(-1)?.detail).toMatch(/stopped switching it for now/);
  });

  it("doesn't blame the new account for the old one's limit when a message fails before its turn starts", async () => {
    // A real incident: marketing's weekly limit moved the agent to hello, then a message hit a closed
    // session. Paseo never started that turn, so the timeline still ended with marketing's notice.
    const notice = "You've hit your weekly limit · resets Sep 25 at 3:30pm (Asia/Calcutta)";
    const { service, store, reopened, notes, paseo } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null },
        sessions: {},
      },
      () => {
        throw new Error("unused: the real detector reads the turns");
      },
      { detectLimit: detectClaudeLimit },
    );
    const context = { paseo } as never;
    const agent = { id: AGENT, provider: "claude" };
    const earlier: AgentTimelineItem[] = [
      { type: "user_message", text: "fix the bug" },
      { type: "assistant_message", text: notice },
    ];
    await service.onTurnEnded({ agent, turnId: "t1", outcome: { kind: "completed" }, timeline: earlier } as never, context);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);

    const closed = "Claude session is closed";
    await service.onTurnEnded(
      {
        agent,
        turnId: null,
        outcome: { kind: "failed", error: { message: closed } },
        timeline: [...earlier, { type: "assistant_message", text: `[System Error] ${closed}` }],
      } as never,
      context,
    );
    expect((await store.read()).accounts.find((a) => a.id === HELLO)?.limitedUntil).toBeNull();
    expect(reopened).toHaveLength(1);
    expect(notes).toHaveLength(1);
  });

  it("keeps an agent's session where it was when Paseo can't reload it", async () => {
    const openedAt = "2026-09-23T07:00:00.000Z";
    const { store, reopened, notes, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt } },
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your weekly limit" }),
      { reload: "fails" },
    );
    await limitTurn();
    const state = await store.read();
    expect(reopened).toEqual([AGENT]);
    expect(state.bindings[AGENT]?.accountId).toBe(HELLO); // where it goes when its session next opens
    expect(state.sessions[AGENT]).toEqual({ accountId: MAIN, family: "claude", openedAt });
    expect(notes.at(-1)).toMatchObject({ from: "marketing", to: "hello", outcome: "pending" });
  });

  it("keeps the new session when the reload only ran out of time", async () => {
    // The daemon may still finish a reload that the command-line tool stopped waiting for.
    const { store, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } },
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your weekly limit" }),
      { reload: "times out" },
    );
    await limitTurn();
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("reports a slow reload switched once the agent comes back during the check", async () => {
    const openedAt = "2026-09-23T07:00:00.000Z";
    const { store, notes, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt } },
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your weekly limit" }),
      { reload: "times out", missingAfterReload: 2 },
    );
    await limitTurn();
    const session = (await store.read()).sessions[AGENT];
    expect(session?.accountId).toBe(HELLO);
    expect(session?.openedAt).not.toBe(openedAt);
    expect(notes.at(-1)).toMatchObject({ from: "marketing", to: "hello", outcome: "switched" });
  });

  it("reports a reload that never comes back as pending, keeping its record, without a timeline error", async () => {
    const { store, notes, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } },
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your weekly limit" }),
      { reload: "times out", missingAfterReload: Number.POSITIVE_INFINITY },
    );
    await expect(limitTurn()).resolves.toBeUndefined();
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    expect(notes).toHaveLength(0); // the daemon does not know the agent, so its note is dropped
  });
});

describe("switching by hand", () => {
  const accounts = [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never;

  it("answers before a slow reload finishes and notes the switch when it does", async () => {
    let finishReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => (finishReload = resolve));
    const { service, paseo, store, notes, reopened } = await setUp(
      { accounts, defaults: { claude: MAIN, codex: null }, sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } } },
      () => ({ kind: "window", resetsAt: inFuture(), message: "unused" }),
      { reloadGate },
    );
    const summary = await service.setAgentAccount(paseo as never, AGENT, HELLO);
    expect(summary).toMatchObject({ reopened: [], failed: [], pending: [AGENT] });
    expect(notes).toHaveLength(0);
    expect((await store.read()).bindings[AGENT]?.accountId).toBe(HELLO);

    finishReload();
    await vi.waitFor(() => expect(notes.at(-1)).toMatchObject({ from: "marketing", to: "hello", reason: "manual", outcome: "switched" }));
    expect(reopened).toEqual([AGENT]);
  });

  it("notes a pending switch when the reload it started fails", async () => {
    const { service, paseo, notes } = await setUp(
      { accounts, defaults: { claude: MAIN, codex: null }, sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } } },
      () => ({ kind: "window", resetsAt: inFuture(), message: "unused" }),
      { reload: "fails" },
    );
    expect((await service.setAgentAccount(paseo as never, AGENT, HELLO)).pending).toEqual([AGENT]);
    await vi.waitFor(() => expect(notes.at(-1)).toMatchObject({ to: "hello", reason: "manual", outcome: "pending" }));
  });
});

describe("turn hooks without inline history", () => {
  const cases = [
    { family: "claude" as const, detectLimit: detectClaudeLimit, detectSignOut: detectClaudeSignOut,
      limit: "You've hit your session limit", signedOut: "Not logged in · Please run /login" },
    { family: "codex" as const, detectLimit: detectCodexLimit, detectSignOut: detectCodexSignOut,
      limit: "[System Error] You’ve hit your usage limit.", signedOut: "[System Error] Your refresh token was already used. Please log out and sign in again." },
  ];

  it.each(cases)("reads a bounded sample for a completed $family limit", async ({ family, detectLimit, limit }) => {
    const id = MAIN_ACCOUNT_ID[family];
    const scenario = await setUp({ accounts: [account(id, "main", "main", family)] as never },
      () => { throw new Error("use the real detector"); }, { family, detectLimit });
    scenario.service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
    scenario.history.push({ type: "user_message", text: "Finish the work" }, { type: "assistant_message", text: limit });
    await scenario.service.onTurnEnded({
      agent: { id: AGENT, provider: family }, turnId: "completed-turn", outcome: { kind: "completed" }, timeline: [],
    } as never, { paseo: scenario.paseo } as never);
    expect(scenario.historyReads).toEqual([{ direction: "tail", limit: 20 }]);
    expect((await scenario.store.read()).accounts.find((entry) => entry.id === id)?.limitedUntil).not.toBeNull();
    expect(scenario.reopened).toEqual([]);
  });

  it.each(cases)("checks completed $family sign-out notices against the account identity", async ({ family, detectLimit, detectSignOut, signedOut }) => {
    const id = MAIN_ACCOUNT_ID[family];
    let identityReads = 0;
    const scenario = await setUp({ accounts: [account(id, "main", "main", family)] as never },
      () => { throw new Error("use the real detector"); }, {
        family, detectLimit, detectSignOut,
        identity: async () => {
          identityReads += 1;
          return { signedIn: false, email: null, plan: null, organization: null, identity: null };
        },
      });
    scenario.service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
    scenario.history.push({ type: "assistant_message", text: signedOut });
    await scenario.service.onTurnEnded({
      agent: { id: AGENT, provider: family }, turnId: "completed-turn", outcome: { kind: "completed" }, timeline: [],
    } as never, { paseo: scenario.paseo } as never);
    expect(scenario.historyReads).toEqual([{ direction: "tail", limit: 20 }]);
    expect(identityReads).toBe(1);
    expect((await scenario.store.read()).accounts.find((entry) => entry.id === id)?.signedIn).toBe(false);
    expect(scenario.reopened).toEqual([]);
  });

  it.each(cases)("uses structured $family failures without reading history", async ({ family, detectLimit, limit }) => {
    const id = MAIN_ACCOUNT_ID[family];
    const scenario = await setUp({ accounts: [account(id, "main", "main", family)] as never },
      () => { throw new Error("use the real detector"); }, { family, detectLimit });
    scenario.service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
    await scenario.service.onTurnEnded({
      agent: { id: AGENT, provider: family }, turnId: "failed-turn", outcome: { kind: "failed", error: { message: limit } }, timeline: [],
    } as never, { paseo: scenario.paseo } as never);
    expect(scenario.historyReads).toEqual([]);
    expect((await scenario.store.read()).accounts.find((entry) => entry.id === id)?.limitedUntil).not.toBeNull();
  });

  it.each(["failed", "canceled"] as const)("does not inspect a preceding turn after %s admission", async (kind) => {
    const scenario = await setUp({ accounts: [account(MAIN, "main", "main")] as never },
      () => { throw new Error("use the real detector"); }, { detectLimit: detectClaudeLimit });
    scenario.history.push({ type: "assistant_message", text: "You've hit your session limit" });
    const outcome = kind === "failed" ? { kind, error: { message: "Claude session is closed" } } : { kind, reason: "Stopped" };
    await scenario.service.onTurnEnded({
      agent: { id: AGENT, provider: "claude" }, turnId: null, outcome, timeline: [],
    } as never, { paseo: scenario.paseo } as never);
    expect(scenario.historyReads).toEqual([]);
    expect((await scenario.store.read()).accounts.find((entry) => entry.id === MAIN)?.limitedUntil).toBeNull();
  });
});

describe("forking to the other provider", () => {
  const CODEX_MAIN = MAIN_ACCOUNT_ID.codex;
  const CODEX_SECOND = "codex-second";
  const CODEX_THIRD = "codex-third";
  const MODES: Record<string, Array<{ id: string; label: string; colorTier: string }>> = {
    claude: [
      { id: "plan", label: "Plan Mode", colorTier: "planning" },
      { id: "default", label: "Always Ask", colorTier: "safe" },
      { id: "acceptEdits", label: "Accept File Edits", colorTier: "moderate" },
      { id: "bypassPermissions", label: "Bypass", colorTier: "dangerous" },
    ],
    codex: [
      { id: "auto", label: "Default Permissions", colorTier: "moderate" },
      { id: "full-access", label: "Full Access", colorTier: "dangerous" },
    ],
  };

  async function setUpFork(
    modeId: string,
    sourceContext: Record<string, unknown> = {},
    detectLimit?: FamilyAdapter["detectLimit"],
    family: Family = "claude",
  ) {
    const history: AgentTimelineItem[] = [];
    const historyTurnIds = new Map<AgentTimelineItem, string>();
    const historyReads: Array<{ direction: "tail"; limit: number }> = [];
    const store = new StateStore(join(root, "state.json"));
    await store.update((draft) => {
      draft.accounts = [
        account(MAIN, "marketing", "main"),
        account(CODEX_MAIN, "hello", "main", "codex"),
        ...(family === "codex" ? [
          account(CODEX_SECOND, "second", "managed", "codex"),
          account(CODEX_THIRD, "third", "managed", "codex"),
        ] : []),
      ].map((entry) => StoredAccountSchema.parse(entry));
      draft.defaults = { claude: MAIN, codex: CODEX_MAIN };
    });
    const source = {
      ...sourceContext,
      id: AGENT,
      provider: family,
      status: "idle",
      title: "Fix the build",
      model: family === "claude" ? "claude-opus-5-5" : "gpt-5.6-sol",
      currentModeId: modeId,
      workspaceId: "ws-1",
      cwd: root,
      archivedAt: null,
      createdAt: "2026-09-23T06:00:00.000Z",
      lastUserMessageAt: "2026-09-23T07:00:00.000Z",
      labels: {},
    };
    const agents: Array<Record<string, unknown>> = [source];
    const created: Array<{
      agentId: string;
      idempotencyKey: string;
      config: { provider: string; modeId?: string };
      title: string;
      prompt: string;
      labels: Record<string, string>;
    }> = [];
    const sent: Array<{ agentId: string; text: string; options?: { activeTurnBehavior: string; sourceAgentId: string; messageId: string } }> = [];
    const notes: Array<{ to: string; outcome: string; toFamily: string | null; detail: string | null; continuedIn: { agentId: string } | null }> = [];
    const create = vi.fn(async (request: (typeof created)[number]) => {
      created.push(request);
      const [provider, model] = request.config.provider.split("/");
      agents.push({
        ...source,
        id: request.agentId,
        provider,
        model,
        status: "running",
        title: request.title,
        labels: request.labels,
        createdAt: new Date().toISOString(),
      });
    });
    const send = vi.fn(async (agentId: string, text: string, options?: (typeof sent)[number]["options"]) => {
      sent.push({ agentId, text, options });
    });
    const refresh = vi.fn(async (id: string) => {
      const agent = agents.find((entry) => entry.id === id);
      return agent ? { agent } : null;
    });
    const list = vi.fn(async (options?: { filter?: { includeArchived?: boolean } }) => ({
      entries: agents.filter((agent) => options?.filter?.includeArchived || !agent.archivedAt).map((agent) => ({ agent })),
      pageInfo: { hasMore: false, nextCursor: null },
    }));
    const paseo = {
      config: { get: async () => ({ config: { providers: {} } }) },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "claude", available: true }, { provider: "codex", available: true }] }),
        listModes: async (provider: string) => ({ modes: MODES[provider] }),
        listModels: async (provider: string) => ({ models: [{ id: provider === "codex" ? "gpt-5.6-sol" : "claude-opus-5-5", isDefault: true }] }),
      },
      workspaces: {
        ref: () => ({ agents: { create } }),
      },
      agents: {
        list,
        ref: (id: string) => ({
          refresh: () => refresh(id),
          send: (text: string, options?: (typeof sent)[number]["options"]) => send(id, text, options),
          timeline: {
            append: async (item: { data: (typeof notes)[number] }) => void notes.push(item.data),
            refetch: async (request: { direction: "tail"; limit: number }) => {
              historyReads.push(request);
              return { entries: history.slice(-request.limit).map((item) => ({ item, turnId: historyTurnIds.get(item) })) };
            },
          },
        }),
      },
    };
    const newService = (stateStore: StateStore) => {
      const service = new Service(
        {
          claude: {
            ...claudeAdapter(() => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" })),
            ...(detectLimit ? { detectLimit } : {}),
          },
          codex: {
            ...claudeAdapter(() => ({ kind: "window", resetsAt: inFuture(), message: "Codex limit" })),
            family: "codex",
            portable: false,
            ...(detectLimit ? { detectLimit } : {}),
          },
        },
        stateStore,
        { resolve: async () => ({ claude: "claude" as const, codex: "codex" as const }) } as unknown as FamilyResolver,
        { locate: async () => "/usr/local/bin/paseo", reopen: async () => ({ ok: true as const }) } as unknown as Reopener,
      );
      service.setPreferences(preferences.schema.parse({ forkOtherProvider: family === "claude" }));
      return service;
    };
    const service = newService(store);
    const context = { paseo } as never;
    const limitTurn = (
      turnId: string | null = "t",
      timeline: AgentTimelineItem[] = [],
      agentId = AGENT,
      instance = service,
    ) =>
      instance.onTurnEnded(
        { agent: agents.find((entry) => entry.id === agentId), turnId, outcome: { kind: "failed", error: { message: "limit" } }, timeline } as never,
        context,
      );
    const rebuild = () => newService(new StateStore(join(root, "state.json")));
    return { store, created, create, send, sent, source, agents, refresh, list, notes, limitTurn, history, historyTurnIds, historyReads, service, paseo, rebuild };
  }

  it("carries the work on with the other provider, at the same permission level", async () => {
    const { store, created, notes, limitTurn } = await setUpFork("bypassPermissions");
    await limitTurn();
    expect(created).toHaveLength(1);
    const fork = created[0];
    expect(fork?.config).toEqual({ provider: "codex/gpt-5.6-sol", modeId: "full-access" });
    expect(fork?.title).toBe("Fix the build (ChatGPT) (continued)");
    expect(fork?.labels).toEqual({ "zerosub.continued-from": AGENT });
    expect(fork?.prompt).toMatch(/earlier Claude Code session that stopped because every Claude account reached its usage limit/);
    expect((await store.read()).bindings[fork?.agentId ?? ""]).toMatchObject({ accountId: CODEX_MAIN, source: "thread" });
    expect(notes.at(-1)).toMatchObject({ outcome: "continued", toFamily: "codex", to: "hello", continuedIn: { agentId: fork?.agentId } });
  });

  it("fetches continuation history separately from the bounded detection sample", async () => {
    const scenario = await setUpFork("bypassPermissions", {}, detectClaudeLimit);
    scenario.history.push({ type: "user_message", text: "Keep the original opening request" });
    for (let index = 0; index < 25; index += 1) {
      scenario.history.push({ type: "assistant_message", text: `Completed step ${index}` });
    }
    scenario.history.push({ type: "assistant_message", text: "You've hit your session limit" });
    await scenario.service.onTurnEnded({
      agent: { id: AGENT, provider: "claude" }, turnId: "completed-turn", outcome: { kind: "completed" }, timeline: [],
    } as never, { paseo: scenario.paseo } as never);
    expect(scenario.historyReads).toEqual([{ direction: "tail", limit: 20 }, { direction: "tail", limit: 500 }]);
    expect(scenario.created).toHaveLength(1);
    expect(scenario.created[0]?.prompt).toContain("User: Keep the original opening request");
    expect(scenario.created[0]?.prompt).toContain("Completed step 24");
  });

  it("retains a nonempty older hook timeline for detection and continuation", async () => {
    const scenario = await setUpFork("bypassPermissions", {}, detectClaudeLimit);
    const timeline: AgentTimelineItem[] = [
      { type: "user_message", text: "Original hook history" },
      { type: "assistant_message", text: "You've hit your session limit" },
    ];
    await scenario.service.onTurnEnded({
      agent: { id: AGENT, provider: "claude" }, turnId: "completed-turn", outcome: { kind: "completed" }, timeline,
    } as never, { paseo: scenario.paseo } as never);
    expect(scenario.historyReads).toEqual([]);
    expect(scenario.created).toHaveLength(1);
    expect(scenario.created[0]?.prompt).toContain("User: Original hook history");
  });

  it("points at the earlier fork instead of starting another", async () => {
    const { created, notes, limitTurn } = await setUpFork("bypassPermissions");
    await limitTurn();
    await limitTurn();
    expect(created).toHaveLength(1);
    expect(notes.at(-1)).toMatchObject({ outcome: "stayed", continuedIn: { agentId: created[0]?.agentId } });
  });

  it("keeps concrete context limits when continuing on another provider without copying account environment", async () => {
    const contextPolicy = {
      providerWindowTokens: 1_000_000,
      clientWindowTokens: 500_000,
      outputReserveTokens: 32_000,
      thresholdTokens: 400_000,
    };
    const { created, limitTurn } = await setUpFork("bypassPermissions", {
      contextPolicy,
      profileId: "implementation",
      env: { ACCOUNT_TOKEN: "test-value" },
    });
    await limitTurn();
    expect(created).toHaveLength(1);
    expect(created[0]?.config).toEqual({
      provider: "codex/gpt-5.6-sol",
      modeId: "full-access",
      contextPolicy,
    });
    expect(created[0]?.labels).toEqual({
      "zerosub.continued-from": AGENT,
      "zerosub.source-profile": "implementation",
    });
    expect(created[0]).not.toHaveProperty("env");
  });

  it("won't fork into a mode more permissive than the original's", async () => {
    const { created, notes, limitTurn } = await setUpFork("default");
    await limitTurn();
    expect(created).toHaveLength(0);
    expect(notes.at(-1)).toMatchObject({ outcome: "stayed" });
    expect(notes.at(-1)?.detail).toMatch(/no mode as careful as this agent's \(“Always Ask”\)/);
  });

  describe("continuation ownership", () => {
    const prefix = "This input was addressed to the earlier session “Fix the build”, which this session continues.\n";
    const userMessage = (text: string): AgentTimelineItem => ({ type: "user_message", text });
    const codex = () => setUpFork("auto", {}, undefined, "codex");

    it("does not scan for a limit on an unedged source after discovery completes", async () => {
      const scenario = await codex();
      await scenario.service.start(scenario.paseo as never);
      try {
        expect(scenario.list).toHaveBeenCalledTimes(1);
        scenario.list.mockClear();
        await scenario.limitTurn("first", [userMessage("Initial task")]);
        expect(scenario.list).not.toHaveBeenCalled();
        expect(scenario.created).toHaveLength(1);
        expect(scenario.created[0]?.labels).toEqual({ "zerosub.continued-from": AGENT });
      } finally {
        await scenario.service.stop();
      }
    });

    it.each(["incomplete", "failed"])("fails over after a %s discovery and retries discovery on a later request", async (failure) => {
      const scenario = await codex();
      const oldEdge = { agentId: "missing-child", reservedAt: "2026-09-22T00:00:00.000Z", acknowledged: true };
      await scenario.store.update((draft) => { draft.continuations["missing-source"] = oldEdge; });
      if (failure === "incomplete") {
        scenario.list.mockResolvedValueOnce({ entries: [], pageInfo: { hasMore: true, nextCursor: null } });
      } else {
        scenario.list.mockRejectedValueOnce(new Error("List request timed out"));
      }
      await scenario.limitTurn("first", [userMessage("Initial task")]);
      expect(scenario.created).toHaveLength(1);
      expect(scenario.created[0]?.labels).toEqual({ "zerosub.continued-from": AGENT });
      expect(scenario.list).toHaveBeenCalledTimes(1);
      expect((await scenario.store.read()).continuations["missing-source"]).toEqual(oldEdge);

      const otherSource = "second-source";
      scenario.agents.push({ ...scenario.source, id: otherSource });
      await scenario.limitTurn("second", [userMessage("Second task")], otherSource);
      expect(scenario.created).toHaveLength(2);
      expect(scenario.created[1]?.labels).toEqual({ "zerosub.continued-from": otherSource });
      expect(scenario.list).toHaveBeenCalledTimes(2);
      expect((await scenario.store.read()).continuations["missing-source"]).toBeUndefined();
    });

    it("queues each later failed turn once even when the source reports a different account or the plugin reloads", async () => {
      const scenario = await codex();
      await scenario.limitTurn("first", [userMessage("Initial task")]);
      const child = scenario.created[0]!;
      expect(child.labels).toEqual({ "zerosub.continued-from": AGENT });
      expect(child.title).toBe("Fix the build (continued)");
      await scenario.limitTurn("first", [userMessage("Initial task")]);

      const second = [userMessage("Use the other checkout")];
      await scenario.limitTurn("second", second);
      await scenario.limitTurn("second", second);

      await scenario.store.update((draft) => {
        draft.sessions[AGENT] = { family: "codex", accountId: CODEX_THIRD, openedAt: new Date().toISOString() };
      });
      const third = userMessage("Leave the result uncommitted");
      const later = userMessage("This belongs to a different turn");
      scenario.history.push(third, later);
      scenario.historyTurnIds.set(third, "third");
      scenario.historyTurnIds.set(later, "later");
      const rebuilt = scenario.rebuild();
      await scenario.limitTurn("second", second, AGENT, rebuilt);
      await scenario.limitTurn("third", [], AGENT, rebuilt);
      await scenario.limitTurn("third", [], AGENT, rebuilt);

      expect(scenario.created).toHaveLength(1);
      expect(scenario.sent).toEqual(["Use the other checkout", "Leave the result uncommitted"].map((text) => ({
        agentId: child.agentId,
        text: prefix + text,
        options: { activeTurnBehavior: "queue", sourceAgentId: AGENT, messageId: expect.stringMatching(/^zerosub-forward:/) },
      })));
      expect(scenario.sent[0]?.options?.messageId).not.toBe(scenario.sent[1]?.options?.messageId);
      expect(scenario.notes.at(-1)).toMatchObject({ continuedIn: { agentId: child.agentId }, detail: expect.stringContaining("already queued") });
    });

    it("uses message identity before a turn starts and hashes text when there is no identity", async () => {
      const scenario = await codex();
      await scenario.limitTurn("first", [userMessage("Initial task")]);
      const child = scenario.created[0]!;
      const message = (clientMessageId: string): AgentTimelineItem => ({ type: "user_message", text: "Same text", clientMessageId });
      await scenario.limitTurn(null, [message("submission-1")]);
      await scenario.limitTurn(null, [message("submission-1")]);
      await scenario.limitTurn(null, [message("submission-2")]);
      await scenario.limitTurn(null, [userMessage("Same text")]);
      await scenario.limitTurn(null, [userMessage("Same text")]);
      expect(scenario.created).toHaveLength(1);
      expect(scenario.sent.map(({ agentId, text }) => ({ agentId, text }))).toEqual(
        Array.from({ length: 3 }, () => ({ agentId: child.agentId, text: prefix + "Same text" })),
      );
      expect(new Set(scenario.sent.map(({ options }) => options?.messageId)).size).toBe(3);
    });

    it("reserves one grandchild for the leaf and forwards root input to that grandchild", async () => {
      const scenario = await codex();
      await scenario.limitTurn("first", [userMessage("Initial task")]);
      const child = scenario.created[0]!;
      await scenario.store.update((draft) => {
        draft.sessions[child.agentId] = {
          family: "codex", accountId: draft.bindings[child.agentId]!.accountId, openedAt: new Date().toISOString(),
        };
      });
      await scenario.limitTurn("child-turn", [userMessage("Continue the task")], child.agentId);
      await scenario.limitTurn("late-root", [userMessage("One more correction")]);
      expect(scenario.created).toHaveLength(2);
      const grandchild = scenario.created[1]!;
      expect(grandchild.agentId).not.toBe(child.agentId);
      expect(grandchild.labels).toEqual({ "zerosub.continued-from": child.agentId });
      expect(scenario.sent).toEqual([{
        agentId: grandchild.agentId,
        text: prefix + "One more correction",
        options: { activeTurnBehavior: "queue", sourceAgentId: AGENT, messageId: expect.any(String) },
      }]);
    });

    it("shares one child when a manual change races an automatic failover", async () => {
      const scenario = await codex();
      let releaseCreate!: () => void;
      const allowed = new Promise<void>((resolve) => { releaseCreate = resolve; });
      let enterCreate!: () => void;
      const entered = new Promise<void>((resolve) => { enterCreate = resolve; });
      const create = scenario.create.getMockImplementation()!;
      scenario.create.mockImplementationOnce(async (request) => {
        enterCreate();
        await allowed;
        await create(request);
      });

      const manual = scenario.service.setAgentAccount(scenario.paseo as never, AGENT, CODEX_THIRD);
      await entered;
      const auto = scenario.limitTurn("automatic", [userMessage("Finish the build")]);
      releaseCreate();
      const [summary] = await Promise.all([manual, auto]);
      expect(scenario.created).toHaveLength(1);
      const child = scenario.created[0]!;
      expect(child.labels).toEqual({ "zerosub.continued-from": AGENT });
      expect(summary.continuedIn?.agentId).toBe(child.agentId);
      expect((await scenario.store.read()).bindings[child.agentId]?.accountId).toBe(CODEX_THIRD);
      expect(scenario.sent).toEqual([{
        agentId: child.agentId,
        text: prefix + "Finish the build",
        options: { activeTurnBehavior: "queue", sourceAgentId: AGENT, messageId: expect.any(String) },
      }]);
    });

    it("retries an unacknowledged create with its original id, key and prompt", async () => {
      const scenario = await codex();
      let beforeCreate: StoredState | undefined;
      scenario.create.mockImplementationOnce(async (request) => {
        scenario.created.push(request);
        beforeCreate = await new StateStore(join(root, "state.json")).read();
        throw new Error("Create failed before Paseo registered the agent");
      });
      await scenario.limitTurn("first", [userMessage("Original request")]);
      const child = scenario.created[0]!;
      expect(beforeCreate?.continuations[AGENT]).toMatchObject({ agentId: child.agentId, acknowledged: false });
      expect(beforeCreate?.bindings[child.agentId]).toBeDefined();

      const rebuilt = scenario.rebuild();
      await scenario.limitTurn("late", [userMessage("A later request")], AGENT, rebuilt);
      expect(scenario.created).toHaveLength(2);
      expect(scenario.created[1]).toEqual(child);
      expect(child.labels).toEqual({ "zerosub.continued-from": AGENT });
      expect(child.prompt).toContain("Original request");
      expect(child.prompt).not.toContain("A later request");
      expect(scenario.sent).toEqual([{
        agentId: child.agentId,
        text: prefix + "A later request",
        options: { activeTurnBehavior: "queue", sourceAgentId: AGENT, messageId: expect.any(String) },
      }]);
      const edge = (await new StateStore(join(root, "state.json")).read()).continuations[AGENT];
      expect(edge).toMatchObject({ agentId: child.agentId, acknowledged: true, initialInputId: "turn:first" });
      expect(edge?.intent).toBeUndefined();
    });

    it("discards an expired missing reservation and its binding before creating a new child", async () => {
      const scenario = await codex();
      scenario.create.mockImplementationOnce(async (request) => {
        scenario.created.push(request);
        throw new Error("Create failed before registration");
      });
      await scenario.limitTurn("first", [userMessage("Original request")]);
      const expired = scenario.created[0]!;
      await scenario.store.update((draft) => {
        draft.continuations[AGENT]!.reservedAt = new Date(Date.now() - 11 * 60_000).toISOString();
      });
      await scenario.limitTurn("second", [userMessage("Later request")]);

      expect(scenario.created).toHaveLength(2);
      const child = scenario.created[1]!;
      expect(child.agentId).not.toBe(expired.agentId);
      expect(child.labels).toEqual({ "zerosub.continued-from": AGENT });
      expect(child.prompt).toContain("Later request");
      expect(scenario.sent).toHaveLength(0);
      const state = await scenario.store.read();
      expect(state.bindings[expired.agentId]).toBeUndefined();
      expect(state.continuations[AGENT]).toMatchObject({ agentId: child.agentId, acknowledged: true, initialInputId: "turn:second" });
    });

    it("adopts an existing child when the create acknowledgement was lost", async () => {
      const scenario = await codex();
      const create = scenario.create.getMockImplementation()!;
      scenario.create.mockImplementationOnce(async (request) => {
        await create(request);
        throw new Error("Create acknowledgement lost");
      });
      await scenario.limitTurn("first", [userMessage("Original request")]);
      expect((await scenario.store.read()).continuations[AGENT]?.acknowledged).toBe(false);
      const rebuilt = scenario.rebuild();
      await scenario.limitTurn("late", [userMessage("Please carry this on")], AGENT, rebuilt);
      expect(scenario.created).toHaveLength(1);
      expect(scenario.sent).toEqual([{
        agentId: scenario.created[0]!.agentId,
        text: prefix + "Please carry this on",
        options: { activeTurnBehavior: "queue", sourceAgentId: AGENT, messageId: expect.any(String) },
      }]);
      const edge = (await new StateStore(join(root, "state.json")).read()).continuations[AGENT];
      expect(edge).toMatchObject({ acknowledged: true, initialInputId: "turn:first" });
      expect(edge?.intent).toBeUndefined();
    });

    it("retains an acknowledged edge after the daemon deletes its child", async () => {
      const scenario = await codex();
      await scenario.limitTurn("first", [userMessage("Original request")]);
      const child = scenario.created[0]!;
      const index = scenario.agents.findIndex((agent) => agent.id === child.agentId);
      expect(index).toBeGreaterThanOrEqual(0);
      scenario.agents.splice(index, 1);
      const rebuilt = scenario.rebuild();
      await rebuilt.start(scenario.paseo as never);
      try {
        await scenario.limitTurn("late", [userMessage("A later request")], AGENT, rebuilt);
        expect(scenario.created).toHaveLength(1);
        expect(scenario.sent).toHaveLength(0);
        expect(scenario.notes.at(-1)).toMatchObject({
          continuedIn: { agentId: child.agentId },
          detail: expect.stringContaining("Paseo no longer has the continuation"),
        });
        const edge = (await new StateStore(join(root, "state.json")).read()).continuations[AGENT];
        expect(edge).toMatchObject({ agentId: child.agentId, acknowledged: true, initialInputId: "turn:first" });
        expect(edge?.intent).toBeUndefined();
      } finally {
        await rebuilt.stop();
      }
    });

    it("prunes edges with two missing endpoints and receipts with a missing recipient on complete discovery", async () => {
      const scenario = await codex();
      const at = new Date().toISOString();
      const archived = "archived-child";
      scenario.agents.push({ ...scenario.source, id: archived, archivedAt: at });
      const edge = (agentId: string) => ({ agentId, acknowledged: true, reservedAt: at });
      await scenario.store.update((draft) => {
        draft.continuations = {
          [AGENT]: edge("deleted-child"),
          "deleted-parent": edge(archived),
          "orphaned-parent": edge("orphaned-child"),
        };
        draft.forwardedInputs = {
          keep: { agentId: archived, pendingMessage: null },
          prune: { agentId: "deleted-child", pendingMessage: "Pending input" },
        };
      });
      await scenario.service.start(scenario.paseo as never);
      try {
        expect(scenario.list).toHaveBeenCalledWith({ filter: { includeArchived: true }, page: { limit: 200 } });
        const state = await scenario.store.read();
        expect(state.continuations).toEqual({ [AGENT]: edge("deleted-child"), "deleted-parent": edge(archived) });
        expect(state.forwardedInputs).toEqual({ keep: { agentId: archived, pendingMessage: null } });
      } finally {
        await scenario.service.stop();
      }
    });

    it("retries an ambiguous queue admission with the same recipient, id and payload after reload", async () => {
      const scenario = await codex();
      await scenario.limitTurn("first", [userMessage("Original request")]);
      const child = scenario.created[0]!;
      scenario.send.mockRejectedValueOnce(new Error("Queue acknowledgement lost"));
      const late = [userMessage("New instruction")];
      await scenario.limitTurn("late", late);
      expect(scenario.notes.at(-1)?.detail).toContain("could not be confirmed");
      expect(scenario.send).toHaveBeenCalledTimes(1);
      const [recipient, text, options] = scenario.send.mock.calls[0]!;
      expect(recipient).toBe(child.agentId);
      expect(text).toBe(prefix + "New instruction");
      expect(options).toEqual({ activeTurnBehavior: "queue", sourceAgentId: AGENT, messageId: expect.any(String) });

      scenario.source.title = "Renamed source";
      const rebuilt = scenario.rebuild();
      await scenario.limitTurn("late", late, AGENT, rebuilt);
      await scenario.limitTurn("late", late, AGENT, rebuilt);
      expect(scenario.created).toHaveLength(1);
      expect(scenario.send.mock.calls).toEqual([[recipient, text, options], [recipient, text, options]]);
    });

    it("leaves the reservation alone when Paseo cannot check the child", async () => {
      const scenario = await codex();
      await scenario.limitTurn("first", [userMessage("Original request")]);
      const child = scenario.created[0]!;
      scenario.refresh.mockRejectedValueOnce(new Error("Snapshot request timed out"));
      await expect(scenario.limitTurn("late", [userMessage("New instruction")])).rejects.toThrow("Snapshot request timed out");
      expect(scenario.created).toHaveLength(1);
      expect(scenario.sent).toHaveLength(0);
      expect((await scenario.store.read()).continuations[AGENT]?.agentId).toBe(child.agentId);
    });

    it("notes a missing input, queues to a closed leaf, and leaves an archived leaf alone", async () => {
      const scenario = await codex();
      await scenario.limitTurn("first", [userMessage("Initial task")]);
      const child = scenario.created[0]!;
      const leaf = scenario.agents.find((agent) => agent.id === child.agentId)!;
      leaf.status = "closed";
      await scenario.limitTurn("missing");
      expect(scenario.sent).toHaveLength(0);
      expect(scenario.notes.at(-1)?.detail).toContain("failed turn input could not be found");
      await scenario.limitTurn("closed", [userMessage("For the closed session")]);

      leaf.archivedAt = new Date().toISOString();
      await scenario.limitTurn("archived", [userMessage("For the archived session")]);

      expect(scenario.created).toHaveLength(1);
      expect(scenario.sent).toEqual([{
        agentId: child.agentId,
        text: prefix + "For the closed session",
        options: { activeTurnBehavior: "queue", sourceAgentId: AGENT, messageId: expect.any(String) },
      }]);
      expect(scenario.notes.at(-1)).toMatchObject({ continuedIn: { agentId: child.agentId }, detail: expect.stringContaining("archived") });
    });

    it.each([
      [false, true, "older"],
      [false, false, "newer"],
      [true, true, "newer"],
    ])("rebuilds legacy siblings with older archived=%s and newer archived=%s", async (olderArchived, newerArchived, selected) => {
      const scenario = await codex();
      for (const [id, createdAt, archived] of [
        ["older", "2026-09-23T08:00:00.000Z", olderArchived],
        ["newer", "2026-09-23T09:00:00.000Z", newerArchived],
      ] as const) {
        scenario.agents.push({
          ...scenario.source, id, title: `Legacy ${id} (continued)`, createdAt,
          archivedAt: archived ? new Date().toISOString() : null,
          labels: { "zerosub.continued-from": AGENT },
        });
      }

      // Exercise the startup discovery and the lazy path when the SDK has no readiness hook.
      if (olderArchived || newerArchived) {
        await scenario.service.start(scenario.paseo as never);
        expect((await scenario.store.read()).continuations[AGENT]?.agentId).toBe(selected);
        await scenario.service.stop();
      }
      await scenario.limitTurn("late", [userMessage("Please check the legacy continuation")]);

      const picked = scenario.agents.find((agent) => agent.id === selected)!;
      expect((await scenario.store.read()).continuations[AGENT]).toMatchObject({ agentId: selected, acknowledged: true });
      expect(picked.labels).toEqual({ "zerosub.continued-from": AGENT });
      expect(scenario.created).toHaveLength(0);
      expect(scenario.sent).toEqual(picked.archivedAt ? [] : [{
        agentId: selected,
        text: prefix + "Please check the legacy continuation",
        options: { activeTurnBehavior: "queue", sourceAgentId: AGENT, messageId: expect.any(String) },
      }]);
    });
  });
});

describe("disabling an account", () => {
  it("moves its agents off and back, and won't disable the last usable account", async () => {
    const { service, store, reopened } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null },
        bindings: { [AGENT]: { accountId: HELLO, source: "user", at: new Date().toISOString() } },
        sessions: { [AGENT]: { accountId: HELLO, family: "claude", openedAt: new Date().toISOString() } },
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "" }),
    );
    const paseo = fakePaseo().paseo as never;

    const off = await service.setAccountEnabled(paseo, HELLO, false);
    expect(off.reopened).toEqual([AGENT]);
    let state = await store.read();
    expect(state.sessions[AGENT]?.accountId).toBe(MAIN);
    expect(state.bindings[AGENT]?.accountId).toBe(HELLO); // kept for when it's enabled again

    await expect(service.setAccountEnabled(paseo, MAIN, false)).rejects.toThrow(/only Claude account in use/);

    const on = await service.setAccountEnabled(paseo, HELLO, true);
    expect(on.reopened).toEqual([AGENT]);
    state = await store.read();
    expect(state.sessions[AGENT]?.accountId).toBe(HELLO);
    expect(reopened).toHaveLength(2);
  });
});


describe("model-specific failover", () => {
  it("moves Opus onto an account exhausted only for Fable", async () => {
    const until = inFuture();
    const scenario = await setUp({
      accounts: [account(MAIN, "main", "main"), { ...account(HELLO, "hello", "managed"), modelLimits: { fable: { until, at: new Date().toISOString(), source: "notice" } } }] as never,
    }, () => ({ kind: "window", resetsAt: until, message: "session limit" }));
    await scenario.limitTurn();
    expect(scenario.reopened).toEqual([AGENT]);
    expect((await scenario.store.read()).bindings[AGENT]?.accountId).toBe(HELLO);
  });

  it("records an explicit Fable notice without globally limiting the account", async () => {
    const until = inFuture();
    const scenario = await setUp({ accounts: [account(MAIN, "main", "main")] as never },
      () => ({ kind: "window", model: "fable", resetsAt: until, message: "You've reached your Fable limit." }));
    scenario.agent.model = "claude-fable-5";
    scenario.service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
    await scenario.limitTurn();
    const a = (await scenario.store.read()).accounts[0]!;
    expect(a.limitedUntil).toBeNull();
    expect(a.modelLimits?.fable?.until).toBe(until);
    const view = await scenario.service.view(scenario.paseo as never);
    expect(view.accounts[0]?.status).toBe("ready");
    expect(view.accounts[0]?.modelLimits?.fable?.until).toBe(until);
    expect(view.agents[0]?.model).toBe("claude-fable-5");
  });

  it("refreshes the selected model on session resume instead of retaining the old model", async () => {
    const until = inFuture();
    const scenario = await setUp({ accounts: [
      { ...account(MAIN, "main", "main"), modelLimits: { fable: { until, at: new Date().toISOString(), source: "notice" } } },
      account(HELLO, "hello", "managed"),
    ] as never }, () => ({ kind: "window", resetsAt: until, message: "limit" }));
    const open = async () => scenario.service.onSessionOpen({ agentId: AGENT, provider: "claude", reason: "resume", purpose: "interactive", env: {} } as never, { paseo: scenario.paseo } as never);
    scenario.agent.model = "claude-opus-5-5";
    await open();
    expect((await scenario.store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
    scenario.agent.model = "claude-fable-5";
    await open();
    expect((await scenario.store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });
});


describe("idle model peers", () => {
  it("moves idle Fable peers after a Fable limit and leaves idle Opus peers alone", async () => {
    const until = inFuture();
    const scenario = await setUp({ accounts: [account(MAIN, "main", "main"), account(HELLO, "hello", "managed")] as never },
      () => ({ kind: "window", model: "fable", resetsAt: until, message: "Fable limit" }));
    scenario.agent.model = "claude-fable-5";
    scenario.peers.push({ ...scenario.agent, id: "opus-peer", model: "claude-opus-5-5" }, { ...scenario.agent, id: "fable-peer" });
    await scenario.limitTurn();
    await vi.waitFor(async () => {
      expect((await scenario.store.read()).sessions["fable-peer"]?.accountId).toBe(HELLO);
    });
    expect(scenario.reopened).toEqual([AGENT, "fable-peer"]);
    expect((await scenario.store.read()).bindings["opus-peer"]).toBeUndefined();
  });
});


describe("unknown model on creation", () => {
  it("routes conservatively when a new agent cannot yet be refreshed", async () => {
    const until = inFuture();
    const scenario = await setUp({ accounts: [
      { ...account(MAIN, "main", "main"), modelLimits: { fable: { until, at: new Date().toISOString(), source: "notice" } } },
      account(HELLO, "hello", "managed"),
    ] as never }, () => ({ kind: "window", resetsAt: until, message: "limit" }));
    const paseo = { ...scenario.paseo, agents: { ...scenario.paseo.agents, ref: () => ({ refresh: async () => { throw new Error("agent not registered yet"); } }) } };
    await scenario.service.onSessionOpen({ agentId: "new-agent", provider: "claude", reason: "create", purpose: "interactive", env: {} } as never, { paseo } as never);
    expect((await scenario.store.read()).sessions["new-agent"]?.accountId).toBe(HELLO);
  });
});


describe("model reset inference", () => {
  it("uses the exhausted model's reset rather than another model's later reset", async () => {
    const until = inFuture();
    const later = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    const scenario = await setUp({ accounts: [account(MAIN, "main", "main")] as never },
      () => ({ kind: "window", model: "fable", resetsAt: null, message: "Fable limit" }), {
        usage: async () => ({ fetchedAt: new Date().toISOString(), cached: false, error: null, resets: null, windows: [
          { id: "weekly_fable", label: "Fable", usedPercent: 100, resetsAt: until },
          { id: "seven_day_opus", label: "Opus", usedPercent: 100, resetsAt: later },
        ] }),
      });
    scenario.service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
    await scenario.limitTurn();
    const a = (await scenario.store.read()).accounts[0]!;
    expect(a.modelLimits?.fable?.until).toBe(until);
    expect(a.modelLimits?.opus?.until).toBe(later);
    expect(a.limitedUntil).toBeNull();
  });

  it("does not replace a live budget limit with a rolling-window notice", async () => {
    const budgetUntil = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    const scenario = await setUp({ accounts: [{ ...account(MAIN, "main", "main"), limitedUntil: budgetUntil, limitKind: "budget" }] as never },
      () => ({ kind: "window", resetsAt: inFuture(), message: "session limit" }));
    scenario.service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
    await scenario.limitTurn();
    expect((await scenario.store.read()).accounts[0]?.limitedUntil).toBe(budgetUntil);
    expect((await scenario.store.read()).accounts[0]?.limitKind).toBe("budget");
  });
});


describe("spending banked resets", () => {
  const HOUR = 60 * 60_000;
  const helloHome = join(tmpdir(), HELLO);
  const later = (offset: number) => new Date(Date.now() + offset).toISOString();

  /** Both accounts at their 5-hour limit, each with one banked reset. */
  function atLimit(weekly: string, expires: string | null): UsageRead {
    return {
      fetchedAt: new Date().toISOString(),
      windows: [
        { id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: later(2 * HOUR) },
        { id: "seven_day", label: "Weekly", usedPercent: 60, resetsAt: weekly },
      ],
      error: null,
      cached: false,
      resets: { available: 1, usableNow: true, blockedReason: null, expiresAt: expires, refills: ["weekly"], label: null },
    };
  }

  async function outOfRoom(redeemReset: FamilyAdapter["redeemReset"], autoRedeem = true) {
    // The agent's own account rolls over tomorrow; hello's rollover is six days away.
    const usage: FamilyAdapter["usage"] = async (home) =>
      home === helloHome ? atLimit(later(6 * 24 * HOUR), null) : atLimit(later(24 * HOUR), later(3 * 24 * HOUR));
    const scenario = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null },
        sessions: {},
      },
      () => ({ kind: "window", resetsAt: later(2 * HOUR), message: "You've hit your session limit" }),
      { usage, redeemReset },
    );
    scenario.service.setPreferences(preferences.schema.parse({ autoRedeem }));
    await scenario.service.usageView(scenario.paseo as never, undefined, true);
    return scenario;
  }

  it("spends the reset on the account it buys most time on and moves the agent there", async () => {
    const redeemReset = vi.fn<FamilyAdapter["redeemReset"]>(async (home) =>
      home === helloHome ? { outcome: "reset", message: "Limit reset", left: 0 } : { outcome: "none", message: "none", left: 0 },
    );
    const { service, store, reopened, notes, sent, limitTurn } = await outOfRoom(redeemReset);
    try {
      await limitTurn();
      expect(redeemReset.mock.calls).toEqual([[helloHome, { onlyAtLimit: true }]]);
      const state = await store.read();
      expect(state.sessions[AGENT]?.accountId).toBe(HELLO);
      expect(state.bindings[AGENT]).toMatchObject({ accountId: HELLO, source: "auto" });
      expect(state.accounts.find((a) => a.id === HELLO)?.limitedUntil).toBeNull();
      expect(reopened).toEqual([AGENT]);
      expect(notes.at(-1)).toMatchObject({ from: "marketing", to: "hello", outcome: "switched" });
      expect(sent).toHaveLength(1);
    } finally {
      await service.stop();
    }
  });

  it("moves the agent without spending a reset when that account already has room again", async () => {
    const redeemReset = vi.fn<FamilyAdapter["redeemReset"]>(async () => ({ outcome: "not_limited", message: "Not at a limit", left: 1 }));
    const { service, store, notes, limitTurn } = await outOfRoom(redeemReset);
    try {
      await limitTurn();
      expect(redeemReset.mock.calls.map(([home]) => home)).toEqual([helloHome]);
      expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
      expect(notes.at(-1)).toMatchObject({ to: "hello", outcome: "switched" });
    } finally {
      await service.stop();
    }
  });

  it("falls back to the agent's own account when the other redeem does not work", async () => {
    const redeemReset = vi.fn<FamilyAdapter["redeemReset"]>(async (home) =>
      home === helloHome ? { outcome: "error", message: "Request failed", left: null } : { outcome: "reset", message: "Limit reset", left: 0 },
    );
    const { service, store, reopened, notes, limitTurn } = await outOfRoom(redeemReset);
    try {
      await limitTurn();
      expect(redeemReset.mock.calls.map(([home]) => home)).toEqual([helloHome, null]);
      expect((await store.read()).sessions[AGENT]?.accountId ?? MAIN).toBe(MAIN);
      expect(reopened).toEqual([]);
      expect(notes.at(-1)).toMatchObject({ from: "marketing", to: "marketing", outcome: "reset" });
    } finally {
      await service.stop();
    }
  });

  it("changes nothing when automatic resets are off", async () => {
    const redeemReset = vi.fn<FamilyAdapter["redeemReset"]>(async () => ({ outcome: "reset", message: "Limit reset", left: 0 }));
    const { service, store, reopened, notes, limitTurn } = await outOfRoom(redeemReset, false);
    try {
      await limitTurn();
      expect(redeemReset).not.toHaveBeenCalled();
      expect((await store.read()).sessions[AGENT]?.accountId ?? MAIN).toBe(MAIN);
      expect(reopened).toEqual([]);
      expect(notes.at(-1)).toMatchObject({ to: "marketing", outcome: "stayed" });
    } finally {
      await service.stop();
    }
  });

  it("spends a reset it could lose on a limited account at most once per 30 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-23T12:00:00Z"));
    const redeemReset = vi.fn<FamilyAdapter["redeemReset"]>(async () => ({ outcome: "error", message: "Request failed", left: null }));
    // The reset expires in 12 hours, before the weekly rollover in five days, while the account sits
    // at its 5-hour limit, so no later limit could use it.
    const usage: FamilyAdapter["usage"] = async () => atLimit(later(5 * 24 * HOUR), later(12 * HOUR));
    const { service, reopened, sent } = await setUp(
      { accounts: [account(MAIN, "marketing", "main", "codex")] as never, sessions: {} },
      () => ({ kind: "window", resetsAt: later(2 * HOUR), message: "limit" }),
      { usage, redeemReset, family: "codex" },
    );
    const tick = () => (service as unknown as { tick(): Promise<void> }).tick();
    try {
      await tick();
      await service.usageView(fakePaseo().paseo as never, undefined, true);
      await tick();
      expect(redeemReset).not.toHaveBeenCalled(); // automatic resets are off

      service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
      await tick();
      await vi.waitFor(() => expect(redeemReset).toHaveBeenCalledTimes(1));
      expect(redeemReset.mock.calls[0]).toEqual([null, { onlyAtLimit: true }]);

      vi.setSystemTime(Date.now() + 29 * 60_000);
      await tick();
      expect(redeemReset).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + 2 * 60_000);
      await tick();
      await vi.waitFor(() => expect(redeemReset).toHaveBeenCalledTimes(2));
      expect(reopened).toEqual([]);
      expect(sent).toEqual([]);
    } finally {
      await service.stop();
      vi.useRealTimers();
    }
  });
});
