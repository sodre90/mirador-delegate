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
const DELEGATOR_TAKES_MESSAGES_MID_TURN = "FAKE_ACP_STEERS=1\nFAKE_ACP_MODES=1\nFAKE_ACP_MODELS=1";

/** Everything the agent was given, in order; a prompt of several lines is written as it stands. */
const agentSaw = () => readFileSync(promptsFile, "utf8");

test.beforeAll(async () => {
  ({ host, promptsFile } = await startHostWithThisPlugin());
});
test.afterAll(async () => {
  await host?.stop();
  await host?.cleanUp();
});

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

test("delegate supports ad-hoc tasks and configured Scout, Advisor, and Reviewer roles with profile and conversation overrides", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 850 });
  await helpers().signIn(page, host);
  await helpers().addWorkspace(page, host.projectDir);
  const profiles = await helpers().createProfile(page, delegatorName, DELEGATOR_TAKES_MESSAGES_MID_TURN, "", "Antigravity");
  await profiles.getByRole("button", { name: "Close" }).click();
  const other = await helpers().createProfile(page, workerName, WORKER_OFFERS_MODELS, "", "opencode");
  await other.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: `${delegatorName} · Antigravity` });
  const conversationId = await startConversationWithoutModel(page);
  await sendAndWait(page, "Start");

  const delegate = (conversation: string, input: Record<string, unknown>) =>
    helpers().callCanvasTool(host, conversation, "use_tool", { tool: "delegate", input });
  let delegatedId = "";

  await test.step("ad-hoc delegation returns at once, nests in the sidebar, and steers replies into a running turn", async () => {
    const started = await delegate(conversationId, { profile: workerName, task });
    expect(started).toMatch(/^Started conversation [0-9a-f-]+ on worker\./m);
    delegatedId = started.match(/^Started conversation ([0-9a-f-]+) on/m)![1]!;
    await expect(page.locator(`.sidebar li[data-reorder-id="${conversationId}"]`).getByRole("button", { name: "1 delegated" })).toBeVisible();

    await expect.poll(agentSaw).toContain("The task delegated to");
    const delivered = agentSaw().slice(agentSaw().indexOf("The task delegated to"));
    expect(delivered).toMatch(new RegExp(`^The task delegated to ${workerName}`));
    expect(delivered).toContain("Found 3 callers.");
    const fromDelegate = page.locator(".timeline-entry:visible", { has: page.locator(".author", { hasText: "From Delegate" }) });
    await expect(fromDelegate).toContainText(`The task delegated to ${workerName}`);
    await expect(page).toHaveTitle("Mirador");

    const badge = page.locator(".chat-header:visible .badge");
    await helpers().sendMessage(page, "REPLY STEERED the review");
    await expect(page.locator(".timeline:visible")).toContainText("Starting on the review");
    await expect(badge).not.toHaveText("idle");

    await delegate(conversationId, { profile: workerName, task });
    await expect(page.locator(".timeline:visible")).toContainText(`Also The task delegated to ${workerName}`, { timeout: 60_000 });
    await expect(badge).toHaveText("idle");
  });

  await test.step("invalid profile and nested delegation return clear errors", async () => {
    const error = await delegate(conversationId, { profile: "nope", task });
    expect(error).toMatch(/^There is no profile named nope; the profiles are .*\.$/);
    const refused = await delegate(delegatedId, { profile: workerName, task });
    expect(refused).toContain("can't start another");
    const unset = await delegate(conversationId, { role: "advisor", task });
    expect(unset).toContain("No profile is set for Advisor in Delegate");
  });

  await test.step("configuring Scout, Advisor, and Reviewer roles in Profiles supports model, effort, and this-profile choices", async () => {
    const dialog = await helpers().openProfiles(page);
    await dialog.locator(".profile-list li", { hasText: delegatorName }).click();
    await helpers().openProfileTab(dialog, "Plugins");
    const row = await helpers().openPluginRow(dialog, "Delegate");

    const scout = row.locator('fieldset[data-group="scout"]');
    const advisor = row.locator('fieldset[data-group="advisor"]');
    const reviewer = row.locator('fieldset[data-group="reviewer"]');

    await expect(scout.getByLabel("Profile Scout · Model")).toHaveCount(0);
    await scout.getByLabel("Profile Scout · Profile").selectOption({ label: workerName });
    await expect(scout.getByLabel("Profile Scout · Model").locator("option")).toHaveText(["Agent's default", "Default (recommended)", "Opus", "Haiku"]);
    await scout.getByLabel("Profile Scout · Model").selectOption({ label: "Haiku" });

    await advisor.getByLabel("Profile Advisor · Profile").selectOption({ label: workerName });
    await advisor.getByLabel("Profile Advisor · Model").selectOption({ label: "Opus" });
    await advisor.getByLabel("Profile Advisor · Effort").selectOption({ label: "High" });

    await reviewer.getByLabel("Profile Reviewer · Profile").selectOption({ label: `${delegatorName} (this profile)` });
    await reviewer.getByLabel("Profile Reviewer · Model").selectOption({ label: "Opus" });
    await reviewer.getByLabel("Profile Reviewer · Effort").selectOption({ label: "Low" });

    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.locator(".saved")).toHaveText("Saved");
    await expect(row.locator(".plugin-summary")).toHaveText(`Scout: ${workerName} (haiku) · Advisor: ${workerName} (opus · high) · Reviewer: ${delegatorName} (opus · low)`);
    await dialog.getByRole("button", { name: "Close" }).click();
  });

  await test.step("each role runs on its configured profile, model, and effort with role-framed replies", async () => {
    expect(await delegate(conversationId, { role: "scout", title: "find callers", task: "CHOICES" })).toMatch(/^Started scout conversation [0-9a-f-]+ on worker\./);
    await expect.poll(agentSaw).toContain(`Scout (${workerName} (Haiku)) finished.`);
    await expect.poll(agentSaw).toContain("On model haiku, ");

    expect(await delegate(conversationId, { role: "advisor", title: "lock design", task: "CHOICES" })).toMatch(/^Started advisor conversation [0-9a-f-]+ on worker\./);
    await expect.poll(agentSaw).toContain(`Advisor (${workerName} (Opus, high effort)) finished.`);
    await expect.poll(agentSaw).toContain("On model opus, mode default, effort high.");

    expect(await delegate(conversationId, { role: "reviewer", title: "check diff", task: "CHOICES" })).toMatch(
      new RegExp(`^Started reviewer conversation [0-9a-f-]+ on ${delegatorName}\\.`),
    );
    await expect.poll(agentSaw).toContain(`Reviewer (${delegatorName} (Opus, low effort)) finished.`);
    await expect.poll(agentSaw).toContain("On model opus, mode default, effort low.");
  });

  await test.step("overriding a role in the conversation settings Delegate side panel applies immediately and resets cleanly", async () => {
    const panel = await helpers().conversationPluginSettings(page, "Delegate");
    await panel.getByLabel("Advisor · Effort", { exact: true }).selectOption({ label: "Low" });
    const settings = await helpers().conversationSettings(page);
    await expect(settings.locator('.conversation-plugin-row[data-plugin="delegate"] .conversation-plugin-override-badge')).toHaveText("1 overridden");

    expect(await delegate(conversationId, { role: "advisor", task: "CHOICES" })).toMatch(/^Started advisor conversation [0-9a-f-]+ on worker\./);
    await expect.poll(agentSaw).toContain(`Advisor (${workerName} (Opus, low effort)) finished.`);

    await panel.getByRole("button", { name: "Reset to profile" }).click();
    await expect(settings.locator('.conversation-plugin-row[data-plugin="delegate"] .conversation-plugin-override-badge')).toHaveCount(0);
    await page.keyboard.press("Escape");
  });
});
