import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { isLoopbackAddress, type Config } from "../shared/config";
import { clock, gitLeftAlone } from "./format";
import { Banner, BannerText, Button, Card, Field, InfoHeading, Muted, Pill, Stat, Toggle, type Theme } from "./ui-kit";
import { useClientApi, type useConfigData } from "./data";

type ConfigData = ReturnType<typeof useConfigData>;

/** The bearer token: set or not, generate (shown once) or remove. */
function TokenRow({ theme, api }: { theme: Theme; api: ReturnType<typeof useClientApi> }) {
  const [shown, setShown] = useState("");
  const run = (action: "generate" | "clear") => api.setToken.mutate(action, { onSuccess: (r) => setShown(r.token) });
  const set = api.status?.tokenSet ?? false;
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Icon name="KeyRound" size={15} color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>Bearer token</Text>
        <Pill theme={theme} label={set ? "Set" : "Not set"} tone={set ? "good" : "neutral"} />
        <Button theme={theme} icon="Dices" label={set ? "Regenerate" : "Generate"} busy={api.setToken.isPending} onPress={() => run("generate")} />
        {set ? <Button theme={theme} kind="ghost" label="Remove" onPress={() => run("clear")} /> : null}
      </View>
      {shown ? (
        <Banner theme={theme} tone="info" icon="KeyRound">
          <BannerText theme={theme} strong>Copy this token now. It appears only once. Restart existing agent sessions to use it.</BannerText>
          <Text selectable style={{ color: theme.colors.foreground, fontSize: 12, fontFamily: "monospace" }}>{shown}</Text>
          <Button theme={theme} kind="ghost" label="Hide" onPress={() => setShown("")} />
        </Banner>
      ) : null}
    </View>
  );
}

/** The optional client API: the `gh` shim and git credential helper endpoint. Off by default, its own port, loopback by default. */
export function ClientApiCard({ theme, config, data }: { theme: Theme; config: Config; data: ConfigData }) {
  const api = useClientApi();
  const status = api.status;
  const c = config.clientApi;
  const set = (patch: Partial<Config["clientApi"]>) => data.change((cur) => ({ ...cur, clientApi: { ...cur.clientApi, ...patch } }));
  const exposed = !isLoopbackAddress(c.bind);
  const k = status?.counters;
  const [width, setWidth] = useState(0);
  const inline = width >= 540;
  const wide = width >= 1060;
  const pair = { flexDirection: inline ? "row" : "column", alignItems: inline ? "center" : "stretch", gap: 12 } as const;
  const [details, setDetails] = useState(false);
  return (
    <Card theme={theme}>
      <InfoHeading theme={theme} icon="Terminal" title="Client API (gh and git)" help="New sessions can receive GH_PROXY_URL and GH_PROXY_TOKEN automatically. Git credentials require a GitHub App. For pushes, allow Write file and Create branch in Policy. Restart sessions after token changes." />
      <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)} style={{ flexDirection: wide ? "row" : "column", gap: 12 }}>
        <View style={[pair, wide && { flex: 5 }]}>
          <View style={inline && c.enabled ? { flex: 2 } : undefined}>
            <Toggle theme={theme} value={c.enabled} onChange={(v) => set({ enabled: v })} label="Serve the client API" />
          </View>
          {c.enabled ? (
            <View style={[{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 8 }, inline && { flex: 3 }]}>
              <Text selectable style={{ color: theme.colors.foreground, flexShrink: 1, textAlign: "right", fontSize: 13, fontFamily: "monospace" }}>{status?.url ?? `http://${c.bind}:${c.port}`}</Text>
              <Pill theme={theme} label={status?.listening ? "Listening" : "Not listening"} tone={status?.listening ? "good" : "warn"} />
            </View>
          ) : null}
        </View>
        {c.enabled ? (
          <View style={[pair, wide && { flex: 6 }]}>
            <View style={inline ? { flex: 5 } : undefined}>
              <Toggle theme={theme} value={c.injectEnv} onChange={(v) => set({ injectEnv: v })} label="Use in new agent sessions" hint={gitLeftAlone(c.injectEnv, status) ? "gh only. Add a GitHub App for Git credentials." : undefined} />
            </View>
            <View style={inline ? { flex: 6 } : undefined}>
              <TokenRow theme={theme} api={api} />
            </View>
          </View>
        ) : null}
      </View>
      {c.enabled ? (
        <View style={{ gap: 12 }}>
          {exposed ? <Banner theme={theme} tone="warn" icon="TriangleAlert"><BannerText theme={theme} strong>{`Remote access on ${c.bind} requires a token.`}</BannerText><BannerText theme={theme}>Keep this port private. Anyone with the token and network access can use your GitHub permissions within policy.</BannerText></Banner> : null}
          {status?.error ? <Banner theme={theme} tone="bad" icon="CircleX"><BannerText theme={theme}>{`The client API could not start: ${status.error}`}</BannerText></Banner> : null}
          {c.injectEnv && status && !status.helperFound ? <Banner theme={theme} tone="warn" icon="TriangleAlert"><BannerText theme={theme}>The git credential helper could not be written to the plugin data directory{status.helperError ? ` (${status.helperError})` : ""}, so only GH_PROXY_URL and GH_PROXY_TOKEN are set: git push will not use it.</BannerText></Banner> : null}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: details }}
            onPress={() => setDetails((open) => !open)}
            style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 8 }}
          >
            <Icon name={details ? "ChevronDown" : "ChevronRight"} size={16} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>Network and activity</Text>
          </Pressable>
          {details ? (
            <View style={{ gap: 10 }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                <Field theme={theme} label="Port" value={String(c.port)} onCommit={(t) => { const n = Number(t); if (Number.isInteger(n) && n >= 1 && n <= 65535) set({ port: n }); }} placeholder="8788" />
                <Field theme={theme} label="Bind address" value={c.bind} onCommit={(t) => { if (t.trim()) set({ bind: t.trim() }); }} placeholder="127.0.0.1" hint="127.0.0.1 keeps access local. Remote access requires a token." />
              </View>
              <Muted theme={theme}>{status?.lastRequestAt ? `Last request ${clock(status.lastRequestAt)}` : "No request yet"}</Muted>
              {k ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                  <Stat theme={theme} label="Requests" value={String(k.requests)} tone="good" />
                  <Stat theme={theme} label="Denied by policy" value={String(k.denied)} tone={k.denied ? "warn" : "neutral"} />
                  <Stat theme={theme} label="Unauthorized" value={String(k.unauthorized)} tone={k.unauthorized ? "warn" : "neutral"} />
                  <Stat theme={theme} label="Git credentials" value={String(k.gitCredentials)} />
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </Card>
  );
}
