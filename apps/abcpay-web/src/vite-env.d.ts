/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_BWS_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** Git commit embedded by the web build. Empty when the build had no commit. */
declare const __ABCPAY_COMMIT__: string;
