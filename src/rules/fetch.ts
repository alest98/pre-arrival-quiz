import { createHash } from 'node:crypto';
import { AppError } from '../errors.ts';

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 200 * 1024;

/** Downloads the house rules. The hash identifies the rules version. */
export async function fetchRules(url: string): Promise<{ text: string; hash: string }> {
  const text = (await download(url)).replace(/\r\n/g, '\n');
  return { text, hash: createHash('sha256').update(text).digest('hex') };
}

async function download(url: string): Promise<string> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw unreachable(`The rules URL answered with status ${response.status}.`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      chunks.push(chunk);
      size += chunk.byteLength;
      if (size > MAX_BYTES) break;
    }
    const text = new TextDecoder().decode(Buffer.concat(chunks));
    // Checked before the size: GitHub file pages are large, and this advice is the useful one.
    if (/^\s*(<!doctype html|<html)/i.test(text)) {
      throw unreachable('The rules URL returns a web page. Use the link to the raw Markdown file.');
    }
    if (size > MAX_BYTES) throw unreachable('The rules file is larger than 200 KB.');
    return text;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw unreachable('The rules URL could not be read. Check the address and try again.');
  }
}

function unreachable(message: string): AppError {
  return new AppError(502, 'RULES_UNREACHABLE', message);
}
