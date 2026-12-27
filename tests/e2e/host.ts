import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import vue from '@vitejs/plugin-vue';
import { build, normalizePath } from 'vite';
import { WidgetApi } from './widget-api.js';

// Compile the panel in memory. Only the test host substitutes Nuxt's runtime and request helper.
export async function compileWidget() {
  const entry = normalizePath(resolve('tests/e2e/host-entry.js'));
  const result = await build({
    configFile: false,
    envFile: false,
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    logLevel: 'error',
    plugins: [
      vue(),
      {
        name: 'test-host',
        resolveId(id) {
          if (id === '#imports' || id === '~/utils/fetchUtils') return id;
          if (normalizePath(id) === entry) return entry;
        },
        load(id) {
          if (id === '#imports')
            return `
              const config = { public: Object.freeze({ host: 'fixture' }) };
              export const useRuntimeConfig = () => config;
            `;
          if (id === '~/utils/fetchUtils')
            return `
              import { useRuntimeConfig } from '#imports';
              export function getGFetchHeaders(config) {
                if (config !== useRuntimeConfig().public) throw new Error('Expected runtimeConfig.public');
                return new Headers({ 'x-widget-host': config.host });
              }
            `;
          if (id === entry)
            return `
            import { createApp, h, ref } from 'vue';
            import ChatPanel from '../../apps/web/src/components/ChatPanel/index.vue';
            const host = document.querySelector('#widget');
            const visible = ref(false);
            const title = new URLSearchParams(location.search).get('title');
            const close = () => { visible.value = false };
            host.addEventListener('host:mount', () => { visible.value = true });
            host.addEventListener('host:unmount', close);
            createApp({
              render: () => visible.value ? h(ChatPanel, { ...(title && { title }), onClose: close }) : null,
            }).mount(host);
          `;
        },
      },
    ],
    build: { write: false, lib: { entry, formats: ['iife'], name: 'TestHost' } },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  if (!bundle || !('output' in bundle)) throw new Error('Missing widget bundle');
  const files = new Map(
    bundle.output.map(
      (file) => ['/' + file.fileName, file.type === 'chunk' ? file.code : file.source] as const,
    ),
  );
  const head = bundle.output
    .map((file) =>
      file.type === 'chunk'
        ? `<script defer src="/${file.fileName}"></script>`
        : file.fileName.endsWith('.css')
          ? `<link rel="stylesheet" href="/${file.fileName}">`
          : '',
    )
    .join('');
  const html = `<!doctype html><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>:root { --color-primary: #c12033 } body { margin: 13px; color: #18334d }</style>
    ${head}<p id="outside">宿主内容</p><div id="widget"></div>`;
  return { html, files };
}

// A real loopback socket lets the test control each SSE frame and observe client disconnects.
export async function serveWidget({ html, files }: Awaited<ReturnType<typeof compileWidget>>) {
  const api = new WidgetApi();
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/')) return api.handle(request, response, url);
    if (url.pathname === '/')
      return response.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
    if (!files.has(url.pathname)) return response.writeHead(404).end();
    const type = url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript';
    response.writeHead(200, { 'Content-Type': type }).end(files.get(url.pathname));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
  return {
    api,
    url: `http://127.0.0.1:${address.port}`,
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
