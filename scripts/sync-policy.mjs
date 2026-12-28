#!/usr/bin/env node
// Single source of truth: copy autoModeRules (+ auto-mode switches) from gateway/guard-policy.json
// into build/config/managed.json and regenerate build/config/managed.plist (kept semantically equal).
// Run after editing guard-policy.json, then re-run scripts/apply-config.sh and build/assemble.sh (re-signs the app).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const policyFile = path.join(root, 'gateway/guard-policy.json');
const managedFile = path.join(root, 'build/config/managed.json');
if (!fs.existsSync(policyFile)) {
  console.error('sync-policy: ' + path.relative(root, policyFile) + ' not found — copy gateway/guard-policy.example.json to gateway/guard-policy.json and edit it first');
  process.exit(1);
}
const policy = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
const m = JSON.parse(fs.readFileSync(managedFile, 'utf8'));
if (!policy.autoModeRules) { console.error('sync-policy: gateway/guard-policy.json has no autoModeRules'); process.exit(1); }
m.autoModeRules = policy.autoModeRules;
m.autoModeEnabled = true;
m.inferenceGatewayAutoModeServerChecks = true; // provider-side safeguards/safeguard_results implemented in gateway/server.mjs
if (Array.isArray(m.inferenceModels)) m.inferenceModels = m.inferenceModels.filter((x) => x && x.name !== 'claude-sonnet-4-6');
delete m.autoModeClassifierModel; // default classifier (Sonnet 5) is intercepted by the gateway by its system-prompt signature
const len = JSON.stringify(m.autoModeRules).length;
if (len > 16384) { console.error('sync-policy: autoModeRules too large (' + len + ' chars, max 16384)'); process.exit(1); }
fs.writeFileSync(managedFile, JSON.stringify(m, null, 2) + '\n');
const plistFile = path.join(root, 'build/config/managed.plist');
try {
  execFileSync('python3', ['-c', 'import json,plistlib,sys; plistlib.dump(json.load(open(sys.argv[1], encoding="utf-8")), open(sys.argv[2], "wb"), sort_keys=True)', managedFile, plistFile], { stdio: 'inherit' });
  console.log('sync-policy: wrote build/config/managed.plist');
} catch (e) {
  console.error('sync-policy: python3 failed while writing managed.plist: ' + e.message);
  process.exit(1);
}
console.log('sync-policy: autoModeRules synced (' + len + ' chars) -> build/config/managed.json; classifier model = default (no extra picker entry)');
