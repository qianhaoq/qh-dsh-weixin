import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath, mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
const pluginRoot = fileURLToPath(new URL('../../', import.meta.url));
const source = process.env.DSH_SOURCE_DIR;
const bin = process.env.DSH_BIN ?? 'dsh';

const archive = process.env.DSH_PACKAGE;
const receipt = process.env.DSH_COMPAT_RECEIPT;
const compat = process.env.npm_lifecycle_event === 'test:dsh-compat' || receipt !== undefined;
if (compat) assert.ok(archive && receipt && process.env.DSH_BIN && process.env.DSH_VERSION, 'Missing DSH probe inputs');

const passed = new Map();
for (const [kind, plugin] of [['directory', pluginRoot], ...(archive ? [['archive', resolve(archive)]] : [])]) {
  test(`DSH loads the ${kind} and resumes a real Agent through the Messages mock`, { timeout: 90000 }, async t => {
    const host = await exercisePlugin(t, kind, plugin);
    passed.set(kind, host);
  });
}

test.after(async () => {
  if (!compat) return;
  assert.equal(passed.get('directory'), process.env.DSH_VERSION);
  assert.equal(passed.get('archive'), process.env.DSH_VERSION);
  await writeFile(receipt, JSON.stringify({
    host: passed.get('archive'),
    checks: ['directory', 'archive', 'disabled', 'session', 'image', 'retry', 'permissions', 'remove'],
  }), { flag: 'wx' });
});

async function exercisePlugin(t, kind, plugin) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-weixin-integration-')));
  const cleanups = [() => rm(root, { recursive: true, force: true })];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });
  const { startMockLlmServer } = source
    ? await import(pathToFileURL(join(resolve(source), 'packages/test-support/llm-mock-server/lib/index.js')).href)
    : await import('@deepseek-ai/dsh-llm-mock-server');
  const reply = '微信桥接测试回复。'.repeat(20);
  const model = await startMockLlmServer({ sequence: ['success'], repeatLast: true, successText: reply });
  cleanups.push(() => model.close());
  const workspace = join(root, 'workspace'); await mkdir(workspace);
  const env = { ...process.env, DSH_HOME: join(root, 'home'), DSH_AGENTS_HOME: join(root, 'agents'), DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_API_KEY: 'keyless-weixin-fixture', DEEPSEEK_BASE_URL: model.baseURL, NODE_NO_WARNINGS: '1' };
  for (const name of Object.keys(env)) if (/(?:OPENAI|ANTHROPIC|DEEPSEEK_SEARCH).*KEY/u.test(name)) delete env[name];
  const run = args => promisify(execFile)(bin, args, { env, cwd: workspace, timeout: 30000, maxBuffer: 2 ** 20 });
  const version = (await run(['--version'])).stdout.trim();
  const expected = process.env.DSH_VERSION ?? JSON.parse(await readFile(join(pluginRoot, 'package.json'), 'utf8')).engines.dsh;
  assert.equal(version, expected);
  await run(['web', '--dump-config']);
  for (const profile of ['web', 'weixin-login']) await run(['plugin', '--profile', profile, 'add', plugin]);
  const config = (await run(['web', '--dump-config'])).stdout;
  assert.match(config, /id: weixin\s+name: ['"]?@qianhaoq\/qh-dsh-weixin['"]?\s+config:\s+mode: disabled/u);
  const profileRequire = createRequire(join(env.DSH_HOME, 'profiles/web/package.json'));
  const entry = await realpath(profileRequire.resolve('@qianhaoq/qh-dsh-weixin'));
  if (kind === 'archive') assert.ok(entry.startsWith(env.DSH_HOME + sep), 'probe must use the installed tarball');
  env.DSH_WEIXIN_ENTRY = pathToFileURL(entry).href;
  const statusState = join(root, 'status-state'); await mkdir(statusState, { mode: 0o700 });
  await writeFile(join(statusState, 'credentials.json'), JSON.stringify({ version: 1, token: 'fixture-not-live', botId: 'fixture-bot', userId: 'fixture-user', baseUrl: 'https://ilinkai.weixin.qq.com' }), { mode: 0o600 });
  const statusPatch = join(root, 'status.patch.json');
  await writeFile(statusPatch, JSON.stringify([{ id: 'hmr', disabled: true }, { id: 'weixin', config: { mode: 'status', stateDirectory: statusState } }]));
  const statusResult = await run(['--profile', 'weixin-login', '--patch', statusPatch]);
  assert.match(statusResult.stdout, /authenticated; pending=0; unknown=0/u);
  const patch = join(root, 'smoke.patch.json');
  const output = join(root, 'result.json');
  await writeFile(patch, JSON.stringify([
    { id: 'hmr', disabled: true }, { id: 'session-log-deepseek', disabled: true }, { id: 'session-title-llm', disabled: true },
    { insert: [{ id: 'driver-smoke', name: join(pluginRoot, 'tests/fixtures/driver-smoke.mjs'), config: { stateDirectory: join(root, 'state'), workspaceRoot: workspace, outputPath: output } }] },
  ]));
  const child = spawn(bin, ['web', '--patch', patch, '--port', '0', '--no-open'], { env, cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; let result;
  const exited = new Promise(resolve => child.once('exit', (code, signal) => { result = { code, signal }; resolve(result); }));
  cleanups.push(async () => { if (result === undefined) child.kill('SIGKILL'); await exited; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`DSH smoke did not finish: ${logs.replace(/token=[^\s]+/gu, 'token=<redacted>')}`)), 60000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', () => { clearTimeout(timer); reject(new Error('DSH exited before fixture completion.')); });
    const append = chunk => { logs += chunk.toString(); if (logs.includes('weixin-driver-smoke: complete')) { clearTimeout(timer); resolve(); } };
    child.stdout.on('data', append); child.stderr.on('data', append);
  });
  const transcript = JSON.parse(await readFile(output, 'utf8'));
  assert.ifError(transcript.error);
  assert.deepEqual(transcript, { replies: [reply, reply], sessionReused: true, channelContextLogged: true, pipelineReplies: [reply, reply], runtimeSessionReused: true, cursorResumed: true, sessionImageLogged: true, imagePrepared: true, nativeAttachmentReadable: true, permissionPreserved: true, unknownRetried: true });
  assert.equal(model.requests.length, 4, 'unknown delivery retry never resubmits the image task');
  assert.ok(model.requests.some(request => JSON.stringify(request.body).includes('\"type\":\"image\"')), 'provider request contains actual image input');
  assert.ok(JSON.stringify(model.requests[0].body).includes('WeChat ClawBot'));
  assert.ok(model.requests.some(request => JSON.stringify(request.body).includes('微信第一条测试消息')));
  assert.ok(JSON.stringify(model.requests.at(-1).body).includes('流水线第1条测试消息'));
  child.kill('SIGINT');
  const ending = await exited;
  assert.equal(ending.signal, null);
  assert.equal(ending.code, 130);
  assert.equal(existsSync(join(env.DSH_HOME, 'weixin')), false, 'disabled bundle never creates account state');
  for (const profile of ['web', 'weixin-login']) {
    await run(['plugin', '--profile', profile, 'remove', '@qianhaoq/qh-dsh-weixin']);
    const dump = (await run(['--profile', profile, '--dump-config'])).stdout;
    assert.doesNotMatch(dump, /@qianhaoq\/qh-dsh-weixin/u);
  }
  return version;
}
