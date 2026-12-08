import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Sent after a switch or a reset, so it must read right for both. */
export const DEFAULT_CONTINUE_PROMPT =
  "You were interrupted by a usage limit; that has been sorted out. Continue exactly where you left off.";

export const preferences = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Move an agent to another account of the same provider when its account hits a usage limit. */
    autoSwitch: z.boolean().default(true),
    /** After an automatic switch, send a follow-up so the interrupted turn keeps going. */
    autoContinue: z.boolean().default(true),
    continuePrompt: z.string().trim().min(1).max(500).default(DEFAULT_CONTINUE_PROMPT),
    /**
     * New agents start on the account to spend next instead of the default: away from one close to its
     * 5-hour limit, then the one whose quota would be lost soonest (its weekly rollover or the expiry
     * of a banked reset), then the one with the most headroom.
     */
    balanceNewAgents: z.boolean().default(false),
    /**
     * When every account of a provider is at its limit, spend a banked reset instead of stopping, on the
     * account where it buys the most time (the farthest weekly rollover), and move the agent there. Also
     * spends a reset at once on an account already at its limit when that account could not reach its
     * limit again often enough to use all its resets before they expire.
     */
    autoRedeem: z.boolean().default(false),
    /**
     * When every account of a provider is at its limit, carry the chat on in a new agent on the
     * other provider (Claude ↔ ChatGPT), in a mode no more permissive than the original's.
     */
    forkOtherProvider: z.boolean().default(false),
    /** Show the account pill in the composer of Claude and Codex agents. */
    showComposerPill: z.boolean().default(true),
  }),
});

export type Preferences = z.output<typeof preferences.schema>;
