#!/usr/bin/env node
/**
 * 用 Playwright 打开 ChatGPT 网页版，通过 refresh_token 自动建立会话。
 *
 * 用法：
 *   npx playwright install chromium   # 首次需要
 *   node tools/open-chatgpt-web.mjs <auth.json 路径>
 */

import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';

const authPath = process.argv[2];
if (!authPath) {
  console.error('用法: node tools/open-chatgpt-web.mjs <auth.json 或 sub2api.json>');
  process.exit(1);
}

// ── 解析输入（支持 codex auth.json 和 sub2api 两种格式） ──
const raw = JSON.parse(readFileSync(resolve(authPath), 'utf-8'));
let accessToken, refreshToken, idToken, accountId, email;

if (raw.tokens) {
  // Codex auth.json 格式
  accessToken  = raw.tokens.access_token;
  refreshToken = raw.tokens.refresh_token;
  idToken      = raw.tokens.id_token;
  accountId    = raw.tokens.account_id;
} else if (raw.accounts) {
  // sub2api 格式
  const cred   = raw.accounts[0].credentials;
  accessToken  = cred.access_token;
  refreshToken = cred.refresh_token;
  idToken      = cred.id_token;
  accountId    = cred.chatgpt_account_id;
  email        = cred.email;
}

if (!refreshToken) {
  console.error('❌ 未找到 refresh_token，无法建立会话');
  process.exit(1);
}

// ── Step 1: 用 refresh_token 换取最新 access_token ──
console.log('🔄 正在用 refresh_token 换取新 token …');
const tokenResp = await fetch('https://auth.openai.com/oauth/token', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    grant_type: 'refresh_token',
    client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
    refresh_token: refreshToken,
  }),
});

if (!tokenResp.ok) {
  console.error('❌ Token 刷新失败:', tokenResp.status, await tokenResp.text());
  process.exit(1);
}

const tokens = await tokenResp.json();
accessToken = tokens.access_token || accessToken;
console.log('✅ 获取到新 access_token');

// ── Step 2: 用 Playwright 打开浏览器 ──
const profileDir = resolve(homedir(), '.chatgpt-playwright-profile');
console.log(`🌐 正在启动浏览器 (profile: ${profileDir}) …`);

const context = await chromium.launchPersistentContext(profileDir, {
  headless: false,
  viewport: { width: 1320, height: 860 },
  args: ['--disable-blink-features=AutomationControlled'],
});

const page = context.pages()[0] || await context.newPage();

// ── Step 3: 网络层拦截 ──
const sessionPayload = JSON.stringify({
  accessToken,
  user: { id: accountId, email: email || '', image: null, name: '' },
  expires: new Date(Date.now() + 86400_000).toISOString(),
});

await page.route('**/api/auth/session', (route) => {
  route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: sessionPayload,
  });
});

await page.route('**/backend-api/**', (route) => {
  const headers = { ...route.request().headers(), authorization: `Bearer ${accessToken}` };
  route.continue({ headers });
});

// 拦截重定向到登录页的 302
await page.route('https://chatgpt.com/', async (route) => {
  const resp = await route.fetch();
  if (resp.status() >= 300 && resp.status() < 400) {
    // 服务端重定向到登录页，改为直接返回首页 HTML
    const loginUrl = resp.headers()['location'] || '';
    console.log(`⚠️  服务端重定向到 ${loginUrl}，尝试绕过…`);
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<html><head><meta http-equiv="refresh" content="0;url=https://chatgpt.com/?model=gpt-4o"></head></html>`,
    });
  } else {
    route.fulfill({ response: resp });
  }
});

await page.goto('https://chatgpt.com/');
console.log('✅ 浏览器已打开，如果页面正常加载即可使用');
console.log('   按 Ctrl+C 关闭');

// 保持进程
await new Promise(() => {});
