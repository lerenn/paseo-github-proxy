import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import type { SourceId } from "../shared/config";
import { sourceCheckRpc } from "../shared/contracts";
import { SOURCE_OPTIONS } from "./format";
import { AppsPanel } from "./apps";
import { Banner, BannerText, Button, Card, InfoHeading, Muted, Pill, Toggle, type Theme } from "./ui-kit";
import { ClientApiCard } from "./clientapi";
import { WebhooksCard } from "./webhooks";
import { type useConfigData } from "./data";

type ConfigData = ReturnType<typeof useConfigData>;

function SourceRow({ theme, option, active, onPick }: { theme: Theme; option: (typeof SOURCE_OPTIONS)[number]; active: boolean; onPick(id: SourceId): void }) {
  return (
    <Pressable accessibilityRole="radio" accessibilityState={{ selected: active }} accessibilityLabel={`Use ${option.title}`} onPress={() => onPick(option.id)} style={{ flexDirection: "row", gap: 10, alignItems: "center", padding: 12, borderRadius: 12, borderWidth: 2, borderColor: active ? theme.colors.accent : theme.colors.border, backgroundColor: theme.colors.surface1 }}>
      <View style={{ width: 18, height: 18, borderRadius: 9, borderWidth: 2, borderColor: active ? theme.colors.accent : theme.colors.foregroundMuted, alignItems: "center", justifyContent: "center" }}>
        {active ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.colors.accent }} /> : null}
      </View>
      <Icon name={option.icon} size={16} color={theme.colors.foreground} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>{option.title}</Text>
        <Muted theme={theme}>{option.text}</Muted>
      </View>
      {active ? <Pill theme={theme} label="Active" tone="info" /> : null}
    </Pressable>
  );
}

function CheckResult({ theme, result }: { theme: Theme; result: { ok: boolean; detail: string; account: string } | undefined }) {
  if (!result) return null;
  return (
    <Banner theme={theme} tone={result.ok ? "good" : "bad"} icon={result.ok ? "CircleCheck" : "CircleX"}>
      <BannerText theme={theme} strong>{result.ok ? (result.account ? `Connected as ${result.account}` : "Connected") : "Not working"}</BannerText>
      <BannerText theme={theme}>{result.detail}</BannerText>
    </Banner>
  );
}

function GhPanel({ theme }: { theme: Theme }) {
  const check = useRpc(sourceCheckRpc);
  const test = useMutation({ mutationFn: () => check({ source: "gh" }) });
  return (
    <View style={{ gap: 12 }}>
      <Muted theme={theme} size={13}>Run gh auth login on the Paseo daemon machine, then check the connection.</Muted>
      <View style={{ flexDirection: "row" }}>
        <Button theme={theme} icon="PlugZap" label="Check gh" busy={test.isPending} onPress={() => test.mutate()} />
      </View>
      {test.error ? <Banner theme={theme} tone="bad" icon="CircleX"><BannerText theme={theme}>{test.error.message}</BannerText></Banner> : null}
      <CheckResult theme={theme} result={test.data} />
    </View>
  );
}

export function AuthTab({ theme, data }: { theme: Theme; data: ConfigData }) {
  const { config, apps } = data;
  if (!config || !apps) return <Muted theme={theme}>{data.error ? `Could not load: ${data.error.message}` : "Loading…"}</Muted>;
  const fallback = config.activeSource === "gh" ? "the GitHub App for the owner" : "the local gh CLI";
  const pick = (id: SourceId) => data.change((c) => ({ ...c, activeSource: id }));
  return (
    <View style={{ gap: 16 }}>
      <Card theme={theme}>
        <InfoHeading theme={theme} icon="KeyRound" title="Credential source" help="The selected source handles GitHub API calls immediately. Set allowed owners and repository permissions in Policy." />
        <View accessibilityRole="radiogroup" style={{ flexDirection: "column", gap: 8 }}>
          {SOURCE_OPTIONS.map((o) => <SourceRow key={o.id} theme={theme} option={o} active={config.activeSource === o.id} onPick={pick} />)}
        </View>
        {config.activeSource === "gh" ? <GhPanel theme={theme} /> : <AppsPanel theme={theme} apps={apps} config={config} data={data} />}
      </Card>
      <Card theme={theme}>
        <InfoHeading theme={theme} icon="ArrowRight" title="Rate limit fallback" help="If the active source runs out of requests, the proxy can use the other source until the limit resets. Both sources must be configured." />
        <Toggle
          theme={theme}
          value={config.fallbackOnRateLimit}
          onChange={(v) => data.change((c) => ({ ...c, fallbackOnRateLimit: v }))}
          label={`Use ${fallback} when rate limited`}
        />
      </Card>
      <WebhooksCard theme={theme} config={config} apps={apps} data={data} />
      <ClientApiCard theme={theme} config={config} data={data} />
    </View>
  );
}
