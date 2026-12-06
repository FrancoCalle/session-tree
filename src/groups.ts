/** Kinds of place a Claude process can run in. */
export type PlaceKind = "tmux" | "zellij" | "vscode" | "other" | "background";

export interface Place {
  key: string;
  kind: PlaceKind;
  name: string;
  attached?: boolean;
}
