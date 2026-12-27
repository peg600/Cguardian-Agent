import { readConfig } from '../config.js';
import { loadDemoEnv } from './env.js';
import { buildCloudApp } from './app.js';

loadDemoEnv();
const { host, port } = readConfig();
const app = buildCloudApp((job) => {
  void job;
});
await app.listen({ host, port });
console.info('Demo API listening on port ' + port);
