declare module '#imports' {
  export function useRuntimeConfig(): { public: Record<string, unknown> }
}

declare module '~/utils/fetchUtils' {
  export function getGFetchHeaders(config: Record<string, unknown>): HeadersInit
}
