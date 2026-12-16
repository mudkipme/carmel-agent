import { createContext } from "react";

/** Views stay plain code wherever this is absent: user messages, files, and agents without the setting. */
export const GenerativeUiContext = createContext<{
  streaming: boolean;
  onSuggestMessage?: (text: string) => void;
} | null>(null);
