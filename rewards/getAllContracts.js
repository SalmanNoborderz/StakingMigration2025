/*
	Fetch latestCampaignId and the collection address for each campaign using web3.

	Usage:
		RPC_URL=https://your.rpc STAKING_ADDRESS=0xYourStakingAddress node rewards/getAllContracts.js
		# or pass the address as the first arg (env takes precedence)
		RPC_URL=https://your.rpc node rewards/getAllContracts.js 0xYourStakingAddress

	Notes:
	- This script relies on the public getters exposed by the staking contract:
			getCurrentCampaignDetails() -> returns (campaignId, rewardCount, startTime, endTime, ruffleTime)
			getCampaignDetails(uint256) -> returns (rewardCount, startTime, endTime, collection)
	- We only include the minimal ABI required for these two view functions.
*/

const Web3 = require('web3');

// Minimal ABI for the required view functions
const STAKING_MIN_ABI = [
	{
		constant: true,
		inputs: [],
		name: 'getCurrentCampaignDetails',
		outputs: [
			{ name: 'campaignId', type: 'uint256' },
			{ name: 'rewardCount', type: 'uint256' },
			{ name: 'startTime', type: 'uint256' },
			{ name: 'endTime', type: 'uint256' },
			{ name: 'ruffleTime', type: 'uint256' }
		],
		payable: false,
		stateMutability: 'view',
		type: 'function'
	},
	{
		constant: true,
		inputs: [{ name: '_campaignId', type: 'uint256' }],
		name: 'getCampaignDetails',
		outputs: [
			{ name: 'rewardCount', type: 'uint256' },
			{ name: 'startTime', type: 'uint256' },
			{ name: 'endTime', type: 'uint256' },
			{ name: 'collection', type: 'address' }
		],
		payable: false,
		stateMutability: 'view',
		type: 'function'
	}
];

async function main() {
		const providerUrl = process.env.RPC_URL || process.env.WEB3_RPC_URL || 'http://localhost:9650/ext/bc/2MrmXmx4nrSn5BS3EAtWg5Pf9madiBoN7MRaByM88g49VArjDt/rpc';
		const stakingAddress = (process.env.STAKING_ADDRESS || process.argv[2] || '0xD69B6e7fA04305B00fb5BB8ba07F6067B9069E1b').trim();

	if (!stakingAddress) {
		console.error('Missing staking address. Set STAKING_ADDRESS env or pass as first argument.');
		process.exit(1);
	}

	const web3 = new Web3(providerUrl);
	const staking = new web3.eth.Contract(STAKING_MIN_ABI, stakingAddress);

	// 1) Get the latest campaign id via getCurrentCampaignDetails
	const current = await staking.methods.getCurrentCampaignDetails().call();
	const latestCampaignId = web3.utils.toBN(current.campaignId ?? current[0]).toNumber();

	console.log(`latestCampaignId: ${latestCampaignId}`);
	if (latestCampaignId === 0) {
		console.log('No campaigns found.');
		return;
	}

	// 2) For each campaign id, fetch the collection address via getCampaignDetails
	const results = [];
	for (let id = 1; id <= latestCampaignId; id++) {
		try {
			const details = await staking.methods.getCampaignDetails(id).call();
			const rewardCount = details.rewardCount ?? details[0];
			const startTime = details.startTime ?? details[1];
			const endTime = details.endTime ?? details[2];
			const collection = details.collection ?? details[3];
			results.push({ campaignId: id, rewardCount, startTime, endTime, collection });
		} catch (err) {
			results.push({ campaignId: id, error: err.message });
		}
	}

	// Pretty-print a compact table of just campaignId -> collection
	const compact = results.map(r => ({ campaignId: r.campaignId, collection: r.collection || 'N/A' }));
	console.table(compact);

	// Also print the full JSON (includes times and reward count)
	console.log('\nFull results:');
	console.log(JSON.stringify(results, null, 2));
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});

