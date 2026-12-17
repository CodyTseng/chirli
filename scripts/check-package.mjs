import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "chirli-package-"));
function run(command, args, cwd = root, env = process.env) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`,
  );
  return result.stdout;
}
try {
  // Stage the publishable package without changing the checkout manifest.
  const staging = join(scratch, "release");
  await mkdir(staging);
  const release = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  delete release.private;
  delete release.scripts;
  delete release.devDependencies;
  for (const file of release.files.filter((file) => !file.startsWith("!"))) {
    await cp(join(root, file), join(staging, file), { recursive: true });
  }
  await writeFile(
    join(staging, "package.json"),
    `${JSON.stringify(release, null, 2)}\n`,
  );

  const output = run(
    "npm",
    ["pack", "--ignore-scripts", "--json", "--pack-destination", scratch],
    staging,
    {
      ...process.env,
      npm_config_cache: join(scratch, "npm-cache"),
      npm_config_offline: "true",
    },
  );
  const [manifest] = JSON.parse(output);
  assert.equal(manifest.name, "chirli");
  const files = manifest.files.map((file) => file.path);
  for (const required of [
    "dist/index.js",
    "dist/blossom.js",
    "dist/attachments.js",
    "dist/announcements.js",
    "dist/commands.js",
    "dist/command-discovery.js",
    "dist/relay-roles.js",
    "dist/index.d.ts",
    "dist/modes.js",
    "dist/inbox.js",
    "dist/signers.js",
    "dist/signer.js",
    "dist/signers/nsec.js",
    "dist/signers/bunker.js",
    "dist/nipcd.js",
    "dist/public-inbox.js",
    "dist/public-thread.js",
    "docs/PUBLIC.md",
    "dist/keys.js",
    "dist/defaults.js",
    "dist/storage.js",
    "dist/storage-sqlite.js",
    "dist/message-storage.js",
    "dist/message-storage-sqlite.js",
    "docs/logo.svg",
    "docs/API.md",
    "docs/TUTORIAL.md",
    "docs/SESSIONS.md",
    "LICENSE",
    "SECURITY.md",
    "CONTRIBUTING.md",
  ]) {
    assert.ok(files.includes(required), `Missing package file: ${required}`);
  }
  for (const file of files) {
    assert.ok(
      /^(dist\/|docs\/logo\.svg$|docs\/(API|TUTORIAL|SIGNERS|RECOVERY|NIP-CD|INTEROPERABILITY|KEYS|STORAGE|SESSIONS|RELAYS|ACCESS|PUBLIC)\.md$|package\.json$|README\.md$|ARCHITECTURE\.md$|LICENSE$|SECURITY\.md$|CONTRIBUTING\.md$)/.test(
        file,
      ),
      `Unexpected package file: ${file}`,
    );
    assert.ok(
      !/(^|\/)(examples|test|fixtures|node_modules|\.git)(\/|$)|\.sqlite|\.db$|\.env|\.identity\.json$|\.tgz$/.test(
        file,
      ),
      `Forbidden package file: ${file}`,
    );
  }
  const tarball = join(scratch, manifest.filename);
  run("tar", ["-xzf", tarball, "-C", scratch]);
  const consumer = join(scratch, "consumer"),
    modules = join(consumer, "node_modules");
  await mkdir(modules, { recursive: true });
  const packed = join(modules, "chirli");
  await rename(join(scratch, "package"), packed);
  const packedManifest = JSON.parse(
    await readFile(join(packed, "package.json"), "utf8"),
  );
  for (const key of ["private", "scripts", "devDependencies"])
    assert.ok(
      !Object.hasOwn(packedManifest, key),
      `Unexpected manifest field: ${key}`,
    );
  assert.ok(!Object.hasOwn(packedManifest.dependencies, "qrcode-generator"));
  assert.deepEqual(
    await readFile(join(packed, "LICENSE")),
    await readFile(join(root, "LICENSE")),
  );
  // Use the already installed, locked dependencies. No registry access or pretend clean install.
  for (const dependency of ["zod", "nostr-tools", "ws", "@types"]) {
    await symlink(
      join(root, "node_modules", dependency),
      join(modules, dependency),
      "dir",
    );
  }
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({ type: "module", private: true }),
  );
  await writeFile(
    join(consumer, "consumer.mjs"),
    `
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import {z} from 'zod';
import { allowlist as inboundAllowlist, Bot, nsecSigner, bunkerSigner, generateSecretKey } from 'chirli';
import * as chirli from 'chirli';
assert.equal('Client' in chirli, false);
assert.equal('requestTiming' in chirli, false);
const wire = {
  query: async () => [], publish: async () => {},
  subscribe: () => ({ready: Promise.resolve(),close(){}}),close(){},
};
const defaultSigner = nsecSigner(generateSecretKey());
const defaultBot = new Bot({signer: defaultSigner, transport: wire});
await defaultBot.start();
await defaultBot.close();
await defaultSigner.close();
assert.ok(statSync('chirli.sqlite').isFile());
for (const mode of ['nip4e', 'nip17']) {
  const signer = nsecSigner(generateSecretKey());
  const relays = ['ws://unused.invalid'];
  const bot = new Bot({mode, signer, database:':memory:', transport:wire, dm:true});
  assert.equal('observe' in bot, false);
  assert.equal('announce' in bot, false);
  assert.equal('syncCommands' in bot, false);
  assert.throws(() => bot.command({command:'legacy'}, () => {}, {authorize: () => false}), TypeError);
  assert.deepEqual(bot.getCommandDefinitions(), []);
  assert.equal('rotateEncryptionKey' in bot, false);
  assert.equal('encryptionKeys' in bot, false);
  assert.equal(bot.subscribe({relays,filters:[{kinds:[1]}]}),bot);
  bot.use(inboundAllowlist([]));
  bot.command({command:'ping',scopes:['kind:14'],args:z.object({text:z.string().optional().meta({label:'Text',nipcdType:'text'})})}, async ctx => { await ctx.reply('pong'); });
  await bot.start();
  assert.equal(bot.mode,mode);
  assert.equal(bot.pubkey.length,64);
  assert.equal(bot.dmHistory(bot.pubkey).coverage,'local-only');
  await bot.close();
  await signer.close();
}
assert.throws(()=>bunkerSigner('invalid',{clientSecret:generateSecretKey()}),/Invalid bunker/);
await assert.rejects(import('chirli/src/client.js'), {code:'ERR_PACKAGE_PATH_NOT_EXPORTED'});
`,
  );
  run(process.execPath, ["consumer.mjs"], consumer);
  await writeFile(
    join(consumer, "consumer.ts"),
    `
import {z} from 'zod';
import { allowlist as inboundAllowlist, Bot, nsecSigner, generateSecretKey, type Context, type ProtocolMode, type Transport, type HistoryPage, type ThreadResult, type HistorySyncResult, type Signer, type ReplyFileOptions, type SendFileOptions, type UploadFileOptions, type UploadFileResult, type SendResult, type BotCommandDefinition, sqliteMessageStorage, type MessageStorage, DEFAULT_DM_RELAYS, RelayError, type RelayErrorCode, type MetadataCacheOptions } from 'chirli';
const metadataCache:MetadataCacheOptions={ttlMs:600000,negativeTtlMs:30000,maxStaleMs:86400000,maxEntries:512};
const sendFileOptions: SendFileOptions = {name:'report.pdf',mimeType:'application/pdf'};
const sendFile = (bot: Bot, peer: string): Promise<SendResult> =>
  bot.sendFile(peer, new Uint8Array([1]), sendFileOptions);
const uploadOptions: UploadFileOptions = {mimeType:'image/png'};
const uploadFile = (bot: Bot): Promise<UploadFileResult> =>
  bot.uploadFile(new Uint8Array([1]), uploadOptions);
const replyOptions: ReplyFileOptions = {mimeType:'image/png'};
const replyFile = (bot: Bot, ctx: Context): [Promise<SendResult>, Promise<SendResult>] => [
  ctx.replyFile(new Uint8Array([1]), replyOptions),
  bot.replyFile(ctx.input.event, new Uint8Array([1]), replyOptions),
];
const relayCode:RelayErrorCode='RELAY_CONNECT_TIMEOUT';
const safeError=new RelayError('Relay connection timeout',{relay:'wss://relay.invalid/private?token=hidden',operation:'connect',code:relayCode});
const defaults:readonly string[]=DEFAULT_DM_RELAYS;
const noKey=new Bot({signer:nsecSigner(generateSecretKey()),dm:true,database:':memory:'});
const mode: ProtocolMode = 'nip17';
const bot = new Bot<{count:number}>({mode, signer:nsecSigner(generateSecretKey()), database:':memory:', storageKey:generateSecretKey(), relays:['ws://unused.invalid']});
bot.use(inboundAllowlist([]));
bot.command({command:'ping',scopes:['kind:14'],args:z.object({text:z.string().optional().meta({label:'Text',nipcdType:'text'})})}, async (ctx, { text }) => {const count = await ctx.session.getItem('count') ?? 0; ctx.session.setItem('count', count + (text?.length ?? 1));const result:ThreadResult=await ctx.thread({limit:2});await ctx.react();await ctx.reply(String(result.entries.length));});
const page: HistoryPage = bot.dmHistory(bot.pubkey);
const messageStorage:MessageStorage={insert(){return true;},query(){return [];},updateState(){}};
const custom=new Bot({signer:nsecSigner(generateSecretKey()),database:':memory:',messageStorage});await custom.close();
const sqliteMessages=sqliteMessageStorage(':memory:');
const sqliteClient=new Bot({signer:nsecSigner(generateSecretKey()),database:':memory:',messageStorage:sqliteMessages});await sqliteClient.close();sqliteMessages.close();
const definition={command:'typed',scopes:['kind:14'],title:'Typed',description:'Type consumer only',args:z.object({n:z.bigint().meta({label:'N'})})} as const satisfies BotCommandDefinition;
bot.command(definition, async (ctx, { n }) => { await ctx.reply(String(n + 1n)); });
// @ts-expect-error Command registration accepts only a definition and handler.
bot.command(definition, () => {}, {authorize: () => true});
// @ts-expect-error The Bot manages command announcements automatically.
bot.syncCommands();
const recover: () => Promise<HistorySyncResult[]> = () => bot.syncHistory();
`,
  );
  run(
    process.execPath,
    [
      join(root, "node_modules/typescript/bin/tsc"),
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "--target",
      "ES2023",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--types",
      "node",
      "consumer.ts",
    ],
    consumer,
  );
  // Run checkout examples as consumer code so their imports resolve to the packed SDK.
  const compiledExamples = join(consumer, "examples");
  await cp(join(root, "dist", "examples"), compiledExamples, {
    recursive: true,
  });
  for (const name of [
    "shopping",
    "commands",
    "history",
    "session",
    "ai-handler",
    "protocol-modes",
    "signers",
    "nipcd",
    "interop",
    "storage",
    "allowlist",
    "public",
    "async-reply",
  ]) {
    run(process.execPath, [join(compiledExamples, `${name}.js`)], consumer);
  }
  for (const name of ["setup", "commands", "echo", "session", "notes"])
    run(
      process.execPath,
      [join(compiledExamples, "live", `${name}.js`), "--help"],
      consumer,
      { PATH: process.env.PATH ?? "", NODE_NO_WARNINGS: "1" },
    );
  console.log(
    `Package check passed: chirli@${manifest.version}; ${files.length} files; ESM exports, TypeScript consumer, 13 checkout demos and 5 live CLI help checks against the packed SDK.`,
  );
  if (process.argv.includes("--write")) {
    await cp(tarball, join(process.cwd(), manifest.filename));
    console.log(`Wrote ${manifest.filename}`);
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
