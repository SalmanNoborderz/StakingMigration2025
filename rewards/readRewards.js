#!/usr/bin/env node
"use strict";

/*
	Extract complete NFT ownership data for an ERC-721/721A collection using:
	- Event log scanning (Transfer) to reconstruct tokenId -> owner
	- Batched balanceOf calls via Web3 BatchRequest for verification and balance
	- Parallelized block-range queries with retries and basic rate limiting

	Usage examples:
		node rewards/readRewards.js --rpc https://rpc-url --address 0xContract \
			--start-block 0 --chunk-size 5000 --concurrency 2 --out outputs
*/

const fs = require("fs");
const path = require("path");
const Web3 = require("web3");

const ABI_PATH = path.join(__dirname, "../abis/rewardsCollection.json");

// Inline configuration: set defaults here to avoid passing CLI args every run.
// CLI args still override these values if provided.
const CONFIG = {
	rpc: "http://localhost:9650/ext/bc/2MrmXmx4nrSn5BS3EAtWg5Pf9madiBoN7MRaByM88g49VArjDt/rpc", // e.g. "https://mainnet.infura.io/v3/<key>"
	address: "0x8f8923A8AAf95C057D06eEf5Af10fd3da68144cB", // e.g. "0xYourContractAddress"
	startBlock: 0, // number | null -> if null, defaults to 0
	endBlock: null, // number | null -> if null, uses latest block at runtime
	chunkSize: 5000,
	concurrency: 2,
	out: "outputs",
	addressesFile: path.join(__dirname, "addresses.json"),
};

// Simple CLI parsing without external deps
function parseArgs() {
	const args = process.argv.slice(2);
	const out = {};
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a.startsWith("--")) {
			const key = a.replace(/^--/, "");
			const val = args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : true;
			out[key] = val;
		}
	}
	return out;
}

function sleep(ms) {
	return new Promise((res) => setTimeout(res, ms));
}

// Retry wrapper with exponential backoff
async function withRetries(fn, { retries = 5, baseDelayMs = 500, onRetry } = {}) {
	let attempt = 0;
	let lastErr;
	while (attempt <= retries) {
		try {
			return await fn();
		} catch (err) {
			lastErr = err;
			if (attempt === retries) break;
			const delay = baseDelayMs * Math.pow(2, attempt);
			if (onRetry) onRetry(err, attempt + 1, delay);
			await sleep(delay);
			attempt++;
		}
	}
	throw lastErr;
}

// Concurrency limiter (simple queue)
function createLimiter(maxConcurrent = 2) {
	let running = 0;
	const queue = [];
	const runNext = () => {
		if (running >= maxConcurrent || queue.length === 0) return;
		const { fn, resolve, reject } = queue.shift();
		running++;
		fn()
			.then((v) => {
				running--;
				resolve(v);
				runNext();
			})
			.catch((e) => {
				running--;
				reject(e);
				runNext();
			});
	};
	return (fn) =>
		new Promise((resolve, reject) => {
			queue.push({ fn, resolve, reject });
			runNext();
		});
}

function formatAddress(addr) {
	if (!addr) return addr;
	return Web3.utils.toChecksumAddress(addr);
}

function zeroPad(n, width = 3) {
	const s = String(n ?? "");
	return s.length >= width ? s : "0".repeat(width - s.length) + s;
}

async function extractForContract({
	web3,
	abi,
	contractAddress,
	startBlockArg,
	endBlockArg,
	chunkSize,
	concurrency,
	outDir,
	customOutFileName, // optional string to use as the output filename
}) {
	const latestBlock = await web3.eth.getBlockNumber();
	const startBlock = startBlockArg ? parseInt(startBlockArg, 10) : 0;
	const endBlock = endBlockArg ? Math.min(parseInt(endBlockArg, 10), latestBlock) : latestBlock;
	if (isNaN(startBlock) || isNaN(endBlock) || startBlock > endBlock) {
		throw new Error("Invalid start/end block range.");
	}

	const contract = new web3.eth.Contract(abi, contractAddress);

	// Event signature for ERC721 Transfer(address,address,uint256)
	const transferTopic = web3.eth.abi.encodeEventSignature("Transfer(address,address,uint256)");

	// Ownership state during replay
	/** @type {Map<string,string>} tokenIdHex -> ownerAddress */
	const tokenOwner = new Map();
	/** @type {Set<string>} */
	const addressSet = new Set();

	// Build block ranges
	const ranges = [];
	for (let from = startBlock; from <= endBlock; from += chunkSize) {
		const to = Math.min(from + chunkSize - 1, endBlock);
		ranges.push({ from, to });
	}

	const limit = createLimiter(concurrency);
	let processedRanges = 0;
	let totalLogs = 0;

	console.log(
		`Scanning Transfer logs for ${contractAddress} from block ${startBlock} to ${endBlock} in ${ranges.length} chunks (size=${chunkSize}, concurrency=${concurrency})...`
	);

	const fetchRange = async (range) => {
		return withRetries(
			async () => {
				const logs = await web3.eth.getPastLogs({
					address: contractAddress,
					fromBlock: range.from,
					toBlock: range.to,
					topics: [transferTopic],
				});
				return logs;
			},
			{
				retries: 5,
				baseDelayMs: 500,
				onRetry: (err, attempt, delay) => {
					console.warn(
						`Retry ${attempt} for range [${range.from}-${range.to}] after error: ${err.message || err}. Waiting ${delay}ms.`
					);
				},
			}
		);
	};

	const rangePromises = ranges.map((range) =>
		limit(async () => {
			const logs = await fetchRange(range);
			// Process logs in order of blockNumber and logIndex
			logs
				.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)
				.forEach((log) => {
					const topics = log.topics || [];
					if (topics.length < 4) return; // Expect [sig, from, to, tokenId]

					const from = `0x${topics[1].slice(26)}`.toLowerCase();
					const to = `0x${topics[2].slice(26)}`.toLowerCase();
					const tokenIdHex = topics[3]; // keep hex for map key stability

					if (from !== "0x0000000000000000000000000000000000000000") addressSet.add(from);
					if (to !== "0x0000000000000000000000000000000000000000") addressSet.add(to);

					if (to === "0x0000000000000000000000000000000000000000") {
						// burn
						tokenOwner.delete(tokenIdHex);
					} else {
						tokenOwner.set(tokenIdHex, to);
					}
				});

			processedRanges++;
			totalLogs += logs.length;
			if (processedRanges % Math.max(1, Math.floor(ranges.length / 20)) === 0) {
				const pct = ((processedRanges / ranges.length) * 100).toFixed(1);
				process.stdout.write(
					`\rProgress: ${processedRanges}/${ranges.length} ranges (${pct}%) | logs: ${totalLogs} | addresses: ${addressSet.size}      `
				);
			}
		})
	);

	await Promise.all(rangePromises);
	process.stdout.write("\n");
	console.log(
		`Completed log scan. Total logs: ${totalLogs}. Unique addresses: ${addressSet.size}. Tokens tracked: ${tokenOwner.size}.`
	);

	// Invert tokenOwner map -> address -> [tokenIds]
	/** @type {Map<string, number[]>} */
	const addrToTokens = new Map();
	for (const [tokenIdHex, ownerLower] of tokenOwner.entries()) {
		const ownerChecksum = formatAddress(ownerLower);
		const list = addrToTokens.get(ownerChecksum) || [];
		const tokenId = Web3.utils.toBN(tokenIdHex).toNumber();
		list.push(tokenId);
		addrToTokens.set(ownerChecksum, list);
	}
	// Ensure deterministic ordering
	for (const [addr, list] of addrToTokens) {
		list.sort((a, b) => a - b);
		addrToTokens.set(addr, list);
	}

	// Prepare addresses to check (include addresses with zero holding? We include only current holders in output.)
	const holderAddresses = Array.from(addrToTokens.keys());

	// Batch balanceOf calls for current holders to produce authoritative balances
	console.log(
		`Verifying balances with batched balanceOf calls for ${holderAddresses.length} holders...`
	);
	const contractForBalance = new web3.eth.Contract(abi, contractAddress);
	const balances = await batchBalanceOf(web3, contractForBalance, holderAddresses, 100);

	// Build output
	const nowIso = new Date().toISOString();
	const output = {
		contractAddress: formatAddress(contractAddress),
		timestamp: nowIso,
		totalAddresses: holderAddresses.length,
		data: holderAddresses.map((addr) => ({
			address: addr,
			tokens: addrToTokens.get(addr) || [],
			balance: Number(balances.get(addr) || 0),
		})),
	};

	// Quick consistency check
	let mismatches = 0;
	for (const row of output.data) {
		const calc = (row.tokens || []).length;
		if (calc !== row.balance) mismatches++;
	}
	if (mismatches > 0) {
		console.warn(
			`Warning: ${mismatches} address(es) have token count != balanceOf. This can occur if some events were pruned or due to reorgs; balances from contract are used as truth for 'balance'.`
		);
	}

	// Write output file
	fs.mkdirSync(outDir, { recursive: true });
	const outFile = path.join(
		outDir,
		customOutFileName || `ownership-${formatAddress(contractAddress)}-${nowIso.replace(/[:.]/g, "-")}.json`
	);
	fs.writeFileSync(outFile, JSON.stringify(output, null, 2));
	console.log(`Saved ownership snapshot to ${outFile}`);

	return { outFile, holderCount: holderAddresses.length, tokenCount: tokenOwner.size };
}

async function main() {
	const args = parseArgs();
	// Precedence: CLI > CONFIG > ENV (for rpc/address)
	const rpcUrl = args.rpc ?? CONFIG.rpc ?? process.env.RPC_URL;
	const singleAddress =
		args.address ?? args.contract ?? CONFIG.address ?? process.env.CONTRACT_ADDRESS;
	const startBlockArg = args["start-block"] ?? args.startBlock ?? CONFIG.startBlock ?? 0;
	const endBlockArg = args["end-block"] ?? args.endBlock ?? CONFIG.endBlock ?? null;
	const chunkSize = parseInt(args["chunk-size"] ?? CONFIG.chunkSize ?? 5000, 10);
	const concurrency = Math.max(1, parseInt(args.concurrency ?? CONFIG.concurrency ?? 2, 10));
	const outDir = args.out ?? CONFIG.out ?? "outputs";
	const addressesFile = args["addresses-file"] ?? args.addresses ?? CONFIG.addressesFile;

	if (!rpcUrl) {
		console.error("Missing RPC URL. Provide --rpc or set CONFIG.rpc.");
		process.exit(1);
	}

	// Prepare Web3 and ABI
	const web3 = new Web3(new Web3.providers.HttpProvider(rpcUrl, { keepAlive: true }));
	let abi;
	try {
		abi = JSON.parse(fs.readFileSync(ABI_PATH, "utf8"));
	} catch (e) {
		console.error(`Failed to read ABI at ${ABI_PATH}:`, e.message);
		process.exit(1);
	}

	// Try multi-contract mode if addresses file exists and has entries
	let multiList = [];
	if (addressesFile && fs.existsSync(addressesFile)) {
		try {
			const raw = fs.readFileSync(addressesFile, "utf8");
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed) && parsed.length > 0) multiList = parsed;
		} catch (e) {
			console.warn(`Warning: Failed to parse addresses file ${addressesFile}:`, e.message);
		}
	}

	if (multiList.length > 0) {
		console.log(`Loaded ${multiList.length} collections from ${addressesFile}. Using RPC ${rpcUrl}.`);
		const successes = [];
		const failures = [];
		for (let i = 0; i < multiList.length; i++) {
			const item = multiList[i] || {};
			const campaignId = item.campaignId ?? item.id ?? i + 1;
			const collectionAddr = item.collection || item.address;
			if (!collectionAddr) {
				console.warn(`[${i + 1}/${multiList.length}] Skipping entry without collection address.`);
				failures.push({ campaignId, address: null, error: "missing collection address" });
				continue;
			}
			const padded = zeroPad(campaignId, 3);
			const checksumAddr = formatAddress(collectionAddr);
			const filename = `campaign_${padded}_${checksumAddr}.json`;
			console.log(`\n[${i + 1}/${multiList.length}] Processing campaign ${campaignId} at ${checksumAddr} -> ${filename}`);
			try {
				const { outFile } = await extractForContract({
					web3,
					abi,
					contractAddress: checksumAddr,
					startBlockArg,
					endBlockArg,
					chunkSize,
					concurrency,
					outDir,
					customOutFileName: filename,
				});
				successes.push({ campaignId, address: checksumAddr, outFile });
				console.log(`Completed campaign ${campaignId}: saved ${outFile}`);
			} catch (err) {
				console.error(`Failed campaign ${campaignId} at ${checksumAddr}:`, err.message || err);
				failures.push({ campaignId, address: checksumAddr, error: String(err.message || err) });
			}
		}
		console.log("\nSummary:");
		console.log(`  Success: ${successes.length}`);
		console.log(`  Failed:  ${failures.length}`);
		if (failures.length) {
			failures.slice(0, 10).forEach((f) =>
				console.log(`   - campaign ${f.campaignId} ${f.address || "(no address)"}: ${f.error}`)
			);
			if (failures.length > 10) console.log(`   ... and ${failures.length - 10} more failures`);
		}
		return; // done in multi mode
	}

	// Fallback: single-address mode
	if (!singleAddress) {
		console.error(
			"Missing contract address. Provide --address or set CONFIG.address, or supply a valid addresses.json."
		);
		process.exit(1);
	}

	await extractForContract({
		web3,
		abi,
		contractAddress: singleAddress,
		startBlockArg,
		endBlockArg,
		chunkSize,
		concurrency,
		outDir,
	});
}

async function batchBalanceOf(web3, contract, addresses, batchSize = 100) {
	/** @type {Map<string, string|number>} */
	const result = new Map();
	for (let i = 0; i < addresses.length; i += batchSize) {
		const slice = addresses.slice(i, i + batchSize);
		await withRetries(
			() =>
				new Promise((resolve, reject) => {
					const batch = new web3.BatchRequest();
					let completed = 0;
					const total = slice.length;
					const onDone = () => {
						completed++;
						if (completed >= total) resolve();
					};

					slice.forEach((addr) => {
						try {
							const req = contract.methods.balanceOf(addr).call.request({}, (err, val) => {
								if (err) {
									result.set(addr, 0);
								} else {
									result.set(addr, Number(val));
								}
								onDone();
							});
							batch.add(req);
						} catch (e) {
							// If building the request fails, mark as 0 and count as done
							result.set(addr, 0);
							onDone();
						}
					});
					try {
						batch.execute();
					} catch (e) {
						reject(e);
					}
				}),
			{ retries: 3, baseDelayMs: 400 }
		);
	}
	return result;
}

if (require.main === module) {
	main().catch((err) => {
		console.error("Fatal error:", err);
		process.exit(1);
	});
}


