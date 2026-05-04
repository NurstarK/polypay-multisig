---
name: polypay-multisig
description: Build and operate PolyPay privacy-preserving multisigs (ZK-commitment signers). Use when the user wants to create a PolyPay multisig with one or more agent signers, propose/approve/execute multisig transfers, or query multisig state. Validated on Base Sepolia; supports Base mainnet with explicit opt-in.
---

# PolyPay Multisig Skill

Bundles a working implementation of the full PolyPay flow:

1. Generate **N agent keypairs** locally and register them as ZK-commitment users (Membership IDs).
2. Have the creator **deploy a multisig** via the PolyPay relayer (no factory address — the backend deploys).
3. **Propose / approve a transfer** with UltraHonk proofs from each signer; the relayer auto-executes once threshold + funding land.

Source of truth for the upstream protocol: https://github.com/Poly-pay/polypay_app (DTOs in `packages/shared/src/dto`, circuits in `packages/nextjs/public/{auth-circuit,circuit}`, hooks in `packages/nextjs/hooks/app/useAuth*.ts` and `useGenerateProof.ts`).

## When to invoke this skill

- "Create a polypay multisig with N agents"
- "Send X ETH from the multisig to <address|ens>"
- "What's the status of my polypay multisig?"
- Any PolyPay multisig task involving membership IDs / ZK signers.

Do **not** use this for raw wallet sends, USDC payments via x402, or non-PolyPay multisigs — there are other skills for those.

## Pre-flight (one-time)

The skill ships scripts that need their own `node_modules`. First time you use the skill, install deps:

```bash
cd ~/.claude/skills/polypay-multisig/scripts
npm install
```

This is idempotent — if `node_modules/` already exists, skip.

## Operations

All scripts live at `~/.claude/skills/polypay-multisig/scripts/`. Each takes `--state-file=<path>` so the user picks where keys + multisig address are stored.

### init — create N agents + a multisig

```bash
cd ~/.claude/skills/polypay-multisig/scripts
node bootstrap.mjs \
  --signers=2 \
  --threshold=2 \
  --chain=base-sepolia \
  --name="My Multisig" \
  --state-file=$HOME/Desktop/MyProject/polypay-state.json
```

Args:
- `--signers=N` (1-10, default 2) — number of agent keypairs to generate
- `--threshold=M` (default = signers) — approvals required (M-of-N)
- `--chain=base-sepolia | base` (default `base-sepolia`)
- `--name="..."` (default = `Multisig <ISO timestamp>`)
- `--state-file=PATH` (default `./polypay-state.json`)
- `--allow-mainnet` (required for `--chain=base`; safety guard against accidental real-funds use)

Output: `<state-file>` written with private keys, commitments, multisig address, deployment metadata.

### transfer — propose + approve + (relayer) execute

```bash
node transfer.mjs \
  --to=vitalik.eth \
  --amount=0.0003 \
  --state-file=$HOME/Desktop/MyProject/polypay-state.json
```

Args:
- `--to=<addr|ens>` (required) — recipient. ENS resolved via ENSIdeas with viem mainnet fallback.
- `--amount=<eth>` (required) — decimal ETH (e.g. `0.0003`)
- `--state-file=PATH` (default `./polypay-state.json`)
- `--poll-minutes=N` (default 30) — how long to wait for relayer auto-execute

Behavior:
1. Reserves a nonce, reads `getTransactionHash()` on-chain.
2. **Creator proposes** with their UltraHonk proof bundled (POST `/api/transactions`).
3. **Co-signers approve** in order until threshold is met (POST `/api/transactions/:txId/approve`).
4. Polls until status `EXECUTED` (relayer fires `execute()` automatically once funded).
5. Prints on-chain tx hash + block-explorer link.

Resume support: writes `inflightTxId` to state. Re-running the same command picks up an in-flight pending tx and only generates proofs for signers who haven't voted yet.

If the multisig is unfunded at execute time, the script prints fund instructions and exits cleanly. **Tell the user to send ETH from a wallet they already control** — see "Funding" below.

### status — query current state

```bash
node status.mjs --state-file=$HOME/Desktop/MyProject/polypay-state.json
```

Prints multisig address, balance, signer addresses, and the most recent 10 transactions (status, value, recipient, on-chain tx hash if executed).

## Funding the multisig

The PolyPay relayer broadcasts `execute()` for free, but **the multisig must hold the ETH (or ERC-20 balance) it's about to send**.

**Don't try to programmatically faucet testnet ETH.** Every Base Sepolia faucet in 2026 requires CAPTCHA / login / wallet signature — not agent-automatable. Tell the user explicitly: "Send ≥ X ETH to `<multisig-address>` on `<chain>` from any wallet you control, then re-run."

If the user has no testnet ETH at all, point them to:
- Coinbase Faucet (https://www.coinbase.com/faucets/base-ethereum-sepolia-faucet)
- Alchemy Faucet (https://www.alchemy.com/faucets/base-sepolia) — needs ≥0.001 mainnet ETH
- Superchain Faucet (https://app.optimism.io/faucet) — GitHub auth

## Built-in gotchas

The scripts already handle these — listed for transparency:

- **`txId ≠ nonce`**. `POST /api/transactions` returns `{txId, nonce, ...}` and the path uses `txId`. Earlier code that used `nonce=0` got `400 "Transaction ID not provided"` because zero is falsy in path parsing. Scripts use `proposed.txId`.
- **Identity message is `"noir-identity"`**, not `"polypay-identity"` (docs are wrong; code is right).
- **No factory pattern**. `CreateAccountDto` has no `address` field — backend deploys given `chainId`.
- **Creator must be in `signers`**. Swagger says "auto-added"; backend rejects without it.
- **Auto-execute is async**. Once threshold + funding land, the relayer's job system fires execute. Polling watches for `status: EXECUTED`. Don't separately call `/execute` — returns 400 if already EXECUTED.
- **Proofs aggregate via zkVerify** (`domainId: 2`) before execute. Adds a few minutes between approval and execution.

## Known open issue

**Witness mismatch for txHash > BN254_MODULUS.** When `BigInt(txHash) > 21888…495617`, the Noir circuit's first assertion fails (`tx_hash mismatch`). circomlibjs poseidon agrees with stored commitments and with `bytes_to_field` math, so circomlibjs ↔ noir-lang/poseidon `hash_2` diverge on these specific inputs. If `transfer.mjs` errors with `Circuit execution failed: tx_hash mismatch`, retry with a slightly different `--amount` (changes the txHash). Long-term fix pending.

## State file format

```json
{
  "createdAt": "<ISO timestamp>",
  "chain": "base-sepolia",
  "chainId": 84532,
  "threshold": 2,
  "multisig": {
    "id": "<backend id>",
    "address": "0x...",
    "name": "...",
    "threshold": 2,
    "chainId": 84532,
    "contractVersion": 2,
    "signers": [...]
  },
  "agents": [
    { "name": "agent-1", "privateKey": "0x...", "address": "0x...", "secret": "...", "commitment": "..." },
    ...
  ],
  "inflightTxId": null
}
```

State holds **private keys in plain JSON**. Treat as testnet-only; gitignore. Path is user-chosen via `--state-file` so the user controls scope.

## Out of scope (v0.1)

- ERC-20 transfers (`tokenAddress` field) — schema supports it, scripts don't yet.
- ADD_SIGNER / REMOVE_SIGNER / SET_THRESHOLD / BATCH transaction types.
- Production API on `api.polypay.pro` (recipe validated on testnet only).
