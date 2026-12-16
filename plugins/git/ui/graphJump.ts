// A commit or stash to show in a repository's graph (Show in Graph from the
// Git panel's history and stashes): the graph pane opened for it selects it
// and scrolls to it once its rows are read, then forgets the request.
import { create } from 'zustand';

export interface GraphJump {
  m: string;
  repo: string;
  hash: string;
}

export const useGraphJump = create<{ jump?: GraphJump }>(() => ({}));

export const requestJump = (jump: GraphJump | undefined) => useGraphJump.setState({ jump });
