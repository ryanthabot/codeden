import type { Role } from "@codeden/contracts";
import { NumberField } from "@/components/common/number-field";
import { PickerFooterChoice } from "@/components/composer/model-picker/footer";
import { ModelPicker } from "@/components/composer/model-picker/model-picker";
import { KillSwitchButton } from "@/components/factory/kill-switch";
import { AUTONOMY } from "@/components/thread/autonomy";
import { Switch } from "@/components/ui/switch";
import { useSnapshotData } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { useLayoutStore } from "@/stores/layout";
import { type ThemePreference, useThemeStore } from "@/stores/theme";
import { AgentEnvironmentSettings } from "./agent-environment";
import { CliUpdates } from "./cli-updates";
import { CustomModelSettings } from "./custom-models";
import { ModelDataPolicySettings } from "./model-data-policy";
import { ModelVisibilitySettings } from "./model-visibility";
import { ProviderHistorySettings } from "./provider-history";
import { RoleModelList } from "./role-model-list";
import { Segmented, SettingRow, SettingsSection, useSettings } from "./settings-ui";
import { TokenSaverSettingsSection } from "./token-saver";
import { UpdateModeSetting } from "./update-mode";

export function GeneralSettings() {
  const { settings, update } = useSettings();
  const preference = useThemeStore((s) => s.preference);
  const setPreference = useThemeStore((s) => s.setPreference);
  const density = useLayoutStore((s) => s.density);
  const setDensity = useLayoutStore((s) => s.setDensity);
  const systemUsage = useLayoutStore((s) => s.systemUsageVisible);
  const setSystemUsage = useLayoutStore((s) => s.setSystemUsageVisible);
  return (
    <>
      <SettingsSection title="Appearance">
        <SettingRow label="Theme" help="Dark is the default; light mirrors it.">
          <Segmented<ThemePreference>
            value={preference}
            onChange={(v) => {
              setPreference(v);
              update({ appearance: { theme: v } });
            }}
            options={[
              { value: "dark", label: "Dark" },
              { value: "light", label: "Light" },
              { value: "system", label: "System" },
            ]}
          />
        </SettingRow>
        <SettingRow label="Display density" help="Spacing and text size on this device.">
          <Segmented<typeof density>
            value={density}
            onChange={setDensity}
            options={[
              { value: "comfortable", label: "Comfortable" },
              { value: "compact", label: "Compact" },
            ]}
          />
        </SettingRow>
        <SettingRow
          label="System usage"
          help="CPU, memory and GPU load at the foot of a session's side panel."
        >
          <Switch
            checked={systemUsage}
            aria-label="Show system usage"
            onCheckedChange={setSystemUsage}
          />
        </SettingRow>
      </SettingsSection>
      <SettingsSection
        title="Follow-up prompts"
        description="Suggested next prompts appear as chips when a turn completes."
      >
        <SettingRow label="Show follow-up chips">
          <Switch
            checked={settings.followups.enabled}
            onCheckedChange={(v) => update({ followups: { enabled: v } })}
          />
        </SettingRow>
        <SettingRow
          label="Send on click"
          help="Off: a click fills the composer so you can edit first."
        >
          <Switch
            checked={settings.followups.sendOnClick}
            onCheckedChange={(v) => update({ followups: { sendOnClick: v } })}
          />
        </SettingRow>
      </SettingsSection>
      <SettingsSection title="Agent sessions" description="Keep agent sessions going on their own.">
        <SettingRow
          label="Pass on pull request feedback"
          help="Tell the agent when its pull request fails checks, gets review comments or conflicts."
          hint="In sessions you start, tells the agent when its pull request's checks fail, a reviewer requests changes or it has merge conflicts. Once per commit, up to three times per pull request. The project manager follows up on work it started."
        >
          <Switch
            checked={settings.sessions.prFeedback}
            onCheckedChange={(v) => update({ sessions: { prFeedback: v } })}
          />
        </SettingRow>
        <SettingRow
          label="Retry after passing failures"
          help="Carry on after an overloaded API, a dropped connection or a usage limit."
          hint="When a turn fails because the API was overloaded or the connection dropped, continue after 20 s, 90 s and 5 min; after a usage limit, continue once it resets. Applies to every agent session."
        >
          <Switch
            checked={settings.sessions.autoRetry}
            onCheckedChange={(v) => update({ sessions: { autoRetry: v } })}
          />
        </SettingRow>
        <SettingRow
          label="Most turns at once"
          help="Across all projects. The orchestrator and project managers don't count."
          hint="Automatic sizes the limit from this computer's memory and processor cores (a 6-core, 32 GB PC gets 3). A session that waits for a turn says why and its place in line, and starts when one frees."
        >
          <select
            className="rounded-lg border bg-background text-xs px-2 h-8"
            aria-label="Most turns at once"
            value={String(settings.sessions.maxConcurrentTurns)}
            onChange={(e) =>
              update({
                sessions: {
                  maxConcurrentTurns: e.target.value === "auto" ? "auto" : Number(e.target.value),
                },
              })
            }
          >
            <option value="auto">Automatic</option>
            {[1, 2, 3, 4, 6, 8, 12, 16].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </SettingRow>
        <SettingRow
          label="Memory reserve (GB)"
          help="No turn starts while free memory is below this. Running turns are never stopped."
        >
          <NumberField
            decimal
            aria-label="Memory reserve in GB"
            min={0}
            max={1024}
            value={settings.sessions.memoryReserveGb}
            onChange={(n) => update({ sessions: { memoryReserveGb: n } })}
            wrapperClassName="w-24"
            className="h-8 text-xs"
          />
        </SettingRow>
      </SettingsSection>
      <TokenSaverSettingsSection />
      <AgentEnvironmentSettings />
      <ModelDataPolicySettings />
      <SettingsSection title="Background work">
        <SettingRow
          label="Automations"
          help="Master switch. Each automation is still off until you enable it."
        >
          <Switch
            checked={settings.automations.enabled}
            onCheckedChange={(v) => update({ automations: { enabled: v } })}
          />
        </SettingRow>
        <SettingRow
          label="Global factory kill switch"
          help={
            settings.factory.killSwitch
              ? "On: no project's factory loop runs."
              : "Stops every project's factory loop and all factory sessions at once."
          }
        >
          <KillSwitchButton scope="global" on={settings.factory.killSwitch} size="xs" />
        </SettingRow>
        <UpdateModeSetting />
      </SettingsSection>
    </>
  );
}

const roles: { role: Role; label: string; help: string }[] = [
  { role: "orchestrator", label: "Orchestrator", help: "Your front door across projects." },
  { role: "pm", label: "Project managers", help: "Triage, planning and follow-up per project." },
  { role: "agent", label: "Agent sessions", help: "Default for new coding sessions." },
];

export function ProviderSettings() {
  const { settings, update } = useSettings();
  const providers = useSnapshotData((s) => s.runner.providers, []);
  return (
    <>
      <div id="cli-updates" className="scroll-mt-4">
        <CliUpdates />
      </div>
      <SettingsSection
        title="Defaults per role"
        description="Each role can run on any provider. Changing the provider of the orchestrator or of project managers starts a fresh conversation for them on their next message."
      >
        {roles.map(({ role, label, help }) => {
          const current = settings.providers[role];
          const auto = current.provider === "auto";
          return (
            <SettingRow key={role} label={label} help={help} stacked>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="rounded-lg border border-border px-1 py-0.5">
                  <ModelPicker
                    providers={providers}
                    align="end"
                    placeholder="Auto"
                    value={
                      auto
                        ? null
                        : {
                            provider: current.provider,
                            model: current.model,
                            effort: current.effort,
                            speed: current.speed ?? null,
                          }
                    }
                    onChange={(next) => update({ providers: { [role]: next } })}
                    footer={(close) => (
                      <PickerFooterChoice
                        active={auto}
                        onClick={() => {
                          update({
                            providers: {
                              [role]: { provider: "auto", model: null, effort: null, speed: null },
                            },
                          });
                          close();
                        }}
                      >
                        Auto: the first ready provider and its default model
                      </PickerFooterChoice>
                    )}
                  />
                </div>
                <div className="min-w-0 flex-1 basis-64">
                  <div className="mb-1 text-2xs font-medium text-muted-foreground">
                    Models in order, tried when this one is limited
                  </div>
                  <RoleModelList role={role} providers={providers} />
                </div>
              </div>
            </SettingRow>
          );
        })}
        <SettingRow
          label="Switch provider automatically when a limit is hit"
          help="When the orchestrator's or a project manager's provider hits its usage limit or can't be reached, CodeDen moves them to another ready provider, sends your message again and says so in their chat and the inbox. After a usage limit they move back once it has reset. Off: the turn fails and waits for you."
        >
          <Switch
            checked={settings.providers.autoSwitchOnLimit}
            onCheckedChange={(v) => update({ providers: { autoSwitchOnLimit: v } })}
          />
        </SettingRow>
      </SettingsSection>
      <ModelVisibilitySettings />
      <CustomModelSettings />
      <ProviderHistorySettings />
    </>
  );
}

export function AutonomySettings() {
  const { settings, update } = useSettings();
  return (
    <SettingsSection
      title="Default permissions"
      description="From Read-only to Full, mapped onto each provider's native enforcement. Override per project, per session and per automation."
    >
      <div className="grid gap-2 p-3">
        {(Object.keys(AUTONOMY) as (keyof typeof AUTONOMY)[]).map((level) => {
          const a = AUTONOMY[level];
          const active = settings.autonomy.default === level;
          return (
            <button
              key={level}
              type="button"
              onClick={() => update({ autonomy: { default: level } })}
              className={cn(
                "flex items-start gap-3 rounded-lg border p-3 text-left transition-colors",
                active ? "border-primary/50 bg-primary/[0.06]" : "border-border hover:bg-accent/40",
              )}
            >
              <a.icon className={cn("mt-0.5 size-4", a.tone)} />
              <span>
                <span className="block text-[13.5px] font-medium">
                  {a.label}
                  {level === "auto" && (
                    <span className="ml-2 text-2xs font-normal text-muted-foreground">
                      recommended
                    </span>
                  )}
                </span>
                <span className="block text-2xs text-muted-foreground">{a.description}</span>
              </span>
            </button>
          );
        })}
      </div>
      <SettingRow
        label="Risky actions"
        help="Writes outside the worktree, force pushes, deleting branches, global installs, unlisted network hosts and secrets access always go to your inbox in Auto."
      >
        <span className="text-2xs text-muted-foreground">Always ask</span>
      </SettingRow>
    </SettingsSection>
  );
}

export function UtilitySettings() {
  const { settings, update } = useSettings();
  const providers = useSnapshotData((s) => s.runner.providers, []);
  const jobs = [
    ["followups", "Follow-up suggestions", "When the agent didn't suggest any itself."],
    ["sessionTitles", "Session titles", "Short titles from the first message."],
    ["noticeSummaries", "Notice summaries", "One-line summaries in PM wake-ups."],
    [
      "handoffSummaries",
      "Handoff summaries",
      "What a session did, in the brief of a handoff. Off: its last reply.",
    ],
  ] as const;
  const utilityAuto = settings.utilityModel.provider === "auto";
  return (
    <SettingsSection
      title="Utility model"
      description="One small, cheap model for side jobs. Runs through an installed provider, no extra API key. It also writes read-aloud TL;DRs, chosen in Voice."
    >
      <SettingRow label="Model">
        <div className="rounded-lg border border-border px-1 py-0.5">
          <ModelPicker
            providers={providers}
            align="end"
            effort={false}
            placeholder="Auto (smallest available)"
            value={
              utilityAuto
                ? null
                : {
                    provider: settings.utilityModel.provider,
                    model: settings.utilityModel.model,
                    speed: settings.utilityModel.speed ?? null,
                    effort: null,
                  }
            }
            onChange={(next) =>
              update({
                utilityModel: {
                  provider: next.provider,
                  model: next.model,
                  speed: next.speed ?? null,
                },
              })
            }
            footer={(close) => (
              <PickerFooterChoice
                active={utilityAuto}
                onClick={() => {
                  update({ utilityModel: { provider: "auto", model: null, speed: null } });
                  close();
                }}
              >
                Auto: the smallest available model
              </PickerFooterChoice>
            )}
          />
        </div>
      </SettingRow>
      {jobs.map(([key, label, help]) => (
        <SettingRow key={key} label={label} help={help}>
          <Switch
            checked={settings.utilityModel.jobs[key]}
            onCheckedChange={(v) => update({ utilityModel: { jobs: { [key]: v } } })}
          />
        </SettingRow>
      ))}
    </SettingsSection>
  );
}
