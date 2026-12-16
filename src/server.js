import { openDb } from './db/index.js';
import { createApp } from './app.js';
import { startDispatcher } from './lib/events.js';

const db = openDb();
const { server } = createApp(db, { log: { info: process.env.QUIET ? null : console.log, error: console.error } });
const dispatcher = startDispatcher(db);
const port = Number(process.env.PORT ?? 8787);
server.listen(port, () => console.log(`quorum ▸ http://localhost:${port}  (openapi: /openapi.json)`));
const stop = () => { dispatcher.stop(); server.close(() => { db.close(); process.exit(0); }); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
