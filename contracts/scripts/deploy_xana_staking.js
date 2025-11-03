const hre = require("hardhat");

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  console.log("Deploying contracts with:", deployer.address);

  const XANA = await hre.ethers.getContractFactory("XANAStaking");
  const xana = await XANA.deploy();
  await xana.deployed();

  console.log("XANAStaking implementation deployed to:", xana.address);

  // initialize the contract setting the deployer as owner (call initialize once)
  const initTx = await xana.initialize(deployer.address);
  await initTx.wait();
  console.log("XANAStaking initialized with owner:", deployer.address);

  // Print instructions for next steps
  console.log("Deployment complete. If you intend to use a proxy pattern, deploy a proxy and point it to the implementation, then call initialize on the proxy instead.");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
