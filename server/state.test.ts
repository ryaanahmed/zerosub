import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StateStore, salvageState } from "./state";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "zerosub-state-"));
});

afterEach(async () => {
  await chmod(join(dir, "state.json"), 0o600).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

const account = {
  id: "claude-main",
  family: "claude",
  label: "me",
  kind: "main",
  home: null,
  createdAt: "2026-09-01T00:00:00Z",
};

describe("salvageState", () => {
  it("keeps valid entries and drops only the broken ones", () => {
    const { state, dropped } = salvageState({
      accounts: [account, { id: "broken", family: "gemini" }],
      bindings: { a: { accountId: "claude-main", source: "thread", at: "x" }, b: { accountId: 7 } },
      sessions: {},
      defaults: { claude: "claude-main", codex: null },
    });
    expect(dropped).toBe(true);
    expect(state.accounts.map((entry) => entry.id)).toEqual(["claude-main"]);
    expect(Object.keys(state.bindings)).toEqual(["a"]);
    expect(state.defaults.claude).toBe("claude-main");
  });

  it("defaults old state and preserves valid continuation records during salvage", () => {
    const old = salvageState({ accounts: [account] });
    expect(old).toMatchObject({ dropped: false, state: { continuations: {}, forwardedInputs: {} } });

    const edge = { agentId: "child", reservedAt: account.createdAt, acknowledged: true };
    const receipt = { agentId: "child", pendingMessage: null };
    const salvaged = salvageState({
      continuations: { source: edge, broken: { agentId: 7 } },
      forwardedInputs: { delivered: receipt, broken: { agentId: false } },
    });
    expect(salvaged).toMatchObject({
      dropped: true,
      state: { continuations: { source: edge }, forwardedInputs: { delivered: receipt } },
    });
    expect(Object.keys(salvaged.state.continuations)).toEqual(["source"]);
    expect(Object.keys(salvaged.state.forwardedInputs)).toEqual(["delivered"]);
  });
});

describe("StateStore", () => {
  it("moves the original input identity out of old create requests and drops acknowledged prompts on write", async () => {
    const path = join(dir, "state.json");
    const edge = { agentId: "child", reservedAt: account.createdAt };
    const intent = {
      workspaceId: null,
      cwd: dir,
      title: "Continue this task",
      prompt: "Original prompt",
      labels: {},
      config: { provider: "claude/opus" },
      binding: { accountId: account.id, source: "thread", at: account.createdAt },
      initialInputId: "turn:original",
    };
    await writeFile(path, JSON.stringify({ continuations: {
      acknowledged: { ...edge, acknowledged: true, intent },
      pending: { ...edge, acknowledged: false, intent },
    } }));
    await new StateStore(path).update(() => undefined);
    const { continuations } = JSON.parse(await readFile(path, "utf8"));
    expect(continuations.acknowledged).toEqual({ ...edge, acknowledged: true, initialInputId: intent.initialInputId });
    expect(continuations.pending).toMatchObject({
      acknowledged: false, initialInputId: intent.initialInputId, intent: { prompt: intent.prompt },
    });
    expect(continuations.pending.intent).not.toHaveProperty("initialInputId");
  });

  it("backs up a file it can't parse instead of silently discarding it", async () => {
    const path = join(dir, "state.json");
    await writeFile(path, "{ not json");
    const store = new StateStore(path);
    expect((await store.read()).accounts).toEqual([]);
    const backups = (await readdir(dir)).filter((name) => name.startsWith("state.json.bad-"));
    expect(backups).toHaveLength(1);
    expect(await readFile(join(dir, backups[0] ?? ""), "utf8")).toBe("{ not json");
  });

  it("never overwrites a file it couldn't read", async () => {
    if (process.getuid?.() === 0) return; // root can read anything
    const path = join(dir, "state.json");
    await writeFile(path, JSON.stringify({ accounts: [account] }));
    await chmod(path, 0o000);
    const store = new StateStore(path);
    await expect(store.update(() => undefined)).rejects.toThrow();
    await chmod(path, 0o600);
    expect(JSON.parse(await readFile(path, "utf8")).accounts).toHaveLength(1);
  });
});
