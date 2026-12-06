import { createInterface } from 'node:readline';
import { formatResponseLine } from '../core/dispatch.mjs';


export async function runJsonlStream({ input, output, dispatcher }) {
  const rl = createInterface({
    input,
    crlfDelay: Infinity,
  });

  let processed = 0;
  let failed = 0;

  try {
    for await (const rawLine of rl) {
      if (rawLine.trim().length === 0) continue;
      const response = await dispatcher.dispatchLine(rawLine);
      processed += 1;
      if (!response.ok) failed += 1;
      const line = formatResponseLine(response) + '\n';
      if (!output.write(line)) {
        await new Promise((resolve) => output.once('drain', resolve));
      }
    }
  } finally {
    rl.close();
  }

  return { processed, failed };
}
