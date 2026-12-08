import { expect, test } from "bun:test";
import host, { REPLY_LIMIT, replyMessage, type DelegateRole } from "../host.ts";
import type { CanvasActionContext, CanvasPluginStorage, CanvasToolContext } from "../mirador/api.ts";

const delegate = host.tools.delegate!;

function memoryStorage(): CanvasPluginStorage {
  const data = new Map<string, unknown>();
  return {
    get: (key) => data.get(key),
    set: (key, value) => {
      if (value === undefined) data.delete(key);
      else data.set(key, structuredClone(value));
    },
  };
}

test("the delegate tool loads on demand, and guidance covers roles and ad-hoc delegation", () => {
  expect(delegate.onDemand).toBe(true);
  expect(host.guidance?.instructions).toStartWith("- delegate: ");
  expect(host.guidance?.often).toStartWith("- delegate: ");
  expect(host.guidance?.summary).toContain("scout, advisor, reviewer");
  expect(host.guidance?.summary).toContain("when the user asks to delegate");
});

/** Conversation `conversationId`'s context, starting conversations c2, c3… on the profile as Mirador names it. */
function contexts(settings: Record<string, string | null> = {}, storage = memoryStorage()) {
  const started: { profile: string; prompt: string; title?: string; model?: string; effort?: string; worktree?: "own" | { from: string } }[] = [];
  const prompts: { conversationId: string; text: string; afterTurn?: boolean }[] = [];
  const contextOf = (conversationId: string) =>
    ({
      conversationId,
      storage,
      profileSetting: (id: string) => settings[id] ?? null,
      prompt: async (text: string, options?: { afterTurn?: boolean }) => void prompts.push({ conversationId, text, ...options }),
      startConversation: async (start: (typeof started)[number]) => {
        if (start.profile === "nope") throw new Error("There is no profile named nope; the profiles are Pi Radiance.");
        started.push(start);
        const profile = start.profile.trim().toLowerCase() === "pi radiance" ? "Pi Radiance" : start.profile.trim();
        return { id: `c${started.length + 1}`, profile };
      },
    }) as unknown as CanvasToolContext & CanvasActionContext;
  return { contextOf, started, prompts, storage };
}

test("ad-hoc delegation starts a conversation on the named profile and passes its reply back into the caller's turn", async () => {
  const { contextOf, started, prompts } = contexts();
  const answer = await delegate.run({ profile: "pi radiance", task: "Summarise build.log" }, contextOf("c1"));

  expect(answer).toStartWith("Started conversation c2 on Pi Radiance.");
  expect(started).toHaveLength(1);
  expect(started[0]!.prompt).toStartWith("Summarise build.log\n\n---\n");
  expect(started[0]!.prompt).toContain("End with a short, plain answer");
  expect(started[0]!.title).toBeUndefined();
  expect(prompts).toEqual([]);

  await host.replied!({ id: "c2", profile: "Pi Radiance" }, { text: "Two tests fail on a timeout.", ended: "finished" }, contextOf("c1"));
  expect(prompts).toEqual([
    {
      conversationId: "c1",
      text: "The task delegated to Pi Radiance finished. Treat it as leads to check, not as verified. Its agent's last message:\n\nTwo tests fail on a timeout.",
    },
  ]);
});

test("a profile that isn't there reaches the agent as Mirador's error", async () => {
  const { contextOf, started } = contexts();
  await expect(delegate.run({ profile: "nope", task: "Anything" }, contextOf("c1"))).rejects.toThrow("the profiles are Pi Radiance");
  expect(started).toEqual([]);
});

test("each role resolves its own profile, model, effort, title prefix, prompt framing, and restart-safe reply framing", async () => {
  const storage = memoryStorage();
  const { contextOf, started, prompts } = contexts(
    {
      "scout-profile": "Local DeepSeek",
      "scout-model": "deepseek-v3",
      "advisor-profile": "Codex",
      "advisor-model": "gpt-5.4",
      "advisor-effort": "xhigh",
      "reviewer-profile": "Claude Personal",
      "reviewer-model": "opus",
      "reviewer-effort": "high",
    },
    storage,
  );

  const scoutOut = await delegate.run({ role: "scout", title: "find auth middleware", task: "Locate every auth middleware." }, contextOf("c1"));
  expect(scoutOut).toStartWith("Started scout conversation c2 on Local DeepSeek.");
  expect(started[0]).toMatchObject({ profile: "Local DeepSeek", model: "deepseek-v3", title: "Scout: find auth middleware" });
  expect(started[0]).not.toHaveProperty("effort");
  expect(started[0]!.prompt).toContain("scouting task");
  expect(started[0]!.prompt).toContain("file:line");

  const advisorOut = await delegate.run({ role: "advisor", task: "Compare lock strategies\nDetails here..." }, contextOf("c1"));
  expect(advisorOut).toStartWith("Started advisor conversation c3 on Codex.");
  expect(started[1]).toMatchObject({ profile: "Codex", model: "gpt-5.4", effort: "xhigh", title: "Advisor: Compare lock strategies" });
  expect(started[1]!.prompt).toContain("second opinion as an advisor");

  const reviewerOut = await delegate.run({ role: "reviewer", title: "Review: auth refactor", task: "Review uncommitted changes." }, contextOf("c1"));
  expect(reviewerOut).toStartWith("Started reviewer conversation c4 on Claude Personal.");
  expect(started[2]).toMatchObject({ profile: "Claude Personal", model: "opus", effort: "high", title: "Review: auth refactor" });
  expect(started[2]!.prompt).toContain("fresh-eyes review");
  expect(started[2]!.prompt).toContain("git diff");

  // Deliver replies through fresh contexts sharing storage (simulating a Mirador restart in between).
  await host.replied!(
    { id: "c2", profile: "Local DeepSeek" },
    { text: "Found auth in host/auth.ts:12.", ended: "finished", ranOn: { model: { id: "deepseek-v3", name: "DeepSeek V3" }, effort: null } },
    contextOf("c1"),
  );
  await host.replied!(
    { id: "c3", profile: "Codex" },
    { text: "Use a single queue instead of a mutex.", ended: "finished", ranOn: { model: { id: "gpt-5.4", name: "GPT-5.4" }, effort: "xhigh" } },
    contextOf("c1"),
  );
  await host.replied!(
    { id: "c4", profile: "Claude Personal" },
    { text: "Blocking: missing null check at host/auth.ts:44.", ended: "finished", ranOn: { model: { id: "opus", name: "Opus 5.5" }, effort: "high" } },
    contextOf("c1"),
  );

  expect(prompts.map(({ text }) => text)).toEqual([
    "Scout (Local DeepSeek (DeepSeek V3)) finished. Treat paths and claims as leads to check, not as verified. Its agent's last message:\n\nFound auth in host/auth.ts:12.",
    "Advisor (Codex (GPT-5.4, xhigh effort)) finished. Weigh their reasoning against what you see in the code — adopt what holds up and push back on what does not. Its agent's last message:\n\nUse a single queue instead of a mutex.",
    "Reviewer (Claude Personal (Opus 5.5, high effort)) finished. Verify each finding against the code before changing anything, and address real bugs before finishing. Its agent's last message:\n\nBlocking: missing null check at host/auth.ts:44.",
  ]);
  expect(storage.get("started-roles")).toBeUndefined();
});

test("explicit profile, model, effort, and worktree overrides win over role defaults; another profile does not inherit the role's model or effort", async () => {
  const { contextOf, started } = contexts({
    "scout-profile": "Claude Qwen 27b",
    "scout-model": "haiku",
    "scout-effort": "low",
  });

  const run = async (input: { role?: DelegateRole; profile?: string; model?: string; effort?: string; worktree?: "own" }) => {
    await delegate.run({ ...input, task: "Summarise build.log" }, contextOf("c1"));
    return started.at(-1)!;
  };

  expect(await run({})).toMatchObject({ profile: "Claude Qwen 27b", model: "haiku", effort: "low" });
  expect(await run({ profile: " claude qwen 27B" })).toMatchObject({ model: "haiku", effort: "low" });
  expect(await run({ role: "scout", model: "opus", effort: "high" })).toMatchObject({ profile: "Claude Qwen 27b", model: "opus", effort: "high" });
  const other = await run({ role: "scout", profile: "Pi Radiance", worktree: "own" });
  expect(other.model).toBeUndefined();
  expect(other.effort).toBeUndefined();
  expect(other.worktree).toBe("own");
  expect(await run({ profile: "Pi Radiance", model: "opus", effort: "medium" })).toMatchObject({ model: "opus", effort: "medium" });
});

test("an unconfigured role throws an error naming the role and any roles that are configured", async () => {
  const none = contexts();
  await expect(delegate.run({ task: "Summarise build.log" }, none.contextOf("c1"))).rejects.toThrow("has no Scout set in Delegate");
  await expect(delegate.run({ role: "advisor", task: "Help" }, none.contextOf("c1"))).rejects.toThrow("No profile is set for Advisor in Delegate");

  const partial = contexts({ "advisor-profile": "Codex", "reviewer-profile": "Claude" });
  await expect(delegate.run({ role: "scout", task: "Search" }, partial.contextOf("c1"))).rejects.toThrow("Configured roles: advisor, reviewer.");
  await expect(delegate.run({ task: "Search" }, partial.contextOf("c1"))).rejects.toThrow("Or pass role: advisor | reviewer.");
});

test("replyMessage formats role, ranOn, empty replies, and long replies cut with a pointer", () => {
  expect(replyMessage("Local", "c2", { text: null, ended: "failed" })).toBe("The task delegated to Local failed. Its agent said nothing in words.");
  expect(replyMessage("Codex", "c2", { text: null, ended: "stopped", ranOn: { model: { id: "gpt", name: "GPT-5.4" }, effort: "high" } }, "advisor")).toBe(
    "Advisor (Codex (GPT-5.4, high effort)) stopped. Its agent said nothing in words.",
  );
  const long = replyMessage("Local", "c2", { text: "x".repeat(REPLY_LIMIT + 10), ended: "stopped" });
  expect(long).toStartWith("The task delegated to Local stopped.");
  expect(long).toEndWith(`${"x".repeat(10)}\n\n[Cut at ${REPLY_LIMIT} characters; conversation c2 has the whole reply.]`);
});

test("guidanceFor lists only configured roles with their model and effort, and returns null when none are set", () => {
  expect(host.guidanceFor!(() => null)).toBeNull();

  const scoutOnly = host.guidanceFor!((id) => ({ "scout-profile": "Claude Qwen 27b" })[id] ?? null)?.instructions;
  expect(scoutOnly).toContain('role: "scout" (Claude Qwen 27b)');
  expect(scoutOnly).not.toContain('role: "advisor"');
  expect(scoutOnly).not.toContain('role: "reviewer"');

  const allThree = host.guidanceFor!(
    (id) =>
      ({
        "scout-profile": "Local DeepSeek",
        "advisor-profile": "Codex",
        "advisor-model": "gpt-5.4",
        "advisor-effort": "xhigh",
        "reviewer-profile": "Claude Personal",
        "reviewer-model": "opus",
      })[id] ?? null,
  )?.instructions;
  expect(allThree).toContain('role: "scout" (Local DeepSeek)');
  expect(allThree).toContain('role: "advisor" (Codex (gpt-5.4, xhigh effort))');
  expect(allThree).toContain('role: "reviewer" (Claude Personal (opus))');
});
