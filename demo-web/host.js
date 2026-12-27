// 官网由 Nuxt 提供这两个接口。演示页与 API 同源，无需传递业务账号信息。
const config = { public: { locale: 'zh-CN' } };

export function useRuntimeConfig() {
  return config;
}

export function getGFetchHeaders({ locale }) {
  return { 'Accept-Language': locale };
}
