import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { openDatabase } from './db.ts';
import { createLlmClient } from './llm/client.ts';
import { createGenerator } from './llm/generate.ts';

const config = loadConfig(process.env);
const { llm } = config;
const app = buildApp({
  db: openDatabase(config.databasePath),
  random: Math.random,
  now: () => new Date(),
  staffKey: config.staffKey,
  logger: true,
  createLlm: llm && ((log) => createGenerator(createLlmClient(llm, log), llm, Math.random)),
});
if (!llm) app.log.warn('No LLM configured: banks will use fallback questions only');

await app.listen({ port: config.port });
