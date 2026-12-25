#!/usr/bin/env node
// Mock helper used only to test asr/dictation-server.cjs protocol handling (no TCC).
let total = 0;
let sentPartial = false;
let sentPartial2 = false;
function out(o) { process.stdout.write(JSON.stringify(o) + '\n'); }
out({ type: 'ready', locale: 'en-US', sampleRate: 16000 });
process.stdin.on('data', (d) => {
  total += d.length;
  if (!sentPartial && total >= 6400) { sentPartial = true; out({ type: 'partial', text: 'hello' }); }
  if (!sentPartial2 && total >= 19200) { sentPartial2 = true; out({ type: 'partial', text: 'hello world' }); }
});
process.stdin.on('end', () => {
  out({ type: 'final', text: 'hello world' });
  out({ type: 'done' });
  process.exit(0);
});
