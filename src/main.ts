import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { openDatabase } from './db.ts';

const config = loadConfig(process.env);
const app = buildApp({
  db: openDatabase(config.databasePath),
  random: Math.random,
  now: () => new Date(),
  staffKey: config.staffKey,
  logger: true,
});
if (!config.llm) app.log.warn('No LLM configured: banks will use fallback questions only');

await app.listen({ port: config.port });
