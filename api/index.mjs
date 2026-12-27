import { waitUntil } from '@vercel/functions';
import { buildCloudApp } from '../apps/api/dist/cloud/app.js';

const app = buildCloudApp(waitUntil);
const ready = app.ready();

export default async function handler(request, response) {
  await ready;
  const url = new URL(request.url, 'http://localhost');
  const route = url.searchParams.get('__route');
  if (route && ['/api', '/api/index'].includes(url.pathname)) url.pathname = '/api/' + route;
  url.searchParams.delete('__route');
  if (['/api/health/live', '/api/health/ready'].includes(url.pathname))
    url.pathname = url.pathname.slice(4);
  request.url = url.pathname + url.search;
  await new Promise((resolve) => {
    response.once('finish', resolve);
    response.once('close', resolve);
    app.server.emit('request', request, response);
  });
}
