import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { helpers, startHostWithThisPlugin, type TestHost } from "./mirador.ts";

let host: TestHost;
let promptsFile: string;
const delegatorName = "delegator";
const workerName = "worker";
const task = "SAY Found 3 callers.";
/** The stub agent then lists Default, Opus and Haiku, and answers CHOICES with the model it is on. */
const WORKER_OFFERS_MODELS = "FAKE_ACP_MODES=1\nFAKE_ACP_MODELS=1";
/** The stub agent then takes messages into a `REPLY STEERED ` turn, which runs until one comes. */
const DELEGATOR_TAKES_MESSAGES_MID_TURN = "FAKE_ACP_STEERS=1";

/** Everything the agent was given, in order; a prompt of several lines is written as it stands. */
const agentSaw = () => readFileSync(promptsFile, "utf8");

test.beforeAll(async () => {
  ({ host, promptsFile } = await startHostWithThisPlugin());
});
test.afterAll(async () => {
  await host?.stop();
  await host?.cleanUp();
});

/** The stub agent offers no model to pick, so this is `startConversation` without that wait. */
async function startConversationWithoutModel(page: Page) {
  const previousUrl = page.url();
  await page.getByRole("button", { name: "+ New conversation" }).click();
  await expect(page).not.toHaveURL(previousUrl);
  return page.url().match(/#\/c\/(.+)$/)![1]!;
}

async function sendAndWait(page: Page, text: string) {
  await helpers().sendMessage(page, text);
  await expect(page.locator(".chat-header:visible .badge")).toHaveText("idle", { timeout: 60_000 });
}

test("the delegate tool hands a task to a conversation on another profile, whose reply comes back as the caller's next message, and its refusals say why", async ({ page }) => {
  await helpers().signIn(page, host);
  await helpers().addWorkspace(page, host.projectDir);
  const profiles = await helpers().createProfile(page, delegatorName, DELEGATOR_TAKES_MESSAGES_MID_TURN, "", "Antigravity");
  await profiles.getByRole("button", { name: "Close" }).click();
  const other = await helpers().createProfile(page, workerName, WORKER_OFFERS_MODELS, "", "opencode");
  await other.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: `${delegatorName} · Antigravity` });
  const conversationId = await startConversationWithoutModel(page);
  await sendAndWait(page, "Start");

  const delegate = (conversation: string, profile: string) =>
    helpers().callCanvasTool(host, conversation, "use_tool", { tool: "delegate", input: { profile, task } });
  let delegatedId = "";

  await test.step("the tool returns at once and the new conversation shows folded under the caller in the sidebar", async () => {
    const started = await delegate(conversationId, workerName);
    expect(started).toMatch(/^Started conversation [0-9a-f-]+ on worker\./m);
    delegatedId = started.match(/^Started conversation ([0-9a-f-]+) on/m)![1]!;
    await expect(page.locator(`.sidebar li[data-reorder-id="${conversationId}"]`).getByRole("button", { name: "1 delegated" })).toBeVisible();
  });

  await test.step("the new conversation's first reply reaches the caller's agent, with the footer the plugin added to the task", async () => {
    await expect.poll(agentSaw).toContain("The task delegated to");
    const delivered = agentSaw().slice(agentSaw().indexOf("The task delegated to"));
    expect(delivered).toMatch(new RegExp(`^The task delegated to ${workerName} finished\\. `));
    expect(delivered).toContain("Found 3 callers.");
    expect(delivered).toContain("End with a short, plain answer");
    const fromDelegate = page.locator(".timeline-entry:visible", { has: page.locator(".author", { hasText: "From Delegate" }) });
    await expect(fromDelegate, "the caller's timeline shows the reply as the plugin's, not the user's").toContainText(`The task delegated to ${workerName} finished.`);
    await expect(page, "the reply reaching the caller is what tells you, so the delegated conversation waits for no one").toHaveTitle("Mirador");
  });

  await test.step("a reply that comes while the caller's turn still runs joins that turn rather than waiting for its end", async () => {
    const badge = page.locator(".chat-header:visible .badge");
    await helpers().sendMessage(page, "REPLY STEERED the review");
    await expect(page.locator(".timeline:visible")).toContainText("Starting on the review");
    await expect(badge).not.toHaveText("idle");

    await delegate(conversationId, workerName);
    await expect(page.locator(".timeline:visible")).toContainText(`Also The task delegated to ${workerName} finished.`, { timeout: 60_000 });
    await expect(badge).toHaveText("idle");
  });

  await test.step("a profile name that isn't there comes back as an error naming the profiles there are", async () => {
    const error = await delegate(conversationId, "nope");
    expect(error).toMatch(/^There is no profile named nope; the profiles are .*\.$/);
    expect(error).toContain(delegatorName);
    expect(error).toContain(workerName);
  });

  await test.step("the delegated conversation can't delegate again, as Mirador keeps to one level", async () => {
    const refused = await delegate(delegatedId, workerName);
    expect(refused).toContain("can't start another");
  });

  await test.step("with Delegate to set on the caller's profile, delegate needs no profile, and without it says where to set one", async () => {
    const unset = await helpers().callCanvasTool(host, conversationId, "use_tool", { tool: "delegate", input: { task } });
    expect(unset).toContain("has none set in Delegate to");

    const dialog = await helpers().openProfiles(page);
    await dialog.locator(".profile-list li", { hasText: delegatorName }).click();
    await helpers().openProfileTab(dialog, "Plugins");
    await helpers().openPluginRow(dialog, "Delegate");
    await dialog.getByLabel("Profile Delegate to").selectOption({ label: workerName });
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.locator(".saved")).toHaveText("Saved");
    await dialog.getByRole("button", { name: "Close" }).click();

    expect(await helpers().callCanvasTool(host, conversationId, "use_tool", { tool: "delegate", input: { task } })).toMatch(/^Started conversation [0-9a-f-]+ on worker\./);
  });

  await test.step("with Delegate model set too, the task runs on that model of the profile, and on one the agent names instead", async () => {
    const delegateChoices = (input: { model?: string }) =>
      helpers().callCanvasTool(host, conversationId, "use_tool", { tool: "delegate", input: { ...input, task: "CHOICES" } });
    await delegateChoices({});
    await expect.poll(agentSaw, "until a model is set, the profile's agent keeps its own").toContain("On model default, ");

    const dialog = await helpers().openProfiles(page);
    await dialog.locator(".profile-list li", { hasText: delegatorName }).click();
    await helpers().openProfileTab(dialog, "Plugins");
    await helpers().openPluginRow(dialog, "Delegate");
    await dialog.getByLabel("Profile Delegate model").selectOption({ label: "Haiku" });
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.locator(".saved")).toHaveText("Saved");
    await dialog.getByRole("button", { name: "Close" }).click();

    await delegateChoices({});
    await expect.poll(agentSaw).toContain("On model haiku, ");
    await delegateChoices({ model: "opus" });
    await expect.poll(agentSaw).toContain("On model opus, ");
  });
});
