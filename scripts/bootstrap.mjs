// polypay-multisig skill — bootstrap.mjs
// Generate N agent keypairs (membership IDs / commitments), register them,
// log in the creator, deploy a multisig via the PolyPay relayer.
//
// Usage:
//   node bootstrap.mjs \
//     --signers=2 \
//     --threshold=2 \
//     --chain=base-sepolia \
//     --name="My Multisig" \
//     --state-file=./polypay-state.json
//
// Args:
//   --signers=N       Number of agents to generate (1-10). Default: 2.
//   --threshold=M     Required approvals. Default: matches signers.
//   --chain=KEY       Chain key (base-sepolia | base). Default: base-sepolia.
//   --name="..."      Multisig display name. Default: "Multisig <timestamp>".
//   --state-file=PATH Where to write keys + multisig address. Default: ./polypay-state.json.
//   --allow-mainnet   Required to use chain=base (real funds, no recovery for lost keys).

import {
  parseArgs,
  loadState,
  saveState,
  getChainConfig,
  getAuthCircuit,
  makeAgent,
  loginAgent,
  postJson,
  log,
  banner,
} from "./lib.mjs";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const signersCount = parseInt(args.signers ?? "2", 10);
  const threshold = parseInt(args.threshold ?? String(signersCount), 10);
  const chainKey = args.chain ?? "base-sepolia";
  const name = args.name ?? `Multisig ${new Date().toISOString().slice(0, 19)}`;
  const stateFile = args["state-file"] ?? "./polypay-state.json";
  const allowMainnet = !!args["allow-mainnet"];

  if (!Number.isFinite(signersCount) || signersCount < 1 || signersCount > 10) {
    throw new Error("--signers must be between 1 and 10");
  }
  if (!Number.isFinite(threshold) || threshold < 1 || threshold > signersCount) {
    throw new Error(`--threshold must be between 1 and signers (${signersCount})`);
  }

  const chain = getChainConfig(chainKey);
  if (!chain.isTestnet && !allowMainnet) {
    throw new Error(`chain ${chainKey} is mainnet. Pass --allow-mainnet to confirm real-funds use.`);
  }

  const existing = loadState(stateFile);
  if (existing?.multisig?.address) {
    throw new Error(
      `state file already has a multisig at ${existing.multisig.address}. Use a different --state-file or remove the existing one.`,
    );
  }

  banner(`PolyPay multisig bootstrap — ${chainKey} (chainId ${chain.chainId})`);
  log(`signers: ${signersCount}, threshold: ${threshold}-of-${signersCount}`);
  log(`name: ${name}`);
  log(`state file: ${stateFile}`);

  log(`step 1/5 — generating ${signersCount} agent keypair(s) + commitments`);
  const agents = [];
  for (let i = 0; i < signersCount; i++) {
    const a = await makeAgent(`agent-${i + 1}`, chain.viemChain);
    log(`  ${a.name}: ${a.address} → c=${a.commitment.slice(0, 18)}…`);
    agents.push(a);
  }

  log(`step 2/5 — fetching auth circuit`);
  const authCircuit = await getAuthCircuit();

  log(`step 3/5 — registering all agents as users`);
  for (const a of agents) {
    const u = await postJson(`${chain.apiBase}/users`, { commitment: a.commitment, name: a.name });
    log(`  ${a.name} registered (id ${u.id})`);
  }

  log(`step 4/5 — logging in creator (${agents[0].name})`);
  const creatorToken = await loginAgent(agents[0], chain.apiBase, authCircuit);
  log(`  jwt acquired (${creatorToken.length} chars)`);

  log(`step 5/5 — creating ${threshold}-of-${signersCount} multisig on ${chainKey}`);
  // Backend requires the creator to be in the signers array (swagger description is misleading).
  const created = await postJson(
    `${chain.apiBase}/accounts`,
    {
      name,
      threshold,
      signers: agents.map((a) => ({ name: a.name, commitment: a.commitment })),
      chainId: chain.chainId,
      userAddress: agents[0].address,
    },
    creatorToken,
  );

  log(`✓ multisig created: ${created.address}`);
  console.log(JSON.stringify(created, null, 2));

  const state = {
    createdAt: new Date().toISOString(),
    chain: chainKey,
    chainId: chain.chainId,
    threshold,
    multisig: created,
    agents,
  };
  saveState(stateFile, state);
  banner(`State saved → ${stateFile}`);
  console.log("Next: fund the multisig (any wallet you control) and run:");
  console.log(`  node ${import.meta.url.includes("scripts/") ? "transfer.mjs" : "transfer.mjs"} --to=<addr|ens> --amount=<eth> --state-file=${stateFile}\n`);
}

main().catch((err) => {
  console.error("\nFAIL:", err.message || err);
  if (err.stack) console.error(err.stack);
  process.exit(1);
});
