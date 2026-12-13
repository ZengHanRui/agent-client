import { computeChange } from '../electron/agent/diff.mjs';
import { readFileSync } from 'node:fs';

const time = (label, fn, rounds = 3) => {
  const ts = [];
  let last;
  for (let i = 0; i < rounds; i += 1) {
    const t = performance.now();
    last = fn();
    ts.push(performance.now() - t);
  }
  console.log(label.padEnd(34), 'best', Math.min(...ts).toFixed(1), 'ms  (', ts.map((t) => t.toFixed(0)).join('/'), ')  →', last);
};

const base = readFileSync('../../HANDOFF.md', 'utf8');
const lines = base.split('\n');
const edited = [...lines.slice(0, 900), '插入行A', '插入行B', '插入行C', ...lines.slice(900)];
edited[200] = '这一行被改了';
edited[1400] = '这一行也被改了';
console.log('行数', lines.length, '→', edited.length);
time('computeChange(1800 行, 5 处改动)', () => computeChange(base, edited.join('\n'), 'HANDOFF.md').hunks.length);

const bigLines = Array.from({ length: 5000 }, (_, i) => 'line ' + i + ' some content here to make it realistic');
const bigAfter = [...bigLines];
for (let i = 0; i < 20; i += 1) bigAfter[i * 240] = 'CHANGED ' + i;
time('computeChange(5000 行, 20 处改动)', () => computeChange(bigLines.join('\n'), bigAfter.join('\n'), 'big.txt').hunks.length);

const huge = Array.from({ length: 20000 }, (_, i) => 'row ' + i + ' lorem ipsum dolor sit amet consectetur');
const hugeAfter = [...huge];
for (let i = 0; i < 40; i += 1) hugeAfter[i * 500] = 'EDIT ' + i;
time('computeChange(20000 行, 40 处改动)', () => computeChange(huge.join('\n'), hugeAfter.join('\n'), 'huge.txt').hunks.length);
