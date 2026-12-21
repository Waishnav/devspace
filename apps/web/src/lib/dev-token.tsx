import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

const STORAGE_KEY = "devspace_dev_token";

interface DevTokenContextValue {
  readonly devToken: string;
  /** False until the saved token has been read from localStorage. */
  readonly ready: boolean;
  readonly setDevToken: (token: string) => void;
}

const DevTokenContext = createContext<DevTokenContextValue>({
  devToken: "",
  ready: false,
  setDevToken: () => {},
});

export function DevTokenProvider(props: { readonly children: ReactNode }) {
  const [devToken, setDevTokenState] = useState("");
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const saved = globalThis.localStorage.getItem(STORAGE_KEY) ?? "";

    if (saved.length > 0) {
      setDevTokenState(saved);
    }

    setReady(true);
  }, []);

  const setDevToken = (token: string): void => {
    setDevTokenState(token);
    globalThis.localStorage.setItem(STORAGE_KEY, token);
  };

  return (
    <DevTokenContext.Provider value={{ devToken, ready, setDevToken }}>
      {props.children}
    </DevTokenContext.Provider>
  );
}

export function useDevToken(): DevTokenContextValue {
  return useContext(DevTokenContext);
}
