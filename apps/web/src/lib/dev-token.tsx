import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

const STORAGE_KEY = "devspace_dev_token";

interface DevTokenContextValue {
  readonly devToken: string;
  readonly setDevToken: (token: string) => void;
}

const DevTokenContext = createContext<DevTokenContextValue>({
  devToken: "",
  setDevToken: () => {},
});

export function DevTokenProvider(props: { readonly children: ReactNode }) {
  const [devToken, setDevTokenState] = useState("");

  useEffect(() => {
    const saved = globalThis.localStorage.getItem(STORAGE_KEY) ?? "";

    if (saved.length > 0) {
      setDevTokenState(saved);
    }
  }, []);

  const setDevToken = (token: string): void => {
    setDevTokenState(token);
    globalThis.localStorage.setItem(STORAGE_KEY, token);
  };

  return (
    <DevTokenContext.Provider value={{ devToken, setDevToken }}>
      {props.children}
    </DevTokenContext.Provider>
  );
}

export function useDevToken(): DevTokenContextValue {
  return useContext(DevTokenContext);
}
