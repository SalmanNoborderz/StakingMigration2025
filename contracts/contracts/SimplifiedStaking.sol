// SPDX-License-Identifier: MIT
pragma solidity ^0.8.4;

/*
  Simplified staking contract created from `contracts/Staking.sol`.
  - Removes campaign/raffle/NFT reward systems.
  - Preserves core staking API and behavior: `stakeXeta`, `appplyForUnstake`, `claimOrEmergencyUnstak`.
  - Adds migration functionality (owner-managed migrators) to import stake records from the old contract.

  Notes for migration:
  - Migrators should call the migration helpers in a consistent way so totals remain correct.
  - This contract stores penalty totals in `penaltyAccumulated[0]` when penalties are applied (no campaigns).

  Security:
  - ReentrancyGuard and Pausable are used on external state-changing methods.
  - Only addresses in `isMigrator` (or the owner) can call migration helpers.
*/

import "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";

// XANAStaking
// Lightweight staking contract extracted from the original Staking implementation.
// - core staking: deposit native token stakes, apply for unstake, and withdraw (with penalty rules).
// - migration helpers to import user stake data from the old contract. Migration is restricted
//   to addresses granted the migrator role by the owner.
// Notes:
// - Penalties are accumulated on-chain and retained in the contract (key 0).
// - This contract uses OpenZeppelin upgradeable base contracts and exposes an `initialize(owner)`
//   function that must be called once after deployment.

contract XANAStaking is OwnableUpgradeable, ReentrancyGuardUpgradeable, PausableUpgradeable {
    /******************* Events (preserved names) **********************/
    event StakeStart(address staker, uint256 stakeIndex, uint256 stakeAmount);
    event StakeEnd(address staker, uint256 stakeIndex, uint256 stakeAmount, uint256 penalty);
    event AppliedUnstake(address staker, uint256 stakeIndex, uint256 stakeAmount);

    /// Migration events
    event MigratedStake(address indexed migrator, address indexed user, uint256 stakeId, uint256 stakedAt, uint256 stakedAmount);
    event MigratedApplyUnstake(address indexed migrator, address indexed user, uint256 stakeId, uint256 stakedAt, uint256 appliedAt, uint256 stakedAmount);
    event MigratedUnStake(address indexed migrator, address indexed user, uint256 stakeId, uint256 stakedAt, uint256 appliedAt, uint256 unStakedAt, uint256 stakedAmount, uint256 penalty);

    /******************* Config / state **********************/
    uint256 internal MIN_STAKE_DAYS;
    uint256 internal EARLY_UNSTAKE_PENALTY; // percent (e.g. 18)
    uint256 internal STAKING_TOKEN_DECIMALS;
    uint256 internal MIN_STAKE_TOKENS;

    uint256 internal latestStakeId;

    struct Stake {
        uint256 stakedAt;
        uint256 stakedAmount;
    }

    struct UnStake {
        uint256 stakedAt;
        uint256 appliedAt;
        uint256 unStakedAt;
        uint256 stakedAmount;
        uint256 penalty;
    }

    struct ApplyUnstake {
        uint256 stakedAt;
        uint256 appliedAt;
        uint256 stakedAmount;
    }

    // mappings (keep same names as original where relevant)
    mapping(address => mapping(uint256 => Stake)) internal stakes;
    mapping(address => uint256[]) internal userStakeIds;

    mapping(address => mapping(uint256 => ApplyUnstake)) internal applyUnstake;
    mapping(address => uint256[]) internal userApplyUnstakeIds;

    mapping(address => mapping(uint256 => UnStake)) internal unStakes;
    mapping(address => uint256[]) internal userUnStakeIds;

    address[] internal activeStakeOwners;
    mapping(address => uint256) internal stakeOwnerIndex;

    // penalty tracking - we keep the name but no campaign index is used; penalties are stored at key 0
    mapping(uint256 => uint256) public penaltyAccumulated;
    uint256 public totalPenaltiesClaimed;

    // totals
    uint256 public totalStakedAmount;
    mapping(address => uint256) public userStakedAmount;

    // migrator role: owner can add addresses allowed to migrate
    mapping(address => bool) public isMigrator;

    modifier onlyMigrator() {
        require(isMigrator[msg.sender] || owner() == msg.sender, "not allowed");
        _;
    }

    function initialize(address _owner) public initializer {
        __Pausable_init();
        __Ownable_init(_owner);
        __ReentrancyGuard_init();

        MIN_STAKE_DAYS = 14 days;
        EARLY_UNSTAKE_PENALTY = 18; // 18%
        STAKING_TOKEN_DECIMALS = 1e18;
        MIN_STAKE_TOKENS = 100 * STAKING_TOKEN_DECIMALS;
    }

    /**********************************************************/
    /******************* Public Methods ***********************/
    /**********************************************************/

    // receive native tokens (used for staking)
    receive() external payable {}

    /**
     * @dev PUBLIC FACING: Open a stake.
     * Preserves original function name and behavior (requires stake to be multiple of 100 tokens)
     */
    function stakeXeta() whenNotPaused external payable nonReentrant {
        uint256 stakedAmount = msg.value;
        if (stakedAmount <= 0 || (stakedAmount % MIN_STAKE_TOKENS) != 0) {
            (bool success, ) = msg.sender.call{value: stakedAmount}("");
            require(success, "couldn't transfer tokens");
            revert("staked tokens must be multiple of 100");
        }

        _addStake(stakedAmount);

        totalStakedAmount += stakedAmount;
        userStakedAmount[msg.sender] += stakedAmount;

        emit StakeStart(msg.sender, latestStakeId, stakedAmount);
    }

    /**
     * @dev PUBLIC FACING: Closes a stake.
     * @param _stakeId ID of the stake to close
     * Preserves name and core payout/penalty logic from original contract.
     */
    function claimOrEmergencyUnstak(uint256 _stakeId) whenNotPaused nonReentrant public {
        ApplyUnstake memory usrStake = applyUnstake[msg.sender][_stakeId];
        require(usrStake.stakedAmount > 0, "stake doesn't exist");

        _removeAppliedFor(_stakeId);

        (uint256 payoutAmount, uint256 penaltyAmount) = _calcPayoutAndPenalty(usrStake);

        // Transfer payout amount to stake owner
        (bool success, ) = msg.sender.call{value: payoutAmount}("");
        require(success, "couldn't transfer tokens");
        if (penaltyAmount > 0) {
            // store penalty in key 0 (no campaign system in simplified contract)
            penaltyAccumulated[0] += penaltyAmount;
            unStakes[msg.sender][_stakeId].penalty = penaltyAmount;
        }
        emit StakeEnd(msg.sender, _stakeId, usrStake.stakedAmount, penaltyAmount);
    }

    /**
     * @dev EXTERNAL METHOD: Method for emergency unstake
     * and updating state accordingly
     */
    function appplyForUnstake(uint256 _stakeId)  whenNotPaused external {
         Stake memory usrStake = stakes[msg.sender][_stakeId];
        require(usrStake.stakedAmount > 0, "stake doesn't exist");
        _unStake(_stakeId);
        emit AppliedUnstake(msg.sender, _stakeId, usrStake.stakedAmount);
    }

    /******************* View helpers **********************/
    function getUserStakesIds(address stakeOwner) external view returns (uint256[] memory) {
        return userStakeIds[stakeOwner];
    }

    function getUserAppliedIds(address stakeOwner) external view returns (uint256[] memory) {
        return userApplyUnstakeIds[stakeOwner];
    }

    function getUserPenaltiesIds(address user) external view returns (uint256[] memory) {
        // penaltyHistoryIds removed in simplified contract; return empty array
        uint256[] memory empty;
        return empty;
    }

    function getUserUnStakesIds(address stakeOwner) external view returns (uint256[] memory) {
        return userUnStakeIds[stakeOwner];
    }

    function getUnStake(address stakeOwner, uint256 stakeId) external view returns(UnStake memory) {
        return unStakes[stakeOwner][stakeId];
    }

    function getApplyUnStake(address stakeOwner, uint256 stakeId) external view returns(ApplyUnstake memory) {
        return applyUnstake[stakeOwner][stakeId];
    }

    function getStake(address stakeOwner, uint256 stakeId) external view returns(Stake memory) {
        return stakes[stakeOwner][stakeId];
    }

    /**********************************************************/
    /******************* Migration Methods ********************/
    /**********************************************************/

    /// @notice Set or unset a migrator address (only owner)
    function setMigrator(address _migrator, bool allowed) external onlyOwner {
        isMigrator[_migrator] = allowed;
    }

    /**
     * @notice Migrate a stake record from an old contract.
     * @dev This writes a stake into `stakes[user][stakeId]` and updates arrays/totals.
     *      Caller must be an address allowed to migrate (see `setMigrator`).
     *      If migrating many stakes, migrator should ensure totals are consistent and avoid double-migration.
     */
    function migrateStake(address user, uint256 stakeId, uint256 stakedAt, uint256 stakedAmount) external onlyMigrator nonReentrant {
        require(user != address(0), "invalid user");
        require(stakes[user][stakeId].stakedAmount == 0, "already exists");

        // set stake entry
        stakes[user][stakeId] = Stake(stakedAt, stakedAmount);
        userStakeIds[user].push(stakeId);

        // update totals - assume migrator provides stakes that should be counted
        userStakedAmount[user] += stakedAmount;
        totalStakedAmount += stakedAmount;

        if (stakeId > latestStakeId) latestStakeId = stakeId;

        emit MigratedStake(msg.sender, user, stakeId, stakedAt, stakedAmount);
    }

    /**
     * @notice Migrate a previously-applied-for-unstake (applyUnstake) record.
     * @dev applyUnstake entries typically represent stakes the user applied to unstake and were removed from `stakes`.
     *      When migrating these records, do not re-add to `totalStakedAmount` because the stake was already removed.
     */
    function migrateApplyUnstake(address user, uint256 stakeId, uint256 stakedAt, uint256 appliedAt, uint256 stakedAmount) external onlyMigrator nonReentrant {
        require(user != address(0), "invalid user");
        require(applyUnstake[user][stakeId].stakedAmount == 0, "already exists");

        applyUnstake[user][stakeId] = ApplyUnstake(stakedAt, appliedAt, stakedAmount);
        userApplyUnstakeIds[user].push(stakeId);

        if (stakeId > latestStakeId) latestStakeId = stakeId;

        emit MigratedApplyUnstake(msg.sender, user, stakeId, stakedAt, appliedAt, stakedAmount);
    }

    /**
     * @notice Migrate an UnStake record (fully unstaked entry waiting for withdrawal or already withdrawn)
     */
    function migrateUnStake(address user, uint256 stakeId, uint256 stakedAt, uint256 appliedAt, uint256 unStakedAt, uint256 stakedAmount, uint256 penalty) external onlyMigrator nonReentrant {
        require(user != address(0), "invalid user");
        require(unStakes[user][stakeId].stakedAmount == 0, "already exists");

        unStakes[user][stakeId] = UnStake(stakedAt, appliedAt, unStakedAt, stakedAmount, penalty);
        userUnStakeIds[user].push(stakeId);

        // penalties are accumulated here (we use key 0)
        if (penalty > 0) {
            penaltyAccumulated[0] += penalty;
        }

        if (stakeId > latestStakeId) latestStakeId = stakeId;

        emit MigratedUnStake(msg.sender, user, stakeId, stakedAt, appliedAt, unStakedAt, stakedAmount, penalty);
    }

    /**********************************************************/
    /******************* Private Methods **********************/
    /**********************************************************/

    function _addStake(uint256 stakedAmount) private {
        latestStakeId += 1;
        stakes[msg.sender][latestStakeId] = Stake(block.timestamp, stakedAmount);
        userStakeIds[msg.sender].push(latestStakeId);

        // update index of user address in activeStakeOwners to stakeOwnerIndex
        if (activeStakeOwners.length == 0) {
            activeStakeOwners.push(msg.sender);
            stakeOwnerIndex[msg.sender] = 0;
        } else if (activeStakeOwners.length > 0 && activeStakeOwners[stakeOwnerIndex[msg.sender]] != msg.sender) {
            activeStakeOwners.push(msg.sender);
            stakeOwnerIndex[msg.sender] = activeStakeOwners.length - 1;
        }
    }

    function _unStake(uint256 _stakeId) private {
        // Remove stake id from users' stakIdArray
        if (userStakeIds[msg.sender].length > 1) {
            for (uint256 x = 0; x < userStakeIds[msg.sender].length; x++) {
                if (userStakeIds[msg.sender][x] == _stakeId) {
                    if (userStakeIds[msg.sender].length > 1) {
                        userStakeIds[msg.sender][x] = userStakeIds[msg.sender][userStakeIds[msg.sender].length - 1];
                        userStakeIds[msg.sender].pop();
                    } else {
                        userStakeIds[msg.sender].pop();
                    }
                }
            }
        } else {
            userStakeIds[msg.sender].pop();
        }

        // Remove address from current stake owner's array number if stakes are zero
        if (userStakeIds[msg.sender].length == 0) {
            if (activeStakeOwners.length > 1) {
                activeStakeOwners[stakeOwnerIndex[msg.sender]] = activeStakeOwners[activeStakeOwners.length - 1];
                stakeOwnerIndex[activeStakeOwners[activeStakeOwners.length - 1]] = stakeOwnerIndex[msg.sender];
                activeStakeOwners.pop();
            } else {
                stakeOwnerIndex[activeStakeOwners[activeStakeOwners.length - 1]] = stakeOwnerIndex[msg.sender];
                activeStakeOwners.pop();
            }
            stakeOwnerIndex[msg.sender] = 0;
        }

        // remove staked amount from total staked amount
        totalStakedAmount -= stakes[msg.sender][_stakeId].stakedAmount;

        userApplyUnstakeIds[msg.sender].push(_stakeId);

        userStakedAmount[msg.sender] -= stakes[msg.sender][_stakeId].stakedAmount;

        applyUnstake[msg.sender][_stakeId] = ApplyUnstake(stakes[msg.sender][_stakeId].stakedAt,block.timestamp,stakes[msg.sender][_stakeId].stakedAmount);

        // Remove user's stake values
        delete stakes[msg.sender][_stakeId];
    }

    function _removeAppliedFor(uint256 _stakeId) private {
        // Remove stake id from users' stakIdArray
        if (userApplyUnstakeIds[msg.sender].length > 1) {
            for (uint256 x = 0; x < userApplyUnstakeIds[msg.sender].length; x++) {
                if (userApplyUnstakeIds[msg.sender][x] == _stakeId) {
                    if (userApplyUnstakeIds[msg.sender].length > 1) {
                        userApplyUnstakeIds[msg.sender][x] = userApplyUnstakeIds[msg.sender][userApplyUnstakeIds[msg.sender].length - 1];
                        userApplyUnstakeIds[msg.sender].pop();
                    } else {
                        userApplyUnstakeIds[msg.sender].pop();
                    }
                }
            }
        } else {
            userApplyUnstakeIds[msg.sender].pop();
        }

        userUnStakeIds[msg.sender].push(_stakeId);

        unStakes[msg.sender][_stakeId] = UnStake(applyUnstake[msg.sender][_stakeId].stakedAt, applyUnstake[msg.sender][_stakeId].appliedAt,block.timestamp,applyUnstake[msg.sender][_stakeId].stakedAmount, 0);

        // Remove user's applyUnstake values
        delete applyUnstake[msg.sender][_stakeId];
    }

    function _getUserStakedTime(ApplyUnstake memory usrStake) private view returns (uint256 unixStakedTime) {
    unixStakedTime =  block.timestamp - usrStake.appliedAt;
    }

    function _calcPayoutAndPenalty(ApplyUnstake memory usrStake) private view returns(uint256 payout, uint256 penalty) {
        (uint256 unixStakedTime) = _getUserStakedTime(usrStake);

        if (unixStakedTime >= MIN_STAKE_DAYS) {
            penalty = 0;
            payout = usrStake.stakedAmount;
        } else {
            penalty = _calcPenalty(usrStake.stakedAmount);
            payout = usrStake.stakedAmount - penalty;
        }
    }

    function _calcPenalty(uint256 _totalAmount) private view returns(uint256 payout) {
    return (_totalAmount * EARLY_UNSTAKE_PENALTY) / 100;
    }

    /******************* Admin helpers **********************/
    function pause() public onlyOwner {
        _pause();
    }

    function unpaused() public onlyOwner {
        _unpause();
    }

}
