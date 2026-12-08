import { applyUsageLimits } from "./quota-state";
import { freshUsage, modelLimitUntil, quotaModel, relevantWindows, windowModel } from "../shared/quota";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  PluginHookContext,
  PluginLifecycleEvents,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import {
  FAMILY_LABEL,
  type AccountStatus,
  type AccountView,
  type AgentRoute,
  type Family,
  type LoginMethod,
  type LoginView,
  type StateView,
  type Usage,
} from "../shared/model";
import { DEFAULT_CONTINUE_PROMPT, type Preferences } from "../shared/preferences";
import type { RedeemResult, ReopenSummary, UsageView } from "../shared/rpc";
import { SWITCH_ROW_KIND, SWITCH_ROW_VERSION, type SwitchRow } from "../shared/timeline";
import {
  applyEnv,
  type AgentTimelineItem,
  type FamilyAdapter,
  type Identity,
  type LimitHit,
  type LimitKind,
  type LoginHandle,
  type RedeemReply,
  type UsageRead,
} from "./adapter";
import { FamilyResolver } from "./families";
import {
  CONTINUED_FROM_LABEL,
  continuationInput,
  continueInNewAgent,
  prepareContinuation,
  type Continuation,
} from "./handoff";
import { removeHome } from "./homes";
import { readModelHint, titleHintKey } from "./model-hints";
import { Mutex } from "./json-file";
import { canSignInWithBrowser } from "./machine";
import { equivalentMode } from "./modes";
import { homesDir } from "./paths";
import { Reopener } from "./reopen";
import { SwitchGuard } from "./switch-guard";
import { loadReadings, mergeUsage, saveReadings, showLimit } from "./usage";
import { chooseAccount, isLimited, isWeeklyWindow, lapsingResets, mostAvailable, redeemTarget } from "./routing";
import {
  MAIN_ACCOUNT_ID,
  StateStore,
  accountsOf,
  defaultAccount,
  findAccount,
  mainAccount,
  type ContinuationEdge,
  type StoredAccount,
  type StoredState,
} from "./state";

type PaseoApi = PluginHookContext["paseo"];
type TurnEnded = PluginLifecycleEvents["agent.turn_ended"];

const FAMILIES: readonly Family[] = ["claude", "codex"];
const PROVIDER_NAME: Record<Family, string> = { claude: "Claude Code", codex: "Codex" };
const OTHER_FAMILY: Record<Family, Family> = { claude: "codex", codex: "claude" };
/** How often to read usage: accounts in use, the defaults, and the rest. Adapters space reads further. */
const USAGE_BUSY_MS = 60_000;
const USAGE_DEFAULT_MS = 5 * 60_000;
const USAGE_IDLE_MS = 20 * 60_000;
/** An account counts as in use for this long after one of its agents starts or ends a turn. */
const ACTIVE_WINDOW_MS = 15 * 60_000;
const UPKEEP_MS = 30_000;
const IDENTITY_MS = 30 * 60_000;
const AVAILABILITY_MS = 10 * 60_000;
/** Assumed length of a window limit whose reset time couldn't be read. */
const WINDOW_LIMIT_MS = 60 * 60_000;
/** Budget limits (spend caps, credits) don't show in usage; retry after this long. */
const BUDGET_LIMIT_MS = 3 * 60 * 60_000;
const LOGIN_TTL_MS = 15 * 60_000;
const LOGIN_GRACE_MS = 3_000;
const PRUNE_MS = 10 * 60_000;
/** After a reset, limit notices from turns that were already running are stale. */
const RESET_GRACE_MS = 5 * 60_000;
/** At most one attempt per account this often to spend a reset about to expire, whatever the outcome. */
const LAPSE_RETRY_MS = 30 * 60_000;
const AGENT_LIST_MS = 3_000;
const CONTINUATION_RESERVATION_TTL_MS = 10 * 60_000;

const DEFAULT_PREFERENCES: Preferences = {
  autoSwitch: true,
  autoContinue: true,
  continuePrompt: DEFAULT_CONTINUE_PROMPT,
  balanceNewAgents: false,
  showComposerPill: true,
  autoRedeem: false,
  forkOtherProvider: false,
};

interface LoginSession {
  id: string;
  family: Family;
  /** Existing account being signed back in. */
  accountId: string | null;
  /** Where the CLI writes credentials; null for the CLI's own login. */
  home: string | null;
  handle: LoginHandle | null;
  view: LoginView;
  finishedAt: number | null;
}

interface AgentInfo {
  id: string;
  provider: string;
  model: string | null;
  status: string;
  archived: boolean;
  /** The conversation has started (so a Codex thread already holds account-bound reasoning). */
  hasHistory: boolean;
  title: string | null;
  /** The agent this one carries on from, when ZeroSub started it as a continuation. */
  continuedFrom: string | null;
  createdAt: string;
}

type ReopenOutcome = "reopened" | "deferred" | "closed" | "failed";
type Problem = { kind: "limit"; hit: LimitHit } | { kind: "signed_out" };
type ContinuationReason = "limit" | "signed_out" | "manual";
type ContinuationRequest = {
  family: Family;
  reason: ContinuationReason;
  failedTurn?: TurnEnded;
  discover?: boolean;
  prepare?: () => ReturnType<typeof prepareContinuation>;
};
type ContinuationResult = { continuation: Continuation; reused: boolean };

/** The agent has a running CLI session (idle between turns counts). */
function isLive(status: string): boolean {
  return status === "idle" || status === "running" || status === "initializing";
}

function accountLimitUntil(account: StoredAccount, now: number): string | null {
  return account.limitedUntil && Date.parse(account.limitedUntil) > now ? account.limitedUntil : null;
}

function accountStatus(account: StoredAccount, limitedUntil: string | null): AccountStatus {
  if (!account.signedIn) return "signed_out";
  if (account.disabled) return "disabled";
  return limitedUntil ? "limited" : "ready";
}

function usageLabel(value: string): string | null {
  const label = value.trim();
  if (!label || [...label].length > 40 || /[@/\\\p{Cc}]/u.test(value)) return null;
  return label;
}

function emptySummary(): ReopenSummary {
  return { reopened: [], deferred: [], failed: [], pending: [], continuedIn: null };
}

/**
 * How long to keep checking on a reload the command-line tool stopped waiting for. A session with a
 * long history can take minutes to reload, and the daemon may not know the agent for part of that.
 */
const RELOAD_CHECK = { attempts: 36, intervalMs: 5_000 };

export class Service {
  private paseo: PaseoApi | null = null;
  private prefs: Preferences = DEFAULT_PREFERENCES;
  private readonly usage = new Map<string, Usage>();
  private readonly usageAttemptAt = new Map<string, number>();
  private readonly usageInFlight = new Map<string, Promise<void>>();
  private readonly identityCheckedAt = new Map<string, number>();
  private readonly availability = new Map<Family, { ok: boolean; detail: string | null; at: number }>();
  private readonly logins = new Map<string, LoginSession>();
  private readonly loginLocks: Record<Family, Mutex> = { claude: new Mutex(), codex: new Mutex() };
  /** Agents whose account changed mid-turn; reopened when the turn ends. */
  private readonly deferred = new Map<string, SwitchRow | null>();
  /** Agents in the middle of a failover, so nothing else moves them at the same time. */
  private readonly switching = new Set<string>();
  /** Agents whose user-requested reload runs on after the request was answered. */
  private readonly reloading = new Set<string>();
  private readonly unavailableTurns = new Map<string, Promise<void>>();
  /** Serialize edge changes with delivery so a forward sees the current leaf. */
  private readonly continuationLock = new Mutex();
  private continuationsRebuilt = false;
  /** One failover at a time per exhausted account. */
  private readonly failoverLocks = new Map<string, Mutex>();
  private readonly switchGuard = new SwitchGuard();
  /** When the guard last told an agent's timeline it stopped switching, so it says so once. */
  private readonly guardNoticeAt = new Map<string, number>();
  /** When each account's agents last started or ended a turn, to read busy accounts often. */
  private readonly activeAt = new Map<string, number>();
  /** The provider asked us not to read this account's usage again before then. */
  private readonly usageRetryAt = new Map<string, number>();
  private usageSave: ReturnType<typeof setTimeout> | null = null;
  private readonly lastRedeemAt = new Map<string, number>();
  /** When the lapse rule last tried to spend each account's expiring reset. */
  private readonly lapseAttemptAt = new Map<string, number>();
  private readonly redeemLocks = new Map<string, Mutex>();
  private readonly browserSignIn = canSignInWithBrowser();
  private agentCache: { at: number; agents: Promise<AgentInfo[]> } | null = null;
  private lastPrune = 0;
  private collecting = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(
    private readonly adapters: Record<Family, FamilyAdapter>,
    private readonly store = new StateStore(),
    private readonly families = new FamilyResolver(),
    private readonly reopener = new Reopener(),
    private readonly reloadCheck = RELOAD_CHECK,
  ) {}

  setPreferences(prefs: Preferences): void {
    this.prefs = prefs;
  }

  /** Remember the plugin's SDK connection for background work (cleanup, failover). */
  attach(paseo: PaseoApi): void {
    this.paseo ??= paseo;
  }

  async start(paseo?: PaseoApi): Promise<void> {
    const discovery = paseo && this.continuationLock.run(() => this.discoverContinuations(paseo));
    // The last readings show right away; fresh ones replace them as they arrive.
    for (const [accountId, reading] of await loadReadings()) if (!this.usage.has(accountId)) this.usage.set(accountId, reading);
    await Promise.all(FAMILIES.map((family) => this.ensureFamily(family)));
    this.timer = setInterval(() => void this.tick().catch((error: unknown) => log("upkeep failed", error)), UPKEEP_MS);
    this.timer.unref?.();
    void this.tick().catch(() => undefined);
    await discovery;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.usageSave) {
      clearTimeout(this.usageSave);
      await saveReadings(this.usage).catch(() => undefined);
    }
    for (const login of this.logins.values()) login.handle?.cancel();
  }

  // ------------------------------------------------------------------ upkeep

  /** Checks the CLI is installed and registers its own login as an account. */
  private async ensureFamily(family: Family): Promise<void> {
    const adapter = this.adapters[family];
    const availability = await adapter.available().catch((error: unknown) => ({ ok: false, detail: describe(error) }));
    this.availability.set(family, { ...availability, at: Date.now() });
    if (!availability.ok) return;
    const identity = await adapter.identity(null).catch(() => null);
    this.identityCheckedAt.set(MAIN_ACCOUNT_ID[family], Date.now());
    await this.store.update((draft) => {
      let main = findAccount(draft, MAIN_ACCOUNT_ID[family]);
      if (!main) {
        main = newAccount({ id: MAIN_ACCOUNT_ID[family], family, kind: "main", home: null });
        main.signedIn = false;
        draft.accounts.unshift(main);
      }
      if (identity) applyIdentity(main, identity, draft);
      if (!main.label) main.label = `${FAMILY_LABEL[family]} (CLI login)`;
    });
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    for (const family of FAMILIES) {
      const availability = this.availability.get(family);
      if (availability && !availability.ok && now - availability.at > AVAILABILITY_MS) {
        void this.ensureFamily(family).catch(() => undefined);
      }
    }
    const state = await this.store.read();
    for (const account of state.accounts) {
      const attempted = this.usageAttemptAt.get(account.id) ?? 0;
      const busy = now - (this.activeAt.get(account.id) ?? 0) < ACTIVE_WINDOW_MS;
      const isDefault = defaultAccount(state, account.family)?.id === account.id;
      const every = account.disabled ? USAGE_IDLE_MS : busy ? USAGE_BUSY_MS : isDefault ? USAGE_DEFAULT_MS : USAGE_IDLE_MS;
      if (account.signedIn && now - attempted > every) {
        void this.refreshUsage(account.id).catch((error: unknown) => log(`usage refresh for ${account.label} failed`, error));
      }
      if (now - (this.identityCheckedAt.get(account.id) ?? 0) > IDENTITY_MS) {
        void this.refreshIdentity(account.id).catch(() => undefined);
      }
    }
    if (this.prefs.autoRedeem) this.spendLapsingResets(state, now);
    for (const [id, login] of this.logins) {
      if (login.finishedAt && now - login.finishedAt > LOGIN_TTL_MS) this.logins.delete(id);
      else if (!login.finishedAt && now - Date.parse(login.view.startedAt) > LOGIN_TTL_MS) void this.cancelLogin(id);
    }
    if (this.paseo) await this.collectOrphanHomes(this.paseo);
  }

  private async refreshIdentity(accountId: string): Promise<void> {
    this.identityCheckedAt.set(accountId, Date.now());
    const account = findAccount(await this.store.read(), accountId);
    if (!account) return;
    const identity = await this.adapters[account.family].identity(account.home).catch(() => null);
    if (!identity) return;
    await this.store.update((draft) => {
      const target = findAccount(draft, accountId);
      if (target) applyIdentity(target, identity, draft);
    });
  }

  /** Forget bindings and sessions of agents that no longer exist (including Paseo's internal helpers). */
  private async prune(paseo: PaseoApi): Promise<void> {
    const now = Date.now();
    if (now - this.lastPrune < PRUNE_MS) return;
    this.lastPrune = now;
    const { agents, complete } = await listAgents(paseo, true);
    if (!complete) return; // Can't tell "gone" from "not listed".
    const known = new Set(agents.map((agent) => agent.id));
    const state = await this.store.read();
    const old = (at: string) => now - (Date.parse(at) || 0) > PRUNE_MS;
    const staleSessions = Object.entries(state.sessions).filter(([id, session]) => !known.has(id) && old(session.openedAt));
    const staleBindings = Object.entries(state.bindings).filter(([id, binding]) => !known.has(id) && old(binding.at));
    if (staleSessions.length === 0 && staleBindings.length === 0) return;
    await this.store.update((draft) => {
      for (const [id] of staleSessions) delete draft.sessions[id];
      for (const [id] of staleBindings) delete draft.bindings[id];
    });
  }

  /**
   * Signs out and deletes managed homes no account owns any more — removed accounts, and abandoned
   * or failed sign-ins — once no live agent session still runs on them.
   */
  private async collectOrphanHomes(paseo: PaseoApi): Promise<void> {
    if (this.collecting) return;
    this.collecting = true;
    try {
      const root = homesDir();
      const names = await readdir(root).catch(() => [] as string[]);
      if (names.length === 0) return;
      const state = await this.store.read();
      const owned = new Set(state.accounts.map((account) => account.home).filter((home): home is string => Boolean(home)));
      for (const login of this.logins.values()) {
        const active = !login.finishedAt || Date.now() - login.finishedAt < LOGIN_GRACE_MS;
        if (active && login.home) owned.add(login.home);
      }
      for (const name of names) {
        const home = join(root, name);
        const family: Family | null = name.startsWith("claude-") ? "claude" : name.startsWith("codex-") ? "codex" : null;
        if (!family || owned.has(home)) continue;
        // A managed account's ID is its home's folder name, so sessions still name it after removal.
        const users = Object.entries(state.sessions)
          .filter(([, session]) => session.accountId === name)
          .map(([agentId]) => agentId);
        let live = false;
        for (const agentId of users) {
          const info = await agentInfo(paseo, agentId);
          if (info && !info.archived && info.status !== "closed") {
            live = true;
            break;
          }
        }
        if (live) continue;
        await this.adapters[family].logout(home).catch((error: unknown) => log(`signing out ${name} failed`, error));
        await removeHome(home);
        if (users.length > 0) {
          await this.store.update((draft) => {
            for (const agentId of users) if (draft.sessions[agentId]?.accountId === name) delete draft.sessions[agentId];
          });
        }
        console.log(`[ZeroSub] removed the unused account home ${name}`);
      }
    } finally {
      this.collecting = false;
    }
  }

  private scheduleCleanup(): void {
    const paseo = this.paseo;
    if (!paseo) return;
    setTimeout(
      () => void this.collectOrphanHomes(paseo).catch((error: unknown) => log("cleanup failed", error)),
      LOGIN_GRACE_MS + 500,
    ).unref?.();
  }

  // ------------------------------------------------------------------ hooks

  /** Routes every provider session (create, resume, refresh, import) to the agent's account. */
  async onSessionOpen(
    request: PluginSessionOpenRequest,
    context: PluginHookContext,
  ): Promise<PluginSessionOpenRequest | undefined> {
    this.attach(context.paseo);
    const family = (await this.families.resolve(context.paseo))[request.provider];
    if (!family) return undefined;
    const adapter = this.adapters[family];
    const now = Date.now();
    const state = await this.store.read();
    // The session-open SDK has no model; refresh the agent instead of using a cached selection.
    // A new agent is not registered yet, so its model comes from the dispatcher's hint if one exists.
    // The hint is filed under the agent's ID, or under its title when the dispatcher only knows that.
    const title = (request as { title?: string | null }).title;
    const titleKey = titleHintKey(title);
    const model =
      (await agentInfo(context.paseo, request.agentId))?.model ??
      (await readModelHint(request.agentId)) ??
      (titleKey ? await readModelHint(titleKey) : null);
    const decision = chooseAccount(state, {
      model,
      agentId: request.agentId,
      family,
      reason: request.reason,
      now,
      autoSwitch: this.prefs.autoSwitch,
      balanceNewAgents: this.prefs.balanceNewAgents,
      portable: adapter.portable,
      usageOf: (id) => this.usage.get(id),
    });
    if (!decision) return undefined;
    const { account } = decision;

    if (account.kind === "managed" && account.home) {
      await adapter.prepareHome(account.home).catch((error: unknown) => log(`could not refresh the home of ${account.label}`, error));
    }
    const interactive = request.purpose === "interactive";
    const seenBinding = state.bindings[request.agentId]?.accountId;
    const bindingChanged = decision.bind !== null && seenBinding !== decision.bind.accountId;
    const sessionChanged = interactive && state.sessions[request.agentId]?.accountId !== account.id;
    if (bindingChanged || sessionChanged) {
      await this.store.update((draft) => {
        // Don't overwrite a choice the user made while this decision was being taken.
        if (decision.bind && bindingChanged && draft.bindings[request.agentId]?.accountId === seenBinding) {
          draft.bindings[request.agentId] = decision.bind;
        }
        if (interactive) draft.sessions[request.agentId] = { accountId: account.id, family, openedAt: new Date(now).toISOString() };
      });
    }
    // A fresh session already runs on the routed account, so any pending switch is done.
    if (interactive) this.deferred.delete(request.agentId);
    this.activeAt.set(account.id, now);
    console.log(
      `[ZeroSub] ${request.provider} agent ${request.agentId} → ${account.label} (${request.reason}${
        decision.skipped ? `; skipped ${decision.skipped.account.label}: ${decision.skipped.why}` : ""
      })`,
    );
    return { ...request, env: applyEnv(await adapter.env(account.home), request.env) };
  }

  /** A turn uses the account from its first token, so a long one keeps its usage fresh too. */
  async onTurnStarted(agent: { id: string; provider: string }, context: PluginHookContext): Promise<void> {
    this.attach(context.paseo);
    const family = (await this.families.resolve(context.paseo))[agent.provider];
    if (!family) return;
    const accountId = this.runningOn(await this.store.read(), agent.id, family);
    if (accountId) this.activeAt.set(accountId, Date.now());
  }

  async onTurnEnded(event: TurnEnded, context: PluginHookContext): Promise<void> {
    this.attach(context.paseo);
    const family = (await this.families.resolve(context.paseo))[event.agent.provider];
    if (!family) return;
    const adapter = this.adapters[family];
    const agentId = event.agent.id;
    const accountId = this.runningOn(await this.store.read(), agentId, family);
    if (accountId) this.activeAt.set(accountId, Date.now());
    if (event.outcome.kind !== "canceled") {
      const timeline = event.timeline.length ? event.timeline : undefined;
      let hit = adapter.detectLimit(event);
      let signedOut = hit ? null : adapter.detectSignOut(event);
      // New hooks omit history. Read only recent notices when the failure itself supplied none,
      // and never inspect the previous turn when this turn failed before it started.
      if (!hit && !signedOut && !timeline && event.turnId !== null) {
        const page = await context.paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 20 });
        const detectionEvent = { ...event, timeline: page.entries.map((entry) => entry.item) };
        hit = adapter.detectLimit(detectionEvent);
        signedOut = hit ? null : adapter.detectSignOut(detectionEvent);
      }
      // Keep the notice sample separate: a continuation fetches its own longer conversation.
      if (hit) return this.handleUnavailable(context.paseo, agentId, family, timeline, { kind: "limit", hit }, event);
      if (signedOut && (await this.confirmSignedOut(agentId, family))) {
        return this.handleUnavailable(context.paseo, agentId, family, timeline, { kind: "signed_out" });
      }
    }
    if (this.deferred.has(agentId)) await this.finishDeferred(context.paseo, agentId, family);
    // The turn just used the account: read its usage again as soon as the provider allows.
    if (accountId) void this.refreshUsage(accountId).catch(() => undefined);
  }

  async onAgentArchived(agentId: string): Promise<void> {
    this.deferred.delete(agentId);
    this.switchGuard.forget(agentId);
    this.guardNoticeAt.delete(agentId);
    if (!(await this.store.read()).sessions[agentId]) return;
    await this.store.update((draft) => {
      delete draft.sessions[agentId];
    });
  }

  /** Re-checks the account an agent was using; true when it really is signed out now. */
  private async confirmSignedOut(agentId: string, family: Family): Promise<boolean> {
    const state = await this.store.read();
    const accountId = this.runningOn(state, agentId, family);
    if (!accountId) return false;
    await this.refreshIdentity(accountId);
    return findAccount(await this.store.read(), accountId)?.signedIn === false;
  }

  /** Carries out a switch that waited for the agent's turn to end, unless it's no longer wanted. */
  private async finishDeferred(paseo: PaseoApi, agentId: string, family: Family): Promise<void> {
    const row = this.deferred.get(agentId) ?? null;
    this.deferred.delete(agentId);
    const state = await this.store.read();
    const current = this.runningOn(state, agentId, family);
    if (!current || this.targetFor(state, agentId, family, (await agentInfo(paseo, agentId))?.model) === current) return; // Switched back meanwhile.
    const outcome = await this.reopenAgent(paseo, agentId, row, true);
    if (outcome === "reopened" && row) await this.appendRow(paseo, agentId, await this.landed(row, agentId));
  }

  // ------------------------------------------------------------------ limits and failover

  private lockFor(accountId: string): Mutex {
    let lock = this.failoverLocks.get(accountId);
    if (!lock) this.failoverLocks.set(accountId, (lock = new Mutex()));
    return lock;
  }

  private async handleUnavailable(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    timeline: readonly AgentTimelineItem[] | undefined,
    problem: Problem,
    failedTurn?: TurnEnded,
  ): Promise<void> {
    if (this.switching.has(agentId)) {
      // A later turn can finish while the first one's handoff is still being created.
      await this.unavailableTurns.get(agentId)?.catch(() => undefined);
      await this.continueAgent(paseo, agentId, { family, reason: problem.kind, failedTurn });
      return;
    }
    this.switching.add(agentId);
    const work = this.failoverUnavailable(paseo, agentId, family, timeline, problem, failedTurn);
    this.unavailableTurns.set(agentId, work);
    try {
      await work;
    } finally {
      this.unavailableTurns.delete(agentId);
      this.switching.delete(agentId);
    }
  }

  private async failoverUnavailable(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    timeline: readonly AgentTimelineItem[] | undefined,
    problem: Problem,
    failedTurn?: TurnEnded,
  ): Promise<void> {
    const continued = await this.continueAgent(paseo, agentId, { family, reason: problem.kind, failedTurn });
    const state = await this.store.read();
    const account = findAccount(state, this.runningOn(state, agentId, family));
    if (!account) return;

    await this.lockFor(account.id).run(() => this.failover(paseo, agentId, family, account, timeline, problem, failedTurn, Boolean(continued)));
    if (this.prefs.autoSwitch && this.adapters[family].portable) {
      void this.moveIdleAgentsOff(paseo, account.id, family, agentId, problem.kind).catch((error: unknown) =>
        log("moving idle agents failed", error),
      );
    }
  }

  private async failover(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    account: StoredAccount,
    timeline: readonly AgentTimelineItem[] | undefined,
    problem: Problem,
    failedTurn?: TurnEnded,
    alreadyContinued = false,
  ): Promise<void> {
    const adapter = this.adapters[family];
    const model = (await agentInfo(paseo, agentId))?.model;
    const now = Date.now();
    if (problem.kind === "limit" && problem.hit.kind === "window" && this.recentlyRedeemed(account.id)) {
      if (alreadyContinued) return;
      // This turn hit the limit just before a reset refilled it (another agent's failover or the
      // user spent one moments ago). The account has room again: carry on instead of switching.
      console.log(`[ZeroSub] ${account.label} was just reset; ${agentId} carries on where it is`);
      if (this.prefs.autoContinue && this.switchGuard.allows(agentId, now)) {
        this.switchGuard.note(agentId, now);
        await this.resumeAfterLimit(paseo, agentId, { family, reason: "limit", failedTurn })
          .catch((error: unknown) => log(`could not continue ${agentId}`, error));
      }
      return;
    }
    let resetsAt: string | null = null;
    if (problem.kind === "limit") {
      const { hit } = problem;
      resetsAt = hit.resetsAt ?? new Date(now + (hit.kind === "budget" ? BUDGET_LIMIT_MS : WINDOW_LIMIT_MS)).toISOString();
      await this.markLimited(account.id, resetsAt, hit.kind, hit.model);
      if (hit.kind === "window") {
        // The notice is the freshest word on usage: show that window full until a new reading lands.
        const shown = this.usage.get(account.id);
        if (shown && !hit.model) this.setUsage(account.id, showLimit(shown, hit.resetsAt));
        // The account was just used, so its token is fresh: ask for the exact reset time.
        await withTimeout(this.refreshUsage(account.id, true), 12_000);
        const exact = this.resetFromUsage(account.id, hit.model ?? null);
        if (exact && Date.parse(exact) > now) {
          resetsAt = exact;
          await this.markLimited(account.id, exact, "window", hit.model);
        }
      }
      console.log(`[ZeroSub] ${account.label} hit a ${hit.kind} limit (agent ${agentId}): ${hit.message}`);
    } else {
      console.log(`[ZeroSub] ${account.label} is signed out (agent ${agentId})`);
    }

    if (alreadyContinued || !this.prefs.autoSwitch) return;
    const latest = await this.store.read();
    if (this.runningOn(latest, agentId, family) !== account.id) return; // Already moved.
    const base = {
      family,
      from: account.label,
      resetsAt,
      continued: false,
      continuedIn: null,
      toFamily: null,
      detail: null,
      at: new Date(now).toISOString(),
    };
    const reason = problem.kind;
    if (!this.switchGuard.allows(agentId, now)) {
      console.warn(`[ZeroSub] not switching ${agentId} again: it changed accounts ${this.switchGuard.limit} times in 10 minutes`);
      // Say so once, so the user knows to pick an account rather than wait.
      if (now - (this.guardNoticeAt.get(agentId) ?? 0) > this.switchGuard.windowMs) {
        this.guardNoticeAt.set(agentId, now);
        await this.appendRow(paseo, agentId, {
          ...base,
          to: account.label,
          reason,
          outcome: "stayed",
          detail: `It changed accounts ${this.switchGuard.limit} times in 10 minutes, so ZeroSub stopped switching it for now. Pick an account from the account button to carry on.`,
        });
      }
      return;
    }
    const windowLimit = problem.kind === "limit" && problem.hit.kind === "window";
    let next = mostAvailable(latest, family, (id) => this.usage.get(id), now, new Set([account.id]), model);
    if (!next && windowLimit && this.prefs.autoRedeem) {
      // Opt-in: every account is out, so a banked reset is spent where it buys the most time. When
      // that is another account, the agent moves there as it would to any account with room.
      next = await this.redeemElsewhere(latest, family, account, model, now);
    }
    if (!next) {
      if (windowLimit && this.prefs.autoRedeem && !account.disabled) {
        // Opt-in: every account is out, so spend a banked reset rather than stop.
        const reply = await this.redeemOn(account, true, "no usable account");
        if (reply.outcome === "reset") {
          this.switchGuard.note(agentId, now);
          const continued = this.prefs.autoContinue;
          await this.appendRow(paseo, agentId, {
            ...base,
            to: account.label,
            reason: "limit",
            continued,
            outcome: "reset",
            detail: reply.message,
          });
          if (continued) {
            await this.resumeAfterLimit(paseo, agentId, { family, reason: "limit", failedTurn })
              .catch((error: unknown) => log(`could not continue ${agentId}`, error));
          }
          return;
        }
        if (reply.outcome === "not_limited") {
          // Refilled since this turn stopped (another host sharing the account, or the user, spent
          // a reset), so carry on here without spending a second one.
          console.log(`[ZeroSub] ${account.label} has room again; ${agentId} carries on where it is`);
          this.switchGuard.note(agentId, now);
          await this.afterReset(account.id, reply.left);
          if (this.prefs.autoContinue) {
            await this.resumeAfterLimit(paseo, agentId, { family, reason: "limit", failedTurn })
              .catch((error: unknown) => log(`could not continue ${agentId}`, error));
          }
          return;
        }
        console.log(`[ZeroSub] no automatic reset for ${account.label}: ${reply.message}`);
      }
      if (reason !== "limit") return;
      let detail: string | null = null;
      if (this.prefs.forkOtherProvider) {
        // Opt-in: every account of this provider is out, so carry on with the other provider.
        const result = await this.forkToOtherProvider(paseo, agentId, family, timeline, "auto", failedTurn).catch((error: unknown) => ({
          skipped: `Couldn't continue on ${FAMILY_LABEL[OTHER_FAMILY[family]]}: ${describe(error)}`,
        }));
        if ("existing" in result) return;
        if ("fork" in result) {
          this.switchGuard.note(agentId, now);
          await this.appendRow(paseo, agentId, {
            ...base,
            to: result.account.label,
            toFamily: result.family,
            reason: "exhausted",
            continued: true,
            continuedIn: result.fork,
            outcome: "continued",
          });
          return;
        }
        console.log(`[ZeroSub] not continuing ${agentId} on ${FAMILY_LABEL[OTHER_FAMILY[family]]}: ${result.skipped}`);
        detail = result.skipped;
      } else if (mostAvailable(latest, OTHER_FAMILY[family], (id) => this.usage.get(id), now, new Set())) {
        detail = `Or continue on ${FAMILY_LABEL[OTHER_FAMILY[family]]} in a new agent from the account button.`;
      }
      await this.appendRow(paseo, agentId, { ...base, to: account.label, reason: "exhausted", outcome: "stayed", detail });
      return;
    }

    if (adapter.portable) {
      await this.store.update((draft) => {
        draft.bindings[agentId] = { accountId: next.id, source: "auto", at: new Date(now).toISOString() };
      });
      this.switchGuard.note(agentId, now);
      const outcome = await this.reopenAgent(paseo, agentId, null, true);
      const continued = outcome === "reopened" && this.prefs.autoContinue;
      const row = await this.landed(
        { ...base, to: next.label, reason, continued, outcome: outcome === "reopened" ? "switched" : "pending" },
        agentId,
      );
      await this.appendRow(paseo, agentId, row);
      if (continued) {
        await this.resumeAfterLimit(paseo, agentId, { family, reason, failedTurn })
          .catch((error: unknown) => log(`could not continue ${agentId}`, error));
      }
      return;
    }

    // A ChatGPT thread can't move to another account; carry the work on in a new agent there.
    if (!this.prefs.autoContinue) {
      await this.appendRow(paseo, agentId, {
        ...base,
        to: next.label,
        reason,
        outcome: "stayed",
        detail: `New ChatGPT agents will use ${next.label}.`,
      });
      return;
    }
    const why =
      reason === "limit"
        ? `its ChatGPT account (${account.label}) reached its usage limit`
        : `its ChatGPT account (${account.label}) was signed out`;
    try {
      const { continuation, reused } = await this.continueElsewhere(paseo, agentId, next, why, timeline, "auto", {
        family, reason, failedTurn,
      });
      if (reused) return;
      this.switchGuard.note(agentId, now);
      await this.appendRow(paseo, agentId, {
        ...base,
        to: next.label,
        reason,
        continued: true,
        continuedIn: continuation,
        outcome: "continued",
      });
    } catch (error) {
      log(`could not continue ${agentId} on ${next.label}`, error);
      await this.appendRow(paseo, agentId, {
        ...base,
        to: next.label,
        reason,
        outcome: "stayed",
        detail: `Couldn't start a new agent on ${next.label}: ${describe(error)}`,
      });
    }
  }

  private async markLimited(accountId: string, until: string, kind: LimitKind, model?: string): Promise<void> {
    await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) return;
      const scoped = kind === "window" ? quotaModel(model) : null;
      if (scoped) {
        account.modelLimits = { ...account.modelLimits, [scoped]: { until, at: new Date().toISOString(), source: "notice" } };
        return;
      }
      // A rolling-window notice cannot shorten an independent spend cap.
      if (kind === "window" && account.limitKind === "budget" && account.limitedUntil && Date.parse(account.limitedUntil) > Date.now()) return;
      account.limitedUntil = until;
      account.limitSource = "notice";
      account.limitKind = kind;
      account.limitedAt = new Date().toISOString();
    });
  }

  // ------------------------------------------------------------------ banked resets

  private recentlyRedeemed(accountId: string): boolean {
    return Date.now() - (this.lastRedeemAt.get(accountId) ?? 0) < RESET_GRACE_MS;
  }

  /**
   * Spends one banked reset on `account`, one attempt at a time per account. `automatic` use shares
   * a reset this host just spent across concurrent failovers, and spends one only while the provider
   * still sees the limit, so hosts sharing the account can't spend two on the same limit.
   */
  private redeemOn(account: StoredAccount, automatic: boolean, why: RedeemReason): Promise<RedeemReply> {
    let lock = this.redeemLocks.get(account.id);
    if (!lock) this.redeemLocks.set(account.id, (lock = new Mutex()));
    return lock.run(async () => {
      if (automatic && this.recentlyRedeemed(account.id)) {
        return { outcome: "reset", message: "A reset was just used on this account.", left: null };
      }
      const before = weeklyResets(this.usage.get(account.id));
      const reply = await this.adapters[account.family]
        .redeemReset(account.home, { onlyAtLimit: automatic })
        .catch((error: unknown): RedeemReply => ({ outcome: "error", message: describe(error), left: null }));
      console.log(`[ZeroSub] banked reset on ${account.label} (${why}): ${reply.outcome}; weekly reset before: ${before}`);
      if (reply.outcome === "reset") {
        this.lastRedeemAt.set(account.id, Date.now());
        await this.afterReset(account.id, reply.left);
      } else if (reply.left !== null) {
        this.updateResetCount(account.id, reply.left);
      }
      return reply;
    });
  }

  /**
   * Spends a banked reset on the family's account where it buys the most time, when that is not the
   * agent's own. Returns that account once it has room (the redeem worked, or it was refilled
   * meanwhile); otherwise nothing, and the caller tries the agent's own account as before.
   */
  private async redeemElsewhere(
    state: StoredState,
    family: Family,
    own: StoredAccount,
    model: string | null | undefined,
    now: number,
  ): Promise<StoredAccount | undefined> {
    const target = redeemTarget(state, family, (id) => this.usage.get(id), now, model, own.id);
    if (!target || target.id === own.id) return undefined;
    const reply = await this.redeemOn(target, true, "no usable account");
    if (reply.outcome === "not_limited") {
      // Refilled since its limit was recorded, so clear the marks without spending a reset.
      await this.afterReset(target.id, reply.left);
    }
    if (reply.outcome !== "reset" && reply.outcome !== "not_limited") {
      console.log(`[ZeroSub] no automatic reset for ${target.label}: ${reply.message}`);
      return undefined;
    }
    return findAccount(await this.store.read(), target.id) ?? target;
  }

  /**
   * Spends a banked reset on an account already at its limit when it could not spend all its resets
   * at later limits before they expire (`redeemBeforeLapse`). Each
   * account gets one attempt per `LAPSE_RETRY_MS` whatever the outcome, so a redeem that fails or does
   * not take effect cannot spend resets in a loop. No agent is moved or continued from here.
   */
  private spendLapsingResets(state: StoredState, now: number): void {
    for (const account of lapsingResets(state, (id) => this.usage.get(id), now)) {
      if (now - (this.lapseAttemptAt.get(account.id) ?? Number.NEGATIVE_INFINITY) < LAPSE_RETRY_MS) continue;
      this.lapseAttemptAt.set(account.id, now);
      void this.redeemOn(account, true, "reset lapsing").catch((error: unknown) =>
        log(`spending the expiring reset on ${account.label} failed`, error),
      );
    }
  }

  private async afterReset(accountId: string, left: number | null): Promise<void> {
    await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) return;
      account.limitedUntil = null;
      account.limitKind = null;
      account.modelLimits = {};
      delete account.limitSource;
    });
    if (left !== null) this.updateResetCount(accountId, left);
    // Give the provider a moment to settle before reading the refilled usage, then log the weekly
    // reset times so a restarted weekly window shows up next to the redeem that caused it.
    setTimeout(() => {
      this.usageAttemptAt.delete(accountId);
      void this.refreshUsage(accountId, true)
        .then(async () => {
          const label = findAccount(await this.store.read(), accountId)?.label ?? accountId;
          console.log(`[ZeroSub] ${label} weekly reset after the redeem: ${weeklyResets(this.usage.get(accountId))}`);
        })
        .catch(() => undefined);
    }, 5_000).unref?.();
  }

  private updateResetCount(accountId: string, left: number): void {
    const usage = this.usage.get(accountId);
    if (!usage?.resets) return;
    this.setUsage(accountId, { ...usage, resets: left > 0 ? { ...usage.resets, available: left } : null });
  }

  /** A user-requested reset, optionally resuming the agent that was stopped by the limit. */
  async redeem(paseo: PaseoApi, accountId: string, agentId?: string): Promise<RedeemResult> {
    this.attach(paseo);
    const account = findAccount(await this.store.read(), accountId);
    if (!account) throw new Error("That account no longer exists.");
    if (!account.signedIn) throw new Error(`${account.label} is signed out. Sign it in first.`);
    const reply = await this.redeemOn(account, false, "requested");
    let continued = false;
    if (reply.outcome === "reset" && agentId) {
      continued = await this.continueAfterReset(paseo, agentId, account, reply.message).catch(() => false);
    }
    return { ...reply, continued };
  }

  private async continueAfterReset(paseo: PaseoApi, agentId: string, account: StoredAccount, detail: string): Promise<boolean> {
    if (!this.prefs.autoContinue) return false;
    const request = { family: account.family, reason: "manual" } as const;
    if (await this.continueAgent(paseo, agentId, request)) return false;
    const info = await agentInfo(paseo, agentId);
    if (!info || info.archived || info.status !== "idle") return false;
    if (this.runningOn(await this.store.read(), agentId, account.family) !== account.id) return false;
    // Only resume an agent that this limit actually stopped.
    if (!(await this.lastTurnHitLimit(paseo, agentId, account.family))) return false;
    if (!(await this.resumeAfterLimit(paseo, agentId, request))) return false;
    const at = new Date().toISOString();
    await this.appendRow(paseo, agentId, {
      family: account.family,
      from: account.label,
      to: account.label,
      reason: "limit",
      resetsAt: null,
      continued: true,
      continuedIn: null,
      toFamily: null,
      outcome: "reset",
      detail,
      at,
    });
    return true;
  }

  /**
   * The account an agent's live session really runs on. ZeroSub records every session it routes; one
   * it never routed (opened before ZeroSub was installed, or while it was stopped) has no account
   * override, so it runs on the CLI login.
   */
  private runningOn(state: StoredState, agentId: string, family: Family): string | undefined {
    return state.sessions[agentId]?.accountId ?? mainAccount(state, family)?.id;
  }

  /** The reset time of the window that is full, from the freshest live usage reading. */
  private resetFromUsage(accountId: string, model: string | null): string | null {
    const usage = this.usage.get(accountId);
    if (!freshUsage(usage, Date.now())) return null;
    // An unscoped notice cannot borrow a model-only reset time.
    const windows = model ? relevantWindows(usage.windows, model) : usage.windows.filter((window) => !windowModel(window));
    const full = windows.filter((window) => window.usedPercent >= 99 && window.resetsAt);
    full.sort((a, b) => Date.parse(b.resetsAt ?? "") - Date.parse(a.resetsAt ?? ""));
    return full[0]?.resetsAt ?? null;
  }

  /** Did this agent's own last turn end on a limit? Then its own failover (with a follow-up) handles it. */
  private async lastTurnHitLimit(paseo: PaseoApi, agentId: string, family: Family): Promise<boolean> {
    try {
      const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 40 });
      const timeline = page.entries.map((entry) => entry.item);
      return this.adapters[family].detectLimit({ outcome: { kind: "completed" }, timeline }) !== null;
    } catch {
      return true; // When unsure, leave it alone.
    }
  }

  /** Idle agents still on an exhausted account would fail on their next turn; move them now. */
  private async moveIdleAgentsOff(
    paseo: PaseoApi,
    accountId: string,
    family: Family,
    except: string,
    reason: "limit" | "signed_out",
  ): Promise<void> {
    const state = await this.store.read();
    const from = findAccount(state, accountId);
    const families = await this.families.resolve(paseo);
    const candidates = (await this.cachedAgents(paseo))
      .filter(
        (agent) =>
          agent.id !== except &&
          !agent.archived &&
          families[agent.provider] === family &&
          this.runningOn(state, agent.id, family) === accountId,
      )
      .map((agent) => agent.id);
    for (const agentId of candidates) {
      if (this.switching.has(agentId) || !this.switchGuard.allows(agentId, Date.now())) continue;
      const info = await agentInfo(paseo, agentId);
      if (!info || info.archived || info.status !== "idle") continue;
      if (await this.lastTurnHitLimit(paseo, agentId, family)) continue;
      this.switching.add(agentId);
      try {
        const now = Date.now();
        const latest = await this.store.read();
        if (this.runningOn(latest, agentId, family) !== accountId) continue;
        const current = findAccount(latest, accountId);
        if (reason === "limit" && current && !isLimited(current, now, info.model)) continue;
        const next = mostAvailable(latest, family, (id) => this.usage.get(id), now, new Set([accountId]), info.model);
        if (!next) continue;
        await this.store.update((draft) => {
          draft.bindings[agentId] = { accountId: next.id, source: "auto", at: new Date(now).toISOString() };
        });
        this.switchGuard.note(agentId, now);
        if ((await this.reopenAgent(paseo, agentId)) !== "reopened") continue;
        const row: SwitchRow = {
          family,
          from: from?.label ?? null,
          to: next.label,
          reason,
          resetsAt: findAccount(latest, accountId)?.limitedUntil ?? null,
          continued: false,
          continuedIn: null,
          toFamily: null,
          outcome: "switched",
          detail: null,
          at: new Date(now).toISOString(),
        };
        await this.appendRow(paseo, agentId, await this.landed(row, agentId));
      } finally {
        this.switching.delete(agentId);
      }
    }
  }

  /** Discovery is best effort. A later request can retry until a full scan succeeds. */
  private async discoverContinuations(paseo: PaseoApi): Promise<void> {
    if (this.continuationsRebuilt) return;
    try {
      await this.rebuildContinuations(paseo);
      this.continuationsRebuilt = true;
    } catch (error) {
      log("could not rebuild continuation links", error);
    }
  }

  private async rebuildContinuations(paseo: PaseoApi): Promise<void> {
    const { agents, complete } = await listAgents(paseo, true);
    if (!complete) throw new Error("Could not check every agent for existing continuations.");
    const known = new Set(agents.map((agent) => agent.id));
    const children = new Map<string, AgentInfo>();
    for (const agent of agents) {
      const parent = agent.continuedFrom;
      if (!parent || parent === agent.id) continue;
      const current = children.get(parent);
      if (!current || (current.archived && !agent.archived) ||
          (current.archived === agent.archived && Date.parse(agent.createdAt) > Date.parse(current.createdAt))) {
        children.set(parent, agent);
      }
    }
    const state = await this.store.read();
    const missing = [...children].filter(([source]) => !state.continuations[source]);
    const orphaned = Object.entries(state.continuations)
      .filter(([source, edge]) => !known.has(source) && !known.has(edge.agentId));
    const undeliverable = Object.entries(state.forwardedInputs)
      .filter(([, input]) => !known.has(input.agentId));
    if (missing.length === 0 && orphaned.length === 0 && undeliverable.length === 0) return;
    await this.store.update((draft) => {
      for (const [source, child] of missing) {
        draft.continuations[source] ??= { agentId: child.id, reservedAt: child.createdAt, acknowledged: true };
      }
      for (const [source] of orphaned) delete draft.continuations[source];
      for (const [key] of undeliverable) delete draft.forwardedInputs[key];
    });
  }

  /** All continuation requests share the same reservation and follow any existing chain. */
  private continueAgent(paseo: PaseoApi, sourceId: string, request: ContinuationRequest): Promise<ContinuationResult | undefined> {
    return this.continuationLock.run(async () => {
      const existing = await this.existingContinuation(paseo, sourceId, request);
      if (existing) return { continuation: existing, reused: true };
      if (!request.prepare) return undefined;

      const { intent, initialInputId } = await request.prepare();
      const edge: ContinuationEdge = {
        agentId: randomUUID(),
        reservedAt: new Date().toISOString(),
        acknowledged: false,
        initialInputId,
        intent,
      };
      await this.store.update((draft) => {
        draft.continuations[sourceId] = edge;
        draft.bindings[edge.agentId] = intent.binding;
      });
      const continuation = await this.createReservedContinuation(paseo, sourceId, edge);
      return { continuation, reused: false };
    });
  }

  /** Resume in place only while this agent owns the work. */
  private resumeAfterLimit(paseo: PaseoApi, agentId: string, request: ContinuationRequest): Promise<boolean> {
    return this.continuationLock.run(async () => {
      if (await this.existingContinuation(paseo, agentId, { ...request, discover: false })) return false;
      await paseo.agents.ref(agentId).send(this.prefs.continuePrompt);
      return true;
    });
  }

  /** The caller holds the continuation lock while reading the chain and forwarding. */
  private async existingContinuation(paseo: PaseoApi, sourceId: string, request: ContinuationRequest): Promise<Continuation | undefined> {
    let state = await this.store.read();
    if (!state.continuations[sourceId] && !this.continuationsRebuilt && request.discover !== false) {
      await this.discoverContinuations(paseo);
      state = await this.store.read();
    }
    const first = state.continuations[sourceId];
    if (!first) return undefined;

    let parent = sourceId;
    let edge = first;
    const visited = new Set([sourceId]);
    while (true) {
      const next = state.continuations[edge.agentId];
      if (!next) break;
      if (visited.has(edge.agentId)) throw new Error(`Continuation cycle from ${sourceId}.`);
      visited.add(edge.agentId);
      parent = edge.agentId;
      edge = next;
    }

    // Only an explicit missing snapshot is evidence to retry. Transport errors propagate.
    const leaf = (await paseo.agents.ref(edge.agentId).refresh())?.agent;
    if (!leaf && !edge.acknowledged && Date.now() - Date.parse(edge.reservedAt) > CONTINUATION_RESERVATION_TTL_MS) {
      await this.store.update((draft) => {
        delete draft.continuations[parent];
        delete draft.bindings[edge.agentId];
      });
      // An ancestor still points to its original child after its missing descendant expires.
      return parent === sourceId ? undefined : this.existingContinuation(paseo, sourceId, request);
    }

    const retry = !leaf && !edge.acknowledged && Boolean(edge.intent);
    const continuation = retry
      ? await this.createReservedContinuation(paseo, parent, edge)
      : { agentId: edge.agentId, title: leaf?.title ?? edge.intent?.title ?? edge.agentId };
    if (leaf && !edge.acknowledged) await this.acknowledgeContinuation(parent);

    let delivery: string;
    if (leaf?.archivedAt) delivery = "Nothing was forwarded because the continuation is archived.";
    else if (!leaf && !retry) delivery = "Nothing was forwarded because Paseo no longer has the continuation.";
    else if (!request.failedTurn) delivery = "There was no failed input to forward.";
    else delivery = await this.forwardFailedInput(paseo, continuation.agentId, request.failedTurn, first.initialInputId);

    console.error(`[ZeroSub] source ${sourceId}, continuation ${continuation.agentId}: ${delivery}`);
    const account = findAccount(state, state.bindings[sourceId]?.accountId);
    await this.appendRow(paseo, sourceId, {
      family: request.family,
      from: account?.label ?? null,
      to: account?.label ?? continuation.title,
      reason: request.reason,
      resetsAt: null,
      continued: false,
      continuedIn: continuation,
      toFamily: null,
      outcome: "stayed",
      detail: `The recorded continuation is “${continuation.title}” (${continuation.agentId}). ${delivery}`,
      at: new Date().toISOString(),
    }, `continuation-${randomUUID()}`);
    return continuation;
  }

  private async createReservedContinuation(paseo: PaseoApi, sourceId: string, edge: ContinuationEdge): Promise<Continuation> {
    const intent = edge.intent;
    if (!intent) throw new Error(`No saved create request for continuation ${edge.agentId}.`);
    // An old missing child's binding may have been pruned before it is needed again.
    if (!(await this.store.read()).bindings[edge.agentId]) {
      await this.store.update((draft) => { draft.bindings[edge.agentId] ??= intent.binding; });
    }
    const continuation = await continueInNewAgent(paseo, edge.agentId, intent);
    await this.acknowledgeContinuation(sourceId);
    return continuation;
  }

  private async acknowledgeContinuation(sourceId: string): Promise<void> {
    await this.store.update((draft) => {
      const edge = draft.continuations[sourceId];
      if (edge) {
        edge.acknowledged = true;
        delete edge.intent;
      }
    });
  }

  private async forwardFailedInput(paseo: PaseoApi, leafId: string, event: TurnEnded, initialInputId?: string): Promise<string> {
    let input = continuationInput(event.timeline.map((item) => ({ item })), event.turnId);
    if (!input) {
      try {
        const page = await paseo.agents.ref(event.agent.id).timeline.refetch({ direction: "tail", limit: 500 });
        input = continuationInput(page.entries, event.turnId);
      } catch {
        return "Nothing was forwarded because the source timeline could not be read.";
      }
    }
    if (!input) return "Nothing was forwarded because the failed turn input could not be found.";
    if (initialInputId === input.id) return "The failed input was already included in the continuation prompt.";

    const key = createHash("sha256").update(JSON.stringify([event.agent.id, input.id])).digest("hex");
    const previous = (await this.store.read()).forwardedInputs[key];
    if (previous?.pendingMessage === null) return `Input ${key} was already queued.`;
    if (previous && previous.agentId !== leafId) {
      return `Input ${key} has an unconfirmed admission to ${previous.agentId} and was not queued again.`;
    }
    const title = event.agent.title?.replace(/\s+/g, " ").trim() || event.agent.id;
    const message = previous?.pendingMessage ?? `This input was addressed to the earlier session “${title}”, which this session continues.\n${input.text}`;
    if (!previous) {
      await this.store.update((draft) => {
        draft.forwardedInputs[key] = { agentId: leafId, pendingMessage: message };
      });
    }
    try {
      // New Paseo hosts require an agent sender for queue delivery. The connected client
      // carries both fields even though the published SDK's send type predates them.
      const options = {
        activeTurnBehavior: "queue" as const,
        sourceAgentId: event.agent.id,
        messageId: `zerosub-forward:${key}`,
      };
      await paseo.agents.ref(leafId).send(message, options);
    } catch {
      // A rejected queue request stays pending. A plain send could interrupt the leaf.
      return `Queue admission for input ${key} could not be confirmed.`;
    }
    await this.store.update((draft) => {
      draft.forwardedInputs[key] = { agentId: leafId, pendingMessage: null };
    });
    return `Queued input ${key}.`;
  }

  private async forkToOtherProvider(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    timeline: readonly AgentTimelineItem[] | undefined,
    source: "auto" | "user",
    failedTurn?: TurnEnded,
  ): Promise<{ fork: Continuation; account: StoredAccount; family: Family } | { existing: Continuation } | { skipped: string }> {
    const request = { family, reason: source === "auto" ? "limit" : "manual", failedTurn, discover: source === "user" } as const;
    const existing = await this.continueAgent(paseo, agentId, request);
    if (existing) return { existing: existing.continuation };
    const other = OTHER_FAMILY[family];
    const name = FAMILY_LABEL[other];
    const families = await this.families.resolve(paseo);
    const state = await this.store.read();
    if (this.availability.get(other)?.ok === false) return { skipped: `${PROVIDER_NAME[other]} isn't installed where the daemon runs.` };
    const provider = families[other] === other ? other : Object.keys(families).find((id) => families[id] === other);
    const available = provider
      ? (await paseo.providers.listAvailable()).providers?.some((entry) => entry.provider === provider && entry.available)
      : false;
    if (!provider || !available) return { skipped: `${name} isn't available in Paseo on this host.` };
    const account = mostAvailable(state, other, (id) => this.usage.get(id), Date.now(), new Set());
    if (!account) return { skipped: `Every ${name} account is at its limit too.` };

    const original = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (!original) throw new Error("That agent is no longer available.");
    const [sourceModes, targetModes] = await Promise.all([
      paseo.providers.listModes(original.provider).then((result) => result.modes ?? []),
      paseo.providers.listModes(provider).then((result) => result.modes ?? []),
    ]);
    const modeId = equivalentMode(sourceModes, original.currentModeId, targetModes);
    if (!modeId) {
      const current = sourceModes.find((mode) => mode.id === original.currentModeId)?.label;
      return {
        skipped: `${name} has no mode as careful as this agent's${current ? ` (“${current}”)` : ""}, so ZeroSub didn't continue it there.`,
      };
    }

    const result = await this.continueAgent(paseo, agentId, {
      ...request,
      discover: false,
      prepare: () => prepareContinuation({
        paseo,
        sourceAgentId: agentId,
        timeline,
        turnId: failedTurn?.turnId,
        why: source === "auto" ? `every ${FAMILY_LABEL[family]} account reached its usage limit` : `the work was moved to ${name}`,
        previous: PROVIDER_NAME[family],
        target: { provider, label: name, modeId },
        binding: {
          accountId: account.id,
          source: source === "user" ? "user" : this.adapters[other].portable ? "auto" : "thread",
          at: new Date().toISOString(),
        },
      }),
    });
    if (!result) throw new Error("Continuation request was not prepared.");
    if (result.reused) return { existing: result.continuation };
    const fork = result.continuation;
    console.log(`[ZeroSub] ${agentId} continues on ${name} (${account.label}) in ${fork.agentId}`);
    return { fork, account, family: other };
  }

  /** "Continue on …" from an agent's account button: the same fork, asked for by the user. */
  async forkAgent(paseo: PaseoApi, agentId: string): Promise<Continuation> {
    this.attach(paseo);
    const info = await agentInfo(paseo, agentId);
    if (!info || info.archived) throw new Error("That agent is no longer available.");
    const family = (await this.families.resolve(paseo))[info.provider];
    if (!family) throw new Error(`${info.provider} agents don't use Claude or ChatGPT subscription accounts.`);
    if (info.status === "running" || info.status === "initializing") {
      throw new Error("This agent is working right now. Wait for its turn to finish, then continue it elsewhere.");
    }
    const result = await this.forkToOtherProvider(paseo, agentId, family, undefined, "user");
    if ("existing" in result) return result.existing;
    if ("skipped" in result) throw new Error(result.skipped);
    const state = await this.store.read();
    await this.appendRow(paseo, agentId, {
      family,
      from: findAccount(state, this.runningOn(state, agentId, family))?.label ?? null,
      to: result.account.label,
      reason: "manual",
      resetsAt: null,
      continued: true,
      continuedIn: result.fork,
      toFamily: result.family,
      outcome: "continued",
      detail: null,
      at: new Date().toISOString(),
    });
    return result.fork;
  }

  private async continueElsewhere(
    paseo: PaseoApi,
    agentId: string,
    target: StoredAccount,
    why: string,
    timeline: readonly AgentTimelineItem[] | undefined,
    source: "auto" | "user",
    request: ContinuationRequest,
  ): Promise<ContinuationResult> {
    const result = await this.continueAgent(paseo, agentId, {
      ...request,
      discover: false,
      prepare: () => prepareContinuation({
        paseo,
        sourceAgentId: agentId,
        timeline,
        turnId: request.failedTurn?.turnId,
        why,
        binding: {
          accountId: target.id,
          source: source === "user" ? "user" : "thread",
          at: new Date().toISOString(),
        },
      }),
    });
    if (!result) throw new Error("Continuation request was not prepared.");
    return result;
  }

  // ------------------------------------------------------------------ reopening sessions

  /** Where routing would put this agent's next session, including skipping exhausted accounts. */
  private targetFor(state: StoredState, agentId: string, family: Family, model?: string | null): string | undefined {
    return chooseAccount(state, {
      model,
      agentId,
      family,
      reason: "refresh",
      now: Date.now(),
      autoSwitch: this.prefs.autoSwitch,
      balanceNewAgents: false,
      portable: this.adapters[family].portable,
      usageOf: (id) => this.usage.get(id),
    })?.account.id;
  }

  /** Names the account the agent actually reopened on in its timeline note. */
  private async landed(row: SwitchRow, agentId: string): Promise<SwitchRow> {
    const state = await this.store.read();
    const label = findAccount(state, state.sessions[agentId]?.accountId)?.label;
    return label && row.outcome === "switched" ? { ...row, to: label } : row;
  }

  /**
   * Reopens an idle agent now, or defers a busy one until its turn ends. `settle` waits a moment for
   * an agent whose turn just ended to report idle, since nothing else would reopen it later.
   */
  private async reopenAgent(
    paseo: PaseoApi,
    agentId: string,
    row: SwitchRow | null = null,
    settle = false,
  ): Promise<ReopenOutcome> {
    const ready = await this.readyToReopen(paseo, agentId, row, settle);
    if (ready !== "ready") return ready;
    return this.reload(paseo, agentId);
  }

  /** Whether an agent can reload now; otherwise the outcome it gets instead (a busy one is deferred). */
  private async readyToReopen(
    paseo: PaseoApi,
    agentId: string,
    row: SwitchRow | null,
    settle: boolean,
  ): Promise<ReopenOutcome | "ready"> {
    let info = await agentInfo(paseo, agentId);
    for (let attempt = 0; settle && info && attempt < 20 && (info.status === "running" || info.status === "initializing"); attempt += 1) {
      await delay(300);
      info = await agentInfo(paseo, agentId);
    }
    if (!info) return "closed";
    if (info.status === "running" || info.status === "initializing") {
      this.deferred.set(agentId, row);
      return "deferred";
    }
    // Reloading an archived agent would unarchive it; a closed one routes itself when it next opens.
    if (info.archived || info.status === "closed") return "closed";
    const family = (await this.families.resolve(paseo))[info.provider];
    if (family && !this.adapters[family].portable && info.hasHistory) {
      // The thread gained history while waiting, so it can no longer change accounts: keep it put.
      const state = await this.store.read();
      const current = this.runningOn(state, agentId, family);
      if (current && findAccount(state, current)) {
        await this.store.update((draft) => {
          draft.bindings[agentId] = { accountId: current, source: "thread", at: new Date().toISOString() };
        });
      }
      return "closed";
    }
    return "ready";
  }

  /** Runs `paseo agent reload` and settles what happened, checking on one that ran out of time. */
  private async reload(paseo: PaseoApi, agentId: string): Promise<"reopened" | "failed"> {
    const before = (await this.store.read()).sessions[agentId];
    const result = await this.reopener.reopen(agentId);
    if (result.ok) return "reopened";

    // Paseo asks for the new session's environment before it closes the old one, so a failed reload
    // has still recorded a session that never opened. Put the earlier record back.
    if (!result.timedOut) {
      console.warn(`[ZeroSub] could not reopen ${agentId}: ${result.error}`);
      await this.store.update((draft) => {
        const recorded = draft.sessions[agentId];
        if (!recorded || recorded.openedAt === before?.openedAt) return;
        if (before) draft.sessions[agentId] = before;
        else delete draft.sessions[agentId];
      });
      return "failed";
    }

    // One that ran out of time may still finish: keep its record and look again until it does.
    console.log(`[ZeroSub] reload of ${agentId} is still running (${result.error}); checking on it`);
    if (await this.reloadFinished(paseo, agentId, before?.openedAt)) {
      console.log(`[ZeroSub] reload of ${agentId} finished`);
      return "reopened";
    }
    console.warn(`[ZeroSub] could not confirm the reload of ${agentId}; it switches when its session next starts`);
    return "failed";
  }

  /**
   * Polls a bounded number of times for the agent to be back, live, on a session opened after
   * `openedBefore`. The daemon may answer "unknown agent" while it is still loading the history.
   */
  private async reloadFinished(paseo: PaseoApi, agentId: string, openedBefore: string | undefined): Promise<boolean> {
    for (let attempt = 0; attempt < this.reloadCheck.attempts; attempt += 1) {
      await delay(this.reloadCheck.intervalMs);
      const info = await agentInfo(paseo, agentId);
      if (!info || (info.status !== "idle" && info.status !== "running")) continue;
      const session = (await this.store.read()).sessions[agentId];
      if (session && session.openedAt !== openedBefore) return true;
    }
    return false;
  }

  /**
   * Reopens every live agent whose session runs on a different account than it is routed to now,
   * and notes the switch in its timeline. Busy agents switch (and get their note) after their turn.
   */
  private async reconcile(
    paseo: PaseoApi,
    reason: SwitchRow["reason"],
    agentIds?: readonly string[],
    fromLabels: ReadonlyMap<string, string> = new Map(),
  ): Promise<ReopenSummary> {
    const summary = emptySummary();
    const state = await this.store.read();
    const families = await this.families.resolve(paseo);
    for (const agent of await this.liveAgents(paseo, agentIds)) {
      const agentId = agent.id;
      const row = this.switchRow(state, families, agent, reason, fromLabels);
      if (!row) continue;
      const outcome = await this.reopenAgent(paseo, agentId, row);
      if (outcome === "reopened") {
        summary.reopened.push(agentId);
        await this.appendRow(paseo, agentId, await this.landed(row, agentId));
      } else if (outcome === "deferred") summary.deferred.push(agentId);
      else if (outcome === "failed") summary.failed.push({ agentId, error: "Reload failed" });
    }
    return summary;
  }

  /** The note for moving an agent to the account it is routed to now, or null when it needs no move. */
  private switchRow(
    state: StoredState,
    families: Record<string, Family>,
    agent: AgentInfo,
    reason: SwitchRow["reason"],
    fromLabels: ReadonlyMap<string, string> = new Map(),
  ): SwitchRow | null {
    const family = families[agent.provider];
    if (!family || this.switching.has(agent.id) || this.reloading.has(agent.id)) return null;
    const current = this.runningOn(state, agent.id, family);
    const target = this.targetFor(state, agent.id, family, agent.model);
    if (!current || !target || target === current) return null;
    return {
      family,
      from: findAccount(state, current)?.label ?? fromLabels.get(current) ?? null,
      to: findAccount(state, target)?.label ?? target,
      reason,
      resetsAt: null,
      continued: false,
      continuedIn: null,
      toFamily: null,
      outcome: "switched",
      detail: null,
      at: new Date().toISOString(),
    };
  }

  /**
   * Moves one agent to the account the user just picked. The daemon cuts a plugin request at 30 s and
   * a long session can take minutes to reload, so this answers once the reload has started and adds
   * the timeline note when it settles.
   */
  private async switchByHand(paseo: PaseoApi, agentId: string): Promise<ReopenSummary> {
    const summary = emptySummary();
    const state = await this.store.read();
    const families = await this.families.resolve(paseo);
    const [agent] = await this.liveAgents(paseo, [agentId]);
    const row = agent ? this.switchRow(state, families, agent, "manual") : null;
    if (!row) return summary;
    const ready = await this.readyToReopen(paseo, agentId, row, false);
    if (ready === "deferred") summary.deferred.push(agentId);
    if (ready !== "ready") return summary;

    this.reloading.add(agentId);
    summary.pending.push(agentId);
    void this.reload(paseo, agentId)
      .then(async (outcome) => {
        if (outcome === "reopened") {
          await this.appendRow(paseo, agentId, await this.landed(row, agentId));
          return;
        }
        await this.appendRow(paseo, agentId, {
          ...row,
          outcome: "pending",
          detail: "Its session could not be reloaded now, so it moves when the session next starts.",
        });
      })
      .catch((error: unknown) => log(`could not switch ${agentId}`, error))
      .finally(() => this.reloading.delete(agentId));
    return summary;
  }

  private async appendRow(paseo: PaseoApi, agentId: string, row: SwitchRow, id = `switch-${Date.parse(row.at) || Date.now()}`): Promise<void> {
    try {
      await paseo.agents.ref(agentId).timeline.append({
        type: "plugin",
        id,
        kind: SWITCH_ROW_KIND,
        version: SWITCH_ROW_VERSION,
        data: row,
      });
    } catch (error) {
      log(`could not add a timeline note to ${agentId}`, error);
    }
  }

  // ------------------------------------------------------------------ usage

  /** `renewLogin` lets the CLI refresh an expired sign-in first (explicit refreshes only: it's slow). */
  refreshUsage(accountId: string, force = false, renewLogin = false): Promise<void> {
    const pending = this.usageInFlight.get(accountId);
    if (pending) return pending;
    const now = Date.now();
    // The provider asked us to wait; asking sooner would only be refused again.
    if (now < (this.usageRetryAt.get(accountId) ?? 0)) return Promise.resolve();
    const since = now - (this.usageAttemptAt.get(accountId) ?? 0);
    const task = (async () => {
      const account = findAccount(await this.store.read(), accountId);
      if (!account) return;
      const spacing = this.adapters[account.family].usageSpacingMs;
      if (since < (force ? spacing : Math.max(spacing, 60_000))) return;
      this.usageAttemptAt.set(accountId, Date.now());
      const { retryAt, ...usage } = await this.adapters[account.family]
        .usage(account.home, { renewLogin })
        .catch(
          (error: unknown): UsageRead => ({ fetchedAt: new Date().toISOString(), windows: [], error: describe(error), cached: false, resets: null }),
        );
      if (retryAt) this.usageRetryAt.set(accountId, retryAt);
      else this.usageRetryAt.delete(accountId);
      this.setUsage(accountId, mergeUsage(this.usage.get(accountId), usage));
      // Only a live reading may change an account's limit state.
      if (usage.windows.length === 0 || usage.error || usage.cached) return;
      const now = Date.now();
      await this.store.update((draft) => {
        const target = findAccount(draft, accountId);
        if (target) applyUsageLimits(target, usage, now);
      });
    })().finally(() => this.usageInFlight.delete(accountId));
    this.usageInFlight.set(accountId, task);
    return task;
  }

  /** Records a reading and saves the readings shortly after, so a restart shows them straight away. */
  private setUsage(accountId: string, usage: Usage | null): void {
    if (usage) this.usage.set(accountId, usage);
    else this.usage.delete(accountId);
    if (this.usageSave) return;
    this.usageSave = setTimeout(() => {
      this.usageSave = null;
      void saveReadings(this.usage).catch((error: unknown) => log("could not save usage", error));
    }, 3_000);
    this.usageSave.unref?.();
  }

  // ------------------------------------------------------------------ RPC: state

  private async refreshAccountUsage(): Promise<void> {
    const state = await this.store.read();
    await Promise.allSettled(state.accounts.map((account) => this.refreshUsage(account.id, true, true)));
  }

  async usageView(paseo: PaseoApi, agentId?: string, refreshUsage = false, includeAdvice = false): Promise<UsageView> {
    if (refreshUsage) await this.refreshAccountUsage();
    const [agent] = agentId === undefined ? [] : await this.liveAgents(paseo, [agentId]);
    const family = agent ? (await this.families.resolve(paseo))[agent.provider] : undefined;
    const state = await this.store.read();
    const current = agent && family ? this.runningOn(state, agent.id, family) : undefined;
    const now = Date.now();
    const counts = includeAdvice ? await this.usageLiveAgentCounts(paseo, state) : null;
    const bankedResets = new Map<Family, NonNullable<UsageView["bankedResets"]>[number]>();

    const accounts = state.accounts.map((account): UsageView["accounts"][number] => {
      const reading = this.usage.get(account.id);
      const limitedUntil = accountLimitUntil(account, now);
      const status = accountStatus(account, limitedUntil);
      const row: UsageView["accounts"][number] = {
        id: account.id,
        family: account.family,
        label: usageLabel(account.label),
        status,
        usage: reading ? {
          windows: reading.windows.map((window) => ({
            id: window.id,
            label: usageLabel(window.label),
            usedPercent: Math.min(100, Math.max(0, window.usedPercent)),
            resetsAt: window.resetsAt,
          })),
        } : null,
      };
      if (!includeAdvice) return row;

      row.limitedUntil = limitedUntil;
      row.modelLimits = {};
      for (const model of ["fable", "opus", "sonnet", "haiku"] as const) {
        const until = modelLimitUntil(account.modelLimits, model, now);
        if (until) row.modelLimits[model] = { until };
      }
      if (counts) row.liveAgentCount = counts.get(account.id) ?? 0;
      if (row.usage && reading && !reading.cached && !reading.error) row.usage.readAt = reading.fetchedAt;

      // The provider reports grants per account. Ignore stale or expired offers when advising a spend.
      const age = now - Date.parse(reading?.fetchedAt ?? "");
      if (account.signedIn && reading && !reading.cached && !reading.error && age >= -30_000 && age <= USAGE_IDLE_MS + USAGE_BUSY_MS) {
        if (reading.resetBalanceHidden) {
          row.resetBalanceHidden = true;
          row.resetEligible = false;
          return row;
        }
        const offer = reading.resets;
        const expiresAt = offer?.expiresAt ?? null;
        const available = offer && (!expiresAt || Date.parse(expiresAt) > now) ? offer.available : 0;
        const balance = bankedResets.get(account.family) ?? { family: account.family, available: 0, expiresAt: null };
        balance.available += available;
        if (available > 0 && expiresAt && (!balance.expiresAt || Date.parse(expiresAt) < Date.parse(balance.expiresAt))) {
          balance.expiresAt = expiresAt;
        }
        bankedResets.set(account.family, balance);

        // Codex's usage endpoint reports credits. The consume endpoint requires an exhausted limit.
        row.resetEligible = status !== "disabled" && available > 0 && offer?.usableNow === true &&
          (account.family === "claude" || status === "limited" || reading.windows.some(
            (window) => window.usedPercent >= 100 && (!window.resetsAt || Date.parse(window.resetsAt) > now),
          ));
        row.resetExpiresAt = available > 0 ? expiresAt : null;
      }
      return row;
    });

    return {
      accounts,
      currentAccountId: findAccount(state, current)?.id ?? null,
      ...(includeAdvice ? { bankedResets: [...bankedResets.values()] } : {}),
    };
  }

  private async usageLiveAgentCounts(paseo: PaseoApi, state: StoredState): Promise<Map<string, number> | null> {
    try {
      const [agents, families] = await Promise.all([this.liveAgents(paseo), this.families.resolve(paseo)]);
      const counts = new Map<string, number>();
      for (const agent of agents) {
        const family = families[agent.provider];
        const accountId = family ? this.runningOn(state, agent.id, family) : undefined;
        if (accountId) counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
      }
      return counts;
    } catch {
      // Usage remains available if the daemon cannot list live sessions.
      return null;
    }
  }

  async view(paseo: PaseoApi, refreshUsage = false): Promise<StateView> {
    this.attach(paseo);
    if (refreshUsage) await this.refreshAccountUsage();
    void this.prune(paseo).catch(() => undefined);
    const state = await this.store.read();
    const families = await this.families.resolve(paseo);
    const agents = await this.cachedAgents(paseo);
    const now = Date.now();

    const routes: AgentRoute[] = [];
    const counts = new Map<string, number>();
    for (const agent of agents) {
      const family = families[agent.provider];
      if (!family || agent.archived) continue;
      const accountId = this.targetFor(state, agent.id, family, agent.model);
      if (!accountId) continue;
      counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
      const current = isLive(agent.status) ? this.runningOn(state, agent.id, family) : undefined;
      const binding = state.bindings[agent.id];
      routes.push({
        agentId: agent.id,
        model: agent.model,
        family,
        accountId,
        pinned: Boolean(binding && binding.source !== "thread"),
        pendingAccountId: current && current !== accountId ? current : null,
        movable: this.adapters[family].portable || !agent.hasHistory,
      });
    }

    const accounts: AccountView[] = state.accounts.map((account) => {
      // Account management reports shared availability; agent pills add their selected model.
      const limitedUntil = accountLimitUntil(account, now);
      return {
        id: account.id,
        family: account.family,
        label: account.label,
        kind: account.kind,
        email: account.email,
        plan: account.plan,
        organization: account.organization,
        status: accountStatus(account, limitedUntil),
        isDefault: defaultAccount(state, account.family)?.id === account.id,
        limitedUntil,
        modelLimits: account.modelLimits,
        usage: this.usage.get(account.id) ?? null,
        agentCount: counts.get(account.id) ?? 0,
        home: account.home,
      };
    });

    return {
      accounts,
      agents: routes,
      logins: [...this.logins.values()].map((login) => login.view),
      providers: families,
      canReopen: (await this.reopener.locate()) !== null,
      browserSignIn: this.browserSignIn,
      showComposerPill: this.prefs.showComposerPill,
      warnings: await this.warnings(),
    };
  }

  /** Agents with a live session: the given ones (looked up fresh), or every one. */
  private async liveAgents(paseo: PaseoApi, agentIds?: readonly string[]): Promise<AgentInfo[]> {
    const agents = agentIds
      ? (await Promise.all(agentIds.map((agentId) => agentInfo(paseo, agentId)))).filter((agent): agent is AgentInfo => agent !== null)
      : await this.cachedAgents(paseo);
    return agents.filter((agent) => !agent.archived && isLive(agent.status));
  }

  private cachedAgents(paseo: PaseoApi): Promise<AgentInfo[]> {
    if (this.agentCache && Date.now() - this.agentCache.at < AGENT_LIST_MS) return this.agentCache.agents;
    const agents = listAgents(paseo, false).then((result) => result.agents);
    this.agentCache = { at: Date.now(), agents };
    agents.catch(() => {
      this.agentCache = null;
    });
    return agents;
  }

  private async warnings(): Promise<string[]> {
    const warnings: string[] = [];
    for (const family of FAMILIES) {
      const availability = this.availability.get(family);
      if (availability && !availability.ok) {
        warnings.push(
          `${PROVIDER_NAME[family]} isn't installed where the daemon can run it${availability.detail ? ` (${availability.detail})` : ""}. Install it to add ${FAMILY_LABEL[family]} accounts.`,
        );
      }
    }
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY) {
      warnings.push(
        "The daemon's environment sets a Claude API key or token. Agents on your CLI login use it; agents on added accounts use their own sign-in.",
      );
    }
    if (process.env.CODEX_ACCESS_TOKEN) {
      warnings.push("The daemon's environment sets CODEX_ACCESS_TOKEN. Codex agents on your CLI login use it instead of a ChatGPT sign-in.");
    }
    if ((await this.reopener.locate()) === null) {
      warnings.push(
        "Paseo's command-line tool wasn't found, so running agents change accounts the next time their session starts instead of right away.",
      );
    }
    return warnings;
  }

  // ------------------------------------------------------------------ RPC: accounts

  async setDefault(paseo: PaseoApi, accountId: string): Promise<ReopenSummary> {
    this.attach(paseo);
    const account = findAccount(await this.store.read(), accountId);
    if (!account) throw new Error("That account no longer exists.");
    if (!account.signedIn) throw new Error(`${account.label} is signed out. Sign it in first.`);
    if (account.disabled) throw new Error(`${account.label} is disabled. Enable it before making it the default.`);
    if (!this.adapters[account.family].portable) await this.pinThreads(paseo, account.family);
    await this.store.update((draft) => {
      draft.defaults[account.family] = account.id;
    });
    // Conversations that can't move (Codex threads) are pinned, so this only moves portable ones.
    return this.reconcile(paseo, "default");
  }

  /**
   * Sets an account aside for a while, or brings it back. A disabled account stays signed in, but
   * nothing is routed to it: its agents move to the next account now (busy ones after their turn)
   * and return when it's enabled again. ChatGPT conversations can't change accounts, so the ones
   * already on it stay there; `stayed` counts them.
   */
  async setAccountEnabled(paseo: PaseoApi, accountId: string, enabled: boolean): Promise<ReopenSummary & { stayed: number }> {
    this.attach(paseo);
    const state = await this.store.read();
    const account = findAccount(state, accountId);
    if (!account) throw new Error("That account no longer exists.");
    if (account.disabled === !enabled) return { ...emptySummary(), stayed: 0 };
    if (!enabled && !accountsOf(state, account.family).some((other) => other.id !== account.id && other.signedIn && !other.disabled)) {
      // With nothing else to route to, sessions would quietly fall back to the CLI login.
      throw new Error(`${account.label} is the only ${FAMILY_LABEL[account.family]} account in use. Add or enable another one first.`);
    }
    await this.store.update((draft) => {
      const target = findAccount(draft, accountId);
      if (target) target.disabled = !enabled;
    });
    console.log(`[ZeroSub] ${account.label} is ${enabled ? "enabled" : "disabled"}`);
    const summary = await this.reconcile(paseo, enabled ? "enabled" : "disabled");
    let stayed = 0;
    if (!enabled && !this.adapters[account.family].portable) {
      const families = await this.families.resolve(paseo);
      const latest = await this.store.read();
      stayed = (await listAgents(paseo, false)).agents.filter(
        (agent) =>
          families[agent.provider] === account.family && agent.hasHistory && this.targetFor(latest, agent.id, account.family, agent.model) === accountId,
      ).length;
    }
    return { ...summary, stayed };
  }

  /**
   * Pins every existing agent of a non-portable provider to the account it runs on now, before the
   * default changes. Agents that haven't opened a session since ZeroSub was installed have no pin yet.
   */
  private async pinThreads(paseo: PaseoApi, family: Family): Promise<void> {
    const families = await this.families.resolve(paseo);
    const { agents } = await listAgents(paseo, true);
    const state = await this.store.read();
    const current = defaultAccount(state, family);
    const unpinned = agents.filter((agent) => families[agent.provider] === family && !state.bindings[agent.id]);
    if (!current || unpinned.length === 0) return;
    const at = new Date().toISOString();
    await this.store.update((draft) => {
      for (const agent of unpinned) {
        if (draft.bindings[agent.id]) continue;
        // A thread lives where its session ran: the CLI login when ZeroSub never routed it.
        draft.bindings[agent.id] = { accountId: this.runningOn(draft, agent.id, family) ?? current.id, source: "thread", at };
      }
    });
  }

  async clearLimit(accountId: string): Promise<void> {
    const state = await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) return;
      account.limitedUntil = null;
      account.limitKind = null;
      account.modelLimits = {};
      delete account.limitSource;
    });
    if (!findAccount(state, accountId)) throw new Error("That account no longer exists.");
    void this.refreshUsage(accountId, true).catch(() => undefined);
  }

  async setAgentAccount(paseo: PaseoApi, agentId: string, accountId: string | null): Promise<ReopenSummary> {
    this.attach(paseo);
    const info = await agentInfo(paseo, agentId);
    if (!info) throw new Error("That agent is no longer available.");
    const family = (await this.families.resolve(paseo))[info.provider];
    if (!family) throw new Error(`${info.provider} agents don't use Claude or ChatGPT subscription accounts.`);
    const adapter = this.adapters[family];
    const state = await this.store.read();
    const target = accountId ? findAccount(state, accountId) : defaultAccount(state, family);
    if (!target || target.family !== family) throw new Error("That account can't be used with this agent.");
    if (!target.signedIn) throw new Error(`${target.label} is signed out. Sign it in first.`);
    if (accountId && target.disabled) throw new Error(`${target.label} is disabled. Enable it in Accounts first.`);

    const request = { family, reason: "manual" } as const;
    const existing = await this.continueAgent(paseo, agentId, request);
    if (existing) return { ...emptySummary(), continuedIn: existing.continuation };
    if (!adapter.portable) {
      if (info.status === "running" || info.status === "initializing") {
        throw new Error("This agent is working right now. Wait for its turn to finish, then switch.");
      }
      if (info.hasHistory) {
        const binding = state.bindings[agentId];
        const current = binding?.source === "thread" ? binding.accountId : this.runningOn(state, agentId, family);
        if (current === target.id) return emptySummary();
        const { continuation, reused } = await this.continueElsewhere(
          paseo,
          agentId,
          target,
          `you moved the work to your ChatGPT account "${target.label}"`,
          undefined,
          "user",
          request,
        );
        if (reused) return { ...emptySummary(), continuedIn: continuation };
        await this.appendRow(paseo, agentId, {
          family,
          from: findAccount(state, current)?.label ?? null,
          to: target.label,
          reason: "manual",
          resetsAt: null,
          continued: true,
          continuedIn: continuation,
          toFamily: null,
          outcome: "continued",
          detail: null,
          at: new Date().toISOString(),
        });
        return { ...emptySummary(), continuedIn: continuation };
      }
    }

    await this.store.update((draft) => {
      if (accountId) draft.bindings[agentId] = { accountId, source: adapter.portable ? "user" : "thread", at: new Date().toISOString() };
      else delete draft.bindings[agentId];
    });
    return this.switchByHand(paseo, agentId);
  }

  async rename(accountId: string, label: string): Promise<void> {
    const state = await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) return;
      account.label = label;
      account.autoLabel = false;
    });
    if (!findAccount(state, accountId)) throw new Error("That account no longer exists.");
  }

  async remove(paseo: PaseoApi, accountId: string): Promise<number> {
    this.attach(paseo);
    const state = await this.store.read();
    const account = findAccount(state, accountId);
    if (!account) throw new Error("That account no longer exists.");
    if (account.kind === "main") {
      throw new Error("Your CLI login can't be removed here. Sign out with `claude auth logout` or `codex logout` instead.");
    }
    if (!this.adapters[account.family].portable) {
      // These conversations can't move to another ChatGPT account, so removing theirs would strand them.
      const families = await this.families.resolve(paseo);
      const stranded = (await listAgents(paseo, false)).agents.filter(
        (agent) =>
          families[agent.provider] === account.family &&
          agent.hasHistory &&
          (state.bindings[agent.id]?.accountId ?? state.sessions[agent.id]?.accountId) === accountId,
      );
      if (stranded.length > 0) {
        const one = stranded.length === 1;
        throw new Error(
          `${stranded.length} ChatGPT conversation${one ? "" : "s"} still ${one ? "runs" : "run"} on ${account.label} and can't move to another account. Archive ${
            one ? "it" : "them"
          } (the work stays in your files) or continue ${one ? "it" : "them"} on another account from the account button, then remove ${account.label}.`,
        );
      }
    }
    const affected = Object.entries(state.sessions)
      .filter(([, session]) => session.accountId === accountId)
      .map(([agentId]) => agentId);
    await this.store.update((draft) => {
      draft.accounts = draft.accounts.filter((entry) => entry.id !== accountId);
      for (const [agentId, binding] of Object.entries(draft.bindings)) {
        if (binding.accountId === accountId) delete draft.bindings[agentId];
      }
      if (draft.defaults[account.family] === accountId) draft.defaults[account.family] = null;
    });
    this.setUsage(accountId, null);
    // Idle agents move now and busy ones after their turn. The home is signed out and deleted by the
    // cleanup pass only once nothing runs on it any more.
    await this.reconcile(paseo, "removed", affected, new Map([[account.id, account.label]]));
    void this.collectOrphanHomes(paseo).catch((error: unknown) => log("cleanup failed", error));
    return affected.length;
  }

  // ------------------------------------------------------------------ RPC: sign-in

  startLogin(family: Family, method: LoginMethod, accountId?: string): Promise<LoginView> {
    return this.loginLocks[family].run(() => this.beginLogin(family, method, accountId));
  }

  private async beginLogin(family: Family, method: LoginMethod, accountId?: string): Promise<LoginView> {
    let availability = this.availability.get(family);
    if (!availability?.ok) {
      await this.ensureFamily(family);
      availability = this.availability.get(family);
    }
    if (!availability?.ok) throw new Error(`${PROVIDER_NAME[family]} isn't installed on the daemon machine.`);
    // One flow per provider at a time (Codex's browser sign-in uses a fixed local port).
    for (const login of this.logins.values()) {
      if (login.family === family && !login.finishedAt) await this.cancelLogin(login.id);
    }
    const state = await this.store.read();
    const existing = accountId ? findAccount(state, accountId) : undefined;
    if (accountId && (!existing || existing.family !== family)) throw new Error("That account no longer exists.");

    const id = randomBytes(6).toString("hex");
    const home = existing ? existing.home : join(homesDir(), `${family}-${id}`);
    const session: LoginSession = {
      id,
      family,
      accountId: existing?.id ?? null,
      home,
      handle: null,
      finishedAt: null,
      view: {
        id,
        family,
        method,
        accountId: existing?.id ?? null,
        step: "starting",
        url: null,
        codeUrl: null,
        userCode: null,
        message: null,
        startedAt: new Date().toISOString(),
      },
    };
    this.logins.set(id, session);
    try {
      if (home) await this.adapters[family].prepareHome(home);
      const handle = await this.adapters[family].login(home, method);
      if (session.finishedAt) {
        handle.cancel();
        return session.view;
      }
      session.handle = handle;
      const sync = () => {
        if (!session.finishedAt) session.view = { ...session.view, ...handle.progress };
      };
      handle.onProgress(sync);
      sync();
      void handle.finished
        .then((result) => this.finishLogin(session, result))
        .catch((error: unknown) => this.failLogin(session, describe(error)));
    } catch (error) {
      this.failLogin(session, describe(error));
    }
    return session.view;
  }

  async submitCode(loginId: string, code: string): Promise<LoginView> {
    const session = this.logins.get(loginId);
    if (!session?.handle) throw new Error("This sign-in has expired. Start again.");
    if (!session.finishedAt) await session.handle.submitCode(code);
    return session.view;
  }

  async cancelLogin(loginId: string): Promise<LoginView | null> {
    const session = this.logins.get(loginId);
    if (!session) return null;
    if (!session.finishedAt) {
      session.finishedAt = Date.now();
      session.handle?.cancel();
      session.view = { ...session.view, step: "canceled", message: "Sign-in was canceled." };
      this.scheduleCleanup();
    }
    return session.view;
  }

  private async finishLogin(session: LoginSession, result: { ok: boolean; message: string | null }): Promise<void> {
    if (session.finishedAt) return;
    if (!result.ok) return this.failLogin(session, result.message ?? "Sign-in did not finish.");
    session.view = { ...session.view, step: "verifying", message: null };
    const adapter = this.adapters[session.family];
    const identity = await adapter.identity(session.home).catch(() => null);
    if (session.finishedAt) return; // Canceled while verifying.
    if (!identity?.signedIn) return this.failLogin(session, "Sign-in finished, but the account isn't signed in. Try again.");

    const state = await this.store.read();
    const existing = findAccount(state, session.accountId);
    if (existing?.kind === "managed" && existing.identity && identity.identity && existing.identity !== identity.identity) {
      // Signing an account back in must not quietly turn it into a different login.
      if (session.home) await adapter.logout(session.home).catch(() => undefined);
      const expected = existing.email ?? existing.label;
      return this.failLogin(
        session,
        `You signed in as ${identity.email ?? "a different account"}, but this is ${expected}. Sign in as ${expected}, or use Add account for the other one.`,
      );
    }
    // The CLI's own login is whatever the user signs it into; only added accounts must be distinct.
    const duplicate =
      identity.identity && existing?.kind !== "main"
        ? accountsOf(state, session.family).find(
            (account) => account.id !== session.accountId && account.identity === identity.identity,
          )
        : undefined;
    if (duplicate) {
      if (!existing && session.home) await adapter.logout(session.home).catch(() => undefined);
      return this.failLogin(
        session,
        `${identity.email ?? "That account"} is already added as "${duplicate.label}". Sign in with a different account.`,
      );
    }
    if (session.finishedAt) return;
    session.finishedAt = Date.now(); // Claim completion before writing, so a late cancel can't race it.

    let accountId = session.accountId;
    await this.store.update((draft) => {
      let account = findAccount(draft, accountId);
      if (!account) {
        // A managed account's ID matches its home's folder name (collectOrphanHomes relies on it).
        accountId = `${session.family}-${session.id}`;
        account = newAccount({ id: accountId, family: session.family, kind: "managed", home: session.home });
        draft.accounts.push(account);
      }
      applyIdentity(account, identity, draft);
      account.limitedUntil = null;
      account.limitKind = null;
      account.modelLimits = {};
      delete account.limitSource;
    });
    if (accountId) this.identityCheckedAt.set(accountId, Date.now());
    session.accountId = accountId;
    session.view = { ...session.view, step: "done", accountId, message: null };
    if (accountId) void this.refreshUsage(accountId, true).catch(() => undefined);
  }

  private failLogin(session: LoginSession, message: string): void {
    if (session.finishedAt) return;
    session.finishedAt = Date.now();
    session.handle?.cancel();
    session.view = { ...session.view, step: "failed", message };
    this.scheduleCleanup();
  }
}

// -------------------------------------------------------------------- helpers

function newAccount(fields: Pick<StoredAccount, "id" | "family" | "kind" | "home">): StoredAccount {
  return {
    ...fields,
    label: "",
    autoLabel: true,
    email: null,
    plan: null,
    organization: null,
    identity: null,
    signedIn: true,
    disabled: false,
    limitedUntil: null,
    limitKind: null,
    limitedAt: null,
    createdAt: new Date().toISOString(),
  };
}

function applyIdentity(account: StoredAccount, identity: Identity, state: StoredState): void {
  account.signedIn = identity.signedIn;
  if (!identity.signedIn) return;
  account.email = identity.email ?? account.email;
  account.plan = identity.plan ?? account.plan;
  account.organization = identity.organization ?? account.organization;
  account.identity = identity.identity ?? account.identity;
  if (account.autoLabel || !account.label) {
    account.label = suggestLabel(account, state);
    account.autoLabel = true;
  }
}

/** "work" for work@acme.com, or the full address when another account would read the same. */
export function suggestLabel(account: StoredAccount, state: StoredState): string {
  const others = accountsOf(state, account.family).filter((entry) => entry.id !== account.id);
  if (account.email) {
    const local = account.email.split("@")[0] ?? account.email;
    const clash = others.some(
      (entry) => entry.label.toLowerCase() === local.toLowerCase() || entry.email?.split("@")[0]?.toLowerCase() === local.toLowerCase(),
    );
    return clash ? account.email : local;
  }
  const base = FAMILY_LABEL[account.family];
  let index = others.length + 1;
  while (others.some((entry) => entry.label === `${base} ${index}`)) index += 1;
  return `${base} ${index}`;
}

type AgentSnapshot = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

function toAgentInfo(agent: AgentSnapshot): AgentInfo {
  return {
    id: agent.id,
    provider: agent.provider,
    model: agent.model ?? null,
    status: agent.status,
    archived: Boolean(agent.archivedAt),
    hasHistory: Boolean(agent.lastUserMessageAt),
    title: agent.title ?? null,
    continuedFrom: agent.labels?.[CONTINUED_FROM_LABEL] ?? null,
    createdAt: agent.createdAt,
  };
}

async function agentInfo(paseo: PaseoApi, agentId: string): Promise<AgentInfo | null> {
  try {
    const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
    return agent ? toAgentInfo(agent) : null;
  } catch {
    return null;
  }
}

const MAX_PAGES = 100;

async function listAgents(paseo: PaseoApi, includeArchived: boolean): Promise<{ agents: AgentInfo[]; complete: boolean }> {
  const agents: AgentInfo[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await paseo.agents.list({
      ...(includeArchived ? { filter: { includeArchived: true } } : {}),
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const { agent } of result.entries) agents.push(toAgentInfo(agent));
    if (!result.pageInfo.hasMore) return { agents, complete: true };
    if (!result.pageInfo.nextCursor || result.pageInfo.nextCursor === cursor) break;
    cursor = result.pageInfo.nextCursor;
  }
  return { agents, complete: false };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout(task: Promise<unknown>, ms: number): Promise<void> {
  await Promise.race([task.catch(() => undefined), delay(ms)]);
}

function log(message: string, error: unknown): void {
  console.error(`[ZeroSub] ${message}`, describe(error));
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Which rule asked for a banked reset to be spent, for the log. */
type RedeemReason = "no usable account" | "reset lapsing" | "requested";

/** Each weekly window's reset time in a reading, for the log. */
function weeklyResets(usage: Usage | null | undefined): string {
  const weekly = (usage?.windows ?? []).filter(isWeeklyWindow);
  if (weekly.length === 0) return "unknown";
  return weekly.map((window) => `${window.id} ${window.resetsAt ?? "unknown"}`).join(", ");
}
