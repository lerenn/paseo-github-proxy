// The embedding host supplies this owner independently of the SDK agent context.
export type ReadScope = Readonly<{
  caller: string;
  generation: string;
  appId: string;
  installationId: string;
  expires: number;
}>;
export type ReadInput = Readonly<{
  kind: "rest";
  method: "GET";
  path: string;
  params: Readonly<Record<string, string | number>>;
}>;
export type ReadBinding<S extends ReadScope = ReadScope> = Readonly<{
  scope: S;
  id: string;
  tool: "github_api";
  request: string;
}>;
export type ReadReceipt<S extends ReadScope = ReadScope> = S &
  Readonly<{
    id: string;
    tool: "github_api";
    request: string;
    sha256: string;
    status: 200;
    fresh: true;
    appOnly: true;
    complete: true;
    unpaginated: true;
    preClip: true;
  }>;
export type ReadPort<S extends ReadScope = ReadScope> = Readonly<{
  signal: AbortSignal;
  invoke(name: string, scope: S, input: ReadInput): Promise<Readonly<{ bytes: Uint8Array; receipt: ReadReceipt<S> }>>;
  github_api(scope: S, input: ReadInput): Promise<Readonly<{ bytes: Uint8Array; receipt: ReadReceipt<S> }>>;
}>;
export type ProxyOwner<S extends ReadScope = ReadScope> = Readonly<{
  // Resolve a precommitted, uniquely assigned read from trusted owner state.
  // A caller-supplied scope or input is never sufficient. No claim is created here.
  committed(scope: S, input: ReadInput): ReadBinding<S> | undefined;
  current(binding: ReadBinding<S>): boolean;
  witness(binding: ReadBinding<S>, receipt: ReadReceipt<S>): boolean;
  refuse(binding: ReadBinding<S>): void;
  bind(port: ReadPort<S>): () => void;
}>;
