import { defineConfig } from '@neon/config/v1';

// 每个分支自带 Postgres，访客会话由应用管理。
export default defineConfig({ auth: false });
