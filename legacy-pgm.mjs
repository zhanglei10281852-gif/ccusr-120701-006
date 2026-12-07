import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const b=readFileSync(process.argv[2]),card=JSON.parse(readFileSync(process.argv[3],'utf8'));const header=Buffer.from('P5\n16 12\n255\n');
assert.ok(b.subarray(0,header.length).equals(header));const pixels=b.subarray(header.length);
assert.equal(pixels.length,192);assert.equal(card.pixel_sha256,createHash('sha256').update(pixels).digest('hex'));
assert.ok(typeof card.calibration==='string'&&typeof card.card==='string');assert.ok(card.valid_rows.every(r=>Number.isInteger(r)&&r>=0&&r<12));
console.log(JSON.stringify({card:card.card,calibration:card.calibration,preview_rows:card.valid_rows}));
