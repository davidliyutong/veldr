interface NodeTraffic {
  transfers: number;
  paramsBytes: number;
  uploads: number;
  downloads: number;
  forward: number;
  terminalStreams: number;
  terminalBytes: number;
  extensionChunks: number;
  extensionBytes: number;
}

export interface WorkspaceReport {
  state: 'ready' | 'starting' | 'paused';
  pid: number;
  workspace: number | null;
  bindings: number;
  machines: number;
  nodes?: Array<{ id: number; transport: 'yamux' | 'quic'; traffic: NodeTraffic | null }>;
  sessions: Array<
    import('../proto/hublink/mux.ts').MuxStats & {
      peakSessionBytes: number;
      peakStreamBytes: number;
      maxSessionBytes: number;
      maxStreamBytes: number;
    }
  >;
  traffic: Record<string, number>;
}
