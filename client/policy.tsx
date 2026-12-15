import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { ACTIONS, ACTION_INFO, PRESET_INFO, PRESETS, type Action, type Preset } from "../shared/actions";
import { presetPolicy, workflowWriteRepositoriesSchema, type Config, type Policy, type Rule } from "../shared/config";
import { dryRunRpc } from "../shared/contracts";
import { behaviourWarnings, presetOf, summarize, withAlpha } from "./format";
import { useOwnerChoices, useRepoChoices, type useConfigData } from "./data";
import { Banner, BannerText, Button, Card, Field, Heading, InfoHeading, InfoRow, TooltipPressable, Muted, MultiSelect, Pill, Segmented, Toggle, toneColor, type Theme, type Tone } from "./ui-kit";

type ConfigData = ReturnType<typeof useConfigData>;
const RISK_TONE: Record<string, Tone> = { safe: "good", low: "neutral", medium: "warn", high: "bad" };

const presetAllow = Object.fromEntries(PRESETS.map((p) => [p, PRESET_INFO[p].allow])) as Record<Preset, readonly Action[]>;

export function withPolicy(config: Config, policy: Policy): Config {
  return { ...config, policy: { ...policy, preset: presetOf(policy.defaultAllow, presetAllow) as Policy["preset"] } };
}

function Owners({ theme, config, data, apps }: { theme: Theme; config: Config; data: ConfigData; apps: number }) {
  const found = useOwnerChoices(config.activeSource, apps);
  const set = (owners: string[]) => data.change((c) => ({ ...c, allowedOwners: owners }));
  const options = [{ value: "*", label: "All owners (*)", hint: "Every GitHub user and organization." }, ...found.owners.map((o) => ({ value: o, label: o }))];
  return (
    <Card theme={theme}>
      <InfoHeading theme={theme} icon="ShieldCheck" title="Allowed owners" help="Choose the GitHub users and organizations agents can access. Repository rules cannot override this list. Clear All owners (*) to restrict access. An empty list blocks every call. Type an owner name if the active source does not list it." />
      <MultiSelect
        theme={theme}
        label="Users and organizations"
        options={options}
        selected={config.allowedOwners}
        onChange={set}
        exclusive="*"
        allowCustom
        customPlaceholder="Add another owner, then press enter"
        summary={(s) => summarize(s, { none: "None: every call is refused", exclusive: "*", all: "All owners (*)" })}
        loading={found.loading}
        note={found.error ? `Could not list owners from the active source (${found.error}). Type one to add it.` : undefined}
      />
      {config.allowedOwners.length === 0 ? <Pill theme={theme} label="None: every call is refused" tone="warn" /> : null}
    </Card>
  );
}

function WorkflowWrites({ theme, config, data }: { theme: Theme; config: Config; data: ConfigData }) {
  const [workflowRepoError, setWorkflowRepoError] = useState(false);
  return (
    <Card theme={theme}>
      <InfoHeading theme={theme} icon="GitPullRequest" title="Git workflow writes" help="Enter exact repository names separated by commas. This additional filter applies to Git credentials requested through the Client API. Normal write permissions and GitHub App workflow access are still required. Use GH_PROXY_WORKFLOW_WRITE=1 git push for a single push." />
      {!config.clientApi.enabled ? <Muted theme={theme}>The Client API is off. Enable it in Auth to use these credentials.</Muted> : null}
      <Segmented theme={theme} value={config.workflowWriteMode} options={[{ value: "denylist", label: "Denylist" }, { value: "allowlist", label: "Allowlist" }]} onChange={(workflowWriteMode) => data.change((cur) => ({ ...cur, workflowWriteMode }))} />
      <Field theme={theme} label="Repositories" value={config.workflowWriteRepositories.join(", ")} placeholder="owner/repository" hint={config.workflowWriteMode === "denylist" ? "Block listed repositories. Empty blocks none." : "Allow only listed repositories. Empty allows none."} onCommit={(value) => {
        const repos = workflowWriteRepositoriesSchema.safeParse(value.trim() ? value.split(",") : []);
        setWorkflowRepoError(!repos.success);
        if (repos.success) data.change((cur) => ({ ...cur, workflowWriteRepositories: repos.data }));
      }} />
      {workflowRepoError ? <Banner theme={theme} tone="bad" icon="CircleX"><BannerText theme={theme}>Enter exact owner/repository names separated by commas.</BannerText></Banner> : null}
    </Card>
  );
}

function Presets({ theme, config, data }: { theme: Theme; config: Config; data: ConfigData }) {
  return (
    <Card theme={theme}>
      <InfoHeading theme={theme} icon="ShieldHalf" title="Preset" help="A preset replaces default permissions and keeps your repository rules. Full allows every action by default, including generic API writes." />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
        {PRESETS.map((p) => {
          const active = config.policy.preset === p;
          return (
            <TooltipPressable key={p} help={PRESET_INFO[p].hint} accessibilityRole="radio" accessibilityState={{ selected: active }} accessibilityLabel={PRESET_INFO[p].label} onPress={() => data.change((c) => ({ ...c, policy: presetPolicy(p, c.policy.rules) }))} style={{ flexGrow: 1, flexBasis: 220, padding: 12, borderRadius: 12, borderWidth: 2, borderColor: active ? theme.colors.accent : theme.colors.border, backgroundColor: active ? withAlpha(theme.colors.accent, 0.1) : theme.colors.surface0 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Icon name={p === "read_only" ? "Eye" : p === "pr_workflow" ? "GitPullRequest" : "ShieldOff"} size={15} color={active ? theme.colors.accent : theme.colors.foregroundMuted} />
                <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", flex: 1 }}>{PRESET_INFO[p].label}</Text>
                {p === "full" ? <Pill theme={theme} label="Default" /> : null}
              </View>
            </TooltipPressable>
          );
        })}
      </View>
      {config.policy.preset === "custom" ? <Pill theme={theme} label="Custom defaults" tone="info" icon="SlidersHorizontal" /> : null}
    </Card>
  );
}

function Defaults({ theme, config, data }: { theme: Theme; config: Config; data: ConfigData }) {
  const set = (allowed: string[]) => data.change((c) => withPolicy(c, { ...c.policy, defaultAllow: ACTIONS.filter((a) => allowed.includes(a)) }));
  return (
    <Card theme={theme}>
      <InfoHeading theme={theme} icon="ListChecks" title="Default permissions" help="Checked actions are allowed for permitted owners when no repository rule matches. Changes here can create a custom preset." />
      <MultiSelect
        theme={theme}
        label="Allowed by default"
        options={ACTIONS.map((a) => ({ value: a, label: ACTION_INFO[a].label, hint: `${ACTION_INFO[a].hint} (${ACTION_INFO[a].risk} risk)` }))}
        selected={[...config.policy.defaultAllow]}
        onChange={set}
        summary={(s) => (s.length === 0 ? "Nothing allowed" : `${s.length} of ${ACTIONS.length} allowed`)}
      />
    </Card>
  );
}

function RuleEditor({ theme, rule, index, onChange, onDelete, repoChoices, repoLoading, repoNote }: { theme: Theme; rule: Rule; index: number; onChange(next: Rule): void; onDelete(): void; repoChoices: string[]; repoLoading: boolean; repoNote?: string }) {
  const color = toneColor(theme, rule.effect === "deny" ? "bad" : "good");
  return (
    <View style={{ gap: 10, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: withAlpha(color, 0.5), backgroundColor: withAlpha(color, 0.06) }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "700" }}>#{index + 1}</Text>
        <Segmented<"allow" | "deny"> theme={theme} value={rule.effect} onChange={(effect) => onChange({ ...rule, effect })} options={[{ value: "allow", label: "Allow", icon: "Check" }, { value: "deny", label: "Deny", icon: "Ban" }]} />
        <View style={{ flex: 1 }} />
        <Button theme={theme} kind="ghost" icon="Trash2" label="Delete" onPress={onDelete} />
      </View>
      <MultiSelect
        theme={theme}
        label="Repositories"
        options={[{ value: "*", label: "Every repository (*)" }, ...repoChoices.map((r) => ({ value: r, label: r }))]}
        selected={rule.repos}
        onChange={(repos) => onChange({ ...rule, repos: repos.length ? repos : ["*"] })}
        exclusive="*"
        allowCustom
        customPlaceholder="Type a pattern such as acme/* or acme/web-*"
        summary={(s) => summarize(s, { none: "Every repository (*)", exclusive: "*", all: "Every repository (*)" })}
        loading={repoLoading}
        note={repoNote}
      />
      <MultiSelect
        theme={theme}
        label="Actions"
        options={[{ value: "*", label: "All actions (*)" }, ...ACTIONS.map((a) => ({ value: a, label: ACTION_INFO[a].label, hint: ACTION_INFO[a].hint }))]}
        selected={rule.actions}
        onChange={(actions) => onChange({ ...rule, actions: (actions.length ? actions : ["read"]) as Rule["actions"] })}
        exclusive="*"
        summary={(s) => summarize(s.map((a) => (a === "*" || !(a in ACTION_INFO) ? a : ACTION_INFO[a as Action].label)), { none: "No action", exclusive: "*", all: "All actions (*)" })}
      />
      <Field theme={theme} label="Reason" value={rule.reason} onCommit={(reason) => onChange({ ...rule, reason })} placeholder="e.g. prod is merged by humans only" />
    </View>
  );
}

function Rules({ theme, config, data }: { theme: Theme; config: Config; data: ConfigData }) {
  const setRules = (rules: Rule[]) => data.change((c) => ({ ...c, policy: { ...c.policy, rules } }));
  const found = useRepoChoices(`${config.activeSource}|${config.allowedOwners.join(",")}`);
  const repoNote = found.errors.length ? `Some repositories could not be listed (${found.errors[0]}). You can still type a pattern.` : undefined;
  const add = (effect: "allow" | "deny") => setRules([...config.policy.rules, { id: `rule-${Date.now().toString(36)}`, effect, repos: ["*"], actions: effect === "deny" ? ["merge", "delete_branch", "force_push"] : ["comment"], reason: "" }]);
  return (
    <Card theme={theme}>
      <InfoHeading theme={theme} icon="ListFilter" title="Rules per repository" help="Deny rules take priority over allow rules. Otherwise, default permissions apply. Enter a pattern such as owner/* to match multiple repositories. Agents see your reason when a rule denies access." />
      {config.policy.rules.length === 0 ? <Muted theme={theme}>No repository rules.</Muted> : null}
      {config.policy.rules.map((rule, i) => (
        <RuleEditor key={rule.id} theme={theme} repoChoices={found.repos} repoLoading={found.loading} repoNote={repoNote} rule={rule} index={i} onChange={(next) => setRules(config.policy.rules.map((r, j) => (j === i ? next : r)))} onDelete={() => setRules(config.policy.rules.filter((_, j) => j !== i))} />
      ))}
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        <Button theme={theme} icon="Plus" label="Add allow rule" onPress={() => add("allow")} />
        <Button theme={theme} icon="Ban" label="Add deny rule" onPress={() => add("deny")} />
      </View>
    </Card>
  );
}

function DryRun({ theme }: { theme: Theme }) {
  const run = useRpc(dryRunRpc);
  const [kind, setKind] = useState<"rest" | "graphql">("rest");
  const [method, setMethod] = useState("GET");
  const [path, setPath] = useState("/repos/acme/web/pulls");
  const [query, setQuery] = useState("query { repository(owner: \"acme\", name: \"web\") { id } }");
  const [repo, setRepo] = useState("acme/web");
  const test = useMutation({ mutationFn: () => run({ kind, method, path, query, repo }) });
  const r = test.data;
  return (
    <Card theme={theme}>
      <InfoHeading theme={theme} icon="FlaskConical" title="Test this call" help="Preview how the policy handles a REST or GraphQL request without contacting GitHub." />
      <Segmented<"rest" | "graphql"> theme={theme} value={kind} onChange={setKind} options={[{ value: "rest", label: "REST" }, { value: "graphql", label: "GraphQL" }]} />
      {kind === "rest" ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <Field theme={theme} label="Method" value={method} onCommit={(t) => setMethod(t.toUpperCase())} width={110} mono />
          <Field theme={theme} label="Path" value={path} onCommit={setPath} mono placeholder="/repos/owner/name/pulls/1/merge" />
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          <Field theme={theme} label="Repository" value={repo} onCommit={setRepo} placeholder="owner/name" />
          <Field theme={theme} label="Query" value={query} onCommit={setQuery} multiline mono />
        </View>
      )}
      <View style={{ flexDirection: "row" }}><Button theme={theme} kind="primary" icon="Play" label="Test" busy={test.isPending} onPress={() => test.mutate()} /></View>
      {r ? (
        <Banner theme={theme} tone={r.allowed ? "good" : "bad"} icon={r.allowed ? "CircleCheck" : "ShieldX"}>
          <BannerText theme={theme} strong>{r.allowed ? "Allowed" : "Denied"}{r.repo ? ` on ${r.repo}` : ""}</BannerText>
          <BannerText theme={theme}>Needs: {r.actions.map((a) => ACTION_INFO[a].label).join(" + ") || "nothing"}{r.rule ? ` · decided by ${r.rule}` : ""}</BannerText>
          {!r.allowed ? <BannerText theme={theme}>{r.message}</BannerText> : null}
        </Banner>
      ) : null}
    </Card>
  );
}

export function PolicyTab({ theme, data }: { theme: Theme; data: ConfigData }) {
  const { config } = data;
  if (!config) return <Muted theme={theme}>{data.error ? `Could not load: ${data.error.message}` : "Loading…"}</Muted>;
  return (
    <View style={{ gap: 16 }}>
      <Owners theme={theme} config={config} data={data} apps={data.apps?.length ?? 0} />
      <Presets theme={theme} config={config} data={data} />
      <Defaults theme={theme} config={config} data={data} />
      <Rules theme={theme} config={config} data={data} />
      <WorkflowWrites theme={theme} config={config} data={data} />
      <DryRun theme={theme} />
      <Card theme={theme}>
        <Heading theme={theme} icon="Settings2" title="Behaviour" />
        <InfoRow theme={theme} title="Forbid direct use of gh, curl and raw GitHub" help="Adds guidance to agent instructions and GitHub tool descriptions. New sessions can still use gh and Git through the Client API. This setting alone does not block commands.">
          <Toggle
            theme={theme}
            value={config.forbidRawGithub}
            onChange={(v) => data.change((c) => ({ ...c, forbidRawGithub: v }))}
            label="Forbid direct use of gh, curl and raw GitHub"
          />
        </InfoRow>
        <InfoRow theme={theme} title="Block gh/curl commands (hard)" help="Rejects permission requests for gh and for curl or wget targeting GitHub. Auto-approved commands, scripts and dynamically built commands can bypass this check. Use network controls for stricter enforcement.">
          <Toggle
            theme={theme}
            value={config.blockRawGithub}
            onChange={(v) => data.change((c) => ({ ...c, blockRawGithub: v }))}
            label="Block gh/curl commands (hard)"
          />
        </InfoRow>
        {behaviourWarnings(config).map((w) => (
          <Banner key={w} theme={theme} tone="warn" icon="TriangleAlert">
            <BannerText theme={theme}>
              {w === "clientApiOff"
                ? "Enable the Client API in Auth to route gh and Git pushes through the proxy."
                : "Automatic setup is off. Configure the proxy URL and Git helper manually or enable Use in new agent sessions in Auth."}
            </BannerText>
          </Banner>
        ))}
        <InfoRow theme={theme} title="Cache TTL (seconds)" help="Set a value from 0 to 3600 seconds. The proxy reuses cached reads during this time, then checks GitHub for changes. Zero checks every request.">
          <Field
            theme={theme}
            label="Cache TTL (seconds)"
            value={String(config.cacheTtlSeconds)}
            onCommit={(t) => {
              const n = Math.round(Number(t));
              if (Number.isFinite(n) && n >= 0 && n <= 3600) data.change((c) => ({ ...c, cacheTtlSeconds: n }));
            }}
            width={160}
          />
        </InfoRow>
      </Card>
    </View>
  );
}
