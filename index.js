/** @typedef {import('pear-interface')} */
import fs from 'fs';
import path from 'path';
// Node's process, or bare-process under Bare. Only managed sidechannels use it for SIGINT/SIGTERM/SIGHUP, so the
// release path keeps 0.0.11's signal behaviour.
import runtimeProcess from 'process';
import b4a from 'b4a';
import PeerWallet from 'trac-wallet';
import { Peer, Wallet, createConfig as createPeerConfig, ENV as PEER_ENV } from 'trac-peer';
import { MainSettlementBus } from 'trac-msb/src/index.js';
import { createConfig as createMsbConfig, ENV as MSB_ENV } from 'trac-msb/src/config/env.js';
import { ensureTextCodecs } from 'trac-peer/src/textCodec.js';
import { getPearRuntime, ensureTrailingSlash, toArgMap } from 'trac-peer/src/runnerArgs.js';
import { Terminal } from 'trac-peer/src/terminal/index.js';
import SampleProtocol from './contract/protocol.js';
import SampleContract from './contract/contract.js';
import { Timer } from './features/timer/index.js';
import Sidechannel from './features/sidechannel/index.js';
import ScBridge from './features/sc-bridge/index.js';
import { fanOutValidatorSends } from './features/validator-fanout/index.js';
import BlindRelay from './features/blind-relay/index.js';
import { relayConfigFromFlags } from './features/blind-relay/config.js';

const getIntercomRuntime = () => {
  const runtime = getPearRuntime();
  const bareArgv = Array.isArray(globalThis.Bare?.argv) ? globalThis.Bare.argv.slice(2) : null;
  if (!bareArgv || bareArgv.length === 0 || (runtime.argv && runtime.argv.length > 0)) return runtime;
  const storeLabel = bareArgv[0] && !String(bareArgv[0]).startsWith('--') ? String(bareArgv[0]) : null;
  return {
    ...runtime,
    argv: bareArgv,
    storeLabel,
    flags: toArgMap(bareArgv.slice(storeLabel ? 1 : 0)),
  };
};

const { env, storeLabel, flags } = getIntercomRuntime();

const peerStoreNameRaw =
  (flags['peer-store-name'] && String(flags['peer-store-name'])) ||
  env.PEER_STORE_NAME ||
  storeLabel ||
  'peer';

const peerStoresDirectory = ensureTrailingSlash(
  (flags['peer-stores-directory'] && String(flags['peer-stores-directory'])) ||
    env.PEER_STORES_DIRECTORY ||
    'stores/'
);

const msbStoreName =
  (flags['msb-store-name'] && String(flags['msb-store-name'])) ||
  env.MSB_STORE_NAME ||
  `${peerStoreNameRaw}-msb`;

const msbStoresDirectory = ensureTrailingSlash(
  (flags['msb-stores-directory'] && String(flags['msb-stores-directory'])) ||
    env.MSB_STORES_DIRECTORY ||
    'stores/'
);

const subnetChannel =
  (flags['subnet-channel'] && String(flags['subnet-channel'])) ||
  env.SUBNET_CHANNEL ||
  'trac-peer-subnet';

const sidechannelsRaw =
  (flags['sidechannels'] && String(flags['sidechannels'])) ||
  (flags['sidechannel'] && String(flags['sidechannel'])) ||
  env.SIDECHANNELS ||
  '';

const parseBool = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
};

const parseKeyValueList = (raw) => {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((entry) => String(entry || '').trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const idx = entry.indexOf(':');
      const alt = entry.indexOf('=');
      const splitAt = idx >= 0 ? idx : alt;
      if (splitAt <= 0) return null;
      const key = entry.slice(0, splitAt).trim();
      const value = entry.slice(splitAt + 1).trim();
      if (!key || !value) return null;
      return [key, value];
    })
    .filter(Boolean);
};

const parseCsvList = (raw) => {
  if (!raw) return null;
  return String(raw)
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
};

const parseWelcomeValue = (raw) => {
  if (!raw) return null;
  let text = String(raw || '').trim();
  if (!text) return null;
  if (text.startsWith('@')) {
    try {
      const filePath = path.resolve(text.slice(1));
      text = String(fs.readFileSync(filePath, 'utf8') || '').trim();
      if (!text) return null;
    } catch (_e) {
      return null;
    }
  }
  if (text.startsWith('b64:')) text = text.slice(4);
  if (text.startsWith('{')) {
    try {
      return JSON.parse(text);
    } catch (_e) {
      return null;
    }
  }
  try {
    const decoded = b4a.toString(b4a.from(text, 'base64'));
    return JSON.parse(decoded);
  } catch (_e) {}
  return null;
};

// Optional blind relay (off unless --blind-relay or --blind-relay-serve is given): carries encrypted peer traffic
// through a relay peer when two peers cannot connect directly. See features/blind-relay/README.md.
const blindRelayConfig = relayConfigFromFlags({
  ...flags,
  'blind-relay': flags['blind-relay'] ?? env.BLIND_RELAY ?? [],
  'blind-relay-serve': flags['blind-relay-serve'] ?? env.BLIND_RELAY_SERVE,
});

const rawSidechannelOptions = flags['sidechannel-options'] ?? env.SIDECHANNEL_OPTIONS ??
  (globalThis.Bare ? (await import('bare-os')).default.getEnv('SIDECHANNEL_OPTIONS') : undefined);
const selection = rawSidechannelOptions === undefined || rawSidechannelOptions === ''
  ? null : (await import('./features/sidechannel/managed.js')).selectOptions(rawSidechannelOptions);
const SidechannelType = selection ? selection.Type : Sidechannel;
const sidechannelDebugRaw =
  (flags['sidechannel-debug'] && String(flags['sidechannel-debug'])) ||
  env.SIDECHANNEL_DEBUG ||
  '';
const sidechannelDebug = parseBool(sidechannelDebugRaw, false);
const sidechannelQuietRaw =
  (flags['sidechannel-quiet'] && String(flags['sidechannel-quiet'])) ||
  env.SIDECHANNEL_QUIET ||
  '';
const sidechannelQuiet = parseBool(sidechannelQuietRaw, false);
const sidechannelMaxBytesRaw =
  (flags['sidechannel-max-bytes'] && String(flags['sidechannel-max-bytes'])) ||
  env.SIDECHANNEL_MAX_BYTES ||
  '';
const sidechannelMaxBytes = Number.parseInt(sidechannelMaxBytesRaw, 10);
const sidechannelAllowRemoteOpenRaw =
  (flags['sidechannel-allow-remote-open'] && String(flags['sidechannel-allow-remote-open'])) ||
  env.SIDECHANNEL_ALLOW_REMOTE_OPEN ||
  '';
const sidechannelAllowRemoteOpen = parseBool(sidechannelAllowRemoteOpenRaw, true);
const sidechannelAutoJoinRaw =
  (flags['sidechannel-auto-join'] && String(flags['sidechannel-auto-join'])) ||
  env.SIDECHANNEL_AUTO_JOIN ||
  '';
const sidechannelAutoJoin = parseBool(sidechannelAutoJoinRaw, false);
const sidechannelPowRaw =
  (flags['sidechannel-pow'] && String(flags['sidechannel-pow'])) ||
  env.SIDECHANNEL_POW ||
  '';
const sidechannelPowEnabled = parseBool(sidechannelPowRaw, true);
const sidechannelPowDifficultyRaw =
  (flags['sidechannel-pow-difficulty'] && String(flags['sidechannel-pow-difficulty'])) ||
  env.SIDECHANNEL_POW_DIFFICULTY ||
  '12';
const sidechannelPowDifficulty = Number.parseInt(sidechannelPowDifficultyRaw, 10);
const sidechannelPowEntryRaw =
  (flags['sidechannel-pow-entry'] && String(flags['sidechannel-pow-entry'])) ||
  env.SIDECHANNEL_POW_ENTRY ||
  '';
const sidechannelPowRequireEntry = parseBool(sidechannelPowEntryRaw, false);
const sidechannelPowChannelsRaw =
  (flags['sidechannel-pow-channels'] && String(flags['sidechannel-pow-channels'])) ||
  env.SIDECHANNEL_POW_CHANNELS ||
  '';
const sidechannelPowChannels = sidechannelPowChannelsRaw
  ? sidechannelPowChannelsRaw
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
  : null;
const sidechannelRateBytesRaw =
  (flags['sidechannel-rate-bytes'] && String(flags['sidechannel-rate-bytes'])) ||
  env.SIDECHANNEL_RATE_BYTES ||
  '';
const sidechannelRateBytes = sidechannelRateBytesRaw
  ? Number.parseInt(sidechannelRateBytesRaw, 10)
  : undefined;
const sidechannelRateBurstRaw =
  (flags['sidechannel-rate-burst'] && String(flags['sidechannel-rate-burst'])) ||
  env.SIDECHANNEL_RATE_BURST ||
  '';
const sidechannelRateBurst = sidechannelRateBurstRaw
  ? Number.parseInt(sidechannelRateBurstRaw, 10)
  : undefined;
const sidechannelMaxStrikesRaw =
  (flags['sidechannel-max-strikes'] && String(flags['sidechannel-max-strikes'])) ||
  env.SIDECHANNEL_MAX_STRIKES ||
  '';
const sidechannelMaxStrikes = sidechannelMaxStrikesRaw
  ? Number.parseInt(sidechannelMaxStrikesRaw, 10)
  : undefined;
const sidechannelInviteRequiredRaw =
  (flags['sidechannel-invite-required'] && String(flags['sidechannel-invite-required'])) ||
  env.SIDECHANNEL_INVITE_REQUIRED ||
  '';
const sidechannelInviteRequired = parseBool(sidechannelInviteRequiredRaw, false);
const sidechannelInviteChannelsRaw =
  (flags['sidechannel-invite-channels'] && String(flags['sidechannel-invite-channels'])) ||
  env.SIDECHANNEL_INVITE_CHANNELS ||
  '';
const sidechannelInviteChannels = sidechannelInviteChannelsRaw
  ? sidechannelInviteChannelsRaw
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
  : null;
const sidechannelInvitePrefixesRaw =
  (flags['sidechannel-invite-prefixes'] && String(flags['sidechannel-invite-prefixes'])) ||
  env.SIDECHANNEL_INVITE_PREFIXES ||
  '';
const sidechannelInvitePrefixes = sidechannelInvitePrefixesRaw
  ? sidechannelInvitePrefixesRaw
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
  : null;
const sidechannelInviterKeysRaw =
  (flags['sidechannel-inviter-keys'] && String(flags['sidechannel-inviter-keys'])) ||
  env.SIDECHANNEL_INVITER_KEYS ||
  '';
const sidechannelInviterKeys = sidechannelInviterKeysRaw
  ? sidechannelInviterKeysRaw
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
  : [];
const sidechannelInviteTtlRaw =
  (flags['sidechannel-invite-ttl'] && String(flags['sidechannel-invite-ttl'])) ||
  env.SIDECHANNEL_INVITE_TTL ||
  '604800';
const sidechannelInviteTtlSec = Number.parseInt(sidechannelInviteTtlRaw, 10);
const sidechannelInviteTtlMs = Number.isFinite(sidechannelInviteTtlSec)
  ? Math.max(sidechannelInviteTtlSec, 0) * 1000
  : 0;
const sidechannelOwnerRaw =
  (flags['sidechannel-owner'] && String(flags['sidechannel-owner'])) ||
  env.SIDECHANNEL_OWNER ||
  '';
const sidechannelOwnerEntries = parseKeyValueList(sidechannelOwnerRaw);
const sidechannelOwnerMap = new Map();
for (const [channel, key] of sidechannelOwnerEntries) {
  const normalizedKey = key.trim().toLowerCase();
  if (channel && normalizedKey) sidechannelOwnerMap.set(channel.trim(), normalizedKey);
}
const sidechannelOwnerWriteOnlyRaw =
  (flags['sidechannel-owner-write-only'] && String(flags['sidechannel-owner-write-only'])) ||
  env.SIDECHANNEL_OWNER_WRITE_ONLY ||
  '';
const sidechannelOwnerWriteOnly = parseBool(sidechannelOwnerWriteOnlyRaw, false);
const sidechannelOwnerWriteChannelsRaw =
  (flags['sidechannel-owner-write-channels'] && String(flags['sidechannel-owner-write-channels'])) ||
  env.SIDECHANNEL_OWNER_WRITE_CHANNELS ||
  '';
const sidechannelOwnerWriteChannels = sidechannelOwnerWriteChannelsRaw
  ? sidechannelOwnerWriteChannelsRaw
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
  : null;
const sidechannelWelcomeRaw =
  (flags['sidechannel-welcome'] && String(flags['sidechannel-welcome'])) ||
  env.SIDECHANNEL_WELCOME ||
  '';
const sidechannelWelcomeEntries = parseKeyValueList(sidechannelWelcomeRaw);
const sidechannelWelcomeMap = new Map();
for (const [channel, value] of sidechannelWelcomeEntries) {
  const welcome = parseWelcomeValue(value);
  if (channel && welcome) sidechannelWelcomeMap.set(channel.trim(), welcome);
}
const sidechannelWelcomeRequiredRaw =
  (flags['sidechannel-welcome-required'] && String(flags['sidechannel-welcome-required'])) ||
  env.SIDECHANNEL_WELCOME_REQUIRED ||
  '';
const sidechannelWelcomeRequired = parseBool(sidechannelWelcomeRequiredRaw, true);

const sidechannelEntry = '0000intercom';
const sidechannelExtras = sidechannelsRaw
  .split(',')
  .map((value) => value.trim())
  .filter((value) => value.length > 0 && value !== sidechannelEntry);

if (sidechannelWelcomeRequired && !sidechannelOwnerMap.has(sidechannelEntry)) {
  console.warn(
    `[sidechannel] welcome required for non-entry channels; entry "${sidechannelEntry}" is open and does not require owner/welcome.`
  );
}

const subnetBootstrapHex =
  (flags['subnet-bootstrap'] && String(flags['subnet-bootstrap'])) ||
  env.SUBNET_BOOTSTRAP ||
  null;

const scBridgeEnabledRaw =
  (flags['sc-bridge'] && String(flags['sc-bridge'])) ||
  env.SC_BRIDGE ||
  '';
const scBridgeEnabled = parseBool(scBridgeEnabledRaw, false);
const scBridgeHost =
  (flags['sc-bridge-host'] && String(flags['sc-bridge-host'])) ||
  env.SC_BRIDGE_HOST ||
  '127.0.0.1';
const scBridgePortRaw =
  (flags['sc-bridge-port'] && String(flags['sc-bridge-port'])) ||
  env.SC_BRIDGE_PORT ||
  '';
const scBridgePort = Number.parseInt(scBridgePortRaw, 10);
const scBridgeFilter =
  (flags['sc-bridge-filter'] && String(flags['sc-bridge-filter'])) ||
  env.SC_BRIDGE_FILTER ||
  '';
const scBridgeFilterChannelRaw =
  (flags['sc-bridge-filter-channel'] && String(flags['sc-bridge-filter-channel'])) ||
  env.SC_BRIDGE_FILTER_CHANNEL ||
  '';
const scBridgeFilterChannels = scBridgeFilterChannelRaw
  ? scBridgeFilterChannelRaw
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
  : null;
const scBridgeToken =
  (flags['sc-bridge-token'] && String(flags['sc-bridge-token'])) ||
  env.SC_BRIDGE_TOKEN ||
  '';
const scBridgeCliRaw =
  (flags['sc-bridge-cli'] && String(flags['sc-bridge-cli'])) ||
  env.SC_BRIDGE_CLI ||
  '';
const scBridgeCliEnabled = parseBool(scBridgeCliRaw, false);
const scBridgeDebugRaw =
  (flags['sc-bridge-debug'] && String(flags['sc-bridge-debug'])) ||
  env.SC_BRIDGE_DEBUG ||
  '';
const scBridgeDebug = parseBool(scBridgeDebugRaw, false);
const timerEnabledRaw =
  (flags['timer'] && String(flags['timer'])) ||
  env.INTERCOM_TIMER ||
  '';
const timerEnabled = parseBool(timerEnabledRaw, false);
// Opt-in home router mode (--home-router 1 / INTERCOM_HOME_ROUTER=1) for nodes behind small consumer routers: both the
// MSB and the subnet swarm keep fewer connections and skip random-port NAT punching. Off by default; off passes exactly
// the options used before.
const homeRouterRaw =
  (flags['home-router'] && String(flags['home-router'])) ||
  env.INTERCOM_HOME_ROUTER ||
  '';
const homeRouter = parseBool(homeRouterRaw, false);

// Optional: override DHT bootstrap nodes (host:port list) for faster local tests.
// Note: this affects all Hyperswarm joins (subnet replication + sidechannels).
const peerDhtBootstrapRaw =
  (flags['peer-dht-bootstrap'] && String(flags['peer-dht-bootstrap'])) ||
  (flags['dht-bootstrap'] && String(flags['dht-bootstrap'])) ||
  env.PEER_DHT_BOOTSTRAP ||
  env.DHT_BOOTSTRAP ||
  '';
const peerDhtBootstrap = parseCsvList(peerDhtBootstrapRaw);
const msbDhtBootstrapRaw =
  (flags['msb-dht-bootstrap'] && String(flags['msb-dht-bootstrap'])) ||
  env.MSB_DHT_BOOTSTRAP ||
  '';
const msbDhtBootstrap = parseCsvList(msbDhtBootstrapRaw);

if (scBridgeEnabled && !scBridgeToken) {
  throw new Error('SC-Bridge requires --sc-bridge-token (auth is mandatory).');
}

const readHexFile = (filePath, byteLength) => {
  try {
    if (fs.existsSync(filePath)) {
      const hex = fs.readFileSync(filePath, 'utf8').trim().toLowerCase();
      if (/^[0-9a-f]+$/.test(hex) && hex.length === byteLength * 2) return hex;
    }
  } catch (_e) {}
  return null;
};

const subnetBootstrapFile = path.join(
  peerStoresDirectory,
  peerStoreNameRaw,
  'subnet-bootstrap.hex'
);

let subnetBootstrap = subnetBootstrapHex ? subnetBootstrapHex.trim().toLowerCase() : null;
if (subnetBootstrap) {
  if (!/^[0-9a-f]{64}$/.test(subnetBootstrap)) {
    throw new Error('Invalid --subnet-bootstrap. Provide 32-byte hex (64 chars).');
  }
} else {
  subnetBootstrap = readHexFile(subnetBootstrapFile, 32);
}

const msbConfig = createMsbConfig(MSB_ENV.MAINNET, {
  storeName: msbStoreName,
  storesDirectory: msbStoresDirectory,
  enableInteractiveMode: false,
  ...(msbDhtBootstrap ? { dhtBootstrap: msbDhtBootstrap } : {}),
  ...(homeRouter ? { homeRouter: true } : {}),
});

const msbBootstrapHex = b4a.toString(msbConfig.bootstrap, 'hex');
if (subnetBootstrap && subnetBootstrap === msbBootstrapHex) {
  throw new Error('Subnet bootstrap cannot equal MSB bootstrap.');
}

const peerConfig = createPeerConfig(PEER_ENV.MAINNET, {
  // Indexers can hold transactions back for hours while they sign a backlog (3 h seen); with trac-peer's default
  // 60 s the peer drops a transaction the MSB then appends late, and the contract never applies it. A full pool stops
  // tracking new transactions, so it grows with the longer wait.
  maxTxDelay: 6 * 3600,
  txPoolMaxSize: 10_000,
  storesDirectory: peerStoresDirectory,
  storeName: peerStoreNameRaw,
  bootstrap: subnetBootstrap || null,
  channel: subnetChannel,
  enableInteractiveMode: true,
  enableBackgroundTasks: true,
  enableUpdater: true,
  replicate: true,
  ...(peerDhtBootstrap ? { dhtBootstrap: peerDhtBootstrap } : {}),
  ...(homeRouter ? { homeRouter: true } : {}),
});

const loadOrCreateWallet = async (keyPairPath, walletOptions) => {
  fs.mkdirSync(path.dirname(keyPairPath), { recursive: true });
  await ensureTextCodecs();
  const wallet = new PeerWallet(walletOptions);
  await wallet.ready;
  if (fs.existsSync(keyPairPath)) {
    await wallet.importFromFile(keyPairPath, b4a.alloc(0));
    return wallet;
  }
  if (!wallet.secretKey) {
    await wallet.generateKeyPair(null, walletOptions?.derivationPath ?? null);
    await wallet.ready;
  }
  wallet.exportToFile(keyPairPath, b4a.alloc(0));
  return wallet;
};

const ensureKeypairFile = async (keyPairPath, walletOptions) => {
  if (fs.existsSync(keyPairPath)) return;
  await loadOrCreateWallet(keyPairPath, walletOptions);
};

const walletOptions = {
  networkPrefix: msbConfig.addressPrefix,
  derivationPath: msbConfig.derivationPath,
};

const msbWallet = await loadOrCreateWallet(msbConfig.keyPairPath, walletOptions);
await ensureKeypairFile(peerConfig.keyPairPath, walletOptions);

console.log('=============== STARTING MSB ===============');
if (homeRouter) console.log('Home router mode: on (fewer connections, no random-port NAT punching).');
const msb = new MainSettlementBus(msbConfig, msbWallet);
await msb.ready();
fanOutValidatorSends(msb.network);

console.log('=============== STARTING PEER ===============');
const peer = new Peer({
  config: peerConfig,
  msb,
  wallet: new Wallet(walletOptions),
  protocol: SampleProtocol,
  contract: SampleContract,
});
await peer.ready();

let blindRelay = null;
if (blindRelayConfig.serve || blindRelayConfig.relays.length) {
  blindRelay = new BlindRelay(peer, blindRelayConfig);
  await blindRelay.start();
  peer.blindRelay = blindRelay;
  const relayStats = blindRelay.stats();
  console.log(`Blind relay: serving ${relayStats.serving ? 'on' : 'off'}, relays ${relayStats.configured_relays.length}`);
}

const effectiveSubnetBootstrapHex = peer.base?.key
  ? peer.base.key.toString('hex')
  : b4a.isBuffer(peer.config.bootstrap)
      ? peer.config.bootstrap.toString('hex')
      : String(peer.config.bootstrap ?? '').toLowerCase();

if (!subnetBootstrap) {
  fs.mkdirSync(path.dirname(subnetBootstrapFile), { recursive: true });
  fs.writeFileSync(subnetBootstrapFile, `${effectiveSubnetBootstrapHex}\n`);
}

console.log('');
console.log('====================INTERCOM ====================');
const msbChannel = b4a.toString(msbConfig.channel, 'utf8');
const msbStorePath = path.join(msbStoresDirectory, msbStoreName);
const peerStorePath = path.join(peerStoresDirectory, peerStoreNameRaw);
const peerWriterKey = peer.writerLocalKey ?? peer.base?.local?.key?.toString('hex') ?? null;
console.log('MSB network bootstrap:', msbBootstrapHex);
console.log('MSB channel:', msbChannel);
console.log('MSB store:', msbStorePath);
console.log('Peer store:', peerStorePath);
if (Array.isArray(msbConfig?.dhtBootstrap) && msbConfig.dhtBootstrap.length > 0) {
  console.log('MSB DHT bootstrap nodes:', msbConfig.dhtBootstrap.join(', '));
}
if (Array.isArray(peerConfig?.dhtBootstrap) && peerConfig.dhtBootstrap.length > 0) {
  console.log('Peer DHT bootstrap nodes:', peerConfig.dhtBootstrap.join(', '));
}
console.log('Peer subnet bootstrap:', effectiveSubnetBootstrapHex);
console.log('Peer subnet channel:', subnetChannel);
console.log('Peer pubkey (hex):', peer.wallet.publicKey);
console.log('Peer trac address (bech32m):', peer.wallet.address ?? null);
console.log('Peer writer key (hex):', peerWriterKey);
console.log('Sidechannel entry:', sidechannelEntry);
if (sidechannelExtras.length > 0) {
  console.log('Sidechannel extras:', sidechannelExtras.join(', '));
}
if (scBridgeEnabled) {
  const portDisplay = Number.isSafeInteger(scBridgePort) ? scBridgePort : 49222;
  console.log('SC-Bridge:', `ws://${scBridgeHost}:${portDisplay}`);
}
console.log('================================================================');
console.log('');

const admin = await peer.base.view.get('admin');
if (timerEnabled && admin && admin.value === peer.wallet.publicKey && peer.base.writable) {
  const timer = new Timer(peer, { update_interval: 60_000 });
  await peer.protocol.instance.addFeature('timer', timer);
  timer.start().catch((err) => console.error('Timer feature stopped:', err?.message ?? err));
}

let scBridge = null;
if (scBridgeEnabled) {
  scBridge = new ScBridge(peer, {
    host: scBridgeHost,
    port: Number.isSafeInteger(scBridgePort) ? scBridgePort : 49222,
    filter: scBridgeFilter,
    filterChannels: scBridgeFilterChannels || undefined,
    token: scBridgeToken,
    debug: scBridgeDebug,
    cliEnabled: scBridgeCliEnabled,
    requireAuth: true,
    info: {
      msbBootstrap: msbBootstrapHex,
      msbChannel,
      msbStore: msbStorePath,
      msbDhtBootstrap: Array.isArray(msbConfig?.dhtBootstrap) ? msbConfig.dhtBootstrap.slice() : null,
      peerStore: peerStorePath,
      peerDhtBootstrap: Array.isArray(peerConfig?.dhtBootstrap) ? peerConfig.dhtBootstrap.slice() : null,
      subnetBootstrap: effectiveSubnetBootstrapHex,
      subnetChannel,
      peerPubkey: peer.wallet.publicKey,
      peerTracAddress: peer.wallet.address ?? null,
      peerWriterKey,
      sidechannelEntry,
      sidechannelExtras: sidechannelExtras.slice(),
    },
  });
}

const sidechannelConfig = {
  channels: [sidechannelEntry, ...sidechannelExtras],
  debug: sidechannelDebug,
  maxMessageBytes: Number.isSafeInteger(sidechannelMaxBytes) ? sidechannelMaxBytes : undefined,
  entryChannel: sidechannelEntry,
  allowRemoteOpen: sidechannelAllowRemoteOpen,
  autoJoinOnOpen: sidechannelAutoJoin,
  powEnabled: sidechannelPowEnabled,
  powDifficulty: Number.isInteger(sidechannelPowDifficulty) ? sidechannelPowDifficulty : undefined,
  powRequireEntry: sidechannelPowRequireEntry,
  powRequiredChannels: sidechannelPowChannels || undefined,
  rateBytesPerSecond: Number.isSafeInteger(sidechannelRateBytes) ? sidechannelRateBytes : undefined,
  rateBurstBytes: Number.isSafeInteger(sidechannelRateBurst) ? sidechannelRateBurst : undefined,
  maxStrikes: Number.isSafeInteger(sidechannelMaxStrikes) ? sidechannelMaxStrikes : undefined,
  inviteRequired: sidechannelInviteRequired,
  inviteRequiredChannels: sidechannelInviteChannels || undefined,
  inviteRequiredPrefixes: sidechannelInvitePrefixes || undefined,
  inviterKeys: sidechannelInviterKeys,
  inviteTtlMs: sidechannelInviteTtlMs,
  welcomeRequired: sidechannelWelcomeRequired,
  ownerWriteOnly: sidechannelOwnerWriteOnly,
  ownerWriteChannels: sidechannelOwnerWriteChannels || undefined,
  ownerKeys: sidechannelOwnerMap.size > 0 ? sidechannelOwnerMap : undefined,
  welcomeByChannel: sidechannelWelcomeMap.size > 0 ? sidechannelWelcomeMap : undefined,
  onMessage: scBridgeEnabled
    ? (channel, payload, connection) => scBridge.handleSidechannelMessage(channel, payload, connection)
    : sidechannelQuiet
      ? () => {}
      : null,
};
if (selection && scBridgeEnabled) sidechannelConfig.onMessage = scBridge.handleSidechannelMessage.bind(scBridge);
const sidechannel = new SidechannelType(peer, selection ? Object.assign(sidechannelConfig, selection.options) : sidechannelConfig);
peer.sidechannel = sidechannel;

let terminalReadline = null;
let shutdownStarted = false;
let exitCode = 0;
let resolveLifetime = null;
const lifetime = new Promise((resolve) => {
  resolveLifetime = resolve;
});
const shutdown = async () => {
  if (shutdownStarted) return;
  shutdownStarted = true;
  try {
    terminalReadline?.close?.();
  } catch (_e) {}
  try {
    scBridge?.stop?.();
  } catch (_e) {}
  try {
    await sidechannel.stop?.();
  } catch (_e) {}
  try {
    await blindRelay?.stop?.();
  } catch (_e) {}
  try {
    await peer.close?.();
  } catch (_e) {}
  try {
    await msb.close?.();
  } catch (_e) {}
  resolveLifetime?.();
  if (typeof Bare !== 'undefined' && Bare.exit) Bare.exit(exitCode);
};

if (typeof Pear !== 'undefined' && Pear.teardown) Pear.teardown(shutdown);
const signalProcess = selection ? runtimeProcess : globalThis.process;
if (typeof signalProcess !== 'undefined' && signalProcess.once) {
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
    signalProcess.once(signal, () => {
      void shutdown();
    });
  }
}

if (scBridge) {
  scBridge.attachSidechannel(sidechannel);
  try {
    scBridge.start();
  } catch (err) {
    console.error('SC-Bridge failed to start:', err?.message ?? err);
    await shutdown();
    throw err;
  }
  peer.scBridge = scBridge;
}

try {
  await sidechannel.start();
  console.log('Sidechannel: ready');
} catch (err) {
  if (selection) exitCode = 1;
  console.error('Sidechannel failed to start:', err?.message ?? err);
  await shutdown();
  throw err;
}

const terminal = new Terminal(peer);
terminalReadline = await terminal.start();
await lifetime;
