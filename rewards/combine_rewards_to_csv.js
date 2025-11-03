#!/usr/bin/env node
/**
 * Combine campaign JSON outputs into a single, human-readable CSV for Google Sheets.
 *
 * Requirements implemented:
 * 1) Read all JSON files from rewards/outputs matching campaign_*_*.json
 * 2) Parse campaign ID from filename
 * 3) Group by campaign – output is sectioned per campaign
 * 4) Campaign header row: Campaign ID, Contract Address, Total Addresses
 * 5) User rows: User Address, Token IDs, Balance
 * 6) Multiple tokens joined with commas
 * 7) Output saved as combined_rewards_data.csv (in project root)
 * 8) Preserve all data
 * 9) CSV is compatible with Google Sheets (proper quoting/escaping)
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const OUTPUTS_DIR = path.resolve(__dirname, 'outputs');
const OUTPUT_CSV = path.resolve(process.cwd(), 'combined_rewards_data.csv');

const FILE_REGEX = /^campaign_(\d+)_([0-9a-fA-Fx]+)\.json$/; // captures campaign ID and address-ish tail

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  // Escape if contains comma, quote, or newline
  if (/[",\n]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

async function readJson(filePath) {
  const buf = await fsp.readFile(filePath);
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw new Error(`Failed to parse JSON in ${filePath}: ${err.message}`);
  }
}

async function main() {
  // Ensure outputs directory exists
  let entries;
  try {
    entries = await fsp.readdir(OUTPUTS_DIR, { withFileTypes: true });
  } catch (err) {
    console.error(`Could not read outputs directory at ${OUTPUTS_DIR}: ${err.message}`);
    process.exit(1);
  }

  const files = entries
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .filter((name) => FILE_REGEX.test(name));

  if (files.length === 0) {
    console.warn('No campaign_*.json files found in outputs directory. Nothing to do.');
    // Still create an empty CSV with just a note header for clarity
    await fsp.writeFile(OUTPUT_CSV, 'Campaign ID,Contract Address,Total Addresses\n');
    console.log(`Wrote empty CSV: ${OUTPUT_CSV}`);
    return;
  }

  // Sort files by campaign ID numerically
  const sorted = files
    .map((name) => {
      const m = name.match(FILE_REGEX);
      return { name, id: parseInt(m[1], 10) };
    })
    .sort((a, b) => a.id - b.id);

  const lines = [];
  let totalCampaigns = 0;
  let totalUserRows = 0;

  for (const { name, id } of sorted) {
    const abs = path.join(OUTPUTS_DIR, name);
    const json = await readJson(abs);

    const contractAddress = json.contractAddress || '';
    const totalAddresses = json.totalAddresses ?? (Array.isArray(json.data) ? json.data.length : '');
    const data = Array.isArray(json.data) ? json.data : [];

    // Campaign header
    lines.push('Campaign ID,Contract Address,Total Addresses');
    lines.push([csvEscape(id), csvEscape(contractAddress), csvEscape(totalAddresses)].join(','));

    // User header
    lines.push('User Address,Token IDs,Balance');

    for (const row of data) {
      const addr = row.address ?? '';
      const tokens = Array.isArray(row.tokens) ? row.tokens.map(String).join(',') : '';
      const balance = row.balance ?? '';
      lines.push([csvEscape(addr), csvEscape(tokens), csvEscape(balance)].join(','));
      totalUserRows += 1;
    }

    // Blank line between campaigns for readability in Sheets
    lines.push('');
    totalCampaigns += 1;
  }

  const csvContent = lines.join('\n');
  await fsp.writeFile(OUTPUT_CSV, csvContent, 'utf8');

  console.log(`Combined ${sorted.length} campaign files into ${OUTPUT_CSV}`);
  console.log(`Campaign sections: ${totalCampaigns}, User rows: ${totalUserRows}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
