// Shared helpers for the polypay-multisig skill.
// Implements: KDF, commitment, login proof, approval proof, REST helpers, chain config.
// Source of truth: https://github.com/Poly-pay/polypay_app (DTOs, circuits, hooks)

import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  hashMessage,
  recoverPublicKey,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia, base, sepolia, mainnet } from "viem/chains";
import { buildPoseidon } from "circomlibjs";
import { Noir } from "@noir-lang/noir_js";
import { UltraHonkBackend } from "@aztec/bb.js";

export const BN254_MODULUS =
  21888242871839275222246405745257825088548364400416034343698204186575808495617n;
export const ULTRAHONK_CONTRACT_VERSION = 2;

// Identity message — the docs say "polypay-identity" but the code in
// packages/shared/src/crypto/identity.ts signs "noir-identity". Trust the code.
export const IDENTITY_MESSAGE = "noir-identity";

export const AUTH_CIRCUIT_URL =
  "https://raw.githubusercontent.com/Poly-pay/polypay_app/main/packages/nextjs/public/auth-circuit/target/circuit.json";
export const TX_CIRCUIT_URL =
  "https://raw.githubusercontent.com/Poly-pay/polypay_app/main/packages/nextjs/public/circuit/target/circuit.json";

export const CHAINS = {
  "base-sepolia": {
    chainId: 84532,
    viemChain: baseSepolia,
    apiBase: "https://api.testnet.polypay.pro/api",
    explorer: "https://sepolia.basescan.org",
    isTestnet: true,
  },
  base: {
    chainId: 8453,
    viemChain: base,
    apiBase: "https://api.polypay.pro/api",
    explorer: "https://basescan.org",
    isTestnet: false,
  },
};

export const log = (...args) => console.log("·", ...args);
export const banner = (msg) => {
  const bar = "=".repeat(Math.max(60, msg.length + 4));
  console.log("\n" + bar);
  console.log("  " + msg);
  console.log(bar + "\n");
};

// ---------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------

export function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const [k, ...rest] = arg.slice(2).split("=");
    out[k] = rest.length === 0 ? true : rest.join("=");
  }
  return out;
}

// ---------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";

export function loadState(stateFile) {
  if (!fs.existsSync(stateFile)) return null;
  return JSON.parse(fs.readFileSync(stateFile, "utf8"));
}

export function saveState(stateFile, state) {
  fs.mkdirSync(path.dirname(path.resolve(stateFile)), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

// ---------------------------------------------------------------------
// Crypto primitives
// ---------------------------------------------------------------------

let _poseidon;
export async function poseidonHash2(a, b) {
  if (!_poseidon) _poseidon = await buildPoseidon();
  const safe = [a % BN254_MODULUS, b % BN254_MODULUS];
  const h = _poseidon(safe);
  return BigInt(_poseidon.F.toString(h));
}

export function hexToByteArray(hex) {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = [];
  for (let i = 0; i < clean.length; i += 2) {
    out.push(parseInt(clean.slice(i, i + 2), 16));
  }
  return out;
}

// ---------------------------------------------------------------------
// REST helpers
// ---------------------------------------------------------------------

export async function postJson(url, body, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) {
    throw new Error(`${url} → ${res.status}: ${typeof data === "string" ? data : JSON.stringify(data)}`);
  }
  return data;
}

export async function getJson(url, token) {
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(url, { headers });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) {
    throw new Error(`${url} → ${res.status}: ${typeof data === "string" ? data : JSON.stringify(data)}`);
  }
  return data;
}

// ---------------------------------------------------------------------
// Cached Noir circuits
// ---------------------------------------------------------------------

let _authCircuitPromise;
export function getAuthCircuit() {
  if (!_authCircuitPromise) _authCircuitPromise = fetch(AUTH_CIRCUIT_URL).then((r) => r.json());
  return _authCircuitPromise;
}

let _txCircuitPromise;
export function getTxCircuit() {
  if (!_txCircuitPromise) _txCircuitPromise = fetch(TX_CIRCUIT_URL).then((r) => r.json());
  return _txCircuitPromise;
}

// ---------------------------------------------------------------------
// Agent generation
// ---------------------------------------------------------------------

export async function makeAgent(name, viemChain) {
  const privateKey = generatePrivateKey();
  const account = privateKeyToAccount(privateKey);
  const walletClient = createWalletClient({ account, chain: viemChain, transport: http() });
  const sig = await walletClient.signMessage({ account, message: IDENTITY_MESSAGE });
  const secret = BigInt(keccak256(sig)) % BN254_MODULUS;
  const commitment = await poseidonHash2(secret, secret);
  return {
    name,
    privateKey,
    address: account.address,
    secret: secret.toString(),
    commitment: commitment.toString(),
  };
}

// ---------------------------------------------------------------------
// Auth proof (login)
// ---------------------------------------------------------------------

export async function generateAuthProof(agent, circuitData) {
  const { bytecode, abi } = circuitData;
  const backend = new UltraHonkBackend(bytecode);
  const noir = new Noir({ bytecode, abi });
  const { witness } = await noir.execute({ secret: agent.secret, commitment: agent.commitment });
  const { proof, publicInputs } = await backend.generateProof(witness, { keccak: true });
  const rawVk = await backend.getVerificationKey({ keccak: true });
  return {
    proof: Array.from(proof),
    publicInputs,
    vk: "0x" + Buffer.from(rawVk).toString("hex"),
  };
}

export async function loginAgent(agent, apiBase, authCircuit) {
  const proof = await generateAuthProof(agent, authCircuit);
  const res = await postJson(`${apiBase}/auth/login`, {
    commitment: agent.commitment,
    proof: proof.proof,
    publicInputs: proof.publicInputs,
    vk: proof.vk,
    contractVersion: ULTRAHONK_CONTRACT_VERSION,
    walletAddress: agent.address,
  });
  if (!res.accessToken) throw new Error(`login failed: ${JSON.stringify(res)}`);
  return res.accessToken;
}

// ---------------------------------------------------------------------
// Approval proof (transactions)
// ---------------------------------------------------------------------

export async function generateApprovalProof(agent, txCircuit, txHash, viemChain) {
  const account = privateKeyToAccount(agent.privateKey);
  const wallet = createWalletClient({ account, chain: viemChain, transport: http() });
  const signature = await wallet.signMessage({ message: { raw: txHash } });
  const prefixedHash = hashMessage({ raw: txHash });
  const publicKey = await recoverPublicKey({ hash: prefixedHash, signature });
  const pubKeyX = hexToByteArray("0x" + publicKey.slice(4, 68));
  const pubKeyY = hexToByteArray("0x" + publicKey.slice(68, 132));
  const txHashBytes = hexToByteArray(txHash);
  const sigBytes = hexToByteArray(signature).slice(0, 64);
  const txHashCommitment = await poseidonHash2(BigInt(txHash), 1n);
  const secret = BigInt(agent.secret);
  const nullifier = await poseidonHash2(secret, BigInt(txHash));
  const input = {
    signature: sigBytes,
    pub_key_x: pubKeyX,
    pub_key_y: pubKeyY,
    secret: agent.secret,
    tx_hash_bytes: txHashBytes,
    tx_hash_commitment: txHashCommitment.toString(),
    commitment: agent.commitment,
    nullifier: nullifier.toString(),
  };
  const { bytecode, abi } = txCircuit;
  const backend = new UltraHonkBackend(bytecode, { threads: 2 });
  const noir = new Noir({ bytecode, abi });
  const { witness } = await noir.execute(input);
  const { proof, publicInputs } = await backend.generateProof(witness, { keccak: true });
  const rawVk = await backend.getVerificationKey({ keccak: true });
  return {
    proof: Array.from(proof),
    publicInputs,
    nullifier: nullifier.toString(),
    vk: "0x" + Buffer.from(rawVk).toString("hex"),
  };
}

// ---------------------------------------------------------------------
// On-chain helpers
// ---------------------------------------------------------------------

export const GET_TX_HASH_ABI = [
  {
    name: "getTransactionHash",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "_nonce", type: "uint256" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
    ],
    outputs: [{ name: "", type: "bytes32" }],
  },
];

export function makePublicClient(chainConfig) {
  return createPublicClient({ chain: chainConfig.viemChain, transport: http() });
}

// ---------------------------------------------------------------------
// ENS (mainnet) — viem default RPCs hit Cloudflare rate-limit.
// Fall back to ENSIdeas API if the on-chain lookup fails.
// ---------------------------------------------------------------------

export async function resolveAddress(input) {
  if (input.startsWith("0x") && input.length === 42) return input;
  if (!input.endsWith(".eth")) {
    throw new Error(`unrecognized address or ENS name: ${input}`);
  }
  // Try ENSIdeas (no rate limit, no API key)
  const res = await fetch(`https://api.ensideas.com/ens/resolve/${input}`);
  if (res.ok) {
    const data = await res.json();
    if (data.address && data.address.startsWith("0x") && data.address.length === 42) {
      return data.address;
    }
  }
  // Fallback to viem on-chain
  const client = createPublicClient({ chain: mainnet, transport: http() });
  const addr = await client.getEnsAddress({ name: input });
  if (!addr) throw new Error(`could not resolve ${input}`);
  return addr;
}

export function getChainConfig(chainName) {
  const c = CHAINS[chainName];
  if (!c) throw new Error(`unknown chain "${chainName}". Supported: ${Object.keys(CHAINS).join(", ")}`);
  return c;
}
