#!/usr/bin/env node
// Single source of truth: copy autoModeRules (+ auto-mode switches) from gateway/guard-policy.json into build/config/managed.json.
// Run after editing guard-policy.json, then regenerate managed.plist and re-sign the app.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const policyFile = path.join(root, 'gateway/guard-policy.json');
const managedFile = path.join(root, 'build/config/managed.json');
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
console.log('sync-policy: autoModeRules synced (' + len + ' chars) -> build/config/managed.json; classifier model = default (no extra picker entry)');
