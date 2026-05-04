// polypay-multisig skill — status.mjs
// Print current multisig state: address, on-chain balance, recent transactions.
//
// Usage:
//   node status.mjs --state-file=./polypay-state.json

import { formatEther } from "viem";
import {
  parseArgs,
  loadState,
  getChainConfig,
  getAuthCircuit,
  loginAgent,
  getJson,
  makePublicClient,
  log,
  banner,
} from "./lib.mjs";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const stateFile = args["state-file"] ?? "./polypay-state.json";
  const state = loadState(stateFile);
  if (!state?.multisig?.address) throw new Error(`no multisig in ${stateFile}`);

  const chain = getChainConfig(state.chain);
  const publicClient = makePublicClient(chain);

  banner(`Multisig status — ${state.chain}`);
  log(`address:    ${state.multisig.address}`);
  log(`threshold:  ${state.threshold}-of-${state.agents.length}`);
  log(`signers:`);
  for (const a of state.agents) {
    log(`  ${a.name}: ${a.address}`);
  }

  const balance = await publicClient.getBalance({ address: state.multisig.address });
  log(`balance:    ${formatEther(balance)} ETH`);
  log(`explorer:   ${chain.explorer}/address/${state.multisig.address}`);

  log(`logging in ${state.agents[0].name} to query tx history…`);
  const authCircuit = await getAuthCircuit();
  const token = await loginAgent(state.agents[0], chain.apiBase, authCircuit);

  const txs = await getJson(
    `${chain.apiBase}/transactions?accountAddress=${state.multisig.address}&limit=10`,
    token,
  );

  banner(`Recent transactions`);
  const items = txs.data ?? txs.items ?? [];
  if (items.length === 0) {
    log(`(none)`);
  } else {
    for (const tx of items) {
      const valueEth = tx.value ? formatEther(BigInt(tx.value)) : "—";
      log(`  txId ${tx.txId} | ${tx.type} | ${tx.status} | ${valueEth} ETH → ${tx.to ?? "—"}${tx.txHash ? ` | ${tx.txHash}` : ""}`);
    }
  }

  if (state.inflightTxId) {
    log(`\ninflight: txId ${state.inflightTxId} (resume with transfer.mjs)`);
  }
}

main().catch((err) => {
  console.error("\nFAIL:", err.message || err);
  process.exit(1);
});
